#!/usr/bin/env python3
"""Offline tests for `deploy_testnet_v2.py` and `colab_v2_node.py`.

Run with `python3 -m unittest scripts/test_v2_scripts.py`. Nothing here reaches Colab or a ledger:
`colab` and `stellar` are stand-ins. The node, its config reader and the directory are the real ones
from `packages/`, which are built first if needed.
"""
from __future__ import annotations

import contextlib
import io
import json
import os
import pathlib
import re
import secrets
import shutil
import socket
import stat
import subprocess
import sys
import tarfile
import tempfile
import time
import unittest
from typing import Any, Dict, List, Optional
from unittest.mock import patch

SCRIPTS_DIR = pathlib.Path(__file__).resolve().parent
REPO_ROOT = SCRIPTS_DIR.parent
sys.path.insert(0, str(SCRIPTS_DIR))

import colab_v2_node as colab  # noqa: E402
import deploy_testnet_v2 as deploy  # noqa: E402
import stellar_cli  # noqa: E402

ADMIN = "GDOLDCSQMBTUFDIKY5W6AXVOEWAM7NH5BYZV2LEOVY4V5Y4USK4M3SGV"
DIRECTORY = "https://directory.example.com"
OWN_ENV = (
    "STARCAST_NODE_SECRET", "STARCAST_NODE_SECRET_FILE", "STARCAST_DIRECTORY_URL",
    "STARCAST_V2_DEPLOYMENT_FILE", "STARCAST_V2_STATE_DIR", "STELLAR_IDENTITY", "CARGO_TARGET_DIR",
    "STELLAR_NETWORK", "STELLAR_NETWORK_PASSPHRASE", "STELLAR_RPC_URL",
    "SOROBAN_NETWORK", "SOROBAN_NETWORK_PASSPHRASE", "SOROBAN_RPC_URL",
)


def new_secret() -> str:
    return stellar_cli.encode_strkey(18 << 3, secrets.token_bytes(32))


def mode_of(path: pathlib.Path) -> int:
    return stat.S_IMODE(path.stat().st_mode)


class ScriptTest(unittest.TestCase):
    """A temporary folder, and an environment without this machine's own settings."""

    def setUp(self) -> None:
        self.tmp = pathlib.Path(self.enterContext(tempfile.TemporaryDirectory(prefix="starcast_v2_test_"))).resolve()
        self.enterContext(patch.dict(os.environ))
        for name in OWN_ENV:
            os.environ.pop(name, None)

    def quiet(self) -> io.StringIO:
        """Collect what the script prints from here on."""
        out = io.StringIO()
        self.enterContext(contextlib.redirect_stdout(out))
        self.enterContext(contextlib.redirect_stderr(out))
        return out

    def write_state(self, *, active: bool = True, secret: Optional[str] = None, **changes: Any) -> pathlib.Path:
        """A state folder as `deploy_testnet_v2.py` leaves it. Returns the deployment file."""
        dep = {
            "network": "stellar-testnet",
            "rpc_url": "https://rpc.example.com",
            "deposits_contract": "C" + "D" * 55,
            "channels_contract": "C" + "E" * 55,
            "channel_module_active": active,
            **changes,
        }
        path = self.tmp / "deployment_v2.json"
        path.write_text(json.dumps(dep), encoding="utf-8")
        if secret:
            deploy.write_private(self.tmp / "secrets_v2.json", json.dumps({"seller": {"public": ADMIN, "secret": secret}}))
        return path


# ---------------------------------------------------------------------------
# deploy_testnet_v2.py
# ---------------------------------------------------------------------------


class FakeLedger:
    """Stands in for the `stellar` CLI: just enough of both contracts to deploy, admit and verify."""

    def __init__(self, seller_secret: str) -> None:
        self.seller_secret = seller_secret
        self.calls: List[List[str]] = []
        self.configs: Dict[str, Dict[str, Any]] = {}
        self.pending: Optional[Dict[str, Any]] = None
        self.authorized = False
        self.locked_tries = 0  # how many activations the timelock still refuses
        self.refuse_with: Optional[int] = None  # the `DepositsError` of the next activation
        self.trustline = True
        self.environments: List[Dict[str, str]] = []

    def run(self, args: List[str], **_kw: Any) -> str:
        self.calls.append(args)
        self.environments.append({k: v for k, v in os.environ.items() if k.startswith(("STELLAR_", "SOROBAN_"))})
        if args[:2] == ["keys", "address"]:
            return ADMIN if args[2] != "seller" else "G" + "S" * 55
        if args[:2] == ["keys", "show"]:
            assert args[2] == "seller", "the admin's key must stay in the stellar CLI"
            return self.seller_secret
        if args[:2] == ["keys", "generate"]:
            return ""
        call = args[args.index("--") + 1:]
        if args[:2] == ["contract", "deploy"]:
            config = {k.removeprefix("--"): int(v) if v.isdigit() else v for k, v in zip(call[::2], call[1::2])}
            contract_id = "C" + str(len(self.configs)) * 55
            self.configs[contract_id] = config
            return contract_id
        assert args[:2] == ["contract", "invoke"], args
        name = call[0]
        if name in ("get_config", "is_authorized_module", "get_pending_module", "balance"):
            assert "--send=no" in args, f"{name} must not send a transaction"
        if name == "get_config":
            return json.dumps(self.configs[args[args.index("--id") + 1]])
        if name == "is_authorized_module":
            return json.dumps(self.authorized)
        if name == "get_pending_module":
            return json.dumps(self.pending)
        if name == "balance":
            if not self.trustline:
                raise RuntimeError("stellar contract invoke failed:\nHostError: Error(Contract, #13)")
            return json.dumps("0")
        if name == "propose_channel_module":
            self.pending = {"activate_at_ledger": 1_000, "expires_at_ledger": 18_280, "wasm_hash": "ab" * 32}
            return "1000"
        assert name == "activate_channel_module" and self.pending is not None
        if self.refuse_with is not None:
            code, self.refuse_with = self.refuse_with, None
            raise RuntimeError(f"stellar contract invoke failed:\nHostError: Error(Contract, #{code})")
        if self.locked_tries > 0:
            self.locked_tries -= 1
            raise RuntimeError("stellar contract invoke failed:\nHostError: Error(Contract, #11)")
        self.authorized, self.pending = True, None
        return "null"

    def called(self) -> List[str]:
        """The contract functions that were called, in order."""
        return [c[c.index("--") + 1] for c in self.calls if c[:2] == ["contract", "invoke"]]


