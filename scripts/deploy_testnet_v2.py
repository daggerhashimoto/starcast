#!/usr/bin/env python3
"""Deploy a fresh pair of Starcast v2 contracts on Stellar Testnet, or with `--network mainnet` on Mainnet.

Deploys:
  1. `starcast_deposits.wasm`: custody of buyer USDC, with a timelock on new channel modules
  2. `starcast_channels.wasm`: payment channels, then admitted by `starcast-deposits` with
     `propose_channel_module` and `activate_channel_module`

Both WASMs are built with `stellar contract build` and audited for floats first. Payments are in
Circle's USDC; XLM only pays fees and reserves. The `--identity` account becomes admin and treasury
and gets a USDC trustline. Without one, `starcast-deposits` keeps its fees until `claim_unpaid_fee`.

A module can be activated only for about a day after its timelock. `--resume` proposes it again if
that day was missed. Buyers must also call `approve_module` before a channel can lock their funds.

Mainnet needs an RPC server (`--rpc-url` or `STELLAR_RPC_URL`) and a timelock of about a day or more.
The identity must already hold a USDC trustline there: this script signs no payments or trustlines on
Mainnet.

`--with-seller` also makes a Testnet seller account (Friendbot XLM and a USDC trustline) for
`scripts/colab_v2_node.py`. An existing seller key is always kept.

Writes:
  - `<state-dir>/deployment_v2.json` (non-secret contract IDs, addresses, config). The one from an
    earlier deployment is kept as `deployment_v2.<time>.json`, because buyers may still have money there
  - `<state-dir>/secrets_v2.json` (mode 0600 inside mode 0700 dir; never printed or committed)
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import pathlib
import shlex
import subprocess
import sys
import tempfile
import time
from typing import Any, Dict, List, Optional

import deploy_testnet_stack as stack

REPO_ROOT = pathlib.Path(__file__).resolve().parent.parent
DEFAULT_STATE_DIR = pathlib.Path.home() / ".starcast" / "live-e2e-v2"
DEPLOYMENT_FILE = "deployment_v2.json"
SECRETS_FILE = "secrets_v2.json"
CONTRACTS = ("starcast-deposits", "starcast-channels")

# The limits that the two constructors enforce.
MAX_PENDING_MODULE_DELAY = 518_400  # about 30 days
MAX_PROTOCOL_FEE_BPS = 500
MIN_CLOSE_TIMEOUT_LEDGERS = 60
MAX_CLOSE_TIMEOUT_LEDGERS = 720
MAX_SESSION_TTL_CAP_LEDGERS = 51_840
# Buyers need time to look at a proposed module. About a day.
MIN_MAINNET_MODULE_DELAY = 17_280

# `DepositsError::ModuleTimelockActive`
TIMELOCK_ACTIVE = "Error(Contract, #11)"
# `DepositsError::ModuleProposalExpired`
PROPOSAL_EXPIRED = "Error(Contract, #21)"
# `DepositsError::ModuleWasmMismatch`
WASM_MISMATCH = "Error(Contract, #22)"
SECONDS_PER_LEDGER = 5

# By the name that manifests and `colab_v2_node.py --chain` use.
NETWORKS: Dict[str, Dict[str, str]] = {
    "stellar-testnet": {
        "passphrase": stack.DEFAULT_NETWORK_PASSPHRASE,
        "token": stack.DEFAULT_SAC_ID,
        "asset": stack.DEFAULT_USDC_ASSET,
    },
    "stellar-mainnet": {
        "passphrase": "Public Global Stellar Network ; September 2015",
        "token": "CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75",
        "asset": "USDC:GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN",  # Circle
    },
}


def network_flags(network: str, rpc_url: str) -> List[str]:
    """`stellar` flags for a network. The CLI has no Mainnet RPC server of its own."""
    if network == "stellar-testnet":
        return ["--network", "testnet"]
    return ["--rpc-url", rpc_url, "--network-passphrase", NETWORKS[network]["passphrase"]]


def write_private(path: pathlib.Path, text: str) -> None:
    """Replace `path` in one step with a file that only this user can read."""
    fd, tmp = tempfile.mkstemp(dir=path.parent, prefix=f".{path.name}.")  # created with mode 0600
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            f.write(text)
        os.replace(tmp, path)
    except BaseException:
        os.unlink(tmp)
        raise


def save_deployment(state_dir: pathlib.Path, deployment: Dict[str, Any]) -> pathlib.Path:
    path = state_dir / DEPLOYMENT_FILE
    write_private(path, json.dumps(deployment, indent=2) + "\n")
    return path


def keep_previous_deployment(state_dir: pathlib.Path) -> None:
    path = state_dir / DEPLOYMENT_FILE
    if path.is_file():
        kept = path.with_name(f"{path.stem}.{time.time_ns()}{path.suffix}")
        path.rename(kept)
        print(f"[state] Kept the previous deployment manifest as {kept}", flush=True)


def build_wasms() -> pathlib.Path:
    """Build both contracts and return the folder that holds the WASMs."""
    env = {
        **os.environ,
        "PATH": f"{pathlib.Path.home() / '.cargo' / 'bin'}{os.pathsep}{os.environ.get('PATH', '')}",
        "CARGO_INCREMENTAL": "0",
    }
    for name in CONTRACTS:
        print(f"[build] stellar contract build --package {name}", flush=True)
        subprocess.run(["stellar", "contract", "build", "--package", name], cwd=REPO_ROOT, env=env, check=True)
    return stack._resolve_wasm_dir(None)


def audited_wasms(wasm_dir: pathlib.Path) -> Dict[str, pathlib.Path]:
    wasms = {name: wasm_dir / f"{name.replace('-', '_')}.wasm" for name in CONTRACTS}
    for path in wasms.values():
        if not path.is_file():
            raise SystemExit(f"Error: missing {path}")
    audit = REPO_ROOT / "scripts" / "audit_wasm_no_floats.py"
    subprocess.run([sys.executable, str(audit), *map(str, wasms.values())], check=True)
    return wasms


def generate_seller() -> Dict[str, str]:
    """A new keypair from the `stellar` CLI, through a throwaway config folder."""
    with tempfile.TemporaryDirectory(prefix="starcast_v2_keys_") as config_dir:
        opts = ["seller", "--config-dir", config_dir]
        stack._stellar_run(["keys", "generate", *opts])
        return {
            "public": stack._stellar_run(["keys", "address", *opts]),
            "secret": stack._stellar_run(["keys", "show", *opts]),
        }


def prepare_seller(state_dir: pathlib.Path, *, create: bool) -> Optional[str]:
    """Return the address of the seller in `secrets_v2.json`, making and funding one if asked."""
    path = state_dir / SECRETS_FILE
    saved = json.loads(path.read_text(encoding="utf-8")) if path.is_file() else {}
    seller = saved.get("seller")
    if not create:
        return seller["public"] if seller else None
    if seller:
        print(f"[seller] Keeping the key in {path}: {seller['public']}", flush=True)
    else:
        seller = generate_seller()
        # Saved before any money arrives, so a later failure cannot lose a funded key.
        write_private(path, json.dumps({**saved, "seller": seller}, indent=2) + "\n")
        print(f"[seller] New key saved in {path}: {seller['public']}", flush=True)
    os.chmod(path, 0o600)
    stack._fund_friendbot(seller["public"])
    ensure_trustline("seller", seller["public"], seller["secret"])
    return seller["public"]


def ensure_trustline(label: str, address: str, signer: str) -> None:
    stack.ensure_usdc(
        label, address, signer,
        token_id=stack.DEFAULT_SAC_ID, asset=stack.DEFAULT_USDC_ASSET, target_stroops=0, max_xlm_per_usdc=0,
    )


def require_trustline(address: str, identity: str, token: str, net: List[str]) -> None:
    """Stop unless `address` can hold the token. Sends nothing."""
    try:
        view(token, identity, ["balance", "--id", address], net)
    except RuntimeError as exc:
        raise SystemExit(f"Error: cannot read the USDC balance of {address}. It needs a USDC trustline first.\n{exc}") from exc


def deploy_contract(wasm: pathlib.Path, identity: str, constructor: Dict[str, Any], net: List[str]) -> str:
    print(f"[deploy] Deploying {wasm.name}...", flush=True)
    args = [arg for name, value in constructor.items() for arg in (f"--{name}", str(value))]
    return stack._stellar_run([
        "contract", "deploy", "--wasm", str(wasm), "--source", identity, *net, "--", *args,
    ])


def invoke(contract_id: str, identity: str, call: List[str], net: List[str], *, view: bool = False) -> str:
    send = ["--send=no"] if view else []
    return stack._stellar_run([
        "contract", "invoke", "--id", contract_id, "--source", identity, *net, *send, "--", *call,
    ])


def view(contract_id: str, identity: str, call: List[str], net: List[str]) -> Any:
    return json.loads(invoke(contract_id, identity, call, net, view=True))


def authorize_channels(dep: Dict[str, Any], *, max_wait_sec: int) -> bool:
    """Admit the channels contract. False if its timelock ends later than `max_wait_sec` from now.

    Every step looks at the ledger first, so a run that broke off can be taken up again.
    """
    deposits, identity = dep["deposits_contract"], dep["admin_identity"]
    net = network_flags(dep["network"], dep["rpc_url"])
    module = ["--channel_mod", dep["channels_contract"]]

    def propose() -> None:
        invoke(deposits, identity, ["propose_channel_module", *module], net)
        print("[module] Proposed", flush=True)

    if view(deposits, identity, ["is_authorized_module", *module], net) is True:
        return True
    if view(deposits, identity, ["get_pending_module", *module], net) is None:
        propose()
    delay_sec = dep["pending_module_delay_ledgers"] * SECONDS_PER_LEDGER
    deadline = time.monotonic() + (max_wait_sec if delay_sec <= max_wait_sec else 0)
    while True:
        try:
            invoke(deposits, identity, ["activate_channel_module", *module], net)
            return True
        except RuntimeError as exc:
            if PROPOSAL_EXPIRED in str(exc):
                print("[module] The proposal has expired, so its timelock has to run again", flush=True)
                propose()
                continue
            if WASM_MISMATCH in str(exc):
                raise SystemExit(
                    f"Error: the code of {dep['channels_contract']} changed after it was proposed. Do not activate it "
                    "before you know why; `cancel_channel_module` withdraws the proposal."
                ) from exc
            if TIMELOCK_ACTIVE not in str(exc):
                raise
        if time.monotonic() >= deadline:
            pending = view(deposits, identity, ["get_pending_module", *module], net)
            print(
                f"[module] Can be activated from ledger {pending['activate_at_ledger']} to "
                f"{pending['expires_at_ledger']} (WASM {pending['wasm_hash']})",
                flush=True,
            )
            return False
        print("[module] The timelock is still running; trying again in 10 s", flush=True)
        time.sleep(10)


def verify_deployment(dep: Dict[str, Any]) -> None:
    """Compare what the contracts report with what was asked for. Raises on any difference."""
    identity, deposits, channels = dep["admin_identity"], dep["deposits_contract"], dep["channels_contract"]
    net = network_flags(dep["network"], dep["rpc_url"])
    expected = {
        deposits: {
            "admin": dep["admin_address"],
            "token": dep["token_contract_id"],
            "pending_module_delay": dep["pending_module_delay_ledgers"],
        },
        channels: {
            "admin": dep["admin_address"],
            "deposits_contract": deposits,
            "treasury": dep["treasury_address"],
            "protocol_fee_bps": dep["protocol_fee_bps"],
            "close_timeout_ledgers": dep["close_timeout_ledgers"],
            "max_session_ttl_ledgers": dep["max_session_ttl_ledgers"],
        },
    }
    for contract_id, config in expected.items():
        found = view(contract_id, identity, ["get_config"], net)
        if found != config:
            raise RuntimeError(f"{contract_id} has config {found}, expected {config}")
        print(f"[verify] {contract_id}.get_config() matches", flush=True)
    authorized = view(deposits, identity, ["is_authorized_module", "--channel_mod", channels], net)
    if authorized is not dep["channel_module_active"]:
        raise RuntimeError(f"is_authorized_module is {authorized}, expected {dep['channel_module_active']}")
    print(f"[verify] is_authorized_module({channels}) -> {str(authorized).lower()}", flush=True)


def deploy(args: argparse.Namespace, state_dir: pathlib.Path) -> Dict[str, Any]:
    network = f"stellar-{args.network}"
    token, net = NETWORKS[network]["token"], network_flags(network, args.rpc_url)
    wasms = audited_wasms(pathlib.Path(args.wasm_dir).expanduser().resolve() if args.wasm_dir else build_wasms())
    admin = stack._stellar_run(["keys", "address", args.identity])
    seller = None
    if network == "stellar-testnet":
        ensure_trustline("admin and treasury", admin, args.identity)
        seller = prepare_seller(state_dir, create=args.with_seller)
    else:
        require_trustline(admin, args.identity, token, net)

    deposits_id = deploy_contract(wasms["starcast-deposits"], args.identity, {
        "admin": admin,
        "token": token,
        "pending_module_delay": args.pending_module_delay,
    }, net)
    print(f"  starcast_deposits = {deposits_id}", flush=True)
    channels_id = deploy_contract(wasms["starcast-channels"], args.identity, {
        "admin": admin,
        "deposits_contract": deposits_id,
        "treasury": admin,
        "protocol_fee_bps": args.protocol_fee_bps,
        "close_timeout_ledgers": args.close_timeout_ledgers,
        "max_session_ttl_ledgers": args.max_session_ttl_ledgers,
    }, net)
    print(f"  starcast_channels = {channels_id}", flush=True)

    return {
        "schema": f"starcast-{args.network}-v2/1",
        "deployed_at_utc": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "network": network,
        "network_passphrase": NETWORKS[network]["passphrase"],
        "rpc_url": args.rpc_url,
        "admin_identity": args.identity,
        "admin_address": admin,
        "treasury_address": admin,
        "token_contract_id": token,
        "usdc_asset": NETWORKS[network]["asset"],
        "deposits_contract": deposits_id,
        "channels_contract": channels_id,
        "channel_module_active": False,
        "pending_module_delay_ledgers": args.pending_module_delay,
        "protocol_fee_bps": args.protocol_fee_bps,
        "close_timeout_ledgers": args.close_timeout_ledgers,
        "max_session_ttl_ledgers": args.max_session_ttl_ledgers,
        "wasm_sha256": {name: hashlib.sha256(path.read_bytes()).hexdigest() for name, path in wasms.items()},
        **({"seller_public_key": seller} if seller else {}),
    }


def int_between(low: int, high: int):
    def parse(text: str) -> int:
        value = int(text)
        if not low <= value <= high:
            raise argparse.ArgumentTypeError(f"must be from {low} to {high}")
        return value

    return parse


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(
        description="Deploy fresh starcast-deposits and starcast-channels contracts to Stellar Testnet or Mainnet."
    )
    p.add_argument(
        "--network", choices=("testnet", "mainnet"), default="testnet",
        help="Where to deploy (default: testnet). --resume takes the network from the manifest instead",
    )
    p.add_argument(
        "--rpc-url", default=None,
        help=f"Soroban RPC server; Mainnet only, or set STELLAR_RPC_URL (Testnet always uses {stack.DEFAULT_RPC_URL})",
    )
    p.add_argument(
        "--state-dir",
        default=os.environ.get("STARCAST_V2_STATE_DIR", str(DEFAULT_STATE_DIR)),
        help=f"Mode-0700 directory for {DEPLOYMENT_FILE} and mode-0600 {SECRETS_FILE} (default: {DEFAULT_STATE_DIR})",
    )
    p.add_argument(
        "--identity",
        default=os.environ.get("STELLAR_IDENTITY", "bitsoroban-deployer"),
        help="Funded Stellar CLI identity used as admin and treasury (default: bitsoroban-deployer)",
    )
    p.add_argument("--wasm-dir", default=None, help="Use the compiled *.wasm files in this directory instead of building")
    p.add_argument(
        "--pending-module-delay", type=int_between(0, MAX_PENDING_MODULE_DELAY), default=0,
        help="Ledgers between proposing and activating a channel module; 0 is for test deployments only "
        f"(default: 0; Mainnet needs at least {MIN_MAINNET_MODULE_DELAY}, about 24 hours; at most {MAX_PENDING_MODULE_DELAY}, "
        "about 30 days)",
    )
    p.add_argument(
        "--protocol-fee-bps", type=int_between(0, MAX_PROTOCOL_FEE_BPS), default=250,
        help="Share of each settlement sent to the treasury (default: 250 = 2.5%%)",
    )
    p.add_argument(
        "--close-timeout-ledgers", type=int_between(MIN_CLOSE_TIMEOUT_LEDGERS, MAX_CLOSE_TIMEOUT_LEDGERS), default=180,
        help="Time a seller has to settle after request_close (default: 180, about 15 minutes)",
    )
    p.add_argument(
        "--max-session-ttl-ledgers", type=int_between(1, MAX_SESSION_TTL_CAP_LEDGERS), default=17_280,
        help="Longest channel lifetime (default: 17280, about 24 hours)",
    )
    p.add_argument("--with-seller", action="store_true", help=f"Make and fund a Testnet seller, or reuse the one in {SECRETS_FILE}")
    p.add_argument("--resume", action="store_true", help=f"Finish the activation of the contracts in {DEPLOYMENT_FILE}; deploys nothing")
    p.add_argument("--max-wait-sec", type=int, default=300, help="Longest wait for a module timelock (default: 300)")
    return p


def parse_args(argv: Optional[List[str]] = None) -> argparse.Namespace:
    parser = build_parser()
    args = parser.parse_args(argv)
    if args.resume:
        return args
    if args.network == "testnet":
        if args.rpc_url:
            parser.error("--rpc-url is for --network mainnet")
        args.rpc_url = stack.DEFAULT_RPC_URL
        return args
    if args.pending_module_delay < MIN_MAINNET_MODULE_DELAY:
        parser.error(f"--network mainnet needs --pending-module-delay of at least {MIN_MAINNET_MODULE_DELAY} (about 24 hours)")
    if args.with_seller:
        parser.error("--with-seller is for Testnet: Friendbot pays for that account")
    args.rpc_url = args.rpc_url or os.environ.get("STELLAR_RPC_URL")
    if not args.rpc_url:
        parser.error("--network mainnet needs --rpc-url or STELLAR_RPC_URL")
    return args


def main(argv: Optional[List[str]] = None) -> int:
    args = parse_args(argv)
    # The CLI lets these win over `--network testnet`, so a shell set up for Mainnet would deploy there.
    # It reads the older `SOROBAN_*` names as well.
    for prefix in ("STELLAR", "SOROBAN"):
        for name in ("NETWORK", "NETWORK_PASSPHRASE", "RPC_URL"):
            os.environ.pop(f"{prefix}_{name}", None)
    os.environ.setdefault("STELLAR_INCLUSION_FEE", str(stack.MAX_FEE_PER_OP))  # every `stellar` call below

    state_dir = pathlib.Path(args.state_dir).expanduser().resolve()
    dep_path = state_dir / DEPLOYMENT_FILE
    if args.resume:
        if not dep_path.is_file():
            raise SystemExit(f"Error: nothing to resume, {dep_path} does not exist")
        dep = json.loads(dep_path.read_text(encoding="utf-8"))
    else:
        state_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
        os.chmod(state_dir, 0o700)
        dep = deploy(args, state_dir)
        keep_previous_deployment(state_dir)
        save_deployment(state_dir, dep)

    dep["channel_module_active"] = authorize_channels(dep, max_wait_sec=args.max_wait_sec)
    verify_deployment(dep)
    save_deployment(state_dir, dep)
    print(f"\n[done] Saved deployment manifest to {dep_path}", flush=True)

    state_arg = shlex.quote(str(state_dir))
    if not dep["channel_module_active"]:
        print(
            "\nThe channels contract cannot open channels yet: its timelock is still running. In the ledgers\n"
            "shown above, run:\n"
            f"  python3 scripts/deploy_testnet_v2.py --resume --state-dir {state_arg}",
            flush=True,
        )
    elif dep.get("seller_public_key"):
        print(
            "\nNext step, run a GPU seller node on Colab:\n"
            f"  python3 scripts/colab_v2_node.py --deployment-file {shlex.quote(str(dep_path))} --directory-url <url>",
            flush=True,
        )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
