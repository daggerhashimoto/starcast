#!/usr/bin/env python3
"""Provision, boot, and supervise the Starcast Qwen3-30B-A3B gateway on Google Colab.

Automates the end-to-end Colab GPU workflow via `colab` CLI (`google-colab-cli`):
  1. Provisions (or reuses) a Colab GPU runtime (default: NVIDIA L4, session `qwen30b`).
  2. Uploads `ml/poseidon2_bn254.py`, `ml/bs_vllm_ext.py`, and `ml/colab_qwen30b_vllm_server.py`.
  3. Installs `vllm` + gateway deps via `uv` (falling back to `pip`) and `cloudflared`.
  4. Downloads `stelterlab/Qwen3-30B-A3B-Instruct-2507-AWQ` and caches the verified
     Slot #3 48x2048x2048 INT8 `q_proj` depth-17 BN254 Poseidon2 Merkle leaves.
  5. Boots `vLLM`, `uvicorn colab_qwen30b_vllm_server:app`, and a Cloudflare Named Tunnel
     (or ephemeral quick tunnel with `--quick-tunnel`), then verifies the 48-layer GPU hook.
  6. Runs a 45-minute-cycle in-kernel supervisor loop so Colab's activity-based kernel
     liveness keeps the runtime alive across Colab's 60-minute proxy WebSocket rotation
     and auto-restarts `uvicorn` or `cloudflared` if either drops.

Secrets are never hardcoded or printed: Named Tunnel tokens are resolved at runtime from
`CLOUDFLARE_TUNNEL_TOKEN`, `CLOUDFLARE_API_TOKEN`, or the local Wrangler OAuth config,
transferred via a mode-0600 temp file, and passed to `cloudflared` via `TUNNEL_TOKEN`.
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

DEFAULT_SESSION = "qwen30b"
DEFAULT_GPU = "L4"
DEFAULT_TUNNEL_NAME = "starcast-gateway"
DEFAULT_PUBLIC_URL = "https://starcast-gateway.0ai.run"
DEFAULT_MODEL_ID = "stelterlab/Qwen3-30B-A3B-Instruct-2507-AWQ"
DEFAULT_EXPECTED_ROOT = "1682f28031affc5223544a1627f00a52323d7a25a7294fa3fc8614f394560b87"

DEFAULT_CHANNEL_CONTRACT_ID = "CCTYBEIBXR4M6F2MZGIF7YT772YL2YP4H4M2BIGTJKLSAVILDNNXO3NH"
DEFAULT_OPML_JUDGE_V2_ID = "CDBOXKICWC4Z5S2VK3SV7RGKQ24W6HWJ7MJGGYFXT7EVL57PL75EYHE2"
DEFAULT_PROVIDER_ADDRESS = "GDOLDCSQMBTUFDIKY5W6AXVOEWAM7NH5BYZV2LEOVY4V5Y4USK4M3SGV"
DEFAULT_PRICE_STROOPS = "1000"

REMOTE_TOKEN_STAGING = "/content/.cf_tunnel.token"
REMOTE_TOKEN_PATH = "/tmp/cf_tunnel.token"

UPLOAD_FILES = (
    "poseidon2_bn254.py",
    "bs_vllm_ext.py",
    "colab_qwen30b_vllm_server.py",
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


def _colab_session_exists(colab_bin: str, session: str) -> bool:
    proc = subprocess.run(
        [colab_bin, "status", "-s", session],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    return proc.returncode == 0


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


def _upload_tunnel_token(colab_bin: str, session: str, token: str) -> None:
    """Upload tunnel token via a 0600 tempfile so it never appears in argv or history."""
    fd, tmp_path = tempfile.mkstemp(prefix="starcast_cf_tok_", suffix=".tmp")
    try:
        os.chmod(tmp_path, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            f.write(token.strip())
        _run([colab_bin, "upload", "-s", session, tmp_path, REMOTE_TOKEN_STAGING])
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


def _build_setup_and_cache_script(model_id: str, expected_root: str) -> str:
    return f"""
