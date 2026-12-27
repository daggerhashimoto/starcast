"""The `colab` CLI (`google-colab-cli`), for `colab_v2_node.py`."""

from __future__ import annotations

import shutil
import subprocess
from typing import List

_SESSION_MISSING = ("not found", "no active", "does not exist", "stopped", "terminated", "unknown session")


def require() -> str:
    colab_bin = shutil.which("colab")
    if not colab_bin:
        raise SystemExit("Error: `colab` CLI not found in PATH. Install with `uv tool install google-colab-cli`.")
    return colab_bin


def run(cmd: List[str], *, check: bool = True) -> subprocess.CompletedProcess[str]:
    return subprocess.run(cmd, text=True, check=check)


def execute(colab_bin: str, session: str, code: str, *, timeout: int = 0) -> subprocess.CompletedProcess[str]:
    """Run Python on the VM. The code goes over stdin, so other processes here cannot read it."""
    return subprocess.run(
        [colab_bin, "exec", "-s", session, "--timeout", str(timeout)], input=code, text=True, check=False
    )


def session_state(colab_bin: str, session: str) -> str:
    """'active', 'missing', or 'transient_error' if `colab status` gives no clear answer."""
    try:
        proc = subprocess.run(
            [colab_bin, "status", "-s", session], text=True, capture_output=True, timeout=30, check=False
        )
    except subprocess.TimeoutExpired:
        return "transient_error"
    if proc.returncode == 0:
        return "active"
    said = f"{proc.stdout}\n{proc.stderr}".lower()
    return "missing" if any(needle in said for needle in _SESSION_MISSING) else "transient_error"
