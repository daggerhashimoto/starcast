#!/usr/bin/env python3
"""Deploy a fresh 3-contract Starcast stack on Stellar Testnet for live GPU E2E testing.

Deploys:
  1. `opml_judge.wasm` + registers Model Slot #3 (`Qwen/Qwen3-30B-A3B-Instruct-2507`, 48L d=2048 INT8)
  2. `mpp_stream_channel.wasm` wired to the new `opml_judge`
  3. `mpp_vault.wasm` wired to the new `opml_judge` and a fresh Router Ed25519 keypair

Generates and Friendbot-funds distinct Testnet buyer and Tier B provider accounts, then stores:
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
DEFAULT_SAC_ID = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC"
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
    5: {
        "model_id": "zai-org/GLM-4.7-Flash",
        "num_layers": 47,
        "d_model": 2048,
        "quant_scheme": 1,
        "weights_root": "",  # Compute via `colab_qwen3_gateway.py up --model-slot 5`, then pass `--weights-root <64-hex>`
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


def _stellar_run(args: List[str], *, retries: int = 5) -> str:
    stellar_bin = shutil.which("stellar")
    if not stellar_bin:
        raise SystemExit("Error: `stellar` CLI not found in PATH.")
    cmd = [stellar_bin, *args]
    last_err = ""
    for attempt in range(retries):
        proc = subprocess.run(cmd, capture_output=True, text=True)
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
    p.add_argument("--slot", type=int, default=3, choices=sorted(SLOT_SPECS.keys()), help="OPML model slot to register (default: 3; 4=Qwen3-14B, 5=GLM-4.7-Flash)")
    p.add_argument("--weights-root", default=None, help="64-hex BN254 Poseidon2 weights_root override (required for Slot #5 until pinned)")
    p.add_argument("--judge-window", type=int, default=240, help="opml_judge challenge_window_ledgers (default: 240)")
    p.add_argument("--round-timeout", type=int, default=60, help="opml_judge round_timeout_ledgers (default: 60)")
    p.add_argument("--challenger-bond", type=int, default=10_000_000, help="opml_judge challenger_bond stroops (default: 10000000 = 1 XLM)")
    p.add_argument("--min-stake", type=int, default=10_000_000, help="Model slot min_stake stroops (default: 10000000 = 1 XLM)")
    p.add_argument("--max-lease-ttl", type=int, default=360, help="mpp_vault max_lease_ttl_ledgers (default: 360)")
    p.add_argument("--claim-grace", type=int, default=60, help="mpp_vault claim_grace_ledgers (default: 60)")
    p.add_argument("--fee-bps", type=int, default=100, help="mpp_vault protocol_fee_bps (default: 100 = 1%%)")
    p.add_argument("--sac-id", default=DEFAULT_SAC_ID, help="Native XLM SAC contract ID")
    p.add_argument("--rpc-url", default=DEFAULT_RPC_URL, help="Soroban Testnet RPC URL")
    p.add_argument("--network-passphrase", default=DEFAULT_NETWORK_PASSPHRASE, help="Stellar network passphrase")
    p.add_argument("--cors-origins", default=DEFAULT_CORS_ORIGINS, help="Default CORS origins saved into deployment.json")
    return p


def main(argv: Optional[List[str]] = None) -> int:
    args = build_parser().parse_args(argv)
    os.umask(0o077)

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
        print(f"[friendbot] Ensuring {label} is funded on Testnet: {addr}", flush=True)
        _fund_friendbot(addr)

    router_pk = sec["router"]["pk_hex"]
    slot_spec = dict(SLOT_SPECS[args.slot])
    resolved_weights_root = (args.weights_root or slot_spec.get("weights_root") or "").strip().lower()
    if len(resolved_weights_root) != 64 or any(c not in "0123456789abcdef" for c in resolved_weights_root):
        raise SystemExit(
            f"Error: Model Slot #{args.slot} ({slot_spec['model_id']}) requires a 64-hex BN254 Poseidon2 --weights-root. "
            f"Run `python3 scripts/colab_qwen3_gateway.py up --model-slot {args.slot} --no-supervise` once to compute and print it."
        )
    slot_spec["weights_root"] = resolved_weights_root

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
        "sac_id": args.sac_id,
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