import importlib.util, json, os, pathlib, shutil, struct, subprocess, sys, time
from concurrent.futures import ProcessPoolExecutor

subprocess.run(["nvidia-smi", "--query-gpu=name,memory.total,driver_version", "--format=csv,noheader"], check=False)

pkgs = ["vllm", "fastapi", "uvicorn", "gmpy2", "cryptography", "httpx", "safetensors", "huggingface_hub"]
missing = [p for p in pkgs if importlib.util.find_spec(p) is None]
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

if not os.path.exists("/usr/local/bin/cloudflared"):
    print("[install] Downloading cloudflared...", flush=True)
    subprocess.check_call([
        "curl", "-sL",
        "https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64",
        "-o", "/usr/local/bin/cloudflared",
    ])
    os.chmod("/usr/local/bin/cloudflared", 0o755)

import vllm, numpy as np, torch
from huggingface_hub import snapshot_download
from safetensors import safe_open
print(f"[install] READY in {{time.monotonic()-t_inst:.1f}}s | vllm={{vllm.__version__}}", flush=True)

MODEL_ID = {model_id!r}
EXPECTED_ROOT = {expected_root!r}
CACHE_DIR = pathlib.Path("/content/bitsoroban_cache")
CACHE_DIR.mkdir(parents=True, exist_ok=True)

t_dl = time.monotonic()
print(f"[weights] Ensuring {{MODEL_ID}} is cached...", flush=True)
SNAP = snapshot_download(MODEL_ID)
print(f"[weights] Snapshot ready in {{time.monotonic()-t_dl:.1f}}s at {{SNAP}}", flush=True)

w_path = CACHE_DIR / "qwen30b_qproj_i8.npy"
s_path = CACHE_DIR / "qwen30b_qproj_scales.npy"
l_path = CACHE_DIR / "qwen30b_p2_leaves.bin"
if w_path.exists() and s_path.exists() and l_path.exists():
    print("[weights] Poseidon2 cache already present in /content/bitsoroban_cache.", flush=True)
else:
    sys.path.insert(0, "/content")
    import poseidon2_bn254 as p2

    NUM_LAYERS = 48
    D_MODEL = 2048
    QUANT_INT8 = 1
    SCALE_SHIFT_Q31 = 31
    WEIGHT_TREE_DEPTH = 17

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

    t0 = time.monotonic()
    idx = json.load(open(os.path.join(SNAP, "model.safetensors.index.json")))
    shifts = torch.arange(0, 32, 4, dtype=torch.int32)
    w_i8_all = np.empty((NUM_LAYERS, D_MODEL, D_MODEL), dtype=np.int8)
    scales_all = np.empty((NUM_LAYERS, D_MODEL), dtype=np.int32)

    shard_to_layers = {{}}
    for l in range(NUM_LAYERS):
        key = f"model.layers.{{l}}.self_attn.q_proj.weight_packed"
        shard_to_layers.setdefault(idx["weight_map"][key], []).append(l)

    for shard_name, layers in shard_to_layers.items():
        with safe_open(os.path.join(SNAP, shard_name), framework="pt", device="cpu") as f:
            for l in layers:
                wp = f.get_tensor(f"model.layers.{{l}}.self_attn.q_proj.weight_packed")[:D_MODEL, :]
                ws = f.get_tensor(f"model.layers.{{l}}.self_attn.q_proj.weight_scale")[:D_MODEL, :].float()
                wsh = f.get_tensor(f"model.layers.{{l}}.self_attn.q_proj.weight_shape")
                in_f = int(wsh[1])
                assert in_f == D_MODEL
                unpacked = ((wp.unsqueeze(-1) >> shifts) & 0xF).reshape(D_MODEL, D_MODEL).to(torch.float32) - 8.0
                group_size = in_f // ws.shape[1]
                w_fp = unpacked * ws.repeat_interleave(group_size, dim=1)
                w_max = w_fp.abs().amax(dim=1)
                safe_max = torch.where(w_max > 0, w_max, torch.ones_like(w_max))
                w_q = torch.clamp(torch.round(w_fp / safe_max[:, None] * 127.0), -127, 127).to(torch.int8)
                w_q = torch.where(w_max[:, None] > 0, w_q, torch.zeros_like(w_q))
                scales_f = (w_max.double() / (127.0 * 127.0)) * float(1 << SCALE_SHIFT_Q31)
                scales_i = torch.round(scales_f).to(torch.int32)
                w_i8_all[l] = w_q.numpy()
                scales_all[l] = scales_i.numpy()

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
    assert root_hex == EXPECTED_ROOT, f"Root mismatch: {{root_hex}} != {{EXPECTED_ROOT}}"
    np.save(w_path, w_i8_all)
    np.save(s_path, scales_all)
    l_path.write_bytes(b"".join(all_leaves))
    print(f"[weights] READY! Extracted in {{t1-t0:.2f}}s, Merkle in {{time.monotonic()-t1:.2f}}s, root={{root_hex}}", flush=True)