class DeployTest(ScriptTest):
    def setUp(self) -> None:
        super().setUp()
        self.secret = new_secret()
        self.ledger = FakeLedger(self.secret)
        self.funded: List[str] = []
        self.trustlines: List[tuple[str, str]] = []
        self.audited: List[List[str]] = []
        self.wasm_dir = self.tmp / "wasm"
        self.wasm_dir.mkdir()
        for name in ("starcast_deposits", "starcast_channels"):
            (self.wasm_dir / f"{name}.wasm").write_bytes(name.encode())
        self.state_dir = self.tmp / "state"

        def add_trustline(_label: str, address: str, signer: str) -> None:
            self.trustlines.append((address, signer))

        self.enterContext(patch.object(stellar_cli, "run", self.ledger.run))
        self.enterContext(patch.object(stellar_cli, "fund_friendbot", self.funded.append))
        self.enterContext(patch.object(stellar_cli, "ensure_usdc_trustline", add_trustline))
        self.enterContext(patch.object(deploy.subprocess, "run", lambda cmd, **_kw: self.audited.append(cmd)))
        self.enterContext(patch.object(deploy.time, "sleep", lambda _s: None))
        self.out = self.quiet()

    def main(self, *flags: str) -> Dict[str, Any]:
        argv = ["--state-dir", str(self.state_dir), "--wasm-dir", str(self.wasm_dir), *flags]
        self.assertEqual(deploy.main(argv), 0)
        return json.loads((self.state_dir / "deployment_v2.json").read_text(encoding="utf-8"))

    def test_deploys_admits_and_verifies_with_the_testnet_defaults(self) -> None:
        dep = self.main()
        deposits, channels = self.ledger.configs.values()
        usdc = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA"
        self.assertEqual(deposits, {"admin": ADMIN, "token": usdc, "pending_module_delay": 0})
        self.assertEqual(channels, {
            "admin": ADMIN, "deposits_contract": dep["deposits_contract"], "treasury": ADMIN,
            "protocol_fee_bps": 250, "close_timeout_ledgers": 180, "max_session_ttl_ledgers": 17_280,
        })
        self.assertEqual(self.ledger.called(), [
            "is_authorized_module", "get_pending_module", "propose_channel_module", "activate_channel_module",
            "get_config", "get_config", "is_authorized_module",
        ])
        self.assertIs(dep["channel_module_active"], True)
        self.assertEqual(self.trustlines, [(ADMIN, "bitsoroban-deployer")])  # or its fees stay in custody
        self.assertEqual((dep["schema"], dep["network"], dep["rpc_url"]),
                         ("starcast-testnet-v2/1", "stellar-testnet", "https://soroban-testnet.stellar.org"))
        self.assertEqual([pathlib.Path(p).name for p in self.audited[0][1:]],
                         ["audit_wasm_no_floats.py", "starcast_deposits.wasm", "starcast_channels.wasm"])
        self.assertNotIn("seller_public_key", dep)
        self.assertFalse((self.state_dir / "secrets_v2.json").exists())

    def test_seller_key_is_private_never_shown_and_kept_on_the_next_run(self) -> None:
        dep = self.main("--with-seller")
        path = self.state_dir / "secrets_v2.json"
        seller = json.loads(path.read_text(encoding="utf-8"))["seller"]
        self.assertEqual(seller, {"public": "G" + "S" * 55, "secret": self.secret})
        self.assertEqual((mode_of(path), mode_of(self.state_dir)), (0o600, 0o700))
        self.assertEqual(dep["seller_public_key"], seller["public"])
        self.assertEqual(self.funded, [seller["public"]])
        self.assertIn((seller["public"], self.secret), self.trustlines)

        self.ledger.seller_secret = new_secret()  # what another `keys generate` would return
        self.ledger.authorized = False
        self.main("--with-seller")
        self.assertEqual(json.loads(path.read_text(encoding="utf-8"))["seller"], seller)
        self.ledger.authorized = False
        self.assertEqual(self.main()["seller_public_key"], seller["public"])

        shown = self.out.getvalue() + (self.state_dir / "deployment_v2.json").read_text(encoding="utf-8")
        self.assertNotIn(self.secret, shown)
        self.assertFalse([c for c in self.ledger.calls if self.secret in " ".join(c)], "secret on a command line")

    def test_a_new_deployment_keeps_the_manifest_of_the_last_one(self) -> None:
        first = self.main()
        self.ledger.authorized = False
        second = self.main()
        self.assertNotEqual(first["deposits_contract"], second["deposits_contract"])
        (kept,) = self.state_dir.glob("deployment_v2.*.json")
        self.assertEqual(json.loads(kept.read_text(encoding="utf-8"))["deposits_contract"], first["deposits_contract"])

    def test_a_long_timelock_is_left_pending_and_resumed(self) -> None:
        self.ledger.locked_tries = 1
        dep = self.main("--pending-module-delay", "17280")
        self.assertIs(dep["channel_module_active"], False)
        self.assertIn("--resume", self.out.getvalue())
        self.assertIn("from ledger 1000 to 18280", self.out.getvalue())
        with self.assertRaisesRegex(SystemExit, "not active yet"):
            colab.deployment_defaults(str(self.state_dir / "deployment_v2.json"))

        self.ledger.calls.clear()
        self.assertIs(self.main("--resume")["channel_module_active"], True)
        self.assertNotIn("propose_channel_module", self.ledger.called())  # that would restart the timelock
        self.assertEqual(len(self.ledger.configs), 2, "a resumed run deploys nothing")

    def test_a_short_timelock_is_waited_for(self) -> None:
        self.ledger.locked_tries = 3
        self.assertIs(self.main("--pending-module-delay", "5")["channel_module_active"], True)
        self.assertEqual(self.ledger.called().count("activate_channel_module"), 4)

    def test_an_expired_proposal_is_made_again(self) -> None:
        self.ledger.locked_tries = 1
        self.main("--pending-module-delay", "17280")
        self.ledger.calls.clear()
        self.ledger.refuse_with = 21
        self.ledger.locked_tries = 1  # the timelock starts over
        self.assertIs(self.main("--resume")["channel_module_active"], False)
        self.assertEqual(self.ledger.called()[:6], [
            "is_authorized_module", "get_pending_module", "activate_channel_module",
            "propose_channel_module", "activate_channel_module", "get_pending_module",
        ])
        self.assertIn("expired", self.out.getvalue())
        self.assertIs(self.main("--resume")["channel_module_active"], True)

    def test_a_module_whose_code_changed_is_not_proposed_again(self) -> None:
        self.ledger.refuse_with = 22
        with self.assertRaisesRegex(SystemExit, "changed after it was proposed"):
            self.main()
        self.assertEqual(self.ledger.called().count("propose_channel_module"), 1)
        self.assertFalse(self.ledger.authorized)

    MAINNET = ("--network", "mainnet", "--pending-module-delay", "17280")

    def test_mainnet_needs_a_real_timelock_an_rpc_server_and_no_friendbot(self) -> None:
        rpc = ("--rpc-url", "https://rpc.example.com")
        for flags, message in (
            (("--network", "mainnet", *rpc), "at least 17280"),
            (("--network", "mainnet", "--pending-module-delay", "0", *rpc), "at least 17280"),
            (("--network", "mainnet", "--pending-module-delay", "17279", *rpc), "at least 17280"),
            (self.MAINNET, "needs --rpc-url"),
            ((*self.MAINNET, *rpc, "--with-seller"), "Friendbot"),
            (rpc, "is for --network mainnet"),
            (("--network", "futurenet"), "invalid choice"),
        ):
            with self.subTest(flags), self.assertRaises(SystemExit):
                self.main(*flags)
            self.assertIn(message, self.out.getvalue().splitlines()[-1])
        self.assertEqual(self.ledger.calls, [])
        self.assertFalse(self.state_dir.exists())

    def test_mainnet_never_touches_testnet(self) -> None:
        self.main("--with-seller")
        self.ledger.__init__(self.secret)
        self.trustlines.clear()
        self.funded.clear()
        self.ledger.locked_tries = 1
        os.environ["STELLAR_RPC_URL"] = "https://rpc.example.com"
        dep = self.main(*self.MAINNET)
        usdc = "CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75"
        passphrase = "Public Global Stellar Network ; September 2015"
        self.assertEqual((dep["schema"], dep["network"], dep["network_passphrase"], dep["rpc_url"], dep["token_contract_id"]),
                         ("starcast-mainnet-v2/1", "stellar-mainnet", passphrase, "https://rpc.example.com", usdc))
        self.assertEqual(self.ledger.configs[dep["deposits_contract"]],
                         {"admin": ADMIN, "token": usdc, "pending_module_delay": 17_280})
        self.assertIs(dep["channel_module_active"], False)
        self.assertEqual((self.trustlines, self.funded), ([], []), "nothing is signed for the treasury on Mainnet")
        self.assertNotIn("seller_public_key", dep, "the seller in this folder is a Testnet one")

        self.assertIs(self.main("--resume")["channel_module_active"], True)
        on_chain = [c[:c.index("--")] for c in self.ledger.calls if c[0] == "contract"]
        self.assertGreater(len(on_chain), 10)
        for call in on_chain:
            self.assertNotIn("--network", call)
            self.assertEqual(call[call.index("--rpc-url") + 1], "https://rpc.example.com")
            self.assertEqual(call[call.index("--network-passphrase") + 1], passphrase)

    def test_mainnet_stops_before_deploying_without_a_trustline(self) -> None:
        self.ledger.trustline = False
        with self.assertRaisesRegex(SystemExit, "needs a USDC trustline"):
            self.main(*self.MAINNET, "--rpc-url", "https://rpc.example.com")
        self.assertEqual(self.ledger.configs, {})

    def test_the_shells_network_settings_cannot_redirect_a_run(self) -> None:
        for prefix in ("STELLAR", "SOROBAN"):  # the CLI reads the older names as well
            os.environ.update({f"{prefix}_NETWORK": "mainnet", f"{prefix}_RPC_URL": "https://rpc.example.com",
                               f"{prefix}_NETWORK_PASSPHRASE": "Public Global Stellar Network ; September 2015"})
        self.assertEqual(self.main()["network"], "stellar-testnet")
        for environment in self.ledger.environments:
            self.assertLessEqual(set(environment), {"STELLAR_INCLUSION_FEE"})
        for call in self.ledger.calls:
            if call[0] == "contract":
                self.assertEqual(call[call.index("--network") + 1], "testnet")

    def test_a_contract_with_another_config_fails(self) -> None:
        dep = self.main()
        with self.assertRaisesRegex(RuntimeError, "expected"):
            deploy.verify_deployment({**dep, "protocol_fee_bps": 100})
        self.ledger.authorized = False
        with self.assertRaisesRegex(RuntimeError, "is_authorized_module"):
            deploy.verify_deployment(dep)

    def test_settings_that_the_contract_refuses_are_refused_first(self) -> None:
        for flags in (["--protocol-fee-bps", "501"], ["--close-timeout-ledgers", "59"], ["--close-timeout-ledgers", "721"],
                      ["--max-session-ttl-ledgers", "0"], ["--max-session-ttl-ledgers", "51841"], ["--pending-module-delay", "-1"],
                      ["--pending-module-delay", "518401"], ["--pending-module-delay", "4294967295"]):
            with self.subTest(flags), self.assertRaises(SystemExit):
                deploy.parse_args(flags)
        for flags in (["--close-timeout-ledgers", "60"], ["--close-timeout-ledgers", "720"],
                      ["--max-session-ttl-ledgers", "1"], ["--max-session-ttl-ledgers", "51840"],
                      ["--pending-module-delay", "0"], ["--pending-module-delay", "518400"]):
            with self.subTest(flags):
                deploy.parse_args(flags)

    def test_builds_both_packages_with_the_rustup_toolchain_first(self) -> None:
        runs: List[tuple[List[str], Dict[str, str]]] = []
        with patch.object(deploy.subprocess, "run", lambda cmd, *, env, **_kw: runs.append((cmd, env))):
            wasm_dir = deploy.build_wasms()
        self.assertEqual([cmd for cmd, _ in runs], [
            ["stellar", "contract", "build", "--package", name] for name in ("starcast-deposits", "starcast-channels")
        ])
        self.assertEqual(runs[0][1]["PATH"].split(os.pathsep)[0], str(pathlib.Path.home() / ".cargo" / "bin"))
        self.assertEqual(wasm_dir, REPO_ROOT / "target" / "wasm32v1-none" / "release")


