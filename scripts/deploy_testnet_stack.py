#!/usr/bin/env python3
"""Deploy a fresh 3-contract Starcast stack on Stellar Testnet for live GPU E2E testing.

Deploys:
  1. `opml_judge.wasm` + registers Model Slot #3 (`Qwen/Qwen3-30B-A3B-Instruct-2507`, 48L d=2048 INT8)
  2. `mpp_stream_channel.wasm` wired to the new `opml_judge`
  3. `mpp_vault.wasm` wired to the new `opml_judge` and a fresh Router Ed25519 keypair

Payments, Tier A stakes and challenger bonds are in Circle's Testnet USDC; XLM only pays fees and
reserves. Generates and Friendbot-funds distinct Testnet buyer and Tier B provider accounts, gives
every account a USDC trustline, buys the USDC each role needs from the Testnet XLM/USDC pool (one
classic `changeTrust` + `pathPaymentStrictReceive` transaction), then stores:
  - `<state-dir>/deployment.json` (non-secret contract IDs, public keys, config)
  - `<state-dir>/secrets.json` (mode 0600 inside mode 0700 dir; never printed or committed)
  - `<state-dir>/provider_secret.txt` (mode 0600; exported from `--identity` for provider auth/release)
"""
from __future__ import annotations

import argparse
import base64
import json
import os
import pathlib
import secrets
import shutil
import subprocess
import sys
import time
import urllib.request
from typing import Any, Dict, List, Optional

REPO_ROOT = pathlib.Path(__file__).resolve().parent.parent
DEFAULT_STATE_DIR = pathlib.Path.home() / ".starcast" / "live-e2e"
DEFAULT_SAC_ID = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA"  # Testnet USDC token contract (SAC)
DEFAULT_USDC_ASSET = "USDC:GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5"  # Circle Testnet issuer
UNITS_PER_USDC = 10_000_000  # USDC has 7 decimals, like XLM
# Most to pay per operation, in stroops of XLM (0.01 XLM). The network charges the going rate, usually 100.
# At that minimum a transaction can expire while Testnet is busy. A classic transaction needs it per operation.
MAX_FEE_PER_OP = 100_000
TRUSTLINE_MISSING = "Error(Contract, #13)"  # SAC error when a classic account has no trustline
DEFAULT_RPC_URL = "https://soroban-testnet.stellar.org"
DEFAULT_NETWORK_PASSPHRASE = "Test SDF Network ; September 2015"
DEFAULT_FRIENDBOT_URL = "https://friendbot.stellar.org"
DEFAULT_CORS_ORIGINS = (
    "http://127.0.0.1:5175,http://localhost:5175,"
    "http://127.0.0.1:4390,http://localhost:4390,"
    "https://starcast.0ai.run"
)

SLOT_SPECS: Dict[int, Dict[str, Any]] = {
    3: {
        "model_id": "Qwen/Qwen3-30B-A3B-Instruct-2507",
        "num_layers": 48,
        "d_model": 2048,
        "quant_scheme": 1,
        "weights_root": "1682f28031affc5223544a1627f00a52323d7a25a7294fa3fc8614f394560b87",
    },
    4: {
        "model_id": "huihui-ai/Huihui-Qwen3-14B-abliterated-v2",
        "num_layers": 40,
        "d_model": 5120,
        "quant_scheme": 1,
        "weights_root": "2dd563e5cf6298205f59848903db243fed782f40f549ae329137ce926c619347",
    },
}

_TRANSIENT_RPC_NEEDLES = (
    "preflight queue full",
    "retry later",
    "try again",
    "503",
    "502",
    "429",
    "timeout",
)


def _crc16_xmodem(data: bytes) -> bytes:
    crc = 0
    for b in data:
        crc ^= b << 8
        for _ in range(8):
            crc = ((crc << 1) ^ 0x1021) & 0xFFFF if (crc & 0x8000) else (crc << 1) & 0xFFFF
    return crc.to_bytes(2, "little")


def _encode_strkey(version: int, payload: bytes) -> str:
    raw = bytes([version]) + payload
    return base64.b32encode(raw + _crc16_xmodem(raw)).decode("ascii")


def _generate_stellar_keypair() -> Dict[str, str]:
    try:
        from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
        from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat
    except ImportError as exc:
        raise SystemExit(
            "Error: `cryptography` is required. Run with `ml/.venv/bin/python scripts/deploy_testnet_stack.py` "
            "or `cd ml && uv run python ../scripts/deploy_testnet_stack.py`."
        ) from exc

    seed = secrets.token_bytes(32)
    sk = Ed25519PrivateKey.from_private_bytes(seed)
    pk = sk.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw)
    return {
        "seed_hex": seed.hex(),
        "pk_hex": pk.hex(),
        "public": _encode_strkey(6 << 3, pk),
        "secret": _encode_strkey(18 << 3, seed),
    }


