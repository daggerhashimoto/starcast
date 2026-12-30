#!/usr/bin/env python3
"""Run a Starcast v2 seller node on a Google Colab GPU, and keep it running.

Drives the `colab` CLI (`google-colab-cli`):
  1. Builds `packages/starcast-protocol` and `packages/starcast-node` if needed, checks the node
     config with the node's own reader, and checks that the directory answers, all before a GPU is rented.
  2. Provisions (or reuses) a Colab GPU session (default: NVIDIA L4, session `starcast-v2`).
  3. Uploads the built packages, and installs Node.js 22 (pinned, SHA-256-verified), their production
     dependencies, `vllm` and the model weights.
  4. Boots vLLM on 127.0.0.1:8000. A vLLM that already runs with the same settings is kept.
  5. Stages the seller's key, runs `starcast-node --check`, then starts `starcast-node`. The node
     dials out to the directory over WSS, so the VM needs no tunnel and no open port.
  6. Waits until the directory lists the offering, then keeps vLLM and the node alive in 45-minute
     cycles across Colab's 60-minute proxy JWT rotation (or exits with `--no-supervise`).

The seller's key comes from `STARCAST_NODE_SECRET`, `STARCAST_NODE_SECRET_FILE`, or `secrets_v2.json`
beside `--deployment-file`. There is no flag for it, because command lines are visible to other
processes. It is never printed or put in code sent to Colab. On the VM it is a mode-0600 file in a
mode-0700 directory, and it is removed when the launch fails, unless channels are left to settle.

`--stop` lets the node settle its channels before the VM goes away. Vouchers that were not settled
are lost with the VM's disk, so prefer it to `colab stop`. While any channel is left, it keeps the VM
and the key: launch the node again so that it can settle, then run `--stop` once more.
"""
from __future__ import annotations

import argparse
import io
import json
import os
import pathlib
import shlex
import shutil
import stat
import subprocess
import sys
import tarfile
import tempfile
import time
import urllib.parse
import urllib.request
from typing import Any, Dict, List, Optional

import colab_cli

REPO_ROOT = pathlib.Path(__file__).resolve().parent.parent
PACKAGES_DIR = REPO_ROOT / "packages"
SHIPPED_PACKAGES = ("starcast-protocol", "starcast-node")
DEPLOYMENT_FILE = "deployment_v2.json"
SECRETS_FILE = "secrets_v2.json"

DEFAULT_SESSION = "starcast-v2"
DEFAULT_GPU = "L4"
COLAB_GPUS = ("T4", "L4", "G4", "H100", "A100")  # `colab new` turns any other name into an A100
DEFAULT_MODEL = "stelterlab/Qwen3-30B-A3B-Instruct-2507-AWQ"
DEFAULT_DISPLAY_MODEL = "Qwen/Qwen3-30B-A3B-Instruct-2507"
DEFAULT_MAX_MODEL_LEN = 24576  # Fits the 24 GiB L4 beside the 15.6 GiB AWQ weights
DEFAULT_TOOL_CALL_PARSER = "hermes"
DEFAULT_CHAIN = "stellar-testnet"
DEFAULT_DEPOSITS_CONTRACT = "CBLJACTFZRF45MKTIQADFEMRZZS33RSIHTQCBHLJOPKU467DNNC55ZZO"
DEFAULT_CHANNELS_CONTRACT = "CDOZEQTPNEVHP4STVYXHUEN7K2WRNS7UQFJ6I2OIVYR4P7DCKDGRLX4S"
DEFAULT_RPC_URL = "https://soroban-testnet.stellar.org"

NODE_VERSION = "v22.24.0"
NODE_SHA256 = "d97f6cf3dcda8aac8401ffc168b0e6b6debb387a10816752e40e4bc88de33fa2"  # linux-x64.tar.xz

REMOTE_TARBALL = "/content/starcast-v2-node.tgz"
REMOTE_SECRET_DIR = "/tmp/starcast-v2-sec"
REMOTE_SECRET_PATH = f"{REMOTE_SECRET_DIR}/seller.secret"
REMOTE_RUN_DIR = "/tmp/starcast-v2-node"
REMOTE_ROOT = "/content/starcast-v2"

NODE_GRACE_SEC = 180  # the node finishes its requests and settles every channel before it exits
VLLM_BOOT_SEC = 900
MAX_LOST_CYCLES = 10
# Exit codes of the supervisor cycle. Trouble with the connection itself gives 1.
EXIT_STOPPING = 3
EXIT_GAVE_UP = 4


class LaunchError(RuntimeError):
    """A step failed in a way that the message explains."""


# ---------------------------------------------------------------------------
# Scripts that run in the Colab kernel. Settings arrive as one JSON literal, `CFG`.
# ---------------------------------------------------------------------------