"""


def _build_boot_script(
    *,
    model_id: str,
    use_named_tunnel: bool,
    channel_contract_id: str,
    opml_judge_v2_id: str,
    provider_address: str,
    price_stroops: str,
) -> str:
    return f"""
import json, os, re, shutil, subprocess, time, urllib.request

for pat in ["vllm", "EngineCore", "uvicorn", "cloudflared"]:
    subprocess.run(["pkill", "-9", "-i", "-f", pat], check=False)
time.sleep(2)

USE_NAMED_TUNNEL = {use_named_tunnel!r}
STAGING = {REMOTE_TOKEN_STAGING!r}
TOKEN_PATH = {REMOTE_TOKEN_PATH!r}

if USE_NAMED_TUNNEL:
    assert os.path.exists(STAGING), f"Missing staged tunnel token at {{STAGING}}"
    shutil.move(STAGING, TOKEN_PATH)
    os.chmod(TOKEN_PATH, 0o600)
else:
    for p in (STAGING, TOKEN_PATH):
        if os.path.exists(p):
            os.remove(p)

env = os.environ.copy()
env["PYTHONPATH"] = "/content"
env["PYTHONUNBUFFERED"] = "1"
env["VLLM_SERVER_DEV_MODE"] = "1"
env["MPP_CHANNEL_CONTRACT_ID"] = {channel_contract_id!r}
env["OPML_JUDGE_V2_ID"] = {opml_judge_v2_id!r}
env["MPP_PROVIDER_ADDRESS"] = {provider_address!r}
env["MPP_PRICE_PER_TOKEN_STROOPS"] = {price_stroops!r}

vllm_cmd = [
    "python3", "-m", "vllm.entrypoints.openai.api_server",
    "--model", {model_id!r},
    "--host", "127.0.0.1",
    "--port", "8000",
    "--gpu-memory-utilization", "0.88",
    "--max-model-len", "8192",
    "--max-num-seqs", "4",
    "--enable-prefix-caching",
    "--worker-extension-cls", "bs_vllm_ext.BitSorobanHookExtension",
]
with open("/tmp/vllm.log", "wb") as lf:
    subprocess.Popen(vllm_cmd, cwd="/content", env=env, stdout=lf, stderr=subprocess.STDOUT, start_new_session=True)

ready = False
for i in range(210):
    time.sleep(2)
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

assert ready, "vLLM failed to start:\\n" + open("/tmp/vllm.log", errors="ignore").read()[-2000:]

with open("/tmp/uvicorn.log", "wb") as uf:
    subprocess.Popen(
        ["python3", "-m", "uvicorn", "colab_qwen30b_vllm_server:app", "--host", "127.0.0.1", "--port", "8787"],
        cwd="/content",
        env=env,
        stdout=uf,
        stderr=subprocess.STDOUT,
        start_new_session=True,
    )