def _fund_friendbot(address: str, friendbot_url: str = DEFAULT_FRIENDBOT_URL) -> None:
    url = f"{friendbot_url.rstrip('/')}?addr={address}"
    req = urllib.request.Request(url, headers={"User-Agent": "starcast-deploy/1.0", "Accept": "application/json"})
    for attempt in range(4):
        try:
            with urllib.request.urlopen(req, timeout=30) as resp:
                if resp.status == 200:
                    return
        except Exception as exc:
            # Friendbot returns 400 if account is already funded (fine when reusing keys).
            if "400" in str(exc):
                return
            if attempt == 3:
                raise RuntimeError(f"Friendbot funding failed for {address}: {exc}") from exc
            time.sleep(2.0 * (attempt + 1))


def _stellar_run(
    args: List[str], *, retries: int = 5, stdin: Optional[str] = None, env: Optional[Dict[str, str]] = None
) -> str:
    stellar_bin = shutil.which("stellar")
    if not stellar_bin:
        raise SystemExit("Error: `stellar` CLI not found in PATH.")
    cmd = [stellar_bin, *args]
    last_err = ""
    for attempt in range(retries):
        proc = subprocess.run(cmd, capture_output=True, text=True, input=stdin, env=env)
        if proc.returncode == 0:
            return proc.stdout.strip()
        last_err = f"STDOUT: {proc.stdout}\nSTDERR: {proc.stderr}"
        if any(tok in last_err.lower() for tok in _TRANSIENT_RPC_NEEDLES) and attempt + 1 < retries:
            wait_s = 2.5 * (attempt + 1)
            print(f"[rpc-retry] stellar {args[0]} transient error (attempt {attempt + 1}/{retries}); sleeping {wait_s:.1f}s...", flush=True)
            time.sleep(wait_s)
            continue
        break
    raise RuntimeError(f"stellar {' '.join(args[:3])} failed:\n{last_err}")


def usdc_setup_commands(address: str, *, asset: str, buy_stroops: int, send_max_stroops: int) -> List[List[str]]:
    """`stellar` commands that build one classic transaction: `changeTrust`, then (if `buy_stroops`)
    `pathPaymentStrictReceive` from XLM to exactly `buy_stroops` of USDC paid to the account itself.

    The trustline must come first: the path payment's destination needs it. `tx op add` does not
    raise the fee set by `tx new`, so the fee is set for every operation up front.
    """
    ops = 2 if buy_stroops > 0 else 1
    net = ["--network", "testnet"]
    cmds = [[
        "tx", "new", "change-trust", "--source-account", address, "--line", asset,
        "--inclusion-fee", str(MAX_FEE_PER_OP * ops), "--build-only", *net,
    ]]
    if buy_stroops > 0:
        cmds.append([
            "tx", "op", "add", "path-payment-strict-receive", "--source-account", address,
            "--send-asset", "native", "--send-max", str(send_max_stroops),
            "--destination", address, "--dest-asset", asset, "--dest-amount", str(buy_stroops), *net,
        ])
    return cmds


def _usdc_balance(token_id: str, address: str) -> Optional[int]:
    """USDC balance via a simulated SAC `balance` call, or None when the account has no trustline."""
    try:
        out = _stellar_run([
            "contract", "invoke", "--id", token_id, "--source-account", address, "--network", "testnet",
            "--send=no", "--", "balance", "--id", address,
        ])
    except RuntimeError as exc:
        if TRUSTLINE_MISSING in str(exc):
            return None
        raise
    return int(json.loads(out))