REMOTE_COMMON = r'''
import hashlib, importlib, importlib.util, json, os, re, shutil, signal, subprocess, sys, tarfile, time, urllib.request

def in_run_dir(name):
    return os.path.join(CFG["run_dir"], name)

def read_text(path):
    try:
        with open(path, encoding="utf-8", errors="replace") as f:
            return f.read()
    except FileNotFoundError:
        return ""

def tail(name, lines=30):
    return "\n".join(read_text(in_run_dir(name + ".log")).splitlines()[-lines:])

def run(cmd, **kwargs):
    done = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, **kwargs)
    if done.returncode != 0:
        raise RuntimeError(f"{cmd[0]} exited with {done.returncode}:\n{done.stdout[-3000:]}")

def alive(name):
    pid = int(read_text(in_run_dir(name + ".pid")) or 0)
    if pid <= 1:
        return False
    # A process that has ended still answers to signals until its parent has waited for it.
    try:
        os.waitpid(pid, os.WNOHANG)
    except ChildProcessError:
        pass
    if read_text(f"/proc/{pid}/stat").rpartition(")")[2].split()[:1] == ["Z"]:
        return False
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False

def signal_group(pid, number):
    try:
        os.killpg(pid, number)
    except (ProcessLookupError, PermissionError):
        pass  # nobody left

def stop(name, grace_sec):
    """SIGTERM, then SIGKILL after `grace_sec`. False if it had to be killed."""
    pid = int(read_text(in_run_dir(name + ".pid")) or 0)
    if pid <= 1:
        return True
    if alive(name):
        signal_group(pid, signal.SIGTERM)
        deadline = time.monotonic() + grace_sec
        while alive(name) and time.monotonic() < deadline:
            time.sleep(0.25)
    clean = not alive(name)
    signal_group(pid, signal.SIGKILL)  # also ends children that outlived it, which would keep the GPU
    os.remove(in_run_dir(name + ".pid"))
    return clean

def spawn(name, cmd, env=None):
    log = in_run_dir(name + ".log")
    if os.path.exists(log):
        os.replace(log, log + ".previous")
    with open(log, "wb") as out:
        process = subprocess.Popen(
            cmd, env=env, stdin=subprocess.DEVNULL, stdout=out, stderr=subprocess.STDOUT, start_new_session=True
        )
    with open(in_run_dir(name + ".pid"), "w", encoding="utf-8") as f:
        f.write(str(process.pid))

def node_bin_dir():
    """Folder of a Node.js that is new enough for starcast-node, or None."""
    for exe in (os.path.join(CFG["node_dir"], "bin", "node"), shutil.which("node")):
        if exe and os.path.exists(exe):
            version = subprocess.check_output([exe, "--version"], text=True).strip().lstrip("v")
            if tuple(int(part) for part in version.split(".")[:2]) >= (22, 12):
                return os.path.dirname(exe)
    return None

def node_env():
    return {**os.environ, "PATH": node_bin_dir() + os.pathsep + os.environ.get("PATH", "")}

def node_cmd():
    cli = os.path.join(CFG["root"], "packages", "starcast-node", "dist", "cli.js")
    return [os.path.join(node_bin_dir(), "node"), cli, "--config", in_run_dir("config.json")]

def spawn_node():
    if not CFG.get("publication_confirmed"):
        raise RuntimeError("Publication needs --publish --confirm-rights")
    spawn("node", node_cmd() + ["--publish", "--confirm-rights"], {**node_env(), "STARCAST_NODE_SECRET_FILE": CFG["secret_path"]})

os.makedirs(CFG["run_dir"], mode=0o700, exist_ok=True)
os.chmod(CFG["run_dir"], 0o700)
'''

REMOTE_SETUP = r'''
stop("node", CFG["node_grace_sec"])  # its files are about to be replaced
if os.path.exists(in_run_dir("stopping")):
    os.remove(in_run_dir("stopping"))

if node_bin_dir() is None:
    name = f"node-{CFG['node_version']}-linux-x64"
    archive = f"/tmp/{name}.tar.xz"
    print(f"[install] Downloading Node.js {CFG['node_version']}...", flush=True)
    run(["curl", "-fsSL", f"https://nodejs.org/dist/{CFG['node_version']}/{name}.tar.xz", "-o", archive])
    with open(archive, "rb") as f:
        found = hashlib.sha256(f.read()).hexdigest()
    if found != CFG["node_sha256"]:
        os.remove(archive)
        raise RuntimeError(f"Node.js SHA-256 mismatch: expected {CFG['node_sha256']}, got {found}")
    unpacked = CFG["node_dir"] + ".tmp"
    shutil.rmtree(unpacked, ignore_errors=True)
    with tarfile.open(archive) as tar:
        tar.extractall(unpacked, filter="data")
    shutil.rmtree(CFG["node_dir"], ignore_errors=True)
    os.replace(os.path.join(unpacked, name), CFG["node_dir"])
    os.remove(archive)

packages = os.path.join(CFG["root"], "packages")
shutil.rmtree(packages, ignore_errors=True)
with tarfile.open(CFG["tarball"]) as tar:
    tar.extractall(CFG["root"], filter="data")
for package in CFG["shipped_packages"]:
    # They come built, and building again would need their dev dependencies.
    run(["npm", "ci", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"],
        cwd=os.path.join(packages, package), env=node_env())
print("[install] starcast-node is ready", flush=True)

importlib.invalidate_caches()
if importlib.util.find_spec("vllm") is None:
    print("[install] Installing vllm...", flush=True)
    run((["uv", "pip", "install", "--system"] if shutil.which("uv") else ["pip", "install"]) + ["-q", "vllm"])
print(f"[weights] Fetching {CFG['model']}...", flush=True)
started = time.monotonic()
run(["python3", "-c", "import sys; from huggingface_hub import snapshot_download; snapshot_download(sys.argv[1])", CFG["model"]])
print(f"[weights] Ready after {time.monotonic() - started:.0f} s", flush=True)
'''

