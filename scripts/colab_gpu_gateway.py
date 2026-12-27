#!/usr/bin/env python3
"""Provision, boot, and supervise the Starcast Tier A vLLM gateway on Google Colab.

Automates the end-to-end Colab GPU workflow via `colab` CLI (`google-colab-cli`):
  1. Provisions (or reuses) a Colab GPU runtime (default: NVIDIA L4, session `starcast-gpu`).
  2. Uploads `ml/mpp_wire.py`, `ml/poseidon2_bn254.py`, `ml/bs_vllm_ext.py`, and
     `ml/tier_a_vllm_server.py`.
  3. Installs pinned gateway deps + `vllm` via `uv` (falling back to `pip`) and a
     pinned, SHA-256-verified `cloudflared` binary.
  4. Downloads the selected slot preset model (Slot #3 Qwen3-30B-A3B, Slot #4 Qwen3-14B,
     or Slot #5 GLM-4.7-Flash) and atomically caches its verified BN254 Poseidon2
     Merkle leaves.
  5. Boots `vLLM` (with `--enable-auto-tool-choice --tool-call-parser hermes` for
     Slot #3/#4 and slot-specific parsers for Slot #5, plus configurable
     `--max-model-len`), `uvicorn tier_a_vllm_server:app`, and a Cloudflare Named
     Tunnel (or ephemeral quick tunnel with `--quick-tunnel`), then verifies
     `supports_tools=True` and the GPU hook.
  6. Runs a 45-minute-cycle in-kernel supervisor loop across Colab's 60-minute proxy
     JWT rotation with bounded `vLLM`, `uvicorn`, and `cloudflared` recovery.

Secrets are never hardcoded or printed: Named Tunnel tokens are resolved at runtime from
`CLOUDFLARE_TUNNEL_TOKEN`, `CLOUDFLARE_API_TOKEN`, or the local Wrangler OAuth config,
staged only right before boot inside a mode-0700 directory as a mode-0600 file, and
cleaned up automatically on boot failures.
"""

from __future__ import annotations

import argparse
import json
import os
import pathlib
import re
import shutil
import subprocess
import sys
import tempfile
import time
import tomllib
import urllib.error
import urllib.parse
import urllib.request
from typing import Any, Dict, List, Optional, Tuple

REPO_ROOT = pathlib.Path(__file__).resolve().parent.parent
ML_DIR = REPO_ROOT / "ml"

DEFAULT_SESSION = "starcast-gpu"
DEFAULT_GPU = "L4"
DEFAULT_TUNNEL_NAME = "starcast-gateway"
DEFAULT_PUBLIC_URL = "https://starcast-gateway.0ai.run"
DEFAULT_MODEL_SLOT = 3
DEFAULT_MODEL_ID = "stelterlab/Qwen3-30B-A3B-Instruct-2507-AWQ"
DEFAULT_DISPLAY_MODEL_ID = "Qwen/Qwen3-30B-A3B-Instruct-2507"
DEFAULT_EXPECTED_ROOT = "1682f28031affc5223544a1627f00a52323d7a25a7294fa3fc8614f394560b87"
DEFAULT_MAX_MODEL_LEN = 24576  # Fits cleanly in 24 GiB L4 KV cache under vLLM 0.35+
DEFAULT_TOOL_CALL_PARSER = "hermes"
DEFAULT_REASONING_PARSER = ""
DEFAULT_GPU_MEMORY_UTILIZATION = "0.88"
DEFAULT_MAX_NUM_SEQS = 4
DEFAULT_KV_CACHE_DTYPE = ""
DEFAULT_VOUCHER_VERSION = "2"
DEFAULT_NETWORK_PASSPHRASE = "Test SDF Network ; September 2015"
DEFAULT_SOROBAN_RPC_URL = "https://soroban-testnet.stellar.org"

SLOT_PRESETS: Dict[int, Dict[str, Any]] = {
    3: {
        "model_slot": 3,
        "model_id": "stelterlab/Qwen3-30B-A3B-Instruct-2507-AWQ",
        "display_model_id": "Qwen/Qwen3-30B-A3B-Instruct-2507",
        "num_layers": 48,
        "d_model": 2048,
        "quant_scheme": 1,
        "cache_prefix": "qwen30b",
        "expected_root": "1682f28031affc5223544a1627f00a52323d7a25a7294fa3fc8614f394560b87",
        "gpu_engine_label": "vLLM Marlin MoE",
        "tool_call_parser": "hermes",
        "reasoning_parser": "",
        "max_model_len": DEFAULT_MAX_MODEL_LEN,
        "gpu_memory_utilization": DEFAULT_GPU_MEMORY_UTILIZATION,
        "max_num_seqs": DEFAULT_MAX_NUM_SEQS,
        "kv_cache_dtype": "",
        "weight_probe_kind": "gqa_qproj",
        "min_transformers_major": 0,
    },
    4: {
        "model_slot": 4,
        "model_id": "huihui-ai/Huihui-Qwen3-14B-abliterated-v2",
        "display_model_id": "huihui-ai/Huihui-Qwen3-14B-abliterated-v2",
        "num_layers": 40,
        "d_model": 5120,
        "quant_scheme": 1,
        "cache_prefix": "qwen14b",
        "expected_root": "2dd563e5cf6298205f59848903db243fed782f40f549ae329137ce926c619347",
        "gpu_engine_label": "vLLM FP8 Dense",
        "tool_call_parser": "hermes",
        "reasoning_parser": "",
        "max_model_len": DEFAULT_MAX_MODEL_LEN,
        "gpu_memory_utilization": DEFAULT_GPU_MEMORY_UTILIZATION,
        "max_num_seqs": DEFAULT_MAX_NUM_SEQS,
        "kv_cache_dtype": "",
        "weight_probe_kind": "gqa_qproj",
        "min_transformers_major": 0,
    },
    5: {
        "model_slot": 5,
        "model_id": "cyankiwi/GLM-4.7-Flash-AWQ-4bit",
        "display_model_id": "zai-org/GLM-4.7-Flash",
        "num_layers": 47,
        "d_model": 2048,
        "quant_scheme": 1,
        "cache_prefix": "glm47flash",
        "expected_root": "",
        "gpu_engine_label": "vLLM Marlin MLA-MoE",
        "tool_call_parser": "glm47",
        "reasoning_parser": "glm45",
        "max_model_len": 16384,  # 18.8 GiB W4A16 weights + FP8 MLA KV cache (~26.5 KiB/tok) on 22.5 GiB L4
        "gpu_memory_utilization": "0.92",
        "max_num_seqs": 2,
        "kv_cache_dtype": "fp8",
        "weight_probe_kind": "mla_shared_mlp",
        "min_transformers_major": 5,
    },
}


class _TrackExplicitAction(argparse.Action):
    """Store an argparse value while recording that the user explicitly passed the flag."""

    def __call__(
        self,
        parser: argparse.ArgumentParser,
        namespace: argparse.Namespace,
        values: Any,
        option_string: Optional[str] = None,
    ) -> None:
        setattr(namespace, self.dest, values)
        explicit = getattr(namespace, "_explicit_args", None)
        if explicit is None:
            explicit = set()
            setattr(namespace, "_explicit_args", explicit)
        explicit.add(self.dest)


def resolve_slot_settings(args: argparse.Namespace) -> Dict[str, Any]:
    """Resolve model slot geometry, cache naming, and vLLM defaults from CLI flags + built-in presets."""
    slot = int(getattr(args, "model_slot", DEFAULT_MODEL_SLOT))
    preset = SLOT_PRESETS.get(slot, SLOT_PRESETS[3])
    explicit = getattr(args, "_explicit_args", set())

    model_id = getattr(args, "model_id", None) or preset["model_id"]
    display_model_id = (
        getattr(args, "display_model_id", None)
        or (preset["display_model_id"] if model_id == preset["model_id"] else model_id)
    )
    num_layers = int(getattr(args, "num_layers", None) or preset["num_layers"])
    d_model = int(getattr(args, "d_model", None) or preset["d_model"])
    quant_scheme = int(getattr(args, "quant_scheme", None) or preset["quant_scheme"])
    expected_root = getattr(args, "expected_root", None)
    if expected_root is None:
        expected_root = preset["expected_root"] if slot in SLOT_PRESETS else ""
    cache_prefix = preset["cache_prefix"] if slot in SLOT_PRESETS else f"slot{slot}"
    gpu_engine_label = preset["gpu_engine_label"]

    max_model_len = (
        int(getattr(args, "max_model_len"))
        if ("max_model_len" in explicit or os.environ.get("MPP_MAX_MODEL_LEN"))
        else int(preset.get("max_model_len", DEFAULT_MAX_MODEL_LEN))
    )
    tool_call_parser = (
        str(getattr(args, "tool_call_parser"))
        if ("tool_call_parser" in explicit or os.environ.get("VLLM_TOOL_CALL_PARSER"))
        else str(preset.get("tool_call_parser", DEFAULT_TOOL_CALL_PARSER))
    )
    reasoning_parser = (
        str(getattr(args, "reasoning_parser") or "")
        if ("reasoning_parser" in explicit or os.environ.get("VLLM_REASONING_PARSER"))
        else str(preset.get("reasoning_parser", DEFAULT_REASONING_PARSER))
    )
    gpu_memory_utilization = (
        str(getattr(args, "gpu_memory_utilization"))
        if ("gpu_memory_utilization" in explicit or os.environ.get("VLLM_GPU_MEMORY_UTILIZATION"))
        else str(preset.get("gpu_memory_utilization", DEFAULT_GPU_MEMORY_UTILIZATION))
    )
    max_num_seqs = (
        int(getattr(args, "max_num_seqs"))
        if ("max_num_seqs" in explicit or os.environ.get("VLLM_MAX_NUM_SEQS"))
        else int(preset.get("max_num_seqs", DEFAULT_MAX_NUM_SEQS))
    )
    kv_cache_dtype = (
        str(getattr(args, "kv_cache_dtype") or "")
        if ("kv_cache_dtype" in explicit or os.environ.get("VLLM_KV_CACHE_DTYPE"))
        else str(preset.get("kv_cache_dtype", DEFAULT_KV_CACHE_DTYPE))
    )
    weight_probe_kind = (
        str(getattr(args, "weight_probe_kind"))
        if ("weight_probe_kind" in explicit or os.environ.get("STARCAST_WEIGHT_PROBE_KIND"))
        else str(preset.get("weight_probe_kind", "gqa_qproj"))
    )
    min_transformers_major = int(preset.get("min_transformers_major", 0))
    enforce_eager = bool(getattr(args, "enforce_eager", False))
    return {
        "model_slot": slot,
        "model_id": model_id,
        "display_model_id": display_model_id,
        "num_layers": num_layers,
        "d_model": d_model,
        "quant_scheme": quant_scheme,
        "expected_root": expected_root,
        "cache_prefix": cache_prefix,
        "gpu_engine_label": gpu_engine_label,
        "max_model_len": max_model_len,
        "tool_call_parser": tool_call_parser,
        "reasoning_parser": reasoning_parser,
        "gpu_memory_utilization": gpu_memory_utilization,
        "max_num_seqs": max_num_seqs,
        "kv_cache_dtype": kv_cache_dtype,
        "weight_probe_kind": weight_probe_kind,
        "min_transformers_major": min_transformers_major,
        "enforce_eager": enforce_eager,
    }

DEFAULT_CLOUDFLARED_VERSION = "2026.11.2"
DEFAULT_CLOUDFLARED_SHA256 = "56f13335143ec0e22772963290683a84a04114a35ec64cbc794a4d39ff9bb8cf"

DEFAULT_CHANNEL_CONTRACT_ID = "CCTYBEIBXR4M6F2MZGIF7YT772YL2YP4H4M2BIGTJKLSAVILDNNXO3NH"
DEFAULT_OPML_JUDGE_V2_ID = "CDBOXKICWC4Z5S2VK3SV7RGKQ24W6HWJ7MJGGYFXT7EVL57PL75EYHE2"
DEFAULT_PROVIDER_ADDRESS = "GDOLDCSQMBTUFDIKY5W6AXVOEWAM7NH5BYZV2LEOVY4V5Y4USK4M3SGV"
DEFAULT_PRICE_STROOPS = "1000"

REMOTE_TOKEN_DIR = "/tmp/starcast_cf"
REMOTE_TOKEN_STAGING = "/tmp/starcast_cf/tunnel.token.staging"
REMOTE_TOKEN_PATH = "/tmp/starcast_cf/tunnel.token"
REMOTE_VAULT_SECRETS_STAGING = "/tmp/starcast_cf/vault.secrets.staging"
REMOTE_VAULT_SECRETS_PATH = "/tmp/starcast_cf/vault.secrets.json"
REMOTE_PID_DIR = "/tmp/starcast_pids"
REMOTE_ACTS_DIR = "/tmp/starcast_vllm_acts"