if USE_NAMED_TUNNEL:
    cf_env = env.copy()
    cf_env["TUNNEL_TOKEN"] = open(TOKEN_PATH, encoding="utf-8").read().strip()
    with open("/tmp/cf_named.log", "wb") as cf:
        subprocess.Popen(
            ["/usr/local/bin/cloudflared", "tunnel", "--no-autoupdate", "run"],
            env=cf_env,
            stdout=cf,
            stderr=subprocess.STDOUT,
            start_new_session=True,
        )
else:
    with open("/tmp/cf.log", "wb") as cf:
        subprocess.Popen(
            ["/usr/local/bin/cloudflared", "tunnel", "--url", "http://127.0.0.1:8787", "--no-autoupdate"],
            stdout=cf,
            stderr=subprocess.STDOUT,
            start_new_session=True,
        )

gw_ready = False
for _ in range(60):
    time.sleep(1)
    try:
        with urllib.request.urlopen("http://127.0.0.1:8787/api/mpp/info", timeout=2) as r:
            if r.status == 200:
                info = json.loads(r.read().decode())
                if info.get("ready"):
                    gw_ready = True
                    print("[boot] Gateway READY:", json.dumps(info), flush=True)
                    break
    except Exception:
        pass
assert gw_ready, "Gateway failed to start:\\n" + open("/tmp/uvicorn.log", errors="ignore").read()[-2000:]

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

req = urllib.request.Request(
    "http://127.0.0.1:8000/collective_rpc",
    data=json.dumps({{"method": "bitsoroban_trace_48l", "args": [[1, 2, 3, 4, 5], "/tmp/smoke_acts.npz"]}}).encode(),
    headers={{"Content-Type": "application/json"}},
    method="POST",
)
with urllib.request.urlopen(req, timeout=30) as r:
    print("[boot] 48-layer GPU smoke test:", r.read().decode(), flush=True)
"""


def _build_supervisor_cycle_script(
    *,
    cycle_ticks: int,
    interval_sec: int,
    channel_contract_id: str,
    opml_judge_v2_id: str,
    provider_address: str,
    price_stroops: str,
) -> str:
    return f"""
import os, subprocess, time, urllib.request

env = os.environ.copy()
env["PYTHONPATH"] = "/content"
env["PYTHONUNBUFFERED"] = "1"
env["VLLM_SERVER_DEV_MODE"] = "1"
env["MPP_CHANNEL_CONTRACT_ID"] = {channel_contract_id!r}
env["OPML_JUDGE_V2_ID"] = {opml_judge_v2_id!r}
env["MPP_PROVIDER_ADDRESS"] = {provider_address!r}
env["MPP_PRICE_PER_TOKEN_STROOPS"] = {price_stroops!r}

TOKEN_PATH = {REMOTE_TOKEN_PATH!r}
TICKS = {int(cycle_ticks)}
INTERVAL = {int(interval_sec)}

def check_http(url, timeout=5):
    try:
        with urllib.request.urlopen(url, timeout=timeout) as r:
            return r.status
    except Exception:
        return 0

def cf_alive():
    return subprocess.run(["pgrep", "-f", "cloudflared tunnel"], stdout=subprocess.DEVNULL).returncode == 0