REMOTE_VLLM = r'''
def serving():
    try:
        with urllib.request.urlopen(CFG["vllm_url"] + "/v1/models", timeout=5) as reply:
            return CFG["display_model"] in [model["id"] for model in json.load(reply)["data"]]
    except Exception:
        return False

wanted = json.dumps(CFG["vllm_cmd"])
if alive("vllm") and read_text(in_run_dir("vllm.cmd")) == wanted and serving():
    print("[vllm] Already running with these settings", flush=True)
else:
    stop("vllm", 20)
    spawn("vllm", CFG["vllm_cmd"])
    with open(in_run_dir("vllm.cmd"), "w", encoding="utf-8") as f:
        f.write(wanted)
    started = said = time.monotonic()
    while not serving():
        now = time.monotonic()
        if not alive("vllm"):
            raise RuntimeError("vLLM ended while starting:\n" + tail("vllm"))
        if now - started > CFG["vllm_boot_sec"]:
            raise RuntimeError(f"vLLM was not ready after {CFG['vllm_boot_sec']} s:\n" + tail("vllm"))
        if now - said >= 30:
            said = now
            print(f"[vllm] Still starting ({now - started:.0f} s): {tail('vllm', 1)[:160]}", flush=True)
        time.sleep(2)
    print(f"[vllm] Ready after {time.monotonic() - started:.0f} s", flush=True)
'''

REMOTE_NODE = r'''
with open(in_run_dir("config.json"), "w", encoding="utf-8") as f:
    json.dump(CFG["node_config"], f, indent=2)
stop("node", CFG["node_grace_sec"])

env = {**node_env(), "STARCAST_NODE_SECRET_FILE": CFG["secret_path"]}
check = subprocess.run(node_cmd() + ["--check"], env=env, capture_output=True, text=True, timeout=60)
# It also ends well when vLLM is up but serves something else, so the offering itself has to be there.
offered = json.loads(check.stdout)["offerings"] if check.returncode == 0 else []
if CFG["display_model"] not in [offering["service_id"] for offering in offered]:
    raise RuntimeError(f"starcast-node --check does not offer {CFG['display_model']}:\n{check.stdout}{check.stderr}")
print("[check] starcast-node offers " + json.dumps(offered[0]), flush=True)

spawn_node()
deadline = time.monotonic() + 60
while "Connected to " not in read_text(in_run_dir("node.log")):
    if not alive("node") or time.monotonic() > deadline:
        raise RuntimeError("starcast-node did not connect to the directory:\n" + tail("node"))
    time.sleep(0.5)
print(tail("node"), flush=True)
'''

REMOTE_CYCLE = r'''
restarts = {"vllm": 0, "node": 0}
for tick in range(1, CFG["cycle_ticks"] + 1):
    if os.path.exists(in_run_dir("stopping")):
        print("[supervisor] The node is being stopped", flush=True)
        sys.exit(CFG["exit_stopping"])
    for name in ("vllm", "node"):
        if alive(name):
            continue
        print(f"[supervisor] {name} ended. Its last lines:\n{tail(name, 15)}", flush=True)
        # Another node runs with the same key. Starting this one again would throw that one out.
        refused = name == "node" and "The directory refused this node" in read_text(in_run_dir("node.log"))
        if refused or restarts[name] >= CFG["max_restarts"]:
            print(f"[supervisor] Giving up on {name}", flush=True)
            sys.exit(CFG["exit_gave_up"])
        restarts[name] += 1
        print(f"[supervisor] Restarting {name} ({restarts[name]}/{CFG['max_restarts']})", flush=True)
        stop(name, 0)
        if name == "vllm":
            spawn("vllm", CFG["vllm_cmd"])
        else:
            spawn_node()
    clock = time.strftime("%H:%M:%S UTC", time.gmtime())
    print(f"[supervisor] {clock} tick={tick}/{CFG['cycle_ticks']} restarts={restarts} node: {tail('node', 1)}", flush=True)
    if tick < CFG["cycle_ticks"]:
        time.sleep(CFG["interval_sec"])
'''

REMOTE_STOP = r'''
open(in_run_dir("stopping"), "w").close()  # tells a supervisor to leave the node alone
if alive("node"):
    print("[stop] Waiting for the node to settle its channels...", flush=True)
clean = stop("node", CFG["node_grace_sec"])
print(tail("node", 10), flush=True)

def refuse(error):
    raise error  # a folder that cannot be read may hold channels

# The node deletes a channel's file once it is settled. Whatever is left, however the node ended,
# holds vouchers that only this disk has and only this key can cash.
data_dir = CFG["node_config"]["data_dir"]
left = [
    name
    for _, _, names in (os.walk(data_dir, onerror=refuse) if os.path.exists(data_dir) else ())
    for name in names
    if re.fullmatch(r"[0-9a-f]{64}\.json", name)
]
if left:
    raise RuntimeError(f"{len(left)} channel(s) are not settled yet. The seller key and the VM are kept")
if os.path.exists(CFG["secret_path"]):
    os.remove(CFG["secret_path"])
if not clean:
    raise RuntimeError("The node did not finish in time and was killed; some channels may not be settled")
print("[stop] The node is stopped and the seller's key is removed", flush=True)
'''