def ensure_usdc(
    label: str,
    address: str,
    signer: str,
    *,
    token_id: str,
    asset: str,
    target_stroops: int,
    max_xlm_per_usdc: int,
) -> int:
    """Give `address` a USDC trustline and at least `target_stroops` of USDC. Safe to re-run.

    `signer` is a `stellar` identity name or secret key. It reaches the CLI only through the
    `STELLAR_SIGN_WITH_KEY` environment variable, never argv.
    """
    balance = _usdc_balance(token_id, address)
    if balance is not None and balance >= target_stroops:
        print(f"[usdc] {label} already holds {balance / UNITS_PER_USDC:.7f} USDC (needs {target_stroops / UNITS_PER_USDC:.7f})", flush=True)
        return balance
    buy = max(0, target_stroops - (balance or 0))
    # Testnet XLM is free; a loose cap keeps deploys from failing when the pool price moves.
    send_max = buy * max_xlm_per_usdc
    what = f" + buying {buy / UNITS_PER_USDC:.7f} USDC (max {send_max / UNITS_PER_USDC:.7f} XLM)" if buy else " only"
    print(f"[usdc] {label}: USDC trustline{what}", flush=True)

    cmds = usdc_setup_commands(address, asset=asset, buy_stroops=buy, send_max_stroops=send_max)
    xdr = _stellar_run(cmds[0])
    for cmd in cmds[1:]:
        xdr = _stellar_run(cmd, stdin=xdr)
    sign_env = {**os.environ, "STELLAR_SIGN_WITH_KEY": signer}
    signed = _stellar_run(["tx", "sign", "--network", "testnet"], retries=1, stdin=xdr, env=sign_env)
    send_err: Optional[Exception] = None
    try:
        # Only the send is retried, with the same signed envelope, so it can apply at most once.
        _stellar_run(["tx", "send", "--network", "testnet"], stdin=signed)
    except RuntimeError as exc:
        send_err = exc
    balance = _usdc_balance(token_id, address)
    if balance is None or balance < target_stroops:
        raise RuntimeError(
            f"USDC setup for {label} ({address}) left balance {balance} < {target_stroops}"
            + (f":\n{send_err}" if send_err else "")
        )
    print(f"[usdc] {label} now holds {balance / UNITS_PER_USDC:.7f} USDC", flush=True)
    return balance


def _resolve_wasm_dir(explicit: Optional[str]) -> pathlib.Path:
    if explicit:
        return pathlib.Path(explicit).expanduser().resolve()
    cargo_target = os.environ.get("CARGO_TARGET_DIR", "").strip()
    if cargo_target:
        return pathlib.Path(cargo_target).expanduser().resolve() / "wasm32v1-none" / "release"
    return REPO_ROOT / "target" / "wasm32v1-none" / "release"


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(
        description="Deploy fresh opml_judge, mpp_stream_channel, and mpp_vault contracts to Stellar Testnet."
    )
    p.add_argument(
        "--state-dir",
        default=os.environ.get("STARCAST_E2E_STATE_DIR", str(DEFAULT_STATE_DIR)),
        help=f"Mode-0700 directory for deployment.json and mode-0600 secrets (default: {DEFAULT_STATE_DIR})",
    )
    p.add_argument(
        "--identity",
        default=os.environ.get("STELLAR_IDENTITY", "bitsoroban-deployer"),
        help="Stellar CLI identity used as admin/treasury/Tier-A provider (default: bitsoroban-deployer)",
    )
    p.add_argument("--wasm-dir", default=None, help="Directory containing compiled *.wasm files")
    p.add_argument("--build", action="store_true", help="Run `make audit-wasm` before deploying")
    p.add_argument("--reuse-keys", action="store_true", help="Reuse existing buyer/router/tier-b keys in --state-dir if present")
    p.add_argument("--slot", type=int, default=3, choices=sorted(SLOT_SPECS.keys()), help="OPML model slot to register (default: 3)")
    p.add_argument("--judge-window", type=int, default=240, help="opml_judge challenge_window_ledgers (default: 240)")
    p.add_argument("--round-timeout", type=int, default=60, help="opml_judge round_timeout_ledgers (default: 60)")
    p.add_argument("--challenger-bond", type=int, default=10_000_000, help="opml_judge challenger_bond in 1e-7 USDC (default: 10000000 = 1 USDC)")
    p.add_argument("--min-stake", type=int, default=10_000_000, help="Model slot min_stake in 1e-7 USDC (default: 10000000 = 1 USDC)")
    p.add_argument("--max-lease-ttl", type=int, default=360, help="mpp_vault max_lease_ttl_ledgers (default: 360)")
    p.add_argument("--claim-grace", type=int, default=60, help="mpp_vault claim_grace_ledgers (default: 60)")
    p.add_argument("--fee-bps", type=int, default=100, help="mpp_vault protocol_fee_bps (default: 100 = 1%%)")
    p.add_argument("--sac-id", default=DEFAULT_SAC_ID, help="USDC token contract (SAC) for payments, stakes and bonds")
    p.add_argument("--usdc-asset", default=DEFAULT_USDC_ASSET, help="Classic asset behind --sac-id, as CODE:ISSUER (trustlines)")
    p.add_argument("--buyer-usdc", type=int, default=50, help="Whole USDC the buyer (deposits + challenger bonds) should hold (default: 50)")
    p.add_argument("--provider-usdc", type=int, default=10, help="Whole USDC the --identity provider should hold for Tier A stakes (default: 10)")
    p.add_argument("--max-xlm-per-usdc", type=int, default=5, help="sendMax cap when buying USDC from the XLM pool (default: 5 XLM per USDC)")
    p.add_argument("--rpc-url", default=DEFAULT_RPC_URL, help="Soroban Testnet RPC URL")
    p.add_argument("--network-passphrase", default=DEFAULT_NETWORK_PASSPHRASE, help="Stellar network passphrase")
    p.add_argument("--cors-origins", default=DEFAULT_CORS_ORIGINS, help="Default CORS origins saved into deployment.json")
    return p


