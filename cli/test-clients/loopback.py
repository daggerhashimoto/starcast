"""Use only the private wheel target and the test listener, with no inherited proxy."""

import os
import sys
from pathlib import Path


def local_only(event, args):
    if event == "socket.connect" and args[1][:2] != ("127.0.0.1", int(os.environ["SDK_PORT"])):
        raise RuntimeError("Only the local Starcast fixture may receive SDK traffic")


sys.addaudithook(local_only)
sys.path.insert(0, str(Path.cwd().parent / "python"))
sys.path.insert(0, str(Path.cwd()))