REMOTE_PREPARE_SECRET_DIR = r'''
secret_dir = os.path.dirname(CFG["secret_path"])
os.makedirs(secret_dir, mode=0o700, exist_ok=True)
os.chmod(secret_dir, 0o700)
'''

REMOTE_PROTECT_SECRET = r'''
os.chmod(CFG["secret_path"], 0o600)
'''

REMOTE_NODE_LOG = r'''
print(tail("node"), flush=True)
'''


def remote_script(body: str, settings: Dict[str, Any]) -> str:
    return f"import json\nCFG = json.loads({json.dumps(settings)!r})\n{REMOTE_COMMON}\n{body}"


# ---------------------------------------------------------------------------
# Settings
# ---------------------------------------------------------------------------


def build_node_config(args: argparse.Namespace) -> Dict[str, Any]:
    """The config file of `starcast-node`, as `packages/starcast-node/src/config.ts` reads it."""
    return {
        "directory_url": args.directory_url,
        "chain": args.chain,
        "rpc_url": args.rpc_url,
        "channels_contract": args.channels_contract,
        "deposits_contract": args.deposits_contract,
        "data_dir": f"{REMOTE_ROOT}/data",
        "endpoint": {"mode": "tunnel"},
        "plugins": [
            {
                "plugin": "vllm",
                "base_url": "http://127.0.0.1:8000/v1",
                "offerings": [
                    {
                        "service_id": args.display_model,
                        "pricing_nusd": {
                            "input": args.price_input_nusd,
                            "cache_read": args.price_cache_read_nusd,
                            "cache_write": args.price_cache_write_nusd,
                            "output": args.price_output_nusd,
                        },
                    }
                ],
            }
        ],
    }


def build_vllm_command(args: argparse.Namespace) -> List[str]:
    return [
        "python3", "-m", "vllm.entrypoints.openai.api_server",
        "--model", args.model,
        "--served-model-name", args.display_model,
        "--host", "127.0.0.1",
        "--port", "8000",
        "--gpu-memory-utilization", "0.88",
        "--max-model-len", str(args.max_model_len),
        "--max-num-seqs", "4",
        "--enable-prefix-caching",
        # Without this vLLM does not report cached tokens, and buyers pay the full price for them.
        "--enable-prompt-tokens-details",
        "--enable-auto-tool-choice",
        "--tool-call-parser", args.tool_call_parser,
    ]


def remote_settings(args: argparse.Namespace) -> Dict[str, Any]:
    """Everything the remote scripts need. Holds no secret."""
    return {
        "root": REMOTE_ROOT,
        "run_dir": REMOTE_RUN_DIR,
        "secret_path": REMOTE_SECRET_PATH,
        "tarball": REMOTE_TARBALL,
        "shipped_packages": SHIPPED_PACKAGES,
        "node_dir": "/usr/local/node22",
        "node_version": NODE_VERSION,
        "node_sha256": NODE_SHA256,
        "node_grace_sec": NODE_GRACE_SEC,
        "node_config": build_node_config(args),
        "publication_confirmed": args.publish and args.confirm_rights,
        "model": args.model,
        "display_model": args.display_model,
        "vllm_url": "http://127.0.0.1:8000",
        "vllm_cmd": build_vllm_command(args),
        "vllm_boot_sec": VLLM_BOOT_SEC,
        "cycle_ticks": args.cycle_minutes,
        "interval_sec": args.interval_sec,
        "max_restarts": 3,
        "exit_stopping": EXIT_STOPPING,
        "exit_gave_up": EXIT_GAVE_UP,
    }


def read_private_file(path: pathlib.Path) -> str:
    if not path.is_file():
        raise SystemExit(f"Error: {path} does not exist")
    if stat.S_IMODE(path.stat().st_mode) & 0o077:
        raise SystemExit(f"Error: {path} can be read by other users; run: chmod 600 {shlex.quote(str(path))}")
    return path.read_text(encoding="utf-8")


def resolve_seller_secret(args: argparse.Namespace) -> str:
    # Taken out of the environment, so that `colab` and `npm` do not inherit it.
    secret = os.environ.pop("STARCAST_NODE_SECRET", "").strip()
    secret_file = os.environ.get("STARCAST_NODE_SECRET_FILE", "").strip()
    if not secret and secret_file:
        secret = read_private_file(pathlib.Path(secret_file).expanduser()).strip()
    if not secret and args.deployment_file:
        path = pathlib.Path(args.deployment_file).expanduser().with_name(SECRETS_FILE)
        if path.is_file():
            secret = json.loads(read_private_file(path)).get("seller", {}).get("secret", "")
    if not secret:
        raise SystemExit(
            "Error: no seller key. Set STARCAST_NODE_SECRET or STARCAST_NODE_SECRET_FILE, or pass the "
            "--deployment-file of `scripts/deploy_testnet_v2.py --with-seller`."
        )
    return secret