UPLOAD_FILES = (
    "mpp_wire.py",
    "poseidon2_bn254.py",
    "bs_vllm_ext.py",
    "tier_a_vllm_server.py",
)

_SESSION_MISSING_NEEDLES = (
    "not found",
    "no active",
    "does not exist",
    "stopped",
    "terminated",
    "unknown session",
)


# ---------------------------------------------------------------------------
# Subprocess & Colab CLI Helpers
# ---------------------------------------------------------------------------


def _require_colab_cli() -> str:
    colab_bin = shutil.which("colab")
    if not colab_bin:
        raise SystemExit(
            "Error: `colab` CLI not found in PATH. Install with `uv tool install google-colab-cli`."
        )
    return colab_bin


def _run(cmd: List[str], *, capture: bool = False, check: bool = True) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        cmd,
        text=True,
        capture_output=capture,
        check=check,
    )


def _colab_session_state(colab_bin: str, session: str) -> str:
    """Return 'active', 'missing', or 'transient_error' for a Colab session."""
    try:
        proc = subprocess.run(
            [colab_bin, "status", "-s", session],
            text=True,
            capture_output=True,
            timeout=30,
            check=False,
        )
    except subprocess.TimeoutExpired:
        return "transient_error"
    if proc.returncode == 0:
        return "active"
    combined = f"{proc.stdout or ''}\n{proc.stderr or ''}".lower()
    if any(needle in combined for needle in _SESSION_MISSING_NEEDLES):
        return "missing"
    return "transient_error"


def _colab_session_exists(colab_bin: str, session: str, *, retries: int = 3) -> bool:
    """Check whether a Colab session is active, retrying transient network/auth blips."""
    for attempt in range(max(1, retries)):
        state = _colab_session_state(colab_bin, session)
        if state == "active":
            return True
        if state == "missing":
            return False
        if attempt + 1 < retries:
            time.sleep(2 * (attempt + 1))
    return False


def _colab_exec(
    colab_bin: str,
    session: str,
    code: str,
    *,
    timeout: int = 0,
    capture: bool = False,
) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        [colab_bin, "exec", "-s", session, "--timeout", str(timeout)],
        input=code,
        text=True,
        capture_output=capture,
        check=False,
    )


def _prepare_remote_token_dir(colab_bin: str, session: str) -> None:
    prep_code = (
        f"import os\n"
        f"os.makedirs({REMOTE_TOKEN_DIR!r}, mode=0o700, exist_ok=True)\n"
        f"os.chmod({REMOTE_TOKEN_DIR!r}, 0o700)\n"
    )
    proc = _colab_exec(colab_bin, session, prep_code, timeout=30)
    if proc.returncode != 0:
        raise RuntimeError(f"Failed to prepare mode-0700 token directory {REMOTE_TOKEN_DIR} on Colab.")


def _cleanup_remote_token_files(colab_bin: str, session: str) -> None:
    cleanup_code = (
        "import os\n"
        f"for p in ({REMOTE_TOKEN_STAGING!r}, {REMOTE_TOKEN_PATH!r}, {REMOTE_VAULT_SECRETS_STAGING!r}, {REMOTE_VAULT_SECRETS_PATH!r}):\n"
        "    if os.path.exists(p):\n"
        "        try:\n"
        "            os.remove(p)\n"
        "        except OSError:\n"
        "            pass\n"
    )
    _colab_exec(colab_bin, session, cleanup_code, timeout=30)


