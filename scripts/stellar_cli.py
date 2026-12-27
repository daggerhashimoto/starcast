"""The `stellar` CLI and Testnet accounts, for `deploy_testnet_v2.py`."""

from __future__ import annotations

import base64
import os
import pathlib
import shutil
import subprocess
import time
import urllib.request
from typing import Dict, List, Optional

REPO_ROOT = pathlib.Path(__file__).resolve().parent.parent

TESTNET_PASSPHRASE = "Test SDF Network ; September 2015"
TESTNET_RPC_URL = "https://soroban-testnet.stellar.org"
TESTNET_USDC_CONTRACT = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA"
TESTNET_USDC_ASSET = "USDC:GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5"  # Circle
FRIENDBOT_URL = "https://friendbot.stellar.org"

# Stroops of XLM offered per operation. The network charges the going rate, so this matters only when
# it is busy.
MAX_FEE_PER_OP = 100_000
TRUSTLINE_MISSING = "Error(Contract, #13)"  # the token contract's error for an account without a trustline

_TRANSIENT_ERRORS = ("preflight queue full", "retry later", "try again", "503", "502", "429", "timeout")


def encode_strkey(version: int, payload: bytes) -> str:
    raw = bytes([version]) + payload
    crc = 0  # CRC16-XMODEM
    for byte in raw:
        crc ^= byte << 8
        for _ in range(8):
            crc = ((crc << 1) ^ 0x1021) & 0xFFFF if (crc & 0x8000) else (crc << 1) & 0xFFFF
    return base64.b32encode(raw + crc.to_bytes(2, "little")).decode("ascii")


def default_wasm_dir() -> pathlib.Path:
    """Where `stellar contract build` puts the contracts."""
    target = os.environ.get("CARGO_TARGET_DIR", "").strip()
    base = pathlib.Path(target).expanduser().resolve() if target else REPO_ROOT / "target"
    return base / "wasm32v1-none" / "release"


def run(
    args: List[str], *, retries: int = 5, stdin: Optional[str] = None, env: Optional[Dict[str, str]] = None
) -> str:
    """The output of one `stellar` command. Tries again when the RPC server is busy."""
    stellar_bin = shutil.which("stellar")
    if not stellar_bin:
        raise SystemExit("Error: `stellar` CLI not found in PATH.")
    last_err = ""
    for attempt in range(1, retries + 1):
        proc = subprocess.run([stellar_bin, *args], capture_output=True, text=True, input=stdin, env=env)
        if proc.returncode == 0:
            return proc.stdout.strip()
        last_err = f"STDOUT: {proc.stdout}\nSTDERR: {proc.stderr}"
        if attempt == retries or not any(needle in last_err.lower() for needle in _TRANSIENT_ERRORS):
            break
        wait_s = 2.5 * attempt
        print(f"[rpc-retry] stellar {args[0]}: attempt {attempt}/{retries} failed, next in {wait_s:.1f}s...", flush=True)
        time.sleep(wait_s)
    raise RuntimeError(f"stellar {' '.join(args[:3])} failed:\n{last_err}")


def fund_friendbot(address: str) -> None:
    # Friendbot refuses Python's default User-Agent.
    headers = {"User-Agent": "starcast-deploy/1.0", "Accept": "application/json"}
    request = urllib.request.Request(f"{FRIENDBOT_URL}?addr={address}", headers=headers)
    for attempt in range(1, 5):
        try:
            with urllib.request.urlopen(request, timeout=30):
                return
        except Exception as exc:
            if "400" in str(exc):  # funded already
                return
            if attempt == 4:
                raise RuntimeError(f"Friendbot funding failed for {address}: {exc}") from exc
            time.sleep(2.0 * attempt)


def has_trustline(address: str) -> bool:
    """Whether a Testnet account can hold USDC. Only simulates a call."""
    try:
        run([
            "contract", "invoke", "--id", TESTNET_USDC_CONTRACT, "--source-account", address, "--network", "testnet",
            "--send=no", "--", "balance", "--id", address,
        ])
    except RuntimeError as exc:
        if TRUSTLINE_MISSING in str(exc):
            return False
        raise
    return True


def ensure_usdc_trustline(label: str, address: str, signer: str) -> None:
    """Let a Testnet account hold USDC. Safe to run again.

    `signer` is a `stellar` identity name or a secret key. It reaches the CLI only through the
    `STELLAR_SIGN_WITH_KEY` environment variable, never argv.
    """
    if has_trustline(address):
        print(f"[usdc] {label} has a USDC trustline", flush=True)
        return
    print(f"[usdc] {label}: adding a USDC trustline", flush=True)
    net = ["--network", "testnet"]
    unsigned = run([
        "tx", "new", "change-trust", "--source-account", address, "--line", TESTNET_USDC_ASSET,
        "--inclusion-fee", str(MAX_FEE_PER_OP), "--build-only", *net,
    ])
    sign_env = {**os.environ, "STELLAR_SIGN_WITH_KEY": signer}
    signed = run(["tx", "sign", *net], retries=1, stdin=unsigned, env=sign_env)
    send_err: Optional[Exception] = None
    try:
        # Only the send is tried again, with the same signed envelope, so it can apply at most once.
        run(["tx", "send", *net], stdin=signed)
    except RuntimeError as exc:
        send_err = exc
    if not has_trustline(address):
        raise RuntimeError(f"{label} ({address}) still has no USDC trustline" + (f":\n{send_err}" if send_err else ""))