def deployment_defaults(deployment_file: str) -> Dict[str, str]:
    """Flag defaults from `deployment_v2.json`. The path may also name the `secrets_v2.json` beside it."""
    path = pathlib.Path(deployment_file).expanduser()
    if path.name == SECRETS_FILE:
        path = path.with_name(DEPLOYMENT_FILE)
    if not path.is_file():
        raise SystemExit(f"Error: deployment file not found: {path}")
    dep = json.loads(path.read_text(encoding="utf-8"))
    if dep.get("channel_module_active") is False:
        raise SystemExit(
            f"Error: the channels contract in {path} is not active yet. "
            "Run `python3 scripts/deploy_testnet_v2.py --resume` with the same --state-dir first."
        )
    missing = [name for name in ("network", "rpc_url", "deposits_contract", "channels_contract") if not dep.get(name)]
    if missing:
        raise SystemExit(f"Error: {path} has no {', '.join(missing)}")
    return {
        "chain": dep["network"],
        "rpc_url": dep["rpc_url"],
        "deposits_contract": dep["deposits_contract"],
        "channels_contract": dep["channels_contract"],
    }


# ---------------------------------------------------------------------------
# Local preparation
# ---------------------------------------------------------------------------


def _needs_build(package: str) -> bool:
    folder = PACKAGES_DIR / package
    built = folder / "dist" / "index.js"
    if not built.is_file() or not (folder / "node_modules").is_dir():
        return True
    return max(p.stat().st_mtime for p in (folder / "src").rglob("*.ts")) > built.stat().st_mtime


def ensure_built(packages: tuple[str, ...] = SHIPPED_PACKAGES) -> None:
    stale = {name for name in packages if _needs_build(name)}
    if "starcast-node" in stale and _needs_build("starcast-directory"):
        stale.add("starcast-directory")  # a dev dependency of the node, which npm builds in place
    for name in ("starcast-protocol", "starcast-directory", "starcast-node"):
        if name in stale:
            folder = PACKAGES_DIR / name
            # `npm ci` builds the package too.
            cmd = ["npm", "run", "build"] if (folder / "node_modules").is_dir() else ["npm", "ci", "--no-audit", "--no-fund"]
            print(f"[build] {name}: {' '.join(cmd)}", flush=True)
            subprocess.run(cmd, cwd=folder, check=True)


def _packaged_manifest(path: pathlib.Path) -> bytes:
    """`package.json` without its `prepare` script. npm runs that one even with `--ignore-scripts`
    when the package is a `file:` dependency, and it needs the TypeScript compiler."""
    manifest = json.loads(path.read_text(encoding="utf-8"))
    manifest.get("scripts", {}).pop("prepare", None)
    return (json.dumps(manifest, indent=2) + "\n").encode()


def build_tarball(target: pathlib.Path) -> None:
    """Pack what the VM needs to run the node: manifests, lock files and compiled code."""
    with tarfile.open(target, "w:gz") as tar:

        def add(path: pathlib.Path, data: bytes) -> None:
            info = tarfile.TarInfo(path.relative_to(REPO_ROOT).as_posix())
            info.size, info.mode = len(data), 0o644
            tar.addfile(info, io.BytesIO(data))

        for package in SHIPPED_PACKAGES:
            folder = PACKAGES_DIR / package
            add(folder / "package.json", _packaged_manifest(folder / "package.json"))
            add(folder / "package-lock.json", (folder / "package-lock.json").read_bytes())
            for path in sorted((folder / "dist").rglob("*.js")):
                if ".test" not in path.relative_to(folder).parts:
                    add(path, path.read_bytes())


IDENTIFY_SELLER = """
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
const { readNodeConfig } = await import(pathToFileURL(process.argv[1]).href);
const { signer } = readNodeConfig(JSON.parse(readFileSync(0, "utf8")), process.env.STARCAST_NODE_SECRET);
console.log(JSON.stringify({ address: signer.stellarAddress, id: signer.publicKeyHex }));
"""


def identify_seller(node_config: Dict[str, Any], secret: str) -> Dict[str, str]:
    """Check key and config with the node's own reader, and return the seller's `address` and `id`."""
    reader = PACKAGES_DIR / "starcast-node" / "dist" / "config.js"
    done = subprocess.run(
        ["node", "--input-type=module", "-e", IDENTIFY_SELLER, str(reader)],
        input=json.dumps(node_config), env={**os.environ, "STARCAST_NODE_SECRET": secret},
        capture_output=True, text=True,
    )
    if done.returncode != 0:
        reasons = [line for line in done.stderr.splitlines() if "Error:" in line] or done.stderr.splitlines()[-3:]
        raise SystemExit("Error: starcast-node refuses these settings: " + " ".join(reasons).replace(secret, "[redacted]"))
    return json.loads(done.stdout)


def get_json(url: str) -> Any:
    # Cloudflare refuses the default Python user agent.
    request = urllib.request.Request(url, headers={"User-Agent": "starcast-colab-node/1.0", "Accept": "application/json"})
    with urllib.request.urlopen(request, timeout=15) as reply:
        return json.load(reply)


def check_directory(args: argparse.Namespace) -> None:
    url = f"{args.directory_url}/v1/health"
    try:
        chain = get_json(url).get("settlement_chain")
    except (OSError, ValueError) as exc:
        raise SystemExit(f"Error: no answer from the directory at {url}: {exc}") from exc
    if chain != args.chain:
        raise SystemExit(f"Error: the directory at {args.directory_url} is for {chain}, not {args.chain}")


def model_offerings(args: argparse.Namespace) -> List[Dict[str, Any]]:
    query = urllib.parse.urlencode({"model": args.display_model, "limit": 1000})
    return get_json(f"{args.directory_url}/v1/offerings?{query}")["offerings"]


# ---------------------------------------------------------------------------
# Colab steps
# ---------------------------------------------------------------------------