for tick in range(1, TICKS + 1):
    v_status = check_http("http://127.0.0.1:8000/health")
    gw_status = check_http("http://127.0.0.1:8787/api/mpp/info")
    cf_up = cf_alive()

    if gw_status != 200 and v_status == 200:
        print("[supervisor] Gateway down while vLLM healthy; restarting uvicorn...", flush=True)
        subprocess.run(["pkill", "-9", "-f", "uvicorn colab_qwen30b_vllm_server"], check=False)
        with open("/tmp/uvicorn.log", "ab") as uf:
            subprocess.Popen(
                ["python3", "-m", "uvicorn", "colab_qwen30b_vllm_server:app", "--host", "127.0.0.1", "--port", "8787"],
                cwd="/content", env=env, stdout=uf, stderr=subprocess.STDOUT, start_new_session=True,
            )

    if not cf_up and os.path.exists(TOKEN_PATH):
        print("[supervisor] cloudflared down; restarting named tunnel...", flush=True)
        cf_env = env.copy()
        cf_env["TUNNEL_TOKEN"] = open(TOKEN_PATH, encoding="utf-8").read().strip()
        with open("/tmp/cf_named.log", "ab") as cf:
            subprocess.Popen(
                ["/usr/local/bin/cloudflared", "tunnel", "--no-autoupdate", "run"],
                env=cf_env, stdout=cf, stderr=subprocess.STDOUT, start_new_session=True,
            )

    ts = time.strftime("%H:%M:%S UTC", time.gmtime())
    print(f"[supervisor] {{ts}} tick={{tick}}/{{TICKS}} vllm={{v_status}} gw={{gw_status}} cf={{cf_up}}", flush=True)
    if tick < TICKS:
        time.sleep(INTERVAL)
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
            f"slot={info.get('model_slot')} mock={info.get('mock_mode')}",
            flush=True,
        )
    except Exception as exc:
        print(f"[verify] Warning: {url} probe failed ({exc})", flush=True)


def _run_supervisor_loop(colab_bin: str, args: argparse.Namespace) -> int:
    if getattr(args, "restart_kernel", False):
        print(f"[supervisor] Restarting Jupyter kernel on `{args.session}` (leaves vLLM/gateway/tunnel running)...", flush=True)
        _run([colab_bin, "restart-kernel", "-s", args.session])

    cycle_code = _build_supervisor_cycle_script(
        cycle_ticks=args.cycle_minutes,
        interval_sec=args.interval_sec,
        channel_contract_id=args.channel_contract_id,
        opml_judge_v2_id=args.opml_judge_id,
        provider_address=args.provider_address,
        price_stroops=args.price_stroops,
    )
    print(
        f"[supervisor] Supervising session `{args.session}` "
        f"({args.cycle_minutes} x {args.interval_sec}s per cycle; Ctrl+C detaches, "
        f"`python3 scripts/colab_qwen3_gateway.py stop -s {args.session}` terminates VM).",
        flush=True,
    )
    try:
        while _colab_session_exists(colab_bin, args.session):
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
            f"\n[supervisor] Detached locally. Note: Colab VM `{args.session}` is still running — "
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

    if _colab_session_exists(colab_bin, args.session):
        print(f"[colab] Reusing active session `{args.session}` (restarting kernel for clean state)...", flush=True)
        _run([colab_bin, "restart-kernel", "-s", args.session])
    else:
        print(f"[colab] Creating session `{args.session}` (--gpu {args.gpu})...", flush=True)
        _run([colab_bin, "new", "-s", args.session, "--gpu", args.gpu])

    for name in UPLOAD_FILES:
        local_path = str(ML_DIR / name)
        _run([colab_bin, "upload", "-s", args.session, local_path, f"/content/{name}"])

    if tunnel_token is not None:
        _upload_tunnel_token(colab_bin, args.session, tunnel_token)

    print("[setup] Installing deps and preparing Qwen3-30B-A3B Slot #3 Poseidon2 cache...", flush=True)
    setup_proc = _colab_exec(
        colab_bin,
        args.session,
        _build_setup_and_cache_script(args.model_id, args.expected_root),
        timeout=0,
    )
    if setup_proc.returncode != 0:
        return setup_proc.returncode

    print("[boot] Starting vLLM, Starcast MPP gateway, and Cloudflare tunnel...", flush=True)
    boot_proc = _colab_exec(
        colab_bin,
        args.session,
        _build_boot_script(
            model_id=args.model_id,
            use_named_tunnel=not args.quick_tunnel,
            channel_contract_id=args.channel_contract_id,
            opml_judge_v2_id=args.opml_judge_id,
            provider_address=args.provider_address,
            price_stroops=args.price_stroops,
        ),
        timeout=0,
    )
    if boot_proc.returncode != 0:
        return boot_proc.returncode

    if not args.quick_tunnel and args.public_url:
        _probe_public_gateway(args.public_url)

    if args.no_supervise:
        print(
            "[done] Boot finished (`--no-supervise` set). Note: Colab may reclaim an IDLE kernel "
            f"after ~25 minutes unless you run `python3 scripts/colab_qwen3_gateway.py supervise -s {args.session}`.",
            flush=True,
        )
        return 0

    return _run_supervisor_loop(colab_bin, args)