# ---------------------------------------------------------------------------
# colab_v2_node.py
# ---------------------------------------------------------------------------


class TrustlineTest(ScriptTest):
    """What `stellar_cli.ensure_usdc_trustline` runs, with a `stellar` that only answers."""

    SIGNER = "S" + "B" * 55

    def add(self, *trustline: bool) -> List[tuple[List[str], Optional[str], Optional[Dict[str, str]]]]:
        """The commands it ran. `trustline` says whether there is one, each time that it looks."""
        calls: List[tuple[List[str], Optional[str], Optional[Dict[str, str]]]] = []
        answers = list(trustline)

        def run(args: List[str], *, retries: int = 5, stdin: Optional[str] = None,
                env: Optional[Dict[str, str]] = None) -> str:
            calls.append((args, stdin, env))
            if args[:2] == ["contract", "invoke"] and not answers.pop(0):
                raise RuntimeError("stellar contract invoke failed:\nHostError: Error(Contract, #13)")
            return f"xdr-{len(calls)}"

        self.quiet()
        with patch.object(stellar_cli, "run", run):
            stellar_cli.ensure_usdc_trustline("seller", ADMIN, self.SIGNER)
        return calls

    def test_one_operation_signed_without_showing_the_key(self) -> None:
        calls = self.add(False, True)
        self.assertEqual([args[:3] for args, _, _ in calls], [
            ["contract", "invoke", "--id"], ["tx", "new", "change-trust"], ["tx", "sign", "--network"],
            ["tx", "send", "--network"], ["contract", "invoke", "--id"],
        ])
        new = calls[1][0]
        self.assertEqual(new[new.index("--line") + 1], stellar_cli.TESTNET_USDC_ASSET)
        self.assertEqual(new[new.index("--source-account") + 1], ADMIN)
        self.assertEqual([stdin for _, stdin, _ in calls], [None, None, "xdr-2", "xdr-3", None])
        self.assertNotIn(self.SIGNER, json.dumps([args for args, _, _ in calls]))
        self.assertEqual([(env or {}).get("STELLAR_SIGN_WITH_KEY") for _, _, env in calls], [None, None, self.SIGNER, None, None])

    def test_sends_nothing_when_there_is_one(self) -> None:
        self.assertEqual(len(self.add(True)), 1)

    def test_fails_when_it_did_not_help(self) -> None:
        with self.assertRaisesRegex(RuntimeError, "seller .* still has no USDC trustline"):
            self.add(False, False)