def _upload_vault_secrets(colab_bin: str, session: str, secrets_map: Dict[str, str]) -> None:
    """Upload sensitive gateway vault env vars into a mode-0700 remote dir via a 0600 tempfile."""
    clean = {k: v.strip() for k, v in secrets_map.items() if v and v.strip()}
    if not clean:
        return
    _prepare_remote_token_dir(colab_bin, session)
    fd, tmp_path = tempfile.mkstemp(prefix="starcast_vault_sec_", suffix=".json")
    try:
        os.chmod(tmp_path, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(clean, f)
        _run([colab_bin, "upload", "-s", session, tmp_path, REMOTE_VAULT_SECRETS_STAGING])
        chmod_proc = _colab_exec(
            colab_bin,
            session,
            f"import os; os.chmod({REMOTE_VAULT_SECRETS_STAGING!r}, 0o600)\n",
            timeout=30,
        )
        if chmod_proc.returncode != 0:
            raise RuntimeError("Failed to chmod staged vault secrets file to 0600.")
    except Exception:
        _cleanup_remote_token_files(colab_bin, session)
        raise
    finally:
        try:
            os.remove(tmp_path)
        except OSError:
            pass


def resolve_gateway_runtime_settings(args: argparse.Namespace) -> Tuple[Dict[str, str], Dict[str, str]]:
    """Resolve non-secret gateway config and sensitive vault secrets from deployment file, flags, and env."""
    dep_data: Dict[str, Any] = {}
    dep_dir: Optional[pathlib.Path] = None
    dep_path_raw = getattr(args, "deployment_file", None)
    if dep_path_raw:
        dep_path = pathlib.Path(dep_path_raw).expanduser().resolve()
        if not dep_path.is_file():
            raise SystemExit(f"Error: deployment file not found: {dep_path}")
        dep_data = json.loads(dep_path.read_text(encoding="utf-8"))
        dep_dir = dep_path.parent

    def _pick(flag_attr: str, env_key: str, dep_key: str, default: str = "") -> str:
        val = getattr(args, flag_attr, None)
        if val is not None and str(val).strip() != "":
            return str(val).strip()
        env_val = os.environ.get(env_key, "").strip()
        if env_val:
            return env_val
        dep_val = dep_data.get(dep_key)
        if dep_val is not None and str(dep_val).strip() != "":
            return str(dep_val).strip()
        return default

    public_cfg: Dict[str, str] = {
        "channel_contract_id": _pick("channel_contract_id", "MPP_CHANNEL_CONTRACT_ID", "mpp_channel_id", DEFAULT_CHANNEL_CONTRACT_ID),
        "opml_judge_id": _pick("opml_judge_id", "OPML_JUDGE_V2_ID", "opml_judge_id", DEFAULT_OPML_JUDGE_V2_ID),
        "provider_address": _pick("provider_address", "MPP_PROVIDER_ADDRESS", "admin_provider_address", DEFAULT_PROVIDER_ADDRESS),
        "price_stroops": _pick("price_stroops", "MPP_PRICE_PER_TOKEN_STROOPS", "price_per_token_stroops", DEFAULT_PRICE_STROOPS),
        "network_passphrase": _pick("network_passphrase", "MPP_NETWORK_PASSPHRASE", "network_passphrase", DEFAULT_NETWORK_PASSPHRASE),
        "soroban_rpc_url": _pick("soroban_rpc_url", "MPP_SOROBAN_RPC_URL", "rpc_url", DEFAULT_SOROBAN_RPC_URL),
        "vault_contract_id": _pick("vault_contract_id", "VAULT_CONTRACT_ID", "mpp_vault_id", ""),
        "vault_lease_signer_pk": _pick("vault_lease_signer_pk", "VAULT_LEASE_SIGNER_PK_HEX", "router_pk_hex", ""),
        "vault_prev_lease_signer_pk": _pick("vault_prev_lease_signer_pk", "VAULT_PREV_LEASE_SIGNER_PK_HEX", "", ""),
        "vault_judge_window": _pick("vault_judge_window", "VAULT_JUDGE_CHALLENGE_WINDOW_LEDGERS", "judge_challenge_window_ledgers", ""),
        "cors_origins": _pick("cors_origins", "MPP_CORS_ALLOW_ORIGINS", "cors_origins", ""),
    }

    secrets_map: Dict[str, str] = {}
    # 1. Provider release signing key (never passed on CLI argv)
    prov_sec = os.environ.get("VAULT_PROVIDER_SIGNER_SECRET_HEX", "").strip()
    prov_sec_file = getattr(args, "provider_secret_file", None)
    if not prov_sec and prov_sec_file:
        prov_sec = pathlib.Path(prov_sec_file).expanduser().read_text(encoding="utf-8").strip()
    if not prov_sec and dep_dir and (dep_dir / "provider_secret.txt").is_file():
        prov_sec = (dep_dir / "provider_secret.txt").read_text(encoding="utf-8").strip()
    stellar_id = getattr(args, "provider_stellar_identity", None) or dep_data.get("provider_stellar_identity")
    if not prov_sec and stellar_id and public_cfg["vault_contract_id"]:
        stellar_bin = shutil.which("stellar")
        if stellar_bin:
            proc = subprocess.run(
                [stellar_bin, "keys", "show", str(stellar_id)],
                capture_output=True,
                text=True,
                check=False,
            )
            if proc.returncode == 0 and proc.stdout.strip():
                prov_sec = proc.stdout.strip()
    if prov_sec:
        secrets_map["VAULT_PROVIDER_SIGNER_SECRET_HEX"] = prov_sec

    # 2. Coordinator release bearer token
    coord_tok = os.environ.get("VAULT_COORDINATOR_TOKEN", "").strip()
    if not coord_tok and dep_dir and (dep_dir / "secrets.json").is_file():
        try:
            coord_tok = str(json.loads((dep_dir / "secrets.json").read_text(encoding="utf-8")).get("coord_token") or "").strip()
        except Exception:
            coord_tok = ""
    if coord_tok:
        secrets_map["VAULT_COORDINATOR_TOKEN"] = coord_tok

    return public_cfg, secrets_map


def _upload_tunnel_token(colab_bin: str, session: str, token: str) -> None:
    """Upload tunnel token into a mode-0700 remote dir via a 0600 local tempfile."""
    _prepare_remote_token_dir(colab_bin, session)
    fd, tmp_path = tempfile.mkstemp(prefix="starcast_cf_tok_", suffix=".tmp")
    try:
        os.chmod(tmp_path, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            f.write(token.strip())
        _run([colab_bin, "upload", "-s", session, tmp_path, REMOTE_TOKEN_STAGING])
        chmod_proc = _colab_exec(
            colab_bin,
            session,
            f"import os; os.chmod({REMOTE_TOKEN_STAGING!r}, 0o600)\n",
            timeout=30,
        )
        if chmod_proc.returncode != 0:
            raise RuntimeError("Failed to chmod staged Cloudflare tunnel token to 0600.")
    except Exception:
        _cleanup_remote_token_files(colab_bin, session)
        raise
    finally:
        try:
            os.remove(tmp_path)
        except OSError:
            pass


# ---------------------------------------------------------------------------
# Cloudflare Named Tunnel Token Resolution (No Hardcoded Secrets)
# ---------------------------------------------------------------------------


def _wrangler_config_paths() -> List[pathlib.Path]:
    home = pathlib.Path.home()
    candidates = [
        home / "Library" / "Preferences" / ".wrangler" / "config" / "default.toml",
        home / ".config" / ".wrangler" / "config" / "default.toml",
        home / ".wrangler" / "config" / "default.toml",
    ]
    xdg = os.environ.get("XDG_CONFIG_HOME")
    if xdg:
        candidates.insert(0, pathlib.Path(xdg) / ".wrangler" / "config" / "default.toml")
    return candidates


def _read_wrangler_oauth_token() -> Optional[str]:
    for path in _wrangler_config_paths():
        if path.is_file():
            try:
                data = tomllib.loads(path.read_text(encoding="utf-8"))
                tok = str(data.get("oauth_token") or "").strip()
                if tok:
                    return tok
            except Exception:
                continue
    return None


def _refresh_wrangler_oauth_if_possible() -> None:
    env = os.environ.copy()
    opts = env.get("NODE_OPTIONS", "").strip()
    if "--dns-result-order=ipv4first" not in opts:
        env["NODE_OPTIONS"] = f"{opts} --dns-result-order=ipv4first".strip()
    env["WRANGLER_HIDE_BANNER"] = "true"

    wrangler = shutil.which("wrangler")
    if wrangler:
        cmd = [wrangler, "whoami"]
    else:
        bunx = shutil.which("bunx") or str(pathlib.Path.home() / ".bun" / "bin" / "bunx")
        if os.path.isfile(bunx) and os.access(bunx, os.X_OK):
            cmd = [bunx, "wrangler", "whoami"]
        else:
            return
    subprocess.run(cmd, env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=30, check=False)


def _cf_api_get(path: str, bearer_token: str) -> Dict[str, Any]:
    req = urllib.request.Request(
        f"https://api.cloudflare.com/client/v4{path}",
        headers={"Authorization": f"Bearer {bearer_token}"},
    )
    with urllib.request.urlopen(req, timeout=30) as r:
        return json.loads(r.read().decode("utf-8"))


def _resolve_cloudflare_tunnel_token(
    *,
    tunnel_token: Optional[str],
    tunnel_name: Optional[str],
    tunnel_id: Optional[str],
    account_id: Optional[str],
) -> Tuple[str, str]:
    """Return `(token, label)` for a Cloudflare Named Tunnel without printing secrets."""
    if tunnel_token:
        print(
            "[cf] Warning: passing --tunnel-token on argv can expose the secret in process lists. "
            "Prefer setting CLOUDFLARE_TUNNEL_TOKEN in the environment.",
            file=sys.stderr,
            flush=True,
        )
    direct = (tunnel_token or os.environ.get("CLOUDFLARE_TUNNEL_TOKEN") or "").strip()
    if direct:
        return direct, tunnel_name or tunnel_id or "direct-token"

    api_token = (os.environ.get("CLOUDFLARE_API_TOKEN") or "").strip()
    using_wrangler_oauth = False
    if not api_token:
        api_token = _read_wrangler_oauth_token() or ""
        using_wrangler_oauth = bool(api_token)
    if not api_token:
        raise RuntimeError(
            "No Cloudflare credentials found. Set CLOUDFLARE_TUNNEL_TOKEN or CLOUDFLARE_API_TOKEN, "
            "authenticate Wrangler (`wrangler login`), or pass `--quick-tunnel`."
        )

    def _fetch_with_token(bearer: str) -> Tuple[str, str]:
        acct = (account_id or os.environ.get("CLOUDFLARE_ACCOUNT_ID") or "").strip()
        if not acct:
            accts = _cf_api_get("/accounts?per_page=20", bearer)
            rows = accts.get("result") or []
            if not rows:
                raise RuntimeError("No Cloudflare accounts accessible with current credentials.")
            if len(rows) > 1:
                choices = ", ".join(
                    f"{row.get('name', 'unnamed')} ({row.get('id', '?')})" for row in rows[:10]
                )
                raise RuntimeError(
                    f"Multiple Cloudflare accounts found ({choices}). "
                    "Pass `--account-id <id>` or set `CLOUDFLARE_ACCOUNT_ID` explicitly."
                )
            acct = str(rows[0]["id"])

        tid = (tunnel_id or os.environ.get("CLOUDFLARE_TUNNEL_ID") or "").strip()
        tname = (tunnel_name or os.environ.get("CLOUDFLARE_TUNNEL_NAME") or DEFAULT_TUNNEL_NAME).strip()
        if not tid:
            q = urllib.parse.urlencode({"name": tname, "is_deleted": "false"})
            tunnels = _cf_api_get(f"/accounts/{acct}/cfd_tunnel?{q}", bearer).get("result") or []
            if not tunnels:
                raise RuntimeError(
                    f"Cloudflare Tunnel `{tname}` not found in account {acct}. "
                    f"Create it via `wrangler tunnel create {tname}` or pass `--quick-tunnel`."
                )
            tid = str(tunnels[0]["id"])

        tok_resp = _cf_api_get(f"/accounts/{acct}/cfd_tunnel/{tid}/token", bearer)
        tok = str(tok_resp.get("result") or "").strip()
        if not tok_resp.get("success") or not tok:
            raise RuntimeError(f"Failed to fetch token for Cloudflare Tunnel {tid}.")
        return tok, f"{tname} ({tid})"

    try:
        return _fetch_with_token(api_token)
    except urllib.error.HTTPError as exc:
        if using_wrangler_oauth and exc.code in (401, 403):
            print("[cf] Wrangler OAuth token expired; refreshing via `wrangler whoami`...", flush=True)
            _refresh_wrangler_oauth_if_possible()
            refreshed = _read_wrangler_oauth_token()
            if refreshed:
                return _fetch_with_token(refreshed)
        raise


# ---------------------------------------------------------------------------
# Remote Colab Execution Scripts
# ---------------------------------------------------------------------------


def _build_setup_and_cache_script(
    model_id: str,
    expected_root: str,
    *,
    num_layers: int = 48,
    d_model: int = 2048,
    quant_scheme: int = 1,
    cache_prefix: str = "qwen30b",
    weight_probe_kind: str = "gqa_qproj",
    min_transformers_major: int = 0,
    cloudflared_version: str = DEFAULT_CLOUDFLARED_VERSION,
    cloudflared_sha256: str = DEFAULT_CLOUDFLARED_SHA256,
) -> str:
    weight_tree_depth = max(1, (num_layers * d_model - 1).bit_length())
    return f"""
import hashlib, importlib.metadata, importlib.util, json, os, pathlib, re, shutil, struct, subprocess, sys, time
from concurrent.futures import ProcessPoolExecutor

subprocess.run(["nvidia-smi", "--query-gpu=name,memory.total,driver_version", "--format=csv,noheader"], check=False)

pkg_specs = [
    ("vllm", "vllm>=0.8.0"),
    ("fastapi", "fastapi>=0.115.0"),
    ("uvicorn", "uvicorn>=0.32.0"),
    ("gmpy2", "gmpy2>=2.2.0"),
    ("cryptography", "cryptography>=44.0.0"),
    ("httpx", "httpx>=0.28.0"),
    ("safetensors", "safetensors>=0.4.5"),
    ("huggingface_hub", "huggingface_hub>=0.28.0"),
]
missing = [spec for mod, spec in pkg_specs if importlib.util.find_spec(mod) is None]
MIN_TRANSFORMERS_MAJOR = {int(min_transformers_major)}
if MIN_TRANSFORMERS_MAJOR > 0:
    try:
        tf_ver = importlib.metadata.version("transformers")
        m_ver = re.match(r"^(\\d+)", tf_ver)
        tf_major = int(m_ver.group(1)) if m_ver else 0
    except importlib.metadata.PackageNotFoundError:
        tf_major = 0
    if tf_major < MIN_TRANSFORMERS_MAJOR:
        missing.append(f"transformers>={{MIN_TRANSFORMERS_MAJOR}}.0.0")
t_inst = time.monotonic()
if missing:
    if shutil.which("uv"):
        print("[install] Installing via uv pip install --system:", missing, flush=True)
        subprocess.check_call(["uv", "pip", "install", "--system", "-q", *missing])
    else:
        print("[install] Installing via pip:", missing, flush=True)
        subprocess.check_call(["pip", "install", "-q", *missing])
else:
    print("[install] Python packages already installed.", flush=True)

CF_VERSION = {cloudflared_version!r}
CF_SHA256 = {cloudflared_sha256!r}.lower()
CF_BIN = "/usr/local/bin/cloudflared"

def _file_sha256(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()

need_cf = True
if os.path.exists(CF_BIN):
    if CF_SHA256 and _file_sha256(CF_BIN) == CF_SHA256:
        need_cf = False
    elif not CF_SHA256:
        need_cf = False

if need_cf:
    url = f"https://github.com/cloudflare/cloudflared/releases/download/{{CF_VERSION}}/cloudflared-linux-amd64"
    tmp_cf = CF_BIN + ".tmp"
    print(f"[install] Downloading pinned cloudflared {{CF_VERSION}}...", flush=True)
    subprocess.check_call(["curl", "-fsSL", url, "-o", tmp_cf])
    actual_sha = _file_sha256(tmp_cf)
    if CF_SHA256 and actual_sha != CF_SHA256:
        os.remove(tmp_cf)
        raise RuntimeError(f"cloudflared SHA-256 mismatch: expected {{CF_SHA256}}, got {{actual_sha}}")
    os.chmod(tmp_cf, 0o755)
    os.replace(tmp_cf, CF_BIN)
    print(f"[install] cloudflared {{CF_VERSION}} verified (sha256={{actual_sha[:16]}}...).", flush=True)

import vllm, numpy as np, torch
from huggingface_hub import snapshot_download
from safetensors import safe_open
print(f"[install] READY in {{time.monotonic()-t_inst:.1f}}s | vllm={{vllm.__version__}}", flush=True)

MODEL_ID = {model_id!r}
EXPECTED_ROOT = {expected_root!r}
CACHE_PREFIX = {cache_prefix!r}
WEIGHT_PROBE_KIND = {weight_probe_kind!r}
CACHE_DIR = pathlib.Path("/content/bitsoroban_cache")
CACHE_DIR.mkdir(parents=True, exist_ok=True)

t_dl = time.monotonic()
print(f"[weights] Ensuring {{MODEL_ID}} is cached...", flush=True)
SNAP = snapshot_download(MODEL_ID)
print(f"[weights] Snapshot ready in {{time.monotonic()-t_dl:.1f}}s at {{SNAP}}", flush=True)

sys.path.insert(0, "/content")
import poseidon2_bn254 as p2

NUM_LAYERS = {int(num_layers)}
D_MODEL = {int(d_model)}
QUANT_INT8 = {int(quant_scheme)}
SCALE_SHIFT_Q31 = 31
WEIGHT_TREE_DEPTH = {int(weight_tree_depth)}
EXPECTED_LEAVES = NUM_LAYERS * D_MODEL

def _hash_layer_worker(args):
    layer_idx, w_i8_layer, scales_layer, d_model = args
    pack = struct.pack
    leaf_fn = p2.p2_leaf
    return layer_idx, [
        leaf_fn(pack("<HHHBi", layer_idx, r, d_model, QUANT_INT8, int(scales_layer[r])) + w_i8_layer[r].tobytes())
        for r in range(d_model)
    ]

def _hash_pairs_worker(pairs):
    node_fn = p2.p2_node
    return [node_fn(a, b) for a, b in pairs]

def build_parallel_merkle_root_and_levels(leaves, depth, pool):
    empties = [b"\\x00" * 32]
    for _ in range(depth):
        empties.append(p2.p2_node(empties[-1], empties[-1]))
    levels = [list(leaves)]
    cur = list(leaves)
    for lvl in range(depth):
        if len(cur) % 2 == 1:
            cur.append(empties[lvl])
        pairs = [(cur[i], cur[i + 1]) for i in range(0, len(cur), 2)]
        if len(pairs) >= 1024:
            chunk = max(256, len(pairs) // 12)
            chunks = [pairs[i : i + chunk] for i in range(0, len(pairs), chunk)]
            nxt = []
            for res in pool.map(_hash_pairs_worker, chunks):
                nxt.extend(res)
        else:
            nxt = [p2.p2_node(a, b) for a, b in pairs]
        levels.append(nxt)
        cur = nxt
    return levels, empties

w_path = CACHE_DIR / f"{{CACHE_PREFIX}}_qproj_i8.npy"
s_path = CACHE_DIR / f"{{CACHE_PREFIX}}_qproj_scales.npy"
l_path = CACHE_DIR / f"{{CACHE_PREFIX}}_p2_leaves.bin"

cache_valid = False
if w_path.exists() and s_path.exists() and l_path.exists():
    try:
        raw_leaves = l_path.read_bytes()
        if len(raw_leaves) == EXPECTED_LEAVES * 32:
            cached_leaves = [raw_leaves[i * 32 : (i + 1) * 32] for i in range(EXPECTED_LEAVES)]
            with ProcessPoolExecutor(max_workers=min(12, os.cpu_count() or 4)) as pool:
                levels, _ = build_parallel_merkle_root_and_levels(cached_leaves, WEIGHT_TREE_DEPTH, pool)
            cached_root = levels[WEIGHT_TREE_DEPTH][0].hex()
            if (not EXPECTED_ROOT) or cached_root == EXPECTED_ROOT:
                cache_valid = True
                print(f"[weights] Verified Poseidon2 cache in /content/bitsoroban_cache (root={{cached_root}}).", flush=True)
            else:
                print("[weights] Cached Poseidon2 root mismatch; rebuilding atomically...", flush=True)
        else:
            print("[weights] Partial/corrupt cached leaves detected; rebuilding atomically...", flush=True)
    except Exception as exc:
        print(f"[weights] Cache validation error ({{exc}}); rebuilding atomically...", flush=True)

if not cache_valid:
    t0 = time.monotonic()
    with open(os.path.join(SNAP, "model.safetensors.index.json"), encoding="utf-8") as f:
        idx = json.load(f)
    weight_map = idx["weight_map"]
    shifts = torch.arange(0, 32, 4, dtype=torch.int32)
    w_i8_all = np.empty((NUM_LAYERS, D_MODEL, D_MODEL), dtype=np.int8)
    scales_all = np.empty((NUM_LAYERS, D_MODEL), dtype=np.int32)

    shard_handles = {{}}
    def _get_tensor(key):
        shard_name = weight_map[key]
        handle = shard_handles.get(shard_name)
        if handle is None:
            handle = safe_open(os.path.join(SNAP, shard_name), framework="pt", device="cpu")
            shard_handles[shard_name] = handle
        return handle.get_tensor(key)

    def _load_linear_fp(prefix_key, max_rows):
        packed_k = f"{{prefix_key}}.weight_packed"
        if packed_k in weight_map:
            wsh = _get_tensor(f"{{prefix_key}}.weight_shape")
            out_f, in_f = int(wsh[0]), int(wsh[1])
            assert in_f == D_MODEL, f"Unexpected packed in_features for {{prefix_key}}: {{in_f}} != {{D_MODEL}}"
            rows = min(out_f, max_rows)
            wp = _get_tensor(packed_k)[:rows, :]
            ws = _get_tensor(f"{{prefix_key}}.weight_scale")[:rows, :].float()
            unpacked = ((wp.unsqueeze(-1) >> shifts) & 0xF).reshape(rows, in_f).to(torch.float32) - 8.0
            group_size = in_f // ws.shape[1]
            return unpacked * ws.repeat_interleave(group_size, dim=1)
        w_t = _get_tensor(f"{{prefix_key}}.weight")
        rows = min(int(w_t.shape[0]), max_rows)
        return w_t[:rows, :D_MODEL].float()

    try:
        for l in range(NUM_LAYERS):
            if WEIGHT_PROBE_KIND == "mla_shared_mlp":
                se_prefix = f"model.layers.{{l}}.mlp.shared_experts"
                if (
                    f"{{se_prefix}}.gate_proj.weight" in weight_map
                    or f"{{se_prefix}}.gate_proj.weight_packed" in weight_map
                ):
                    base = se_prefix
                else:
                    base = f"model.layers.{{l}}.mlp"
                w_gate = _load_linear_fp(f"{{base}}.gate_proj", D_MODEL)
                if w_gate.shape[0] >= D_MODEL:
                    w_fp = w_gate[:D_MODEL, :D_MODEL]
                else:
                    need = D_MODEL - int(w_gate.shape[0])
                    w_up = _load_linear_fp(f"{{base}}.up_proj", need)
                    w_fp = torch.cat([w_gate, w_up[:need, :D_MODEL]], dim=0)
                assert w_fp.shape == (D_MODEL, D_MODEL), f"Unexpected MLA MLP probe shape at layer {{l}}: {{w_fp.shape}}"
            else:
                w_fp = _load_linear_fp(f"model.layers.{{l}}.self_attn.q_proj", D_MODEL)
                assert w_fp.shape == (D_MODEL, D_MODEL), f"Unexpected q_proj shape at layer {{l}}: {{w_fp.shape}}"

            w_max = w_fp.abs().amax(dim=1)
            safe_max = torch.where(w_max > 0, w_max, torch.ones_like(w_max))
            w_q = torch.clamp(torch.round(w_fp / safe_max[:, None] * 127.0), -127, 127).to(torch.int8)
            w_q = torch.where(w_max[:, None] > 0, w_q, torch.zeros_like(w_q))
            scales_f = (w_max.double() / (127.0 * 127.0)) * float(1 << SCALE_SHIFT_Q31)
            scales_i = torch.round(scales_f).to(torch.int32)
            w_i8_all[l] = w_q.numpy()
            scales_all[l] = scales_i.numpy()
    finally:
        shard_handles.clear()

    t1 = time.monotonic()
    with ProcessPoolExecutor(max_workers=min(12, os.cpu_count() or 4)) as pool:
        tasks = [(l, w_i8_all[l], scales_all[l], D_MODEL) for l in range(NUM_LAYERS)]
        layer_leaves = {{}}
        for l, lv in pool.map(_hash_layer_worker, tasks):
            layer_leaves[l] = lv
        all_leaves = []
        for l in range(NUM_LAYERS):
            all_leaves.extend(layer_leaves[l])
        levels, _ = build_parallel_merkle_root_and_levels(all_leaves, WEIGHT_TREE_DEPTH, pool)

    root_hex = levels[WEIGHT_TREE_DEPTH][0].hex()
    if EXPECTED_ROOT:
        assert root_hex == EXPECTED_ROOT, f"Root mismatch: {{root_hex}} != {{EXPECTED_ROOT}}"

    # Atomic writes via temporary files + os.replace so partial writes never poison reuse checks.
    w_tmp = CACHE_DIR / f"{{CACHE_PREFIX}}_qproj_i8.tmp.npy"
    s_tmp = CACHE_DIR / f"{{CACHE_PREFIX}}_qproj_scales.tmp.npy"
    l_tmp = CACHE_DIR / f"{{CACHE_PREFIX}}_p2_leaves.tmp.bin"
    with open(w_tmp, "wb") as wf:
        np.save(wf, w_i8_all)
    with open(s_tmp, "wb") as sf:
        np.save(sf, scales_all)
    l_tmp.write_bytes(b"".join(all_leaves))
    os.replace(w_tmp, w_path)
    os.replace(s_tmp, s_path)
    os.replace(l_tmp, l_path)
    print(f"[weights] READY! Extracted in {{t1-t0:.2f}}s, Merkle in {{time.monotonic()-t1:.2f}}s, probe={{WEIGHT_PROBE_KIND}}, root={{root_hex}}", flush=True)
"""


def _build_boot_script(
    *,
    model_id: str,
    max_model_len: int,
    tool_call_parser: str,
    use_named_tunnel: bool,
    channel_contract_id: str,
    opml_judge_v2_id: str,
    provider_address: str,
    price_stroops: str,
    model_slot: int = DEFAULT_MODEL_SLOT,
    display_model_id: str = DEFAULT_DISPLAY_MODEL_ID,
    num_layers: int = 48,
    d_model: int = 2048,
    quant_scheme: int = 1,
    cache_prefix: str = "qwen30b",
    expected_root: str = DEFAULT_EXPECTED_ROOT,
    gpu_engine_label: str = "vLLM Marlin MoE",
    reasoning_parser: str = DEFAULT_REASONING_PARSER,
    gpu_memory_utilization: str = DEFAULT_GPU_MEMORY_UTILIZATION,
    max_num_seqs: int = DEFAULT_MAX_NUM_SEQS,
    kv_cache_dtype: str = DEFAULT_KV_CACHE_DTYPE,
    enforce_eager: bool = False,
    weight_probe_kind: str = "gqa_qproj",
    voucher_version: str = DEFAULT_VOUCHER_VERSION,
    network_passphrase: str = DEFAULT_NETWORK_PASSPHRASE,
    soroban_rpc_url: str = DEFAULT_SOROBAN_RPC_URL,
    vault_contract_id: str = "",
    vault_lease_signer_pk: str = "",
    vault_prev_lease_signer_pk: str = "",
    vault_judge_window: str = "",
    cors_origins: str = "",
    has_vault_secrets: bool = False,
) -> str:
    return f"""
import json, os, re, shutil, signal, subprocess, time, urllib.request

PID_DIR = {REMOTE_PID_DIR!r}
TOKEN_DIR = {REMOTE_TOKEN_DIR!r}
STAGING = {REMOTE_TOKEN_STAGING!r}
TOKEN_PATH = {REMOTE_TOKEN_PATH!r}
VAULT_SEC_STAGING = {REMOTE_VAULT_SECRETS_STAGING!r}
VAULT_SEC_PATH = {REMOTE_VAULT_SECRETS_PATH!r}
ACTS_DIR = {REMOTE_ACTS_DIR!r}
USE_NAMED_TUNNEL = {use_named_tunnel!r}
HAS_VAULT_SECRETS = {bool(has_vault_secrets)!r}
EXPECT_VAULT = {bool(vault_contract_id and vault_lease_signer_pk)!r}

os.makedirs(PID_DIR, mode=0o700, exist_ok=True)
os.chmod(PID_DIR, 0o700)
os.makedirs(ACTS_DIR, mode=0o700, exist_ok=True)
os.chmod(ACTS_DIR, 0o700)

def _stop_pidfile(name, grace_sec=5.0):
    pfile = os.path.join(PID_DIR, f"{{name}}.pid")
    if not os.path.exists(pfile):
        return
    try:
        pid = int(open(pfile, encoding="utf-8").read().strip())
    except Exception:
        pid = 0
    try:
        os.remove(pfile)
    except OSError:
        pass
    if pid <= 1 or pid == os.getpid():
        return
    try:
        os.killpg(pid, signal.SIGTERM)
    except ProcessLookupError:
        return
    except PermissionError:
        try:
            os.kill(pid, signal.SIGTERM)
        except OSError:
            return
    deadline = time.monotonic() + grace_sec
    while time.monotonic() < deadline:
        try:
            os.kill(pid, 0)
        except ProcessLookupError:
            return
        time.sleep(0.25)
    try:
        os.killpg(pid, signal.SIGKILL)
    except OSError:
        try:
            os.kill(pid, signal.SIGKILL)
        except OSError:
            pass

for svc in ("uvicorn", "cloudflared", "vllm"):
    _stop_pidfile(svc, grace_sec=5.0)
time.sleep(1)

if USE_NAMED_TUNNEL:
    os.makedirs(TOKEN_DIR, mode=0o700, exist_ok=True)
    os.chmod(TOKEN_DIR, 0o700)
    assert os.path.exists(STAGING), f"Missing staged tunnel token at {{STAGING}}"
    os.replace(STAGING, TOKEN_PATH)
    os.chmod(TOKEN_PATH, 0o600)
else:
    for p in (STAGING, TOKEN_PATH):
        if os.path.exists(p):
            os.remove(p)

if HAS_VAULT_SECRETS:
    os.makedirs(TOKEN_DIR, mode=0o700, exist_ok=True)
    os.chmod(TOKEN_DIR, 0o700)
    assert os.path.exists(VAULT_SEC_STAGING), f"Missing staged vault secrets at {{VAULT_SEC_STAGING}}"
    os.replace(VAULT_SEC_STAGING, VAULT_SEC_PATH)
    os.chmod(VAULT_SEC_PATH, 0o600)
elif os.path.exists(VAULT_SEC_STAGING):
    os.remove(VAULT_SEC_STAGING)

env = os.environ.copy()
env["PYTHONPATH"] = "/content"
env["PYTHONUNBUFFERED"] = "1"
env["VLLM_SERVER_DEV_MODE"] = "1"
env["STARCAST_ACTS_DIR"] = ACTS_DIR
env["MPP_CHANNEL_CONTRACT_ID"] = {channel_contract_id!r}
env["OPML_JUDGE_V2_ID"] = {opml_judge_v2_id!r}
env["OPML_JUDGE_ID"] = {opml_judge_v2_id!r}
env["MPP_PROVIDER_ADDRESS"] = {provider_address!r}
env["MPP_PRICE_PER_TOKEN_STROOPS"] = {price_stroops!r}
env["MPP_MAX_MODEL_LEN"] = str({int(max_model_len)})
env["MPP_MODEL_SLOT"] = str({int(model_slot)})
env["MPP_MODEL_ID"] = {display_model_id!r}
env["MPP_VLLM_MODEL_ID"] = {model_id!r}
env["MPP_NUM_LAYERS"] = str({int(num_layers)})
env["MPP_D_MODEL"] = str({int(d_model)})
env["MPP_QUANT_SCHEME"] = str({int(quant_scheme)})
env["MPP_WEIGHTS_ROOT"] = {expected_root!r}
env["STARCAST_CACHE_PREFIX"] = {cache_prefix!r}
env["STARCAST_GPU_ENGINE_LABEL"] = {gpu_engine_label!r}
env["STARCAST_WEIGHT_PROBE_KIND"] = {weight_probe_kind!r}
env["MPP_VOUCHER_VERSION"] = {str(voucher_version)!r}
env["MPP_NETWORK_PASSPHRASE"] = {network_passphrase!r}
env["MPP_SOROBAN_RPC_URL"] = {soroban_rpc_url!r}
if {vault_contract_id!r}:
    env["VAULT_CONTRACT_ID"] = {vault_contract_id!r}
if {vault_lease_signer_pk!r}:
    env["VAULT_LEASE_SIGNER_PK_HEX"] = {vault_lease_signer_pk!r}
if {vault_prev_lease_signer_pk!r}:
    env["VAULT_PREV_LEASE_SIGNER_PK_HEX"] = {vault_prev_lease_signer_pk!r}
if {vault_judge_window!r}:
    env["VAULT_JUDGE_CHALLENGE_WINDOW_LEDGERS"] = {vault_judge_window!r}
if {cors_origins!r}:
    env["MPP_CORS_ALLOW_ORIGINS"] = {cors_origins!r}

gw_env = env.copy()
if os.path.exists(VAULT_SEC_PATH):
    gw_env.update(json.loads(open(VAULT_SEC_PATH, encoding="utf-8").read()))

vllm_cmd = [
    "python3", "-m", "vllm.entrypoints.openai.api_server",
    "--model", {model_id!r},
    "--host", "127.0.0.1",
    "--port", "8000",
    "--gpu-memory-utilization", {str(gpu_memory_utilization)!r},
    "--max-model-len", str({int(max_model_len)}),
    "--max-num-seqs", str({int(max_num_seqs)}),
    "--enable-prefix-caching",
    "--enable-auto-tool-choice",
    "--tool-call-parser", {tool_call_parser!r},
    "--worker-extension-cls", "bs_vllm_ext.BitSorobanHookExtension",
]
if {reasoning_parser!r}:
    vllm_cmd.extend(["--reasoning-parser", {reasoning_parser!r}])
if {kv_cache_dtype!r}:
    vllm_cmd.extend(["--kv-cache-dtype", {kv_cache_dtype!r}])
if {bool(enforce_eager)!r}:
    vllm_cmd.append("--enforce-eager")
with open("/tmp/vllm.log", "wb") as lf:
    vllm_proc = subprocess.Popen(vllm_cmd, cwd="/content", env=env, stdout=lf, stderr=subprocess.STDOUT, start_new_session=True)
open(os.path.join(PID_DIR, "vllm.pid"), "w", encoding="utf-8").write(str(vllm_proc.pid))

ready = False
for i in range(210):
    time.sleep(2)
    rc = vllm_proc.poll()
    if rc is not None:
        log_tail = open("/tmp/vllm.log", errors="ignore").read()[-6000:] if os.path.exists("/tmp/vllm.log") else ""
        raise RuntimeError(f"vLLM exited early with code {{rc}}:\\n{{log_tail}}")
    try:
        with urllib.request.urlopen("http://127.0.0.1:8000/v1/models", timeout=2) as r:
            if r.status == 200:
                ready = True
                print(f"[boot] vLLM READY in {{(i+1)*2}}s!", flush=True)
                break
    except Exception:
        if (i + 1) % 10 == 0:
            tail = ""
            if os.path.exists("/tmp/vllm.log"):
                lines = open("/tmp/vllm.log", errors="ignore").read().splitlines()
                tail = lines[-1] if lines else ""
            print(f"[boot] waiting for vLLM ({{(i+1)*2}}s)... {{tail[:120]}}", flush=True)

assert ready, "vLLM failed to start:\\n" + open("/tmp/vllm.log", errors="ignore").read()[-6000:]

with open("/tmp/uvicorn.log", "wb") as uf:
    uv_proc = subprocess.Popen(
        ["python3", "-m", "uvicorn", "tier_a_vllm_server:app", "--host", "127.0.0.1", "--port", "8787"],
        cwd="/content",
        env=gw_env,
        stdout=uf,
        stderr=subprocess.STDOUT,
        start_new_session=True,
    )
open(os.path.join(PID_DIR, "uvicorn.pid"), "w", encoding="utf-8").write(str(uv_proc.pid))

if USE_NAMED_TUNNEL:
    cf_env = env.copy()
    cf_env["TUNNEL_TOKEN"] = open(TOKEN_PATH, encoding="utf-8").read().strip()
    with open("/tmp/cf_named.log", "wb") as cf:
        cf_proc = subprocess.Popen(
            ["/usr/local/bin/cloudflared", "tunnel", "--no-autoupdate", "run"],
            env=cf_env,
            stdout=cf,
            stderr=subprocess.STDOUT,
            start_new_session=True,
        )
else:
    with open("/tmp/cf.log", "wb") as cf:
        cf_proc = subprocess.Popen(
            ["/usr/local/bin/cloudflared", "tunnel", "--url", "http://127.0.0.1:8787", "--no-autoupdate"],
            stdout=cf,
            stderr=subprocess.STDOUT,
            start_new_session=True,
        )
open(os.path.join(PID_DIR, "cloudflared.pid"), "w", encoding="utf-8").write(str(cf_proc.pid))

gw_info = None
for _ in range(60):
    time.sleep(1)
    uv_rc = uv_proc.poll()
    if uv_rc is not None:
        uv_tail = open("/tmp/uvicorn.log", errors="ignore").read()[-4000:] if os.path.exists("/tmp/uvicorn.log") else ""
        raise RuntimeError(f"Gateway exited early with code {{uv_rc}}:\\n{{uv_tail}}")
    try:
        with urllib.request.urlopen("http://127.0.0.1:8787/api/mpp/info", timeout=5) as r:
            if r.status == 200:
                info = json.loads(r.read().decode())
                if info.get("ready"):
                    gw_info = info
                    print("[boot] Gateway READY:", json.dumps(info), flush=True)
                    break
    except Exception:
        pass
assert gw_info is not None, "Gateway failed to start:\\n" + open("/tmp/uvicorn.log", errors="ignore").read()[-2000:]
assert gw_info.get("supports_tools") is True, (
    "Gateway reported supports_tools=False. Verify vLLM started with "
    "--enable-auto-tool-choice --tool-call-parser " + {tool_call_parser!r}
)
if EXPECT_VAULT:
    assert gw_info.get("supports_vault") is True, (
        "Gateway reported supports_vault=False despite VAULT_CONTRACT_ID + VAULT_LEASE_SIGNER_PK_HEX."
    )

if USE_NAMED_TUNNEL:
    cf_ok = False
    for _ in range(30):
        time.sleep(1)
        if os.path.exists("/tmp/cf_named.log"):
            txt = open("/tmp/cf_named.log", errors="ignore").read()
            if "Registered tunnel connection" in txt:
                cf_ok = True
                print("[boot] Named tunnel REGISTERED!", flush=True)
                break
    assert cf_ok, "Named tunnel failed:\\n" + open("/tmp/cf_named.log", errors="ignore").read()[-1500:]
else:
    tunnel_url = None
    for _ in range(30):
        if os.path.exists("/tmp/cf.log"):
            m = re.search(r"https://[a-z0-9-]+\\.trycloudflare\\.com", open("/tmp/cf.log", errors="ignore").read())
            if m:
                tunnel_url = m.group(0)
                break
        time.sleep(1)
    assert tunnel_url, "Quick tunnel failed:\\n" + open("/tmp/cf.log", errors="ignore").read()[-1500:]
    print("TUNNEL_URL=" + tunnel_url, flush=True)

smoke_path = os.path.join(ACTS_DIR, "smoke_acts.npz")
try:
    req = urllib.request.Request(
        "http://127.0.0.1:8000/collective_rpc",
        data=json.dumps({{"method": "bitsoroban_trace_48l", "args": [[1, 2, 3, 4, 5], smoke_path]}}).encode(),
        headers={{"Content-Type": "application/json"}},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=30) as r:
        print(f"[boot] {int(num_layers)}-layer GPU smoke test:", r.read().decode(), flush=True)
finally:
    if os.path.exists(smoke_path):
        try:
            os.remove(smoke_path)
        except OSError:
            pass
"""


def _build_supervisor_cycle_script(
    *,
    cycle_ticks: int,
    interval_sec: int,
    model_id: str,
    max_model_len: int,
    tool_call_parser: str,
    use_named_tunnel: bool,
    channel_contract_id: str,
    opml_judge_v2_id: str,
    provider_address: str,
    price_stroops: str,
    max_vllm_restarts: int = 3,
    model_slot: int = DEFAULT_MODEL_SLOT,
    display_model_id: str = DEFAULT_DISPLAY_MODEL_ID,
    num_layers: int = 48,
    d_model: int = 2048,
    quant_scheme: int = 1,
    cache_prefix: str = "qwen30b",
    expected_root: str = DEFAULT_EXPECTED_ROOT,
    gpu_engine_label: str = "vLLM Marlin MoE",
    reasoning_parser: str = DEFAULT_REASONING_PARSER,
    gpu_memory_utilization: str = DEFAULT_GPU_MEMORY_UTILIZATION,
    max_num_seqs: int = DEFAULT_MAX_NUM_SEQS,
    kv_cache_dtype: str = DEFAULT_KV_CACHE_DTYPE,
    enforce_eager: bool = False,
    weight_probe_kind: str = "gqa_qproj",
    voucher_version: str = DEFAULT_VOUCHER_VERSION,
    network_passphrase: str = DEFAULT_NETWORK_PASSPHRASE,
    soroban_rpc_url: str = DEFAULT_SOROBAN_RPC_URL,
    vault_contract_id: str = "",
    vault_lease_signer_pk: str = "",
    vault_prev_lease_signer_pk: str = "",
    vault_judge_window: str = "",
    cors_origins: str = "",
) -> str:
    return f"""
import json, os, re, signal, subprocess, time, urllib.request

PID_DIR = {REMOTE_PID_DIR!r}
TOKEN_PATH = {REMOTE_TOKEN_PATH!r}
VAULT_SEC_PATH = {REMOTE_VAULT_SECRETS_PATH!r}
ACTS_DIR = {REMOTE_ACTS_DIR!r}
USE_NAMED_TUNNEL = {use_named_tunnel!r}
TICKS = {int(cycle_ticks)}
INTERVAL = {int(interval_sec)}
MAX_VLLM_RESTARTS = {int(max_vllm_restarts)}

os.makedirs(PID_DIR, mode=0o700, exist_ok=True)
os.makedirs(ACTS_DIR, mode=0o700, exist_ok=True)

env = os.environ.copy()
env["PYTHONPATH"] = "/content"
env["PYTHONUNBUFFERED"] = "1"
env["VLLM_SERVER_DEV_MODE"] = "1"
env["STARCAST_ACTS_DIR"] = ACTS_DIR
env["MPP_CHANNEL_CONTRACT_ID"] = {channel_contract_id!r}
env["OPML_JUDGE_V2_ID"] = {opml_judge_v2_id!r}
env["OPML_JUDGE_ID"] = {opml_judge_v2_id!r}
env["MPP_PROVIDER_ADDRESS"] = {provider_address!r}
env["MPP_PRICE_PER_TOKEN_STROOPS"] = {price_stroops!r}
env["MPP_MAX_MODEL_LEN"] = str({int(max_model_len)})
env["MPP_MODEL_SLOT"] = str({int(model_slot)})
env["MPP_MODEL_ID"] = {display_model_id!r}
env["MPP_VLLM_MODEL_ID"] = {model_id!r}
env["MPP_NUM_LAYERS"] = str({int(num_layers)})
env["MPP_D_MODEL"] = str({int(d_model)})
env["MPP_QUANT_SCHEME"] = str({int(quant_scheme)})
env["MPP_WEIGHTS_ROOT"] = {expected_root!r}
env["STARCAST_CACHE_PREFIX"] = {cache_prefix!r}
env["STARCAST_GPU_ENGINE_LABEL"] = {gpu_engine_label!r}
env["STARCAST_WEIGHT_PROBE_KIND"] = {weight_probe_kind!r}
env["MPP_VOUCHER_VERSION"] = {str(voucher_version)!r}
env["MPP_NETWORK_PASSPHRASE"] = {network_passphrase!r}
env["MPP_SOROBAN_RPC_URL"] = {soroban_rpc_url!r}
if {vault_contract_id!r}:
    env["VAULT_CONTRACT_ID"] = {vault_contract_id!r}
if {vault_lease_signer_pk!r}:
    env["VAULT_LEASE_SIGNER_PK_HEX"] = {vault_lease_signer_pk!r}
if {vault_prev_lease_signer_pk!r}:
    env["VAULT_PREV_LEASE_SIGNER_PK_HEX"] = {vault_prev_lease_signer_pk!r}
if {vault_judge_window!r}:
    env["VAULT_JUDGE_CHALLENGE_WINDOW_LEDGERS"] = {vault_judge_window!r}
if {cors_origins!r}:
    env["MPP_CORS_ALLOW_ORIGINS"] = {cors_origins!r}

gw_env = env.copy()
if os.path.exists(VAULT_SEC_PATH):
    gw_env.update(json.loads(open(VAULT_SEC_PATH, encoding="utf-8").read()))

vllm_cmd = [
    "python3", "-m", "vllm.entrypoints.openai.api_server",
    "--model", {model_id!r},
    "--host", "127.0.0.1",
    "--port", "8000",
    "--gpu-memory-utilization", {str(gpu_memory_utilization)!r},
    "--max-model-len", str({int(max_model_len)}),
    "--max-num-seqs", str({int(max_num_seqs)}),
    "--enable-prefix-caching",
    "--enable-auto-tool-choice",
    "--tool-call-parser", {tool_call_parser!r},
    "--worker-extension-cls", "bs_vllm_ext.BitSorobanHookExtension",
]
if {reasoning_parser!r}:
    vllm_cmd.extend(["--reasoning-parser", {reasoning_parser!r}])
if {kv_cache_dtype!r}:
    vllm_cmd.extend(["--kv-cache-dtype", {kv_cache_dtype!r}])
if {bool(enforce_eager)!r}:
    vllm_cmd.append("--enforce-eager")

def check_http(url, timeout=5):
    try:
        with urllib.request.urlopen(url, timeout=timeout) as r:
            return r.status
    except Exception:
        return 0

def _pid_alive(name):
    pfile = os.path.join(PID_DIR, f"{{name}}.pid")
    if not os.path.exists(pfile):
        return False
    try:
        pid = int(open(pfile, encoding="utf-8").read().strip())
        if pid <= 1:
            return False
        os.kill(pid, 0)
        return True
    except Exception:
        return False

def _stop_pidfile(name, grace_sec=5.0):
    pfile = os.path.join(PID_DIR, f"{{name}}.pid")
    if not os.path.exists(pfile):
        return
    try:
        pid = int(open(pfile, encoding="utf-8").read().strip())
    except Exception:
        pid = 0
    try:
        os.remove(pfile)
    except OSError:
        pass
    if pid <= 1 or pid == os.getpid():
        return
    try:
        os.killpg(pid, signal.SIGTERM)
    except OSError:
        try:
            os.kill(pid, signal.SIGTERM)
        except OSError:
            return
    deadline = time.monotonic() + grace_sec
    while time.monotonic() < deadline:
        try:
            os.kill(pid, 0)
        except ProcessLookupError:
            return
        time.sleep(0.25)
    try:
        os.killpg(pid, signal.SIGKILL)
    except OSError:
        try:
            os.kill(pid, signal.SIGKILL)
        except OSError:
            pass

vllm_restarts = 0

for tick in range(1, TICKS + 1):
    v_status = check_http("http://127.0.0.1:8000/health")
    gw_status = check_http("http://127.0.0.1:8787/api/mpp/info")
    cf_up = _pid_alive("cloudflared")

    if v_status != 200 and not _pid_alive("vllm"):
        if vllm_restarts < MAX_VLLM_RESTARTS:
            vllm_restarts += 1
            print(f"[supervisor] vLLM down; restarting ({{vllm_restarts}}/{{MAX_VLLM_RESTARTS}})...", flush=True)
            _stop_pidfile("vllm", grace_sec=5.0)
            with open("/tmp/vllm.log", "ab") as lf:
                vp = subprocess.Popen(vllm_cmd, cwd="/content", env=env, stdout=lf, stderr=subprocess.STDOUT, start_new_session=True)
            open(os.path.join(PID_DIR, "vllm.pid"), "w", encoding="utf-8").write(str(vp.pid))
        else:
            print(f"[supervisor] vLLM exceeded max restarts ({{MAX_VLLM_RESTARTS}}); manual intervention required.", flush=True)

    if gw_status != 200 and v_status == 200:
        print("[supervisor] Gateway down while vLLM healthy; gracefully restarting uvicorn...", flush=True)
        _stop_pidfile("uvicorn", grace_sec=5.0)
        with open("/tmp/uvicorn.log", "ab") as uf:
            up = subprocess.Popen(
                ["python3", "-m", "uvicorn", "tier_a_vllm_server:app", "--host", "127.0.0.1", "--port", "8787"],
                cwd="/content", env=gw_env, stdout=uf, stderr=subprocess.STDOUT, start_new_session=True,
            )
        open(os.path.join(PID_DIR, "uvicorn.pid"), "w", encoding="utf-8").write(str(up.pid))

    if not cf_up:
        if USE_NAMED_TUNNEL and os.path.exists(TOKEN_PATH):
            print("[supervisor] cloudflared down; restarting named tunnel...", flush=True)
            cf_env = env.copy()
            cf_env["TUNNEL_TOKEN"] = open(TOKEN_PATH, encoding="utf-8").read().strip()
            with open("/tmp/cf_named.log", "ab") as cf:
                cp = subprocess.Popen(
                    ["/usr/local/bin/cloudflared", "tunnel", "--no-autoupdate", "run"],
                    env=cf_env, stdout=cf, stderr=subprocess.STDOUT, start_new_session=True,
                )
            open(os.path.join(PID_DIR, "cloudflared.pid"), "w", encoding="utf-8").write(str(cp.pid))
        elif not USE_NAMED_TUNNEL:
            print("[supervisor] cloudflared down; restarting quick tunnel...", flush=True)
            with open("/tmp/cf.log", "wb") as cf:
                cp = subprocess.Popen(
                    ["/usr/local/bin/cloudflared", "tunnel", "--url", "http://127.0.0.1:8787", "--no-autoupdate"],
                    stdout=cf, stderr=subprocess.STDOUT, start_new_session=True,
                )
            open(os.path.join(PID_DIR, "cloudflared.pid"), "w", encoding="utf-8").write(str(cp.pid))

    ts = time.strftime("%H:%M:%S UTC", time.gmtime())
    print(f"[supervisor] {{ts}} tick={{tick}}/{{TICKS}} vllm={{v_status}} gw={{gw_status}} cf={{cf_up}} vllm_restarts={{vllm_restarts}}", flush=True)
    if tick < TICKS:
        time.sleep(INTERVAL)
"""


def _build_reload_gateway_script(
    *,
    model_id: str,
    max_model_len: int,
    channel_contract_id: str,
    opml_judge_v2_id: str,
    provider_address: str,
    price_stroops: str,
    model_slot: int = DEFAULT_MODEL_SLOT,
    display_model_id: str = DEFAULT_DISPLAY_MODEL_ID,
    num_layers: int = 48,
    d_model: int = 2048,
    quant_scheme: int = 1,
    cache_prefix: str = "qwen30b",
    expected_root: str = DEFAULT_EXPECTED_ROOT,
    gpu_engine_label: str = "vLLM Marlin MoE",
    weight_probe_kind: str = "gqa_qproj",
    voucher_version: str = DEFAULT_VOUCHER_VERSION,
    network_passphrase: str = DEFAULT_NETWORK_PASSPHRASE,
    soroban_rpc_url: str = DEFAULT_SOROBAN_RPC_URL,
    vault_contract_id: str = "",
    vault_lease_signer_pk: str = "",
    vault_prev_lease_signer_pk: str = "",
    vault_judge_window: str = "",
    cors_origins: str = "",
    has_vault_secrets: bool = False,
) -> str:
    return f"""
import json, os, signal, subprocess, time, urllib.request

PID_DIR = {REMOTE_PID_DIR!r}
TOKEN_DIR = {REMOTE_TOKEN_DIR!r}
VAULT_SEC_STAGING = {REMOTE_VAULT_SECRETS_STAGING!r}
VAULT_SEC_PATH = {REMOTE_VAULT_SECRETS_PATH!r}
ACTS_DIR = {REMOTE_ACTS_DIR!r}
HAS_VAULT_SECRETS = {bool(has_vault_secrets)!r}
EXPECT_VAULT = {bool(vault_contract_id and vault_lease_signer_pk)!r}

os.makedirs(PID_DIR, mode=0o700, exist_ok=True)
os.makedirs(ACTS_DIR, mode=0o700, exist_ok=True)
if HAS_VAULT_SECRETS:
    os.makedirs(TOKEN_DIR, mode=0o700, exist_ok=True)
    os.chmod(TOKEN_DIR, 0o700)
    assert os.path.exists(VAULT_SEC_STAGING), f"Missing staged vault secrets at {{VAULT_SEC_STAGING}}"
    os.replace(VAULT_SEC_STAGING, VAULT_SEC_PATH)
    os.chmod(VAULT_SEC_PATH, 0o600)

pfile = os.path.join(PID_DIR, "uvicorn.pid")
if os.path.exists(pfile):
    try:
        old_pid = int(open(pfile, encoding="utf-8").read().strip())
        if old_pid > 1 and old_pid != os.getpid():
            try:
                os.killpg(old_pid, signal.SIGTERM)
            except OSError:
                os.kill(old_pid, signal.SIGTERM)
            for _ in range(20):
                try:
                    os.kill(old_pid, 0)
                    time.sleep(0.25)
                except ProcessLookupError:
                    break
    except Exception:
        pass
subprocess.run(["pkill", "-f", "uvicorn tier_a_vllm_server:app"], check=False)
time.sleep(1.0)

gw_env = os.environ.copy()
gw_env["PYTHONPATH"] = "/content"
gw_env["PYTHONUNBUFFERED"] = "1"
gw_env["VLLM_SERVER_DEV_MODE"] = "1"
gw_env["STARCAST_ACTS_DIR"] = ACTS_DIR
gw_env["MPP_CHANNEL_CONTRACT_ID"] = {channel_contract_id!r}
gw_env["OPML_JUDGE_V2_ID"] = {opml_judge_v2_id!r}
gw_env["OPML_JUDGE_ID"] = {opml_judge_v2_id!r}
gw_env["MPP_PROVIDER_ADDRESS"] = {provider_address!r}
gw_env["MPP_PRICE_PER_TOKEN_STROOPS"] = {price_stroops!r}
gw_env["MPP_MAX_MODEL_LEN"] = str({int(max_model_len)})
gw_env["MPP_MODEL_SLOT"] = str({int(model_slot)})
gw_env["MPP_MODEL_ID"] = {display_model_id!r}
gw_env["MPP_VLLM_MODEL_ID"] = {model_id!r}
gw_env["MPP_NUM_LAYERS"] = str({int(num_layers)})
gw_env["MPP_D_MODEL"] = str({int(d_model)})
gw_env["MPP_QUANT_SCHEME"] = str({int(quant_scheme)})
gw_env["MPP_WEIGHTS_ROOT"] = {expected_root!r}
gw_env["STARCAST_CACHE_PREFIX"] = {cache_prefix!r}
gw_env["STARCAST_GPU_ENGINE_LABEL"] = {gpu_engine_label!r}
gw_env["STARCAST_WEIGHT_PROBE_KIND"] = {weight_probe_kind!r}
gw_env["MPP_VOUCHER_VERSION"] = {str(voucher_version)!r}
gw_env["MPP_NETWORK_PASSPHRASE"] = {network_passphrase!r}
gw_env["MPP_SOROBAN_RPC_URL"] = {soroban_rpc_url!r}
if {vault_contract_id!r}:
    gw_env["VAULT_CONTRACT_ID"] = {vault_contract_id!r}
if {vault_lease_signer_pk!r}:
    gw_env["VAULT_LEASE_SIGNER_PK_HEX"] = {vault_lease_signer_pk!r}
if {vault_prev_lease_signer_pk!r}:
    gw_env["VAULT_PREV_LEASE_SIGNER_PK_HEX"] = {vault_prev_lease_signer_pk!r}
if {vault_judge_window!r}:
    gw_env["VAULT_JUDGE_CHALLENGE_WINDOW_LEDGERS"] = {vault_judge_window!r}
if {cors_origins!r}:
    gw_env["MPP_CORS_ALLOW_ORIGINS"] = {cors_origins!r}
if os.path.exists(VAULT_SEC_PATH):
    gw_env.update(json.loads(open(VAULT_SEC_PATH, encoding="utf-8").read()))

with open("/tmp/uvicorn.log", "wb") as uf:
    proc = subprocess.Popen(
        ["python3", "-m", "uvicorn", "tier_a_vllm_server:app", "--host", "127.0.0.1", "--port", "8787"],
        cwd="/content",
        env=gw_env,
        stdout=uf,
        stderr=subprocess.STDOUT,
        start_new_session=True,
    )
open(pfile, "w", encoding="utf-8").write(str(proc.pid))

gw_info = None
for _ in range(45):
    time.sleep(1)
    try:
        with urllib.request.urlopen("http://127.0.0.1:8787/api/mpp/info", timeout=5) as r:
            if r.status == 200:
                info = json.loads(r.read().decode())
                if info.get("ready"):
                    gw_info = info
                    break
    except Exception:
        pass
assert gw_info is not None, "Gateway reload failed:\\n" + open("/tmp/uvicorn.log", errors="ignore").read()[-2000:]
assert gw_info.get("supports_tools") is True, "Gateway reported supports_tools=False after reload."
if EXPECT_VAULT:
    assert gw_info.get("supports_vault") is True, "Gateway reported supports_vault=False after reload."
print("[reload] Gateway READY:", json.dumps(gw_info), flush=True)
"""


# ---------------------------------------------------------------------------
# Subcommand Handlers
# ---------------------------------------------------------------------------


def _probe_public_gateway(public_url: str) -> None:
    url = public_url.rstrip("/") + "/api/mpp/info"
    try:
        req = urllib.request.Request(url, headers={"User-Agent": "starcast-gateway-check/1.0"})
        with urllib.request.urlopen(req, timeout=15) as r:
            info = json.loads(r.read().decode("utf-8"))
        print(
            f"[verify] {url} -> ready={info.get('ready')} model={info.get('model_id')} "
            f"slot={info.get('model_slot')} max_model_len={info.get('max_model_len')} "
            f"supports_tools={info.get('supports_tools')} supports_vault={info.get('supports_vault')} "
            f"mock={info.get('mock_mode')}",
            flush=True,
        )
        if info.get("supports_tools") is not True:
            print(
                f"[verify] Warning: {url} reported supports_tools={info.get('supports_tools')}",
                file=sys.stderr,
                flush=True,
            )
    except Exception as exc:
        print(f"[verify] Warning: {url} probe failed ({exc})", flush=True)


def _run_supervisor_loop(colab_bin: str, args: argparse.Namespace) -> int:
    if getattr(args, "restart_kernel", False):
        print(f"[supervisor] Restarting Jupyter kernel on `{args.session}` (leaves vLLM/gateway/tunnel running)...", flush=True)
        _run([colab_bin, "restart-kernel", "-s", args.session])

    slot_cfg = resolve_slot_settings(args)
    rt_cfg, _ = resolve_gateway_runtime_settings(args)
    cycle_code = _build_supervisor_cycle_script(
        cycle_ticks=args.cycle_minutes,
        interval_sec=args.interval_sec,
        model_id=slot_cfg["model_id"],
        max_model_len=slot_cfg["max_model_len"],
        tool_call_parser=slot_cfg["tool_call_parser"],
        use_named_tunnel=not getattr(args, "quick_tunnel", False),
        channel_contract_id=rt_cfg["channel_contract_id"],
        opml_judge_v2_id=rt_cfg["opml_judge_id"],
        provider_address=rt_cfg["provider_address"],
        price_stroops=rt_cfg["price_stroops"],
        model_slot=slot_cfg["model_slot"],
        display_model_id=slot_cfg["display_model_id"],
        num_layers=slot_cfg["num_layers"],
        d_model=slot_cfg["d_model"],
        quant_scheme=slot_cfg["quant_scheme"],
        cache_prefix=slot_cfg["cache_prefix"],
        expected_root=slot_cfg["expected_root"],
        gpu_engine_label=slot_cfg["gpu_engine_label"],
        reasoning_parser=slot_cfg["reasoning_parser"],
        gpu_memory_utilization=slot_cfg["gpu_memory_utilization"],
        max_num_seqs=slot_cfg["max_num_seqs"],
        kv_cache_dtype=slot_cfg["kv_cache_dtype"],
        enforce_eager=slot_cfg["enforce_eager"],
        weight_probe_kind=slot_cfg["weight_probe_kind"],
        voucher_version=args.voucher_version,
        network_passphrase=rt_cfg["network_passphrase"],
        soroban_rpc_url=rt_cfg["soroban_rpc_url"],
        vault_contract_id=rt_cfg["vault_contract_id"],
        vault_lease_signer_pk=rt_cfg["vault_lease_signer_pk"],
        vault_prev_lease_signer_pk=rt_cfg["vault_prev_lease_signer_pk"],
        vault_judge_window=rt_cfg["vault_judge_window"],
        cors_origins=rt_cfg["cors_origins"],
    )
    print(
        f"[supervisor] Supervising session `{args.session}` "
        f"({args.cycle_minutes} x {args.interval_sec}s per cycle; Ctrl+C detaches, "
        f"`python3 scripts/colab_gpu_gateway.py stop -s {args.session}` terminates VM).",
        flush=True,
    )
    try:
        while _colab_session_exists(colab_bin, args.session, retries=3):
            proc = _colab_exec(colab_bin, args.session, cycle_code, timeout=0)
            if proc.returncode != 0:
                print(
                    f"[supervisor] colab exec exited with code {proc.returncode}; "
                    "checking session status before reconnecting...",
                    flush=True,
                )
                time.sleep(5)
            else:
                time.sleep(2)
        print(f"[supervisor] Session `{args.session}` is no longer active; exiting.", flush=True)
        return 0
    except KeyboardInterrupt:
        print(
            f"\n[supervisor] Detached locally. Note: Colab VM `{args.session}` is still running -- "
            f"run `colab stop -s {args.session}` when done to stop CU billing.",
            flush=True,
        )
        return 0


def cmd_up(args: argparse.Namespace) -> int:
    colab_bin = _require_colab_cli()

    for name in UPLOAD_FILES:
        path = ML_DIR / name
        if not path.is_file():
            raise SystemExit(f"Error: missing required file {path}")

    tunnel_token: Optional[str] = None
    if not args.quick_tunnel:
        tunnel_token, tunnel_label = _resolve_cloudflare_tunnel_token(
            tunnel_token=args.tunnel_token,
            tunnel_name=args.tunnel_name,
            tunnel_id=args.tunnel_id,
            account_id=args.account_id,
        )
        print(f"[cf] Resolved Named Tunnel token for {tunnel_label}", flush=True)

    rt_cfg, vault_secrets = resolve_gateway_runtime_settings(args)

    if _colab_session_exists(colab_bin, args.session, retries=1):
        print(f"[colab] Reusing active session `{args.session}` (restarting kernel for clean state)...", flush=True)
        _run([colab_bin, "restart-kernel", "-s", args.session])
    else:
        alloc_retries = max(1, int(getattr(args, "alloc_retries", 2)))
        alloc_delay = max(5, int(getattr(args, "alloc_retry_delay", 20)))
        for attempt in range(1, alloc_retries + 1):
            print(f"[colab] Creating session `{args.session}` (--gpu {args.gpu}, attempt {attempt}/{alloc_retries})...", flush=True)
            proc = _run([colab_bin, "new", "-s", args.session, "--gpu", args.gpu], check=False)
            if proc.returncode == 0:
                break
            if attempt < alloc_retries:
                print(
                    f"[colab] Allocation attempt {attempt} failed (exit {proc.returncode}); "
                    f"retrying in {alloc_delay}s...",
                    flush=True,
                )
                time.sleep(alloc_delay)
            else:
                print(
                    f"[colab] Failed to allocate --gpu {args.gpu} after {alloc_retries} attempts. "
                    "Tip: retry later or pass `--gpu A100`.",
                    file=sys.stderr,
                    flush=True,
                )
                return proc.returncode

    for name in UPLOAD_FILES:
        local_path = str(ML_DIR / name)
        _run([colab_bin, "upload", "-s", args.session, local_path, f"/content/{name}"])

    slot_cfg = resolve_slot_settings(args)
    print(
        f"[setup] Installing deps and preparing Slot #{slot_cfg['model_slot']} "
        f"({slot_cfg['display_model_id']}, {slot_cfg['num_layers']}L d={slot_cfg['d_model']}) Poseidon2 cache...",
        flush=True,
    )
    setup_proc = _colab_exec(
        colab_bin,
        args.session,
        _build_setup_and_cache_script(
            slot_cfg["model_id"],
            slot_cfg["expected_root"],
            num_layers=slot_cfg["num_layers"],
            d_model=slot_cfg["d_model"],
            quant_scheme=slot_cfg["quant_scheme"],
            cache_prefix=slot_cfg["cache_prefix"],
            weight_probe_kind=slot_cfg["weight_probe_kind"],
            min_transformers_major=slot_cfg["min_transformers_major"],
            cloudflared_version=args.cloudflared_version,
            cloudflared_sha256=args.cloudflared_sha256,
        ),
        timeout=0,
    )
    if setup_proc.returncode != 0:
        return setup_proc.returncode

    # Stage secrets ONLY immediately before boot (after setup succeeds) inside mode-0700 dir.
    if tunnel_token is not None:
        _upload_tunnel_token(colab_bin, args.session, tunnel_token)
    if vault_secrets:
        _upload_vault_secrets(colab_bin, args.session, vault_secrets)

    print("[boot] Starting vLLM, Starcast MPP gateway, and Cloudflare tunnel...", flush=True)
    boot_proc = _colab_exec(
        colab_bin,
        args.session,
        _build_boot_script(
            model_id=slot_cfg["model_id"],
            max_model_len=slot_cfg["max_model_len"],
            tool_call_parser=slot_cfg["tool_call_parser"],
            use_named_tunnel=not args.quick_tunnel,
            channel_contract_id=rt_cfg["channel_contract_id"],
            opml_judge_v2_id=rt_cfg["opml_judge_id"],
            provider_address=rt_cfg["provider_address"],
            price_stroops=rt_cfg["price_stroops"],
            model_slot=slot_cfg["model_slot"],
            display_model_id=slot_cfg["display_model_id"],
            num_layers=slot_cfg["num_layers"],
            d_model=slot_cfg["d_model"],
            quant_scheme=slot_cfg["quant_scheme"],
            cache_prefix=slot_cfg["cache_prefix"],
            expected_root=slot_cfg["expected_root"],
            gpu_engine_label=slot_cfg["gpu_engine_label"],
            reasoning_parser=slot_cfg["reasoning_parser"],
            gpu_memory_utilization=slot_cfg["gpu_memory_utilization"],
            max_num_seqs=slot_cfg["max_num_seqs"],
            kv_cache_dtype=slot_cfg["kv_cache_dtype"],
            enforce_eager=slot_cfg["enforce_eager"],
            weight_probe_kind=slot_cfg["weight_probe_kind"],
            voucher_version=args.voucher_version,
            network_passphrase=rt_cfg["network_passphrase"],
            soroban_rpc_url=rt_cfg["soroban_rpc_url"],
            vault_contract_id=rt_cfg["vault_contract_id"],
            vault_lease_signer_pk=rt_cfg["vault_lease_signer_pk"],
            vault_prev_lease_signer_pk=rt_cfg["vault_prev_lease_signer_pk"],
            vault_judge_window=rt_cfg["vault_judge_window"],
            cors_origins=rt_cfg["cors_origins"],
            has_vault_secrets=bool(vault_secrets),
        ),
        timeout=0,
    )
    if boot_proc.returncode != 0:
        if tunnel_token is not None or vault_secrets:
            _cleanup_remote_token_files(colab_bin, args.session)
        return boot_proc.returncode

    if not args.quick_tunnel and args.public_url:
        _probe_public_gateway(args.public_url)

    if args.no_supervise:
        print(
            "[done] Boot finished (`--no-supervise` set). Note: Colab may reclaim an IDLE kernel "
            f"after ~25 minutes unless you run `python3 scripts/colab_gpu_gateway.py supervise -s {args.session}`.",
            flush=True,
        )
        return 0

    return _run_supervisor_loop(colab_bin, args)


def cmd_reload_gateway(args: argparse.Namespace) -> int:
    """Upload updated ml/*.py and reload ONLY uvicorn (keeps vLLM GPU weights warm and tunnel up)."""
    colab_bin = _require_colab_cli()
    if not _colab_session_exists(colab_bin, args.session, retries=2):
        print(f"[reload] Session `{args.session}` is not active.", file=sys.stderr)
        return 1
    for name in UPLOAD_FILES:
        path = ML_DIR / name
        if not path.is_file():
            raise SystemExit(f"Error: missing required file {path}")
        _run([colab_bin, "upload", "-s", args.session, str(path), f"/content/{name}"])

    slot_cfg = resolve_slot_settings(args)
    rt_cfg, vault_secrets = resolve_gateway_runtime_settings(args)
    if vault_secrets:
        _upload_vault_secrets(colab_bin, args.session, vault_secrets)

    proc = _colab_exec(
        colab_bin,
        args.session,
        _build_reload_gateway_script(
            model_id=slot_cfg["model_id"],
            max_model_len=slot_cfg["max_model_len"],
            channel_contract_id=rt_cfg["channel_contract_id"],
            opml_judge_v2_id=rt_cfg["opml_judge_id"],
            provider_address=rt_cfg["provider_address"],
            price_stroops=rt_cfg["price_stroops"],
            model_slot=slot_cfg["model_slot"],
            display_model_id=slot_cfg["display_model_id"],
            num_layers=slot_cfg["num_layers"],
            d_model=slot_cfg["d_model"],
            quant_scheme=slot_cfg["quant_scheme"],
            cache_prefix=slot_cfg["cache_prefix"],
            expected_root=slot_cfg["expected_root"],
            gpu_engine_label=slot_cfg["gpu_engine_label"],
            weight_probe_kind=slot_cfg["weight_probe_kind"],
            voucher_version=args.voucher_version,
            network_passphrase=rt_cfg["network_passphrase"],
            soroban_rpc_url=rt_cfg["soroban_rpc_url"],
            vault_contract_id=rt_cfg["vault_contract_id"],
            vault_lease_signer_pk=rt_cfg["vault_lease_signer_pk"],
            vault_prev_lease_signer_pk=rt_cfg["vault_prev_lease_signer_pk"],
            vault_judge_window=rt_cfg["vault_judge_window"],
            cors_origins=rt_cfg["cors_origins"],
            has_vault_secrets=bool(vault_secrets),
        ),
        timeout=120,
    )
    if proc.returncode != 0:
        return proc.returncode
    if args.public_url:
        _probe_public_gateway(args.public_url)
    return 0


def cmd_supervise(args: argparse.Namespace) -> int:
    colab_bin = _require_colab_cli()
    if not _colab_session_exists(colab_bin, args.session, retries=2):
        print(f"[supervisor] Session `{args.session}` is not active.", file=sys.stderr)
        return 1
    return _run_supervisor_loop(colab_bin, args)


def cmd_status(args: argparse.Namespace) -> int:
    colab_bin = _require_colab_cli()
    _run([colab_bin, "status", "-s", args.session], check=False)
    _run([colab_bin, "usage"], check=False)
    if args.public_url:
        _probe_public_gateway(args.public_url)
    return 0


def cmd_stop(args: argparse.Namespace) -> int:
    colab_bin = _require_colab_cli()
    _run([colab_bin, "stop", "-s", args.session], check=False)
    _run([colab_bin, "usage"], check=False)
    return 0


# ---------------------------------------------------------------------------
# CLI Argument Parser
# ---------------------------------------------------------------------------


def _add_common_args(p: argparse.ArgumentParser) -> None:
    p.add_argument("-s", "--session", default=DEFAULT_SESSION, help=f"Colab session name (default: {DEFAULT_SESSION})")
    p.add_argument(
        "--public-url",
        default=os.environ.get("MPP_PROVIDER_URL", DEFAULT_PUBLIC_URL),
        help=f"Public gateway URL to verify (default: {DEFAULT_PUBLIC_URL})",
    )


def _add_gateway_env_args(p: argparse.ArgumentParser) -> None:
    p.add_argument(
        "--deployment-file",
        default=os.environ.get("STARCAST_DEPLOYMENT_FILE") or None,
        help="Path to deployment.json from scripts/deploy_testnet_stack.py (populates contract IDs, Router PK, and sibling secrets)",
    )
    p.add_argument(
        "--channel-contract-id",
        default=None,
        help="Stellar Testnet MPP stream channel contract ID",
    )
    p.add_argument(
        "--opml-judge-id",
        default=None,
        help="Stellar Testnet opml-judge v2 contract ID",
    )
    p.add_argument(
        "--provider-address",
        default=None,
        help="Stellar provider public address",
    )
    p.add_argument(
        "--price-stroops",
        default=None,
        help="Price per token in stroops (default: 1000)",
    )
    p.add_argument(
        "--vault-contract-id",
        default=None,
        help="Stellar mpp-vault contract ID (enables Unified Vault mode when paired with --vault-lease-signer-pk)",
    )
    p.add_argument(
        "--vault-lease-signer-pk",
        default=None,
        help="Router Ed25519 public key hex (64 hex chars) for verifying STARCAST_VLT_LS1 leases",
    )
    p.add_argument(
        "--vault-prev-lease-signer-pk",
        default=None,
        help="Optional outgoing Router Ed25519 public key hex during a key rotation grace window",
    )
    p.add_argument(
        "--vault-judge-window",
        default=None,
        help="Deployed opml-judge challenge_window_ledgers for Tier A vault half-window checks",
    )
    p.add_argument(
        "--cors-origins",
        default=None,
        help="Comma-separated allowed browser origins (MPP_CORS_ALLOW_ORIGINS)",
    )
    p.add_argument(
        "--soroban-rpc-url",
        default=None,
        help=f"Soroban RPC URL (default: {DEFAULT_SOROBAN_RPC_URL})",
    )
    p.add_argument(
        "--provider-secret-file",
        default=None,
        help="Mode-0600 local file containing provider Ed25519 secret (S... or 64-hex) for /api/mpp/lease/release signing",
    )
    p.add_argument(
        "--provider-stellar-identity",
        default=None,
        help="Stellar CLI identity name to export provider release secret from (e.g. bitsoroban-deployer)",
    )
    p.add_argument(
        "--max-model-len",
        type=int,
        action=_TrackExplicitAction,
        default=int(os.environ.get("MPP_MAX_MODEL_LEN", str(DEFAULT_MAX_MODEL_LEN))),
        help=f"vLLM --max-model-len context length (defaults per slot: {DEFAULT_MAX_MODEL_LEN} for Slot #3/#4, 16384 for Slot #5)",
    )
    p.add_argument(
        "--tool-call-parser",
        action=_TrackExplicitAction,
        default=os.environ.get("VLLM_TOOL_CALL_PARSER", DEFAULT_TOOL_CALL_PARSER),
        help=f"vLLM --tool-call-parser value (defaults per slot: {DEFAULT_TOOL_CALL_PARSER} for Slot #3/#4, glm47 for Slot #5)",
    )
    p.add_argument(
        "--reasoning-parser",
        action=_TrackExplicitAction,
        default=os.environ.get("VLLM_REASONING_PARSER", DEFAULT_REASONING_PARSER),
        help="Optional vLLM --reasoning-parser value (defaults per slot: empty for Slot #3/#4, glm45 for Slot #5)",
    )
    p.add_argument(
        "--gpu-memory-utilization",
        action=_TrackExplicitAction,
        default=os.environ.get("VLLM_GPU_MEMORY_UTILIZATION", DEFAULT_GPU_MEMORY_UTILIZATION),
        help=f"vLLM --gpu-memory-utilization fraction (defaults per slot: {DEFAULT_GPU_MEMORY_UTILIZATION} for Slot #3/#4, 0.92 for Slot #5)",
    )
    p.add_argument(
        "--max-num-seqs",
        type=int,
        action=_TrackExplicitAction,
        default=int(os.environ.get("VLLM_MAX_NUM_SEQS", str(DEFAULT_MAX_NUM_SEQS))),
        help=f"vLLM --max-num-seqs concurrency cap (defaults per slot: {DEFAULT_MAX_NUM_SEQS} for Slot #3/#4, 2 for Slot #5)",
    )
    p.add_argument(
        "--kv-cache-dtype",
        action=_TrackExplicitAction,
        default=os.environ.get("VLLM_KV_CACHE_DTYPE", DEFAULT_KV_CACHE_DTYPE),
        help="Optional vLLM --kv-cache-dtype (defaults per slot: auto for Slot #3/#4, fp8 for Slot #5 on L4)",
    )
    p.add_argument(
        "--weight-probe-kind",
        action=_TrackExplicitAction,
        choices=("gqa_qproj", "mla_shared_mlp"),
        default=os.environ.get("STARCAST_WEIGHT_PROBE_KIND", "gqa_qproj"),
        help="OpML layer probe architecture (gqa_qproj for Slot #3/#4, mla_shared_mlp for Slot #5 GLM-4.7-Flash MLA)",
    )
    p.add_argument(
        "--enforce-eager",
        action="store_true",
        default=False,
        help="Pass --enforce-eager to vLLM (disables CUDA graphs to save VRAM if a 24 GiB L4 is tight)",
    )
    p.add_argument(
        "--model-slot",
        type=int,
        default=int(os.environ.get("MPP_MODEL_SLOT", str(DEFAULT_MODEL_SLOT))),
        help="opml-judge v2 model slot (3=Qwen3-30B-A3B, 4=Qwen3-14B, 5=GLM-4.7-Flash, or custom)",
    )
    p.add_argument(
        "--display-model-id",
        default=os.environ.get("MPP_MODEL_ID") or None,
        help="Public model ID advertised on /api/mpp/info (defaults to slot preset)",
    )
    p.add_argument(
        "--num-layers",
        type=int,
        default=int(os.environ["MPP_NUM_LAYERS"]) if os.environ.get("MPP_NUM_LAYERS") else None,
        help="Override transformer layer count (defaults to slot preset: 48 for Slot #3, 40 for Slot #4, 47 for Slot #5)",
    )
    p.add_argument(
        "--d-model",
        type=int,
        default=int(os.environ["MPP_D_MODEL"]) if os.environ.get("MPP_D_MODEL") else None,
        help="Override hidden dimension d_model (defaults to slot preset: 2048 for Slot #3/#5, 5120 for Slot #4)",
    )
    p.add_argument(
        "--quant-scheme",
        type=int,
        default=int(os.environ["MPP_QUANT_SCHEME"]) if os.environ.get("MPP_QUANT_SCHEME") else None,
        help="Override opml-judge quant_scheme (default: 1 = INT8)",
    )
    p.add_argument(
        "--voucher-version",
        default=os.environ.get("MPP_VOUCHER_VERSION", DEFAULT_VOUCHER_VERSION),
        choices=("1", "2"),
        help=f"MPP voucher version (1=120B v1, 2=184B domain-separated v2; default: {DEFAULT_VOUCHER_VERSION})",
    )
    p.add_argument(
        "--network-passphrase",
        default=os.environ.get("MPP_NETWORK_PASSPHRASE", DEFAULT_NETWORK_PASSPHRASE),
        help="Stellar network passphrase for v2 voucher domain separation",
    )


def _add_supervisor_args(p: argparse.ArgumentParser) -> None:
    p.add_argument(
        "--cycle-minutes",
        type=int,
        default=45,
        help="Ticks per kernel supervision cycle before refreshing Colab's 60m proxy JWT (default: 45)",
    )
    p.add_argument(
        "--interval-sec",
        type=int,
        default=60,
        help="Seconds between health checks inside the Colab kernel (default: 60)",
    )


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Provision, boot, and supervise the Starcast Tier A vLLM gateway (Slot #3 Qwen3-30B-A3B, Slot #4 Qwen3-14B, Slot #5 GLM-4.7-Flash) on Google Colab."
    )
    sub = parser.add_subparsers(dest="command", required=True)

    p_up = sub.add_parser("up", help="Provision Colab L4, boot vLLM + gateway + tunnel, and supervise")
    _add_common_args(p_up)
    _add_gateway_env_args(p_up)
    _add_supervisor_args(p_up)
    p_up.add_argument("--gpu", default=DEFAULT_GPU, help=f"Colab GPU tier (default: {DEFAULT_GPU})")
    p_up.add_argument("--model-id", default=None, help=f"HuggingFace model ID (defaults to slot preset, Slot #3: {DEFAULT_MODEL_ID})")
    p_up.add_argument("--expected-root", "--weights-root", dest="expected_root", default=None, help="Expected BN254 Poseidon2 root hex (defaults to slot preset)")
    p_up.add_argument(
        "--cloudflared-version",
        default=os.environ.get("CLOUDFLARED_VERSION", DEFAULT_CLOUDFLARED_VERSION),
        help=f"Pinned cloudflared release tag (default: {DEFAULT_CLOUDFLARED_VERSION})",
    )
    p_up.add_argument(
        "--cloudflared-sha256",
        default=os.environ.get("CLOUDFLARED_SHA256", DEFAULT_CLOUDFLARED_SHA256),
        help="Expected SHA-256 hex digest for cloudflared-linux-amd64",
    )
    p_up.add_argument("--tunnel-name", default=DEFAULT_TUNNEL_NAME, help=f"Cloudflare Named Tunnel name (default: {DEFAULT_TUNNEL_NAME})")
    p_up.add_argument("--tunnel-id", default=None, help="Explicit Cloudflare Named Tunnel UUID (optional)")
    p_up.add_argument("--account-id", default=None, help="Explicit Cloudflare Account ID (optional)")
    p_up.add_argument("--tunnel-token", default=None, help="Direct Cloudflare Named Tunnel token (prefer CLOUDFLARE_TUNNEL_TOKEN env)")
    p_up.add_argument("--quick-tunnel", action="store_true", help="Use an ephemeral trycloudflare.com quick tunnel instead of a Named Tunnel")
    p_up.add_argument("--alloc-retries", type=int, default=2, help="Retries on transient Colab GPU allocation errors (default: 2)")
    p_up.add_argument("--alloc-retry-delay", type=int, default=20, help="Seconds to wait between allocation retries (default: 20)")
    p_up.add_argument("--no-supervise", action="store_true", help="Exit after boot instead of running the in-kernel supervisor")
    p_up.set_defaults(func=cmd_up)

    p_rel = sub.add_parser("reload-gateway", help="Upload ml/*.py and reload ONLY uvicorn (keeps vLLM GPU weights warm)")
    _add_common_args(p_rel)
    _add_gateway_env_args(p_rel)
    p_rel.add_argument("--model-id", default=None, help=f"HuggingFace model ID (defaults to slot preset, Slot #3: {DEFAULT_MODEL_ID})")
    p_rel.add_argument("--expected-root", "--weights-root", dest="expected_root", default=None, help="Expected BN254 Poseidon2 root hex (defaults to slot preset)")
    p_rel.set_defaults(func=cmd_reload_gateway)

    p_sup = sub.add_parser("supervise", help="Attach the 45-minute auto-refreshing supervisor to an existing session")
    _add_common_args(p_sup)
    _add_gateway_env_args(p_sup)
    _add_supervisor_args(p_sup)
    p_sup.add_argument("--model-id", default=None, help=f"HuggingFace model ID for vLLM restarts (defaults to slot preset, Slot #3: {DEFAULT_MODEL_ID})")
    p_sup.add_argument("--expected-root", "--weights-root", dest="expected_root", default=None, help="Expected BN254 Poseidon2 root hex (defaults to slot preset)")
    p_sup.add_argument("--quick-tunnel", action="store_true", help="Restart as quick tunnel instead of named tunnel if cloudflared drops")
    p_sup.add_argument(
        "--restart-kernel",
        action="store_true",
        help="Restart the Jupyter kernel before supervising (clears a stuck cell without stopping vLLM/uvicorn/cloudflared)",
    )
    p_sup.set_defaults(func=cmd_supervise)

    p_st = sub.add_parser("status", help="Show Colab session status, CU usage, and public gateway health")
    _add_common_args(p_st)
    p_st.set_defaults(func=cmd_status)

    p_stop = sub.add_parser("stop", help="Stop the Colab GPU session and show updated CU usage")
    _add_common_args(p_stop)
    p_stop.set_defaults(func=cmd_stop)

    return parser


def main(argv: Optional[List[str]] = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    return int(args.func(args))


if __name__ == "__main__":
    raise SystemExit(main())