def run_remote(colab: str, session: str, body: str, settings: Dict[str, Any], *, timeout: int = 0) -> int:
    return colab_cli.execute(colab, session, remote_script(body, settings), timeout=timeout).returncode


def remote_step(colab: str, session: str, what: str, body: str, settings: Dict[str, Any]) -> None:
    if run_remote(colab, session, body, settings) != 0:
        raise LaunchError(f"{what} failed on Colab")


def open_session(colab: str, args: argparse.Namespace) -> None:
    for wait in (2, 4, 0):
        state = colab_cli.session_state(colab, args.session)
        if state != "transient_error":
            break
        time.sleep(wait)
    else:
        raise LaunchError(f"`colab status -s {args.session}` gives no clear answer, so no second VM was started")
    if state == "active":
        print(f"[colab] Reusing session `{args.session}`", flush=True)
        free_kernel(colab, args.session)
        return
    for attempt in range(1, args.alloc_retries + 1):
        print(f"[colab] Creating session `{args.session}` ({args.gpu}, attempt {attempt}/{args.alloc_retries})...", flush=True)
        if colab_cli.run([colab, "new", "-s", args.session, "--gpu", args.gpu], check=False).returncode == 0:
            return
        if attempt < args.alloc_retries:
            time.sleep(args.alloc_retry_delay)
    raise LaunchError(f"Colab gave no {args.gpu}. Try again later, or pass another --gpu")


def free_kernel(colab: str, session: str) -> None:
    """End whatever cell is running, such as a supervisor cycle. vLLM and the node keep running."""
    colab_cli.run([colab, "restart-kernel", "-s", session], check=False)


def upload_packages(colab: str, session: str) -> None:
    with tempfile.TemporaryDirectory(prefix="starcast_v2_pkg_") as tmp:
        tarball = pathlib.Path(tmp) / "starcast-v2-node.tgz"
        build_tarball(tarball)
        colab_cli.run([colab, "upload", "-s", session, str(tarball), REMOTE_TARBALL])


def stage_secret(colab: str, session: str, secret: str, settings: Dict[str, Any]) -> None:
    remote_step(colab, session, "Making the key's folder", REMOTE_PREPARE_SECRET_DIR, settings)
    fd, tmp = tempfile.mkstemp(prefix="starcast_v2_sec_")  # created with mode 0600
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            f.write(secret)
        colab_cli.run([colab, "upload", "-s", session, tmp, REMOTE_SECRET_PATH])
    finally:
        os.remove(tmp)
    remote_step(colab, session, "Protecting the key", REMOTE_PROTECT_SECRET, settings)


def stop_node(colab: str, session: str, settings: Dict[str, Any]) -> bool:
    """Let the node settle and end, and remove the seller's key from the VM. False, with the key
    kept, if channels are left."""
    free_kernel(colab, session)
    return run_remote(colab, session, REMOTE_STOP, settings, timeout=NODE_GRACE_SEC + 60) == 0


def wait_until_listed(args: argparse.Namespace, seller_id: str, node_config: Dict[str, Any]) -> Dict[str, Any]:
    """Poll the directory until it lists this seller at the configured price."""
    prices = node_config["plugins"][0]["offerings"][0]["pricing_nusd"]
    print(f"[verify] Waiting for {args.directory_url} to list the offering...", flush=True)
    deadline = time.monotonic() + args.list_timeout
    problem = "it is not in the directory's list"
    while True:
        try:
            for row in model_offerings(args):
                if row["seller_id"] == seller_id and prices.items() <= row["offering"]["pricing_nusd"].items():
                    return row
        except (OSError, ValueError) as exc:
            problem = str(exc)
        if time.monotonic() >= deadline:
            break
        time.sleep(5)
    try:
        health = json.dumps(get_json(f"{args.directory_url}/v1/health"))
    except (OSError, ValueError) as exc:
        health = str(exc)
    raise LaunchError(
        f"The offering was not listed within {args.list_timeout} s: {problem}. The directory only lists a new "
        f"seller after it passed a test. Its health: {health}"
    )


def supervise(colab: str, args: argparse.Namespace, settings: Dict[str, Any]) -> int:
    print(
        f"[supervisor] Watching session `{args.session}` ({args.cycle_minutes} x {args.interval_sec} s per cycle). "
        "Ctrl+C detaches and leaves the VM running.",
        flush=True,
    )
    lost = 0
    while lost < MAX_LOST_CYCLES:
        code = run_remote(colab, args.session, REMOTE_CYCLE, settings)
        if code == 0:
            lost = 0
        elif code == EXIT_STOPPING:
            return 0
        elif code == EXIT_GAVE_UP:
            stop_node(colab, args.session, settings)
            raise LaunchError(f"The node cannot be kept running. The VM still is: {own_command(args, '--stop')}")
        elif colab_cli.session_state(colab, args.session) == "missing":
            raise LaunchError(f"Session `{args.session}` is gone")
        else:
            lost += 1
            print(f"[supervisor] Lost the kernel (exit {code}); connecting again...", flush=True)
            time.sleep(5 * lost)
    raise LaunchError(f"Could not reach session `{args.session}` {MAX_LOST_CYCLES} times in a row; it may still be running")


# ---------------------------------------------------------------------------
# Commands
# ---------------------------------------------------------------------------