class SettingsTest(ScriptTest):
    def test_defaults(self) -> None:
        args = colab.parse_args(["--directory-url", DIRECTORY + "/"])
        self.assertEqual((args.session, args.gpu, args.max_model_len, args.tool_call_parser, args.chain),
                         ("starcast-v2", "L4", 24576, "hermes", "stellar-testnet"))
        self.assertEqual((args.cycle_minutes, args.interval_sec), (45, 60))
        config = colab.build_node_config(args)
        self.assertEqual(config["directory_url"], DIRECTORY)
        # Those that `starcast-node sell` uses. A seller on other contracts cannot be paid by anybody.
        node_defaults = (REPO_ROOT / "packages/starcast-node/src/sell.ts").read_text(encoding="utf-8")
        for contract in ("deposits_contract", "channels_contract"):
            self.assertIn(f'"{config[contract]}"', node_defaults)
        self.assertEqual(config["rpc_url"], "https://soroban-testnet.stellar.org")
        self.assertEqual(config["plugins"][0]["offerings"], [{
            "service_id": "Qwen/Qwen3-30B-A3B-Instruct-2507",
            "pricing_nusd": {"input": 100, "cache_read": 10, "cache_write": 100, "output": 350},
        }])
        command = colab.build_vllm_command(args)
        flags = dict(zip(command[3::1], command[4::1]))
        self.assertEqual(flags["--model"], "stelterlab/Qwen3-30B-A3B-Instruct-2507-AWQ")
        self.assertEqual(flags["--served-model-name"], "Qwen/Qwen3-30B-A3B-Instruct-2507")
        self.assertEqual((flags["--host"], flags["--port"]), ("127.0.0.1", "8000"))
        self.assertEqual((flags["--max-model-len"], flags["--tool-call-parser"]), ("24576", "hermes"))
        self.assertIn("--enable-auto-tool-choice", command)
        self.assertIn("--enable-prompt-tokens-details", command)

    def test_directory_url_is_needed_to_launch_only(self) -> None:
        self.quiet()
        with self.assertRaises(SystemExit):
            colab.parse_args([])
        os.environ["STARCAST_DIRECTORY_URL"] = DIRECTORY
        self.assertEqual(colab.parse_args([]).directory_url, DIRECTORY)
        del os.environ["STARCAST_DIRECTORY_URL"]
        self.assertTrue(colab.parse_args(["--stop"]).stop)
        self.assertTrue(colab.parse_args(["--status", "-s", "other"]).status)

    def test_deployment_file_sets_the_contracts_and_flags_win(self) -> None:
        dep_file = self.write_state(secret=new_secret())
        for path in (dep_file, dep_file.with_name("secrets_v2.json")):
            args = colab.parse_args(["--directory-url", DIRECTORY, "--deployment-file", str(path)])
            self.assertEqual((args.deposits_contract, args.channels_contract, args.rpc_url),
                             ("C" + "D" * 55, "C" + "E" * 55, "https://rpc.example.com"))
        args = colab.parse_args(["--directory-url", DIRECTORY, "--deployment-file", str(dep_file), "--rpc-url", "https://mine.example.com"])
        self.assertEqual(args.rpc_url, "https://mine.example.com")
        with self.assertRaisesRegex(SystemExit, "not found"):
            colab.parse_args(["--directory-url", DIRECTORY, "--deployment-file", str(self.tmp / "none.json")])
        with self.assertRaisesRegex(SystemExit, "has no channels_contract"):
            colab.deployment_defaults(str(self.write_state(channels_contract=None)))

    def test_unknown_gpus_and_testnet_contracts_on_mainnet_are_refused(self) -> None:
        self.quiet()
        for flags in (["--gpu", "L40"], ["--chain", "stellar-mainnet"], ["--price-input-nusd", "-1"], ["--stop", "--status"]):
            with self.subTest(flags), self.assertRaises(SystemExit):
                colab.parse_args(["--directory-url", DIRECTORY, *flags])

    def test_seller_key_sources_in_order(self) -> None:
        by_env, by_file, by_deployment = new_secret(), new_secret(), new_secret()
        dep_file = self.write_state(secret=by_deployment)
        key_file = self.tmp / "seller.key"
        deploy.write_private(key_file, by_file + "\n")
        args = colab.parse_args(["--directory-url", DIRECTORY, "--deployment-file", str(dep_file)])

        os.environ.update(STARCAST_NODE_SECRET=by_env, STARCAST_NODE_SECRET_FILE=str(key_file))
        self.assertEqual(colab.resolve_seller_secret(args), by_env)
        self.assertNotIn("STARCAST_NODE_SECRET", os.environ, "colab and npm would inherit it")
        self.assertEqual(colab.resolve_seller_secret(args), by_file)
        key_file.chmod(0o644)
        with self.assertRaisesRegex(SystemExit, "chmod 600"):
            colab.resolve_seller_secret(args)
        del os.environ["STARCAST_NODE_SECRET_FILE"]
        self.assertEqual(colab.resolve_seller_secret(args), by_deployment)
        with self.assertRaisesRegex(SystemExit, "no seller key"):
            colab.resolve_seller_secret(colab.parse_args(["--directory-url", DIRECTORY]))

    def test_no_flag_takes_a_secret(self) -> None:
        flags = [flag for action in colab.build_parser()._actions for flag in action.option_strings]
        self.assertFalse([flag for flag in flags if re.search("secret|key|seed", flag)])

    def test_launch_needs_publication_and_rights_before_resolving_a_key_or_allocating_a_gpu(self) -> None:
        for selected in ([], ["--publish"], ["--confirm-rights"]):
            with self.subTest(selected), patch.object(colab, "resolve_seller_secret") as secret:
                args = colab.parse_args(["--directory-url", DIRECTORY, *selected])
                with self.assertRaisesRegex(SystemExit, "--publish --confirm-rights"):
                    colab.cmd_launch(args)
                secret.assert_not_called()