def cmd_supervise(args: argparse.Namespace) -> int:
    colab_bin = _require_colab_cli()
    if not _colab_session_exists(colab_bin, args.session):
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
        "--channel-contract-id",
        default=os.environ.get("MPP_CHANNEL_CONTRACT_ID", DEFAULT_CHANNEL_CONTRACT_ID),
        help="Stellar Testnet MPP stream channel contract ID",
    )
    p.add_argument(
        "--opml-judge-id",
        default=os.environ.get("OPML_JUDGE_V2_ID", DEFAULT_OPML_JUDGE_V2_ID),
        help="Stellar Testnet opml-judge v2 contract ID",
    )
    p.add_argument(
        "--provider-address",
        default=os.environ.get("MPP_PROVIDER_ADDRESS", DEFAULT_PROVIDER_ADDRESS),
        help="Stellar provider public address",
    )
    p.add_argument(
        "--price-stroops",
        default=os.environ.get("MPP_PRICE_PER_TOKEN_STROOPS", DEFAULT_PRICE_STROOPS),
        help="Price per token in stroops (default: 1000)",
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
        description="Provision, boot, and supervise the Starcast Qwen3-30B-A3B gateway on Google Colab."
    )
    sub = parser.add_subparsers(dest="command", required=True)

    p_up = sub.add_parser("up", help="Provision Colab L4, boot vLLM + gateway + tunnel, and supervise")
    _add_common_args(p_up)
    _add_gateway_env_args(p_up)
    _add_supervisor_args(p_up)
    p_up.add_argument("--gpu", default=DEFAULT_GPU, help=f"Colab GPU tier (default: {DEFAULT_GPU})")
    p_up.add_argument("--model-id", default=DEFAULT_MODEL_ID, help=f"HuggingFace model ID (default: {DEFAULT_MODEL_ID})")
    p_up.add_argument("--expected-root", default=DEFAULT_EXPECTED_ROOT, help="Expected Slot #3 BN254 Poseidon2 root hex")
    p_up.add_argument("--tunnel-name", default=DEFAULT_TUNNEL_NAME, help=f"Cloudflare Named Tunnel name (default: {DEFAULT_TUNNEL_NAME})")
    p_up.add_argument("--tunnel-id", default=None, help="Explicit Cloudflare Named Tunnel UUID (optional)")
    p_up.add_argument("--account-id", default=None, help="Explicit Cloudflare Account ID (optional)")
    p_up.add_argument("--tunnel-token", default=None, help="Direct Cloudflare Named Tunnel token (prefer CLOUDFLARE_TUNNEL_TOKEN env)")
    p_up.add_argument("--quick-tunnel", action="store_true", help="Use an ephemeral trycloudflare.com quick tunnel instead of a Named Tunnel")
    p_up.add_argument("--no-supervise", action="store_true", help="Exit after boot instead of running the in-kernel supervisor")
    p_up.set_defaults(func=cmd_up)

    p_sup = sub.add_parser("supervise", help="Attach the 45-minute auto-refreshing supervisor to an existing session")
    _add_common_args(p_sup)
    _add_gateway_env_args(p_sup)
    _add_supervisor_args(p_sup)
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