def own_command(args: argparse.Namespace, flag: str) -> str:
    return f"python3 scripts/colab_v2_node.py {flag} -s {shlex.quote(args.session)}"


def print_summary(args: argparse.Namespace, seller: Dict[str, str], row: Dict[str, Any]) -> None:
    offering = row["offering"]
    prices = ", ".join(f"{name} {offering['pricing_nusd'][name]}" for name in ("input", "cache_read", "cache_write", "output"))
    log = shlex.quote(f"!tail -n 50 {REMOTE_RUN_DIR}/node.log")
    print(
        f"\n[live] The directory lists this seller\n"
        f"  seller     {seller['address']}\n"
        f"  seller id  {seller['id']}\n"
        f"  model      {offering['service_id']} ({offering['context_length']} tokens of context)\n"
        f"  directory  {args.directory_url}\n"
        f"  price      {prices} (nanodollars per token; 100 is $0.10 per million)\n"
        f"  status     {own_command(args, '--status')} --directory-url {shlex.quote(args.directory_url)}\n"
        f"  node log   echo {log} | colab exec -s {shlex.quote(args.session)}\n"
        f"  stop       {own_command(args, '--stop')}\n",
        flush=True,
    )


def cmd_launch(args: argparse.Namespace) -> int:
    if not (args.publish and args.confirm_rights):
        raise SystemExit("Review the model, pricing, distribution rights and GPU costs before using --publish --confirm-rights.")
    secret = resolve_seller_secret(args)
    settings = remote_settings(args)
    colab = colab_cli.require()
    if not shutil.which("node") or not shutil.which("npm"):
        raise SystemExit("Error: Node.js 22.12 or newer is needed to build and check starcast-node.")
    ensure_built()
    seller = identify_seller(settings["node_config"], secret)
    print(f"[config] Seller {seller['address']}", flush=True)
    check_directory(args)

    open_session(colab, args)
    try:
        upload_packages(colab, args.session)
        print("[setup] Installing Node.js, starcast-node, vLLM and the weights...", flush=True)
        remote_step(colab, args.session, "Setup", REMOTE_SETUP, settings)
        remote_step(colab, args.session, "Starting vLLM", REMOTE_VLLM, settings)
        stage_secret(colab, args.session, secret, settings)
        remote_step(colab, args.session, "Starting starcast-node", REMOTE_NODE, settings)
        try:
            row = wait_until_listed(args, seller["id"], settings["node_config"])
        except LaunchError:
            run_remote(colab, args.session, REMOTE_NODE_LOG, settings, timeout=30)
            raise
    except BaseException:
        print("[cleanup] The launch did not finish; stopping the node and removing the seller's key...", flush=True)
        if not stop_node(colab, args.session, settings):
            print(f"[cleanup] Warning: could not confirm that; the key may still be at {REMOTE_SECRET_PATH}", file=sys.stderr, flush=True)
        print(f"[cleanup] The VM is still running, so a new try starts faster. To end it: {own_command(args, '--stop')}", flush=True)
        raise

    print_summary(args, seller, row)
    if args.no_supervise:
        print(
            "[done] Not supervising. Colab may reclaim an idle VM after about 25 minutes; "
            "run the same command without --no-supervise to keep it.",
            flush=True,
        )
        return 0
    try:
        return supervise(colab, args, settings)
    except KeyboardInterrupt:
        print(f"\n[supervisor] Detached. The VM is still running. To end it: {own_command(args, '--stop')}", flush=True)
        return 0


def cmd_status(args: argparse.Namespace) -> int:
    colab = colab_cli.require()
    found = colab_cli.run([colab, "status", "-s", args.session], check=False).returncode
    colab_cli.run([colab, "usage"], check=False)
    if args.directory_url:
        try:
            rows = model_offerings(args)
        except (OSError, ValueError) as exc:
            raise SystemExit(f"Error: no answer from the directory at {args.directory_url}: {exc}") from exc
        print(f"[directory] {len(rows)} listed for {args.display_model}", flush=True)
        for row in rows:
            print(f"  {row['manifest']['seller_address']} quality={row['quality_score']} tokens_per_sec={row['tokens_per_sec']}", flush=True)
    return found


def cmd_stop(args: argparse.Namespace) -> int:
    colab = colab_cli.require()
    if colab_cli.session_state(colab, args.session) == "missing":
        print(f"[stop] Session `{args.session}` is not running", flush=True)
        return 0
    if not stop_node(colab, args.session, remote_settings(args)):
        raise LaunchError(
            "Could not confirm that the node settled its channels, so the VM is STILL RUNNING. A node that has ended "
            "cannot settle, so start it again first, with the same seller key, contracts and directory as before: "
            f"{own_command(args, '--no-supervise')} ... It loads the channels that are left. Then run --stop again. "
            f"`colab stop -s {shlex.quote(args.session)}` ends the VM anyway; vouchers that were not settled are then lost"
        )
    code = colab_cli.run([colab, "stop", "-s", args.session], check=False).returncode
    colab_cli.run([colab, "usage"], check=False)
    return code


# ---------------------------------------------------------------------------
# CLI Argument Parser
# ---------------------------------------------------------------------------