class PackagingTest(ScriptTest):
    def fake_packages(self) -> pathlib.Path:
        """Package folders as they look on a developer's machine, with things that must not be shipped."""
        packages = self.tmp / "packages"
        for name in ("starcast-protocol", "starcast-directory", "starcast-node"):
            folder = packages / name
            for path in ("src/index.ts", "dist/index.js", "dist/plugins/index.js", "dist/index.d.ts", "dist/.test/test/a.test.js",
                         "node_modules/ws/index.js", ".env", "secrets_v2.json", "seller.key", "package-lock.json"):
                (folder / path).parent.mkdir(parents=True, exist_ok=True)
                (folder / path).write_text("{}", encoding="utf-8")
            (folder / "package.json").write_text(json.dumps({"name": name, "scripts": {"prepare": "tsc", "build": "tsc"}}), encoding="utf-8")
        self.enterContext(patch.object(colab, "REPO_ROOT", self.tmp))
        self.enterContext(patch.object(colab, "PACKAGES_DIR", packages))
        return packages

    def test_tarball_holds_only_what_the_node_needs(self) -> None:
        packages = self.fake_packages()
        before = {path: path.read_bytes() for path in packages.rglob("package*.json")}
        colab.build_tarball(self.tmp / "out.tgz")
        with tarfile.open(self.tmp / "out.tgz") as tar:
            names = tar.getnames()
            manifests = [json.load(tar.extractfile(n)) for n in names if n.endswith("package.json")]
        self.assertEqual(sorted(names), sorted(
            f"packages/{package}/{path}"
            for package in ("starcast-protocol", "starcast-node")
            for path in ("package.json", "package-lock.json", "dist/index.js", "dist/plugins/index.js")
        ))
        # npm runs `prepare` of a linked package even with --ignore-scripts, and tsc is not on the VM.
        self.assertEqual([m["scripts"] for m in manifests], [{"build": "tsc"}] * 2)
        self.assertEqual({path: path.read_bytes() for path in before}, before, "the repo's own files must not change")

    def test_builds_only_what_is_missing_or_out_of_date(self) -> None:
        packages = self.fake_packages()
        runs: List[tuple[str, str]] = []
        self.enterContext(patch.object(colab.subprocess, "run", lambda cmd, cwd, check: runs.append((cwd.name, " ".join(cmd[1:3])))))
        self.quiet()
        for path in packages.rglob("*.ts"):
            os.utime(path, (1, 1))
        colab.ensure_built()
        self.assertEqual(runs, [])

        os.utime(packages / "starcast-protocol" / "src" / "index.ts", (2**32, 2**32))
        colab.ensure_built()
        self.assertEqual(runs, [("starcast-protocol", "run build")])

        runs.clear()
        for name in ("starcast-protocol", "starcast-directory", "starcast-node"):
            shutil.rmtree(packages / name / "dist")
            shutil.rmtree(packages / name / "node_modules")
        colab.ensure_built()
        # The node's dev dependencies link to the directory, so that has to be built before it.
        self.assertEqual(runs, [(n, "ci --no-audit") for n in ("starcast-protocol", "starcast-directory", "starcast-node")])


FAKE_COLAB = """
import json, os, pathlib, shutil, subprocess, sys
home = pathlib.Path(os.environ["FAKE_COLAB"])
command, args = sys.argv[1], sys.argv[2:]
entry = {"argv": sys.argv[1:], "code": sys.stdin.read() if command == "exec" else "", "env": dict(os.environ)}
if command == "upload":
    entry["mode"] = os.stat(args[-2]).st_mode & 0o777
    shutil.copy(args[-2], home / pathlib.Path(args[-1]).name)
with open(home / "calls.jsonl", "a") as log:
    log.write(json.dumps(entry) + "\\n")
if command == "new":
    (home / "session").touch()
if command == "status" and not (home / "session").exists():
    sys.exit("[colab] Session not found.")
if command == "exec" and os.environ.get("FAKE_COLAB_FAILS", "\\0") in entry["code"]:
    sys.exit(1)
if command == "exec" and "FAKE_COLAB_RUNS" in os.environ:
    sys.exit(subprocess.run([sys.executable, "-"], input=entry["code"], text=True, stdout=sys.stderr).returncode)
"""


class WithFakeColab(ScriptTest):
    """Tests with a stand-in for `colab` that writes down everything it is given."""

    def setUp(self) -> None:
        super().setUp()
        self.home = self.tmp / "colab"
        bin_dir = self.tmp / "bin"
        self.home.mkdir()
        bin_dir.mkdir()
        (bin_dir / "colab").write_text(f"#!{sys.executable}\n{FAKE_COLAB}", encoding="utf-8")
        (bin_dir / "colab").chmod(0o755)
        os.environ["PATH"] = f"{bin_dir}{os.pathsep}{os.environ['PATH']}"
        os.environ["FAKE_COLAB"] = str(self.home)

    def calls(self) -> List[Dict[str, Any]]:
        path = self.home / "calls.jsonl"
        return [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines()] if path.exists() else []

    def commands(self) -> List[str]:
        return [call["argv"][0] for call in self.calls()]


# Ends well when it is told to, whatever became of its channels, as `starcast-node` does.
FAKE_NODE = "import signal, sys; signal.signal(signal.SIGTERM, lambda *_: sys.exit(0)); print('up', flush=True); signal.pause()"