def main(argv: Optional[List[str]] = None) -> int:
    args = build_parser().parse_args(argv)
    os.umask(0o077)
    os.environ.setdefault("STELLAR_INCLUSION_FEE", str(MAX_FEE_PER_OP))  # every `stellar` call below

    if args.build:
        print("[build] Running `make audit-wasm`...", flush=True)
        subprocess.run(["make", "audit-wasm"], cwd=REPO_ROOT, check=True)

    wasm_dir = _resolve_wasm_dir(args.wasm_dir)
    for name in ("opml_judge.wasm", "mpp_stream_channel.wasm", "mpp_vault.wasm"):
        path = wasm_dir / name
        if not path.is_file():
            raise SystemExit(
                f"Error: missing {path}. Run `make audit-wasm` (or pass `--build` / `--wasm-dir`)."
            )

    state_dir = pathlib.Path(args.state_dir).expanduser().resolve()
    state_dir.mkdir(parents=True, exist_ok=True)
    os.chmod(state_dir, 0o700)

    admin_addr = _stellar_run(["keys", "address", args.identity])
    provider_secret = _stellar_run(["keys", "show", args.identity])
    prov_sec_path = state_dir / "provider_secret.txt"
    prov_sec_path.write_text(provider_secret + "\n", encoding="utf-8")
    os.chmod(prov_sec_path, 0o600)

    secrets_path = state_dir / "secrets.json"
    if args.reuse_keys and secrets_path.is_file():
        sec = json.loads(secrets_path.read_text(encoding="utf-8"))
        print(f"[keys] Reusing keys from {secrets_path}", flush=True)
    else:
        sec = {
            "router": _generate_stellar_keypair(),
            "router_next": _generate_stellar_keypair(),
            "buyer": _generate_stellar_keypair(),
            "tier_b": _generate_stellar_keypair(),
            "coord_token": secrets.token_hex(24),
        }
        secrets_path.write_text(json.dumps(sec, indent=2), encoding="utf-8")
        os.chmod(secrets_path, 0o600)

    for label in ("buyer", "tier_b"):
        addr = sec[label]["public"]
        print(f"[friendbot] Ensuring {label} is funded with Testnet XLM (fees, reserves): {addr}", flush=True)
        _fund_friendbot(addr)

    derived_sac = _stellar_run(["contract", "id", "asset", "--asset", args.usdc_asset, "--network", "testnet"])
    if derived_sac != args.sac_id:
        raise SystemExit(f"Error: --usdc-asset {args.usdc_asset} has token contract {derived_sac}, not --sac-id {args.sac_id}.")
    usdc = dict(token_id=args.sac_id, asset=args.usdc_asset, max_xlm_per_usdc=args.max_xlm_per_usdc)
    # Admin = treasury (receives vault fees) = Tier A provider (stakes, receives payouts).
    ensure_usdc("provider", admin_addr, args.identity, target_stroops=args.provider_usdc * UNITS_PER_USDC, **usdc)
    # The buyer funds channels and vaults and is the challenger in the live E2E (posts bonds).
    ensure_usdc("buyer", sec["buyer"]["public"], sec["buyer"]["secret"], target_stroops=args.buyer_usdc * UNITS_PER_USDC, **usdc)
    # Tier B only receives payouts.
    ensure_usdc("tier_b", sec["tier_b"]["public"], sec["tier_b"]["secret"], target_stroops=0, **usdc)

    router_pk = sec["router"]["pk_hex"]
    slot_spec = SLOT_SPECS[args.slot]

    print("[deploy] Deploying opml_judge.wasm...", flush=True)
    judge_id = _stellar_run([
        "contract", "deploy",
        "--wasm", str(wasm_dir / "opml_judge.wasm"),
        "--source", args.identity,
        "--network", "testnet",
        "--",
        "--admin", admin_addr,
        "--stake_token", args.sac_id,
        "--challenge_window_ledgers", str(args.judge_window),
        "--round_timeout_ledgers", str(args.round_timeout),
        "--challenger_bond", str(args.challenger_bond),
    ])
    print(f"  opml_judge         = {judge_id}", flush=True)

    print(f"[deploy] Registering Model Slot #{args.slot} ({slot_spec['model_id']})...", flush=True)
    _stellar_run([
        "contract", "invoke",
        "--id", judge_id,
        "--source", args.identity,
        "--network", "testnet",
        "--",
        "register_model",
        "--model_slot", str(args.slot),
        "--model_id", slot_spec["model_id"].encode("utf-8").hex(),
        "--num_layers", str(slot_spec["num_layers"]),
        "--d_model", str(slot_spec["d_model"]),
        "--quant_scheme", str(slot_spec["quant_scheme"]),
        "--model_weights_root", slot_spec["weights_root"],
        "--min_stake", str(args.min_stake),
    ])

    print("[deploy] Deploying mpp_stream_channel.wasm...", flush=True)
    channel_id = _stellar_run([
        "contract", "deploy",
        "--wasm", str(wasm_dir / "mpp_stream_channel.wasm"),
        "--source", args.identity,
        "--network", "testnet",
        "--",
        "--admin", admin_addr,
        "--opml_judge", judge_id,
    ])
    print(f"  mpp_stream_channel = {channel_id}", flush=True)

    print("[deploy] Deploying mpp_vault.wasm...", flush=True)
    vault_id = _stellar_run([
        "contract", "deploy",
        "--wasm", str(wasm_dir / "mpp_vault.wasm"),
        "--source", args.identity,
        "--network", "testnet",
        "--",
        "--admin", admin_addr,
        "--opml_judge", judge_id,
        "--lease_signer_pk", router_pk,
        "--max_lease_ttl_ledgers", str(args.max_lease_ttl),
        "--claim_grace_ledgers", str(args.claim_grace),
        "--protocol_fee_bps", str(args.fee_bps),
        "--treasury", admin_addr,
    ])
    print(f"  mpp_vault          = {vault_id}", flush=True)

    # Read-only verification on all 3 freshly deployed contracts
    for label, cid in (("opml_judge", judge_id), ("mpp_stream_channel", channel_id), ("mpp_vault", vault_id)):
        cfg_raw = _stellar_run([
            "contract", "invoke", "--id", cid, "--source", args.identity, "--network", "testnet", "--send=no", "--", "get_config"
        ])
        print(f"[verify] {label}.get_config() -> {cfg_raw}", flush=True)

    deployment = {
        "schema": "starcast-testnet-stack/1",
        "deployed_at_utc": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "network_passphrase": args.network_passphrase,
        "rpc_url": args.rpc_url,
        "provider_stellar_identity": args.identity,
        "admin_provider_address": admin_addr,
        "sac_id": args.sac_id,  # payment, stake and bond token (USDC); key name kept for existing readers
        "token_contract_id": args.sac_id,
        "asset_code": args.usdc_asset.split(":", 1)[0],
        "usdc_asset": args.usdc_asset,
        "opml_judge_id": judge_id,
        "mpp_channel_id": channel_id,
        "mpp_vault_id": vault_id,
        "model_slot": args.slot,
        "model_id": slot_spec["model_id"],
        "weights_root": slot_spec["weights_root"],
        "judge_challenge_window_ledgers": args.judge_window,
        "judge_round_timeout_ledgers": args.round_timeout,
        "challenger_bond_stroops": args.challenger_bond,
        "vault_max_lease_ttl_ledgers": args.max_lease_ttl,
        "vault_claim_grace_ledgers": args.claim_grace,
        "protocol_fee_bps": args.fee_bps,
        "cors_origins": args.cors_origins,
        "router_pk_hex": router_pk,
        "router_next_pk_hex": sec["router_next"]["pk_hex"],
        "buyer_address": sec["buyer"]["public"],
        "buyer_pk_hex": sec["buyer"]["pk_hex"],
        "tier_b_address": sec["tier_b"]["public"],
        "tier_b_pk_hex": sec["tier_b"]["pk_hex"],
    }
    dep_path = state_dir / "deployment.json"
    dep_path.write_text(json.dumps(deployment, indent=2) + "\n", encoding="utf-8")

    print(f"\n[done] Saved deployment manifest to {dep_path}", flush=True)
    print("\nNext steps:", flush=True)
    print(f"  1. Boot Colab L4 GPU : python3 scripts/colab_qwen3_gateway.py up --deployment-file {dep_path} --no-supervise", flush=True)
    print(f"  2. Run full live E2E : cd ml && uv run python ../scripts/e2e_live_testnet.py --state-dir {state_dir}", flush=True)
    print("  3. Stop GPU when done: python3 scripts/colab_qwen3_gateway.py stop", flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