def int_from(low: int):
    def parse(text: str) -> int:
        value = int(text)
        if value < low:
            raise argparse.ArgumentTypeError(f"must be {low} or more")
        return value

    return parse


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(
        description="Run a Starcast v2 seller node with vLLM on a Google Colab GPU.",
        epilog="The seller's key comes from STARCAST_NODE_SECRET, STARCAST_NODE_SECRET_FILE, "
        f"or {SECRETS_FILE} beside --deployment-file. There is no flag for it.",
        formatter_class=argparse.ArgumentDefaultsHelpFormatter,
    )
    action = p.add_mutually_exclusive_group()
    action.add_argument("--status", action="store_true", help="Show the Colab session and what the directory lists, and exit")
    action.add_argument("--stop", action="store_true", help="Let the node settle its channels, stop the VM, and exit")
    action.add_argument("--no-supervise", action="store_true", help="Exit once the offering is listed")
    p.add_argument("--publish", action="store_true", help="Start a GPU and publish the chosen listing")
    p.add_argument("--confirm-rights", action="store_true", help="Confirm distribution rights and accept the GPU cost")

    p.add_argument("-s", "--session", default=DEFAULT_SESSION, help="Colab session name")
    p.add_argument("--gpu", default=DEFAULT_GPU, choices=COLAB_GPUS, help="Colab GPU")
    p.add_argument("--alloc-retries", type=int_from(1), default=2, help="Tries to get a GPU")
    p.add_argument("--alloc-retry-delay", type=int_from(0), default=20, help="Seconds between those tries")

    p.add_argument("--model", default=DEFAULT_MODEL, help="Hugging Face model that vLLM loads")
    p.add_argument("--display-model", default=DEFAULT_DISPLAY_MODEL, help="Model name that buyers see")
    p.add_argument("--max-model-len", type=int_from(1), default=DEFAULT_MAX_MODEL_LEN, help="vLLM context length")
    p.add_argument("--tool-call-parser", default=DEFAULT_TOOL_CALL_PARSER, help="vLLM tool call parser")

    p.add_argument("--directory-url", default=os.environ.get("STARCAST_DIRECTORY_URL"), help="Directory to sell through (or STARCAST_DIRECTORY_URL)")
    p.add_argument("--deployment-file", default=os.environ.get("STARCAST_V2_DEPLOYMENT_FILE"), help=f"{DEPLOYMENT_FILE} of scripts/deploy_testnet_v2.py: contracts, and the seller's key beside it")
    p.add_argument("--chain", default=DEFAULT_CHAIN, choices=("stellar-testnet", "stellar-mainnet"), help="Settlement chain")
    p.add_argument("--deposits-contract", default=DEFAULT_DEPOSITS_CONTRACT, help="starcast-deposits contract")
    p.add_argument("--channels-contract", default=DEFAULT_CHANNELS_CONTRACT, help="starcast-channels contract")
    p.add_argument("--rpc-url", default=DEFAULT_RPC_URL, help="Soroban RPC")

    p.add_argument("--price-input-nusd", type=int_from(0), default=100, help="Nanodollars per input token")
    p.add_argument("--price-cache-read-nusd", type=int_from(0), default=10, help="Nanodollars per cached input token")
    p.add_argument("--price-cache-write-nusd", type=int_from(0), default=100, help="Nanodollars per input token written to a cache")
    p.add_argument("--price-output-nusd", type=int_from(0), default=350, help="Nanodollars per output token")

    p.add_argument("--list-timeout", type=int_from(0), default=600, help="Seconds to wait for the directory to list the offering")
    p.add_argument("--cycle-minutes", type=int_from(1), default=45, help="Checks per supervisor cycle; each cycle gets a new Colab proxy token")
    p.add_argument("--interval-sec", type=int_from(1), default=60, help="Seconds between those checks")
    return p


def parse_args(argv: Optional[List[str]] = None) -> argparse.Namespace:
    parser = build_parser()
    args = parser.parse_args(argv)
    if args.stop or args.status:
        args.directory_url = (args.directory_url or "").rstrip("/")
        return args
    if args.deployment_file:
        # As defaults, so that flags still win.
        parser.set_defaults(**deployment_defaults(args.deployment_file))
        args = parser.parse_args(argv)
    if not args.directory_url:
        parser.error("--directory-url or STARCAST_DIRECTORY_URL is needed")
    args.directory_url = args.directory_url.rstrip("/")
    testnet = {DEFAULT_DEPOSITS_CONTRACT, DEFAULT_CHANNELS_CONTRACT, DEFAULT_RPC_URL}
    if args.chain != DEFAULT_CHAIN and testnet & {args.deposits_contract, args.channels_contract, args.rpc_url}:
        parser.error(f"--chain {args.chain} needs its own --deposits-contract, --channels-contract and --rpc-url")
    return args


def main(argv: Optional[List[str]] = None) -> int:
    args = parse_args(argv)
    os.environ.pop("COLAB_CLI_PUBLIC_API", None)  # `colab exec` loses its connection with it
    if args.stop or args.status:
        os.environ.pop("STARCAST_NODE_SECRET", None)  # not needed here, and `colab` would inherit it
    try:
        if args.stop:
            return cmd_stop(args)
        return cmd_status(args) if args.status else cmd_launch(args)
    except (LaunchError, subprocess.CalledProcessError) as exc:
        print(f"Error: {exc}", file=sys.stderr, flush=True)
        return 1
    except KeyboardInterrupt:
        return 130


if __name__ == "__main__":
    raise SystemExit(main())