class StopTest(WithFakeColab):
    """`--stop`, with the script for the Colab kernel running here in a folder of its own."""

    def setUp(self) -> None:
        super().setUp()
        os.environ["FAKE_COLAB_RUNS"] = "1"
        (self.home / "session").touch()
        self.root, self.run_dir, self.secret_file = self.tmp / "root", self.tmp / "run", self.tmp / "sec" / "seller.secret"
        for name, value in (("REMOTE_ROOT", self.root), ("REMOTE_RUN_DIR", self.run_dir), ("REMOTE_SECRET_PATH", self.secret_file)):
            self.enterContext(patch.object(colab, name, str(value)))
        self.enterContext(patch.object(colab, "NODE_GRACE_SEC", 20))
        self.secret_file.parent.mkdir()
        self.secret_file.write_text(new_secret(), encoding="utf-8")
        # `starcast-node` gives each contract and seller a folder of their own.
        self.channels = self.root / "data" / colab.DEFAULT_CHANNELS_CONTRACT / ADMIN
        self.out = self.quiet()

    def add_channel(self, suffix: str = ".json") -> None:
        self.channels.mkdir(parents=True, exist_ok=True)
        (self.channels / f"{secrets.token_hex(32)}{suffix}").write_text("{}", encoding="utf-8")

    def start_node(self) -> int:
        """Starts the stand-in from a script of its own, as on the VM, so that it is no child of this process."""
        body = f"spawn('node', [sys.executable, '-c', {FAKE_NODE!r}])\nwhile 'up' not in tail('node'):\n    time.sleep(0.02)"
        settings = colab.remote_settings(colab.parse_args(["--stop"]))
        subprocess.run([sys.executable, "-"], input=colab.remote_script(body, settings), text=True, check=True)
        return int((self.run_dir / "node.pid").read_text(encoding="utf-8"))

    def stop(self) -> tuple[int, str]:
        """The exit code of `--stop`, and what the script on the VM said."""
        said = io.StringIO()
        run = subprocess.run

        def run_and_listen(cmd: List[str], **kwargs: Any) -> subprocess.CompletedProcess[str]:
            if cmd[1] != "exec":
                return run(cmd, **kwargs)
            done = run(cmd, **{**kwargs, "capture_output": True})
            said.write(done.stderr)
            return done

        with patch.object(colab.colab_cli.subprocess, "run", run_and_listen):
            code = colab.main(["--stop"])
        return code, said.getvalue()

    def assert_kept(self, channels: int) -> None:
        code, said = self.stop()
        self.assertEqual(code, 1)
        self.assertIn(f"{channels} channel(s) are not settled yet", said)
        self.assertTrue(self.secret_file.exists(), "the node needs its key to settle")
        self.assertNotIn("stop", self.commands(), "the vouchers would go with the VM's disk")

    def test_a_node_that_ended_with_open_channels_keeps_its_key_and_the_vm(self) -> None:
        self.add_channel()
        self.add_channel()
        self.assert_kept(2)  # it never ran, or its pid file is gone
        os.kill(self.start_node(), 9)
        self.assert_kept(2)
        self.assert_kept(2)  # another --stop is no way around it
        for text in ("STILL RUNNING", "--no-supervise -s starcast-v2", "same seller key"):
            self.assertIn(text, self.out.getvalue())

    def test_a_node_that_ends_well_without_settling_keeps_its_key_and_the_vm(self) -> None:
        self.add_channel()
        node = self.start_node()
        self.assert_kept(1)
        with self.assertRaises(ProcessLookupError):
            os.kill(node, 0)

    def test_a_stop_with_every_channel_settled_removes_the_key_and_ends_the_vm(self) -> None:
        self.add_channel(".refunded.json")
        self.add_channel(".json.0a1b2c3d4e5f.tmp")
        self.start_node()
        code, said = self.stop()
        self.assertEqual(code, 0, said)
        self.assertIn("the seller's key is removed", said)
        self.assertFalse(self.secret_file.exists())
        self.assertEqual(self.commands(), ["status", "restart-kernel", "exec", "stop", "usage"])

        shutil.rmtree(self.root)
        self.assertEqual(self.stop()[0], 0, "a node that never had a channel has no folder for them")

    def test_colab_does_not_inherit_the_sellers_key(self) -> None:
        for flag in ("--stop", "--status"):
            os.environ["STARCAST_NODE_SECRET"] = new_secret()
            colab.main([flag])
        self.assertGreater(len(self.calls()), 2)
        self.assertEqual([call["argv"] for call in self.calls() if "STARCAST_NODE_SECRET" in call["env"]], [])


class WithPackages(ScriptTest):
    """Tests that run the code in `packages/`."""

    @classmethod
    def setUpClass(cls) -> None:
        super().setUpClass()
        if not shutil.which("node") or not shutil.which("npm"):
            raise unittest.SkipTest("Node.js is not installed")
        colab.ensure_built(("starcast-protocol", "starcast-directory", "starcast-node"))


class NodeConfigTest(WithPackages):
    def setUp(self) -> None:
        super().setUp()
        self.secret = new_secret()
        self.config = colab.build_node_config(colab.parse_args(["--directory-url", DIRECTORY]))

    def test_the_nodes_own_reader_accepts_it(self) -> None:
        seller = colab.identify_seller(self.config, self.secret)
        raw = bytes.fromhex(seller["id"])
        self.assertEqual(seller["address"], stellar_cli.encode_strkey(6 << 3, raw))

    def test_every_field_is_one_that_the_node_reads(self) -> None:
        """The reader ignores names it does not know, so a misspelt optional field would go unnoticed."""

        def fields(path: str) -> set[str]:
            return set(re.findall(r"\braw\.(\w+)", (REPO_ROOT / "packages" / path).read_text(encoding="utf-8")))

        node, plugin = fields("starcast-node/src/config.ts"), fields("starcast-node/src/plugins/index.ts")
        (entry,) = self.config["plugins"]
        (offering,) = entry["offerings"]
        self.assertLessEqual({*self.config, *self.config["endpoint"]}, node)
        self.assertLessEqual({*entry, *offering}, plugin)
        self.assertLessEqual({*offering["pricing_nusd"]}, fields("starcast-protocol/src/metering.ts"))

    def test_bad_settings_are_refused_without_showing_the_key(self) -> None:
        for change in ({"directory_url": "http://directory.example.com"}, {"directory_url": "https://localhost"},
                       {"chain": "stellar"}, {"plugins": [{"plugin": "vllm"}]}, {"seller_secret": "x"}):
            with self.subTest(change), self.assertRaisesRegex(SystemExit, "refuses these settings") as caught:
                colab.identify_seller({**self.config, **change}, self.secret)
            self.assertNotIn(self.secret, str(caught.exception))
        with self.assertRaisesRegex(SystemExit, "Stellar secret key") as caught:
            colab.identify_seller(self.config, "not-a-key-4711")
        self.assertNotIn("4711", str(caught.exception))


class LaunchTest(WithPackages, WithFakeColab):
    """The whole command."""

    def setUp(self) -> None:
        super().setUp()
        self.secret = new_secret()
        self.dep_file = self.write_state(
            secret=self.secret, deposits_contract=colab.DEFAULT_DEPOSITS_CONTRACT, channels_contract=colab.DEFAULT_CHANNELS_CONTRACT
        )
        self.argv = ["--directory-url", DIRECTORY, "--deployment-file", str(self.dep_file), "--no-supervise",
                     "--list-timeout", "0", "--publish", "--confirm-rights"]
        args = colab.parse_args(self.argv)
        self.seller = colab.identify_seller(colab.build_node_config(args), self.secret)
        self.listed = True
        self.chain = "stellar-testnet"
        self.enterContext(patch.object(colab, "get_json", self.directory))
        self.out = self.quiet()

    def directory(self, url: str) -> Any:
        if url.endswith("/v1/health"):
            return {"settlement_chain": self.chain, "probing": True}
        self.assertTrue(url.startswith(f"{DIRECTORY}/v1/offerings?model=Qwen%2FQwen3-30B-A3B-Instruct-2507"), url)
        prices = {"input": 100, "cache_read": 10, "cache_write": 100, "output": 350, "long_context_threshold": 0}
        offering = {"service_id": colab.DEFAULT_DISPLAY_MODEL, "context_length": 24576, "pricing_nusd": prices}
        other = {"seller_id": "00" * 32, "offering": offering}
        return {"offerings": [other, {"seller_id": self.seller["id"], "offering": offering}] if self.listed else [other]}

    def assert_secret_kept(self) -> None:
        for call in self.calls():
            self.assertNotIn(self.secret, json.dumps(call), "the key must only travel inside its own file")
        self.assertNotIn(self.secret, self.out.getvalue())

    def test_launch(self) -> None:
        self.assertEqual(colab.main(self.argv), 0)
        self.assertEqual(self.commands(), ["status", "new", "upload", "exec", "exec", "exec", "upload", "exec", "exec"])
        new, secret_upload = self.calls()[1], self.calls()[6]
        self.assertEqual(new["argv"], ["new", "-s", "starcast-v2", "--gpu", "L4"])
        self.assertEqual(secret_upload["argv"][-1], "/tmp/starcast-v2-sec/seller.secret")
        self.assertEqual(secret_upload["mode"], 0o600)
        self.assertFalse(os.path.exists(secret_upload["argv"][-2]), "the local copy must be gone")
        self.assertEqual((self.home / "seller.secret").read_text(encoding="utf-8"), self.secret)
        self.assertIn("0o700", self.calls()[5]["code"])
        self.assertIn("0o600", self.calls()[7]["code"])
        self.assert_secret_kept()
        for text in (self.seller["address"], self.seller["id"], DIRECTORY, "--stop -s starcast-v2"):
            self.assertIn(text, self.out.getvalue())

    def test_an_active_session_is_reused(self) -> None:
        (self.home / "session").touch()
        self.assertEqual(colab.main(self.argv), 0)
        self.assertEqual(self.commands()[:3], ["status", "restart-kernel", "upload"])
        self.assertNotIn("new", self.commands())

    def test_nothing_is_rented_for_a_launch_that_cannot_work(self) -> None:
        self.chain = "stellar-mainnet"
        with self.assertRaisesRegex(SystemExit, "is for stellar-mainnet"):
            colab.main(self.argv)
        self.assertEqual(self.commands(), [])

    def test_a_failed_start_stops_the_node_and_removes_the_key(self) -> None:
        os.environ["FAKE_COLAB_FAILS"] = colab.REMOTE_NODE
        self.assertEqual(colab.main(self.argv), 1)
        self.assertEqual(self.commands()[-2:], ["restart-kernel", "exec"])
        self.assertIn(colab.REMOTE_STOP, self.calls()[-1]["code"])
        self.assertIn("Starting starcast-node failed", self.out.getvalue())
        self.assert_secret_kept()

    def test_a_seller_that_is_not_listed_is_a_failed_launch(self) -> None:
        self.listed = False
        self.assertEqual(colab.main(self.argv), 1)
        self.assertIn(colab.REMOTE_STOP, self.calls()[-1]["code"])
        self.assertIn("not listed within 0 s", self.out.getvalue())
        self.assertIn('"probing": true', self.out.getvalue())

    def test_stop_settles_before_the_vm_goes(self) -> None:
        self.assertEqual(colab.main(["--stop"]), 0)
        self.assertEqual(self.commands(), ["status"])  # there was no session
        (self.home / "session").touch()
        self.assertEqual(colab.main(["--stop"]), 0)
        self.assertEqual(self.commands()[1:], ["status", "restart-kernel", "exec", "stop", "usage"])

    def test_stop_keeps_the_vm_if_the_node_may_not_have_settled(self) -> None:
        (self.home / "session").touch()
        os.environ["FAKE_COLAB_FAILS"] = colab.REMOTE_STOP
        self.assertEqual(colab.main(["--stop"]), 1)
        self.assertNotIn("stop", self.commands())
        self.assertIn("STILL RUNNING", self.out.getvalue())

    def test_supervisor_reconnects_and_ends_when_told(self) -> None:
        args = colab.parse_args(self.argv)
        (self.home / "session").touch()
        self.enterContext(patch.object(colab.time, "sleep", lambda _s: None))

        def supervise(*codes: int) -> List[str]:
            bodies: List[str] = []
            left = list(codes)

            def run_remote(_colab: str, _session: str, body: str, _settings: Any, **_kw: Any) -> int:
                bodies.append(body)
                return left.pop(0)

            with patch.object(colab, "run_remote", run_remote):
                try:
                    self.assertEqual(colab.supervise("colab", args, {}), 0)
                finally:
                    self.assertEqual(left, [])
                    self.bodies = bodies
            return bodies

        self.assertEqual(supervise(0, 1, 0, 1, colab.EXIT_STOPPING), [colab.REMOTE_CYCLE] * 5)
        with self.assertRaisesRegex(colab.LaunchError, "cannot be kept running"):
            supervise(0, colab.EXIT_GAVE_UP, 0)
        self.assertEqual(self.bodies[-1], colab.REMOTE_STOP)
        with self.assertRaisesRegex(colab.LaunchError, "in a row"):
            supervise(*[1] * colab.MAX_LOST_CYCLES)
        (self.home / "session").unlink()
        with self.assertRaisesRegex(colab.LaunchError, "is gone"):
            supervise(1)


FAKE_VLLM = """
import json, sys
from http.server import BaseHTTPRequestHandler, HTTPServer
class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        body = json.dumps({"data": [{"id": sys.argv[2], "max_model_len": 24576}]}) if self.path == "/v1/models" else ""
        self.send_response(200)
        self.end_headers()
        self.wfile.write(body.encode())
HTTPServer(("127.0.0.1", int(sys.argv[1])), Handler).serve_forever()
"""


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


class RemoteScriptsTest(WithPackages):
    """Runs the scripts meant for the Colab kernel here, against a real node and a real directory."""

    def setUp(self) -> None:
        super().setUp()
        self.args = colab.parse_args(["--directory-url", DIRECTORY, "--list-timeout", "20", "--publish", "--confirm-rights"])
        self.settings = colab.remote_settings(self.args)
        self.run_dir = self.tmp / "run"
        self.secret_file = self.tmp / "sec" / "seller.secret"
        self.settings.update(
            root=str(self.tmp / "root"), run_dir=str(self.run_dir), secret_path=str(self.secret_file),
            node_dir=str(self.tmp / "node22"), node_grace_sec=20, vllm_boot_sec=20, cycle_ticks=1,
        )
        self.shown = ""

    def remote(self, body: str, expect: int = 0) -> str:
        done = subprocess.run([sys.executable, "-"], input=colab.remote_script(body, self.settings), capture_output=True, text=True, timeout=60)
        self.shown += done.stdout + done.stderr
        self.assertEqual(done.returncode, expect, done.stdout + done.stderr)
        return done.stdout + done.stderr

    def pid(self, name: str) -> int:
        return int((self.run_dir / f"{name}.pid").read_text(encoding="utf-8"))

    def test_setup_installs_the_packages_without_building_them(self) -> None:
        bin_dir = self.tmp / "bin"
        bin_dir.mkdir()
        log = self.tmp / "ran.jsonl"
        for name in ("npm", "uv", "python3"):
            tool = f"#!{sys.executable}\nimport json, os, sys\nprint(json.dumps([{name!r}, os.getcwd(), *sys.argv[1:]]), file=open({str(log)!r}, 'a'))\n"
            (bin_dir / name).write_text(tool, encoding="utf-8")
            (bin_dir / name).chmod(0o755)
        (bin_dir / "node").symlink_to(shutil.which("node"))  # new enough, so nothing is downloaded
        os.environ["PATH"] = f"{bin_dir}{os.pathsep}{os.environ['PATH']}"
        self.settings["tarball"] = str(self.tmp / "node.tgz")
        colab.build_tarball(self.tmp / "node.tgz")
        self.run_dir.mkdir()
        (self.run_dir / "stopping").touch()

        self.remote(colab.REMOTE_SETUP)
        ran = [json.loads(line) for line in log.read_text(encoding="utf-8").splitlines()]
        packages = self.tmp / "root" / "packages"
        npm = ["ci", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"]
        self.assertEqual(ran[:2], [["npm", str(packages / name), *npm] for name in ("starcast-protocol", "starcast-node")])
        self.assertEqual(ran[-1][-1], colab.DEFAULT_MODEL)
        self.assertTrue((packages / "starcast-node" / "dist" / "cli.js").is_file())
        self.assertFalse((self.run_dir / "stopping").exists(), "a new launch must not look like one that is being stopped")

    def test_the_whole_life_of_a_node(self) -> None:
        directory_log = self.tmp / "directory.log"
        cli = REPO_ROOT / "packages" / "starcast-directory" / "dist" / "cli.js"
        with open(directory_log, "wb") as out:
            directory = subprocess.Popen(["node", str(cli), "--port", "0", "--allow-unprobed"], stdout=out, stderr=out)
        self.addCleanup(directory.wait)
        self.addCleanup(directory.kill)
        deadline = time.monotonic() + 20
        while not (found := re.search(r"Listening on (\S+)", directory_log.read_text(encoding="utf-8"))):
            self.assertLess(time.monotonic(), deadline, directory_log.read_text(encoding="utf-8"))
            time.sleep(0.05)
        self.args.directory_url = found[1]
        config = colab.build_node_config(self.args)
        config.update(allow_local_directory=True, data_dir=str(self.tmp / "data"))

        fake_vllm = self.tmp / "vllm.py"
        fake_vllm.write_text(FAKE_VLLM, encoding="utf-8")
        port = free_port()
        config["plugins"][0]["base_url"] = f"http://127.0.0.1:{port}/v1"
        self.settings.update(
            node_config=config, root=str(REPO_ROOT), vllm_url=f"http://127.0.0.1:{port}",
            vllm_cmd=[sys.executable, str(fake_vllm), str(port), colab.DEFAULT_DISPLAY_MODEL],
        )
        stop_all = colab.REMOTE_COMMON + "\nstop('node', 5); stop('vllm', 5)\n"
        self.addCleanup(lambda: subprocess.run([sys.executable, "-"], input=colab.remote_script(stop_all, self.settings), text=True, check=True))

        # vLLM is started once and then kept.
        self.remote(colab.REMOTE_VLLM)
        first = self.pid("vllm")
        self.assertIn("Already running", self.remote(colab.REMOTE_VLLM))
        self.assertEqual(self.pid("vllm"), first)

        # The key: a private folder, then the file as `colab upload` leaves it, then made private.
        secret = new_secret()
        self.remote(colab.REMOTE_PREPARE_SECRET_DIR)
        self.assertEqual(mode_of(self.secret_file.parent), 0o700)
        self.secret_file.write_text(secret, encoding="utf-8")
        self.secret_file.chmod(0o644)
        self.assertIn("chmod 600", self.remote(colab.REMOTE_NODE, expect=1))  # the node's own check
        self.remote(colab.REMOTE_PROTECT_SECRET)
        self.assertEqual(mode_of(self.secret_file), 0o600)

        # `--check` ends well even if vLLM serves something else, so that must be caught here.
        good = json.dumps(self.settings)
        self.settings["display_model"] = config["plugins"][0]["offerings"][0]["service_id"] = "other/model"
        self.assertIn("does not offer other/model", self.remote(colab.REMOTE_NODE, expect=1))
        self.settings = json.loads(good)
        config = self.settings["node_config"]

        self.assertIn("starcast-node offers", self.remote(colab.REMOTE_NODE))
        seller = colab.identify_seller(config, secret)
        with contextlib.redirect_stdout(io.StringIO()):
            row = colab.wait_until_listed(self.args, seller["id"], config)
        self.assertEqual(row["manifest"]["seller_address"], seller["address"])
        self.assertEqual(row["offering"]["context_length"], 24576)
        self.assertEqual(row["offering"]["pricing_nusd"]["output"], 350)

        # The supervisor leaves a healthy pair alone and starts again what has ended.
        node = self.pid("node")
        self.remote(colab.REMOTE_CYCLE)
        self.assertEqual((self.pid("node"), self.pid("vllm")), (node, first))
        os.kill(node, 9)
        self.assertIn("Restarting node (1/3)", self.remote(colab.REMOTE_CYCLE))
        self.assertNotEqual(self.pid("node"), node)
        deadline = time.monotonic() + 20
        while "Connected to" not in (self.run_dir / "node.log").read_text(encoding="utf-8"):
            self.assertLess(time.monotonic(), deadline, "the restarted node did not connect")
            time.sleep(0.05)

        # Stopping ends the node by itself, removes the key, and tells the supervisor.
        self.assertIn("the seller's key is removed", self.remote(colab.REMOTE_STOP))
        self.assertFalse(self.secret_file.exists())
        self.assertIn("settling channels", (self.run_dir / "node.log").read_text(encoding="utf-8"))
        self.remote(colab.REMOTE_CYCLE, expect=colab.EXIT_STOPPING)

        # A node that lost its place to another one with the same key is not started again.
        (self.run_dir / "stopping").unlink()
        (self.run_dir / "node.log").write_text("The directory refused this node: replaced\n", encoding="utf-8")
        self.assertIn("Giving up on node", self.remote(colab.REMOTE_CYCLE, expect=colab.EXIT_GAVE_UP))

        written = "".join(p.read_text(encoding="utf-8", errors="replace") for p in self.run_dir.iterdir())
        self.assertNotIn(secret, self.shown + written)
        self.assertEqual(mode_of(self.run_dir), 0o700)


if __name__ == "__main__":
    unittest.main()
