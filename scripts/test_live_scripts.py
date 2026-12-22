#!/usr/bin/env python3
"""Offline unit tests for Starcast deployment, Colab gateway, and live E2E scripts."""
from __future__ import annotations

import importlib.util
import io
import json
import os
import pathlib
import sys
import tempfile
from types import SimpleNamespace
from unittest.mock import patch

REPO_ROOT = pathlib.Path(__file__).resolve().parent.parent
SCRIPTS_DIR = REPO_ROOT / "scripts"


def _load(name: str):
    path = SCRIPTS_DIR / f"{name}.py"
    spec = importlib.util.spec_from_file_location(f"test_{name}", path)
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def test_colab_gateway_vault_staging_and_scripts() -> None:
    gw = _load("colab_qwen3_gateway")
    assert gw.DEFAULT_MAX_MODEL_LEN == 24576

    with tempfile.TemporaryDirectory() as td:
        td_path = pathlib.Path(td)
        dep = {
            "opml_judge_id": "CBYDMIYUKXZLX2QROVGZPOPNX4IKPSNFJ57UBWZDHTVFO7GACNGBYQZW",
            "mpp_channel_id": "CBH6LST3P3KZEDJ5ETZPNBPGYKA77IEOAFO2ETM3HUFAD63QUJNFUJVT",
            "mpp_vault_id": "CBGEATLHZB67KYZL54CR54O4WPARH4WXP23LRTMSXC4NMNNNVN5UFZF5",
            "admin_provider_address": "GDOLDCSQMBTUFDIKY5W6AXVOEWAM7NH5BYZV2LEOVY4V5Y4USK4M3SGV",
            "router_pk_hex": "aa" * 32,
            "judge_challenge_window_ledgers": 240,
            "cors_origins": "http://127.0.0.1:5175",
            "rpc_url": "https://soroban-testnet.stellar.org",
            "network_passphrase": "Test SDF Network ; September 2015",
            "token_contract_id": "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA",
        }
        dep_file = td_path / "deployment.json"
        dep_file.write_text(json.dumps(dep), encoding="utf-8")
        sentinel_prov = "S" + "A" * 55
        sentinel_tok = "super_secret_coord_token_12345"
        (td_path / "provider_secret.txt").write_text(sentinel_prov + "\n", encoding="utf-8")
        (td_path / "secrets.json").write_text(json.dumps({"coord_token": sentinel_tok}), encoding="utf-8")

        with patch.dict(os.environ, {}, clear=False):
            for k in (
                "VAULT_CONTRACT_ID",
                "VAULT_LEASE_SIGNER_PK_HEX",
                "VAULT_PROVIDER_SIGNER_SECRET_HEX",
                "VAULT_COORDINATOR_TOKEN",
                "MPP_CHANNEL_CONTRACT_ID",
                "OPML_JUDGE_V2_ID",
                "MPP_PRICE_PER_TOKEN_STROOPS",
                "MPP_ALLOWED_TOKENS",
            ):
                os.environ.pop(k, None)

            args_up = gw.build_parser().parse_args([
                "up", "--deployment-file", str(dep_file), "--alloc-retries", "3", "--no-supervise",
            ])
            assert args_up.max_model_len == 24576
            assert args_up.alloc_retries == 3

            rt_cfg, secrets_map = gw.resolve_gateway_runtime_settings(args_up)
            assert rt_cfg["vault_contract_id"] == dep["mpp_vault_id"]
            assert rt_cfg["vault_lease_signer_pk"] == "aa" * 32
            assert rt_cfg["vault_judge_window"] == "240"
            assert rt_cfg["channel_contract_id"] == dep["mpp_channel_id"]
            assert rt_cfg["opml_judge_id"] == dep["opml_judge_id"]
            assert rt_cfg["price_stroops"] == "10"  # $1.00 per 1M tokens in USDC
            assert rt_cfg["allowed_tokens"] == dep["token_contract_id"]
            assert secrets_map["VAULT_PROVIDER_SIGNER_SECRET_HEX"] == sentinel_prov
            assert secrets_map["VAULT_COORDINATOR_TOKEN"] == sentinel_tok

            assert not any("LEASE_SIGNER_SECRET" in k for k in secrets_map)  # the Router key stays home by default

            # A host that also serves the Coordinator gets the Router key and settings, with the secrets
            router_seed = "bb" * 32
            (td_path / "secrets.json").write_text(
                json.dumps({"coord_token": sentinel_tok, "router": {"seed_hex": router_seed}}), encoding="utf-8"
            )
            os.environ.pop("VAULT_LEASE_SIGNER_SECRET_HEX", None)
            hosted = {**dep, "vault_max_lease_ttl_ledgers": 360, "vault_claim_grace_ledgers": 60}
            dep_file.write_text(json.dumps(hosted), encoding="utf-8")
            by_flag = gw.resolve_gateway_runtime_settings(
                gw.build_parser().parse_args(["up", "--deployment-file", str(dep_file), "--host-coordinator"])
            )[1]
            dep_file.write_text(json.dumps({**hosted, "host_coordinator": True}), encoding="utf-8")
            args_hosted = gw.build_parser().parse_args(["reload-gateway", "--deployment-file", str(dep_file)])
            secrets_map = gw.resolve_gateway_runtime_settings(args_hosted)[1]
            assert by_flag == secrets_map
            provider = dep["admin_provider_address"]
            assert secrets_map["VAULT_LEASE_SIGNER_SECRET_HEX"] == router_seed
            assert secrets_map["VAULT_TRUSTED_PROVIDERS"] == provider
            assert secrets_map["VAULT_PROVIDER_URLS"] == f"{provider}={args_hosted.public_url}"
            assert secrets_map["VAULT_MAX_LEASE_TTL_LEDGERS"] == "360"
            assert secrets_map["VAULT_CLAIM_GRACE_LEDGERS"] == "60"
            # Enough to restart the Coordinator even if the supervisor got no deployment file
            assert secrets_map["VAULT_CONTRACT_ID"] == dep["mpp_vault_id"]
            assert secrets_map["VAULT_LEASE_SIGNER_PK_HEX"] == dep["router_pk_hex"]
            assert secrets_map["VAULT_JUDGE_CHALLENGE_WINDOW_LEDGERS"] == "240"
            assert secrets_map["OPML_JUDGE_ID"] == dep["opml_judge_id"]
            # A database belongs to one vault contract, so each gets its own
            assert dep["mpp_vault_id"] in secrets_map["STARCAST_VAULT_COORDINATOR_DB"]
            args_off = gw.build_parser().parse_args(
                ["reload-gateway", "--deployment-file", str(dep_file), "--no-host-coordinator"]
            )
            assert "VAULT_LEASE_SIGNER_SECRET_HEX" not in gw.resolve_gateway_runtime_settings(args_off)[1]
            for missing in ("router_pk_hex", "judge_challenge_window_ledgers"):
                partial = {k: v for k, v in hosted.items() if k != missing}
                dep_file.write_text(json.dumps({**partial, "host_coordinator": True}), encoding="utf-8")
                try:
                    gw.resolve_gateway_runtime_settings(args_hosted)
                    raise AssertionError(f"a Coordinator host without {missing} must be refused")
                except SystemExit as exc:
                    assert "Router public key" in str(exc)
            dep_file.write_text(json.dumps({**hosted, "host_coordinator": True}), encoding="utf-8")
            assert "vault_coordinator.py" in gw.UPLOAD_FILES
            (td_path / "secrets.json").write_text(json.dumps({"coord_token": sentinel_tok}), encoding="utf-8")
            try:
                gw.resolve_gateway_runtime_settings(args_hosted)
                raise AssertionError("a Coordinator host without the Router key must be refused")
            except SystemExit as exc:
                assert "Router key" in str(exc)

            # Verify reload-gateway subcommand parses cleanly
            args_rel = gw.build_parser().parse_args(["reload-gateway", "--deployment-file", str(dep_file)])
            assert args_rel.command == "reload-gateway"

        slot_cfg = gw.resolve_slot_settings(args_up)
        common_kwargs = dict(
            model_id=slot_cfg["model_id"],
            max_model_len=24576,
            channel_contract_id=rt_cfg["channel_contract_id"],
            opml_judge_v2_id=rt_cfg["opml_judge_id"],
            provider_address=rt_cfg["provider_address"],
            price_stroops=rt_cfg["price_stroops"],
            vault_contract_id=rt_cfg["vault_contract_id"],
            vault_lease_signer_pk=rt_cfg["vault_lease_signer_pk"],
            vault_judge_window=rt_cfg["vault_judge_window"],
            cors_origins=rt_cfg["cors_origins"],
            allowed_tokens=rt_cfg["allowed_tokens"],
        )
        boot_src = gw._build_boot_script(
            tool_call_parser="hermes", use_named_tunnel=True, has_vault_secrets=True, **common_kwargs,
        )
        sup_src = gw._build_supervisor_cycle_script(
            cycle_ticks=45, interval_sec=60, tool_call_parser="hermes", use_named_tunnel=True, **common_kwargs,
        )
        reload_src = gw._build_reload_gateway_script(has_vault_secrets=True, **common_kwargs)

        for label, src in (("boot", boot_src), ("supervisor", sup_src), ("reload", reload_src)):
            compile(src, f"<{label}>", "exec")
            # Secrets MUST NEVER be interpolated into generated Python cell source!
            assert sentinel_prov not in src, f"Provider secret leaked into {label} script!"
            assert sentinel_tok not in src, f"Coordinator token leaked into {label} script!"
            assert router_seed not in src, f"Router key leaked into {label} script!"
            assert "VAULT_CONTRACT_ID" in src
            assert "gw_env" in src
            assert f'["MPP_ALLOWED_TOKENS"] = {dep["token_contract_id"]!r}' in src, f"{label} drops the payment token"

        # Least privilege: vLLM receives `env`, uvicorn receives `gw_env`
        assert "vllm_cmd, cwd=\"/content\", env=env" in boot_src
        assert "vllm_cmd, cwd=\"/content\", env=env" in sup_src
        assert "env=gw_env" in boot_src
        assert "EXPECT_VAULT = True" in boot_src and "EXPECT_VAULT = True" in reload_src
    print("[PASS] test_colab_gateway_vault_staging_and_scripts")


def test_colab_hosted_coordinator_checks() -> None:
    """A reload never drops the Coordinator by accident, and a wrong or silent one is fatal."""
    gw = _load("colab_qwen3_gateway")
    with tempfile.TemporaryDirectory() as td:
        staged = pathlib.Path(td) / "vault.secrets.json"
        gw.REMOTE_VAULT_SECRETS_PATH = str(staged)

        def fake_exec(_bin: str, _session: str, code: str, **_kw: object) -> SimpleNamespace:
            try:
                exec(code, {})
            except RuntimeError:
                return SimpleNamespace(returncode=1)
            return SimpleNamespace(returncode=0)

        with patch.object(gw, "_colab_exec", fake_exec):
            gw._stop_hosting_coordinator("colab", "s", asked=False)  # a VM without staged secrets
            staged.write_text(json.dumps({"VAULT_COORDINATOR_TOKEN": "t"}), encoding="utf-8")
            gw._stop_hosting_coordinator("colab", "s", asked=False)
            staged.write_text(json.dumps({"VAULT_LEASE_SIGNER_SECRET_HEX": "bb" * 32}), encoding="utf-8")
            try:
                gw._stop_hosting_coordinator("colab", "s", asked=False)
                raise AssertionError("dropping the Coordinator by accident must be refused")
            except SystemExit as exc:
                assert "--no-host-coordinator" in str(exc)
            assert staged.is_file()
            gw._stop_hosting_coordinator("colab", "s", asked=True)
            assert not staged.exists()

    calls = []

    def serve(signer: object):
        def urlopen(req: object, timeout: float = 0) -> io.BytesIO:
            url = req.full_url  # type: ignore[attr-defined]
            calls.append(url)
            if url.endswith("/api/vault/info") and signer is None:
                raise OSError("no route")
            body = {"ready": True, "supports_tools": True, "lease_signer_pk_hex": signer}
            return io.BytesIO(json.dumps(body).encode())

        return patch.object(gw.urllib.request, "urlopen", urlopen)

    with patch.object(gw.time, "sleep", lambda _s: None):
        with serve("aa" * 32):
            gw._probe_public_gateway("https://host.example", "aa" * 32)
            assert calls[-1] == "https://host.example/api/vault/info"
            calls.clear()
            gw._probe_public_gateway("https://host.example")
            assert calls == ["https://host.example/api/mpp/info"]
        for wrong in ("cc" * 32, None):
            with serve(wrong):
                try:
                    gw._probe_public_gateway("https://host.example", "aa" * 32)
                    raise AssertionError("a Coordinator with the wrong key, or none, must be fatal")
                except SystemExit as exc:
                    assert "but the vault expects" in str(exc)
    print("[PASS] test_colab_hosted_coordinator_checks")


def test_deploy_testnet_stack_helpers() -> None:
    dep = _load("deploy_testnet_stack")
    kp = dep._generate_stellar_keypair()
    assert kp["public"].startswith("G") and len(kp["public"]) == 56
    assert kp["secret"].startswith("S") and len(kp["secret"]) == 56
    assert len(kp["pk_hex"]) == 64 and len(kp["seed_hex"]) == 64

    args = dep.build_parser().parse_args(["--slot", "3", "--judge-window", "240", "--fee-bps", "100"])
    assert args.slot == 3 and args.judge_window == 240 and args.fee_bps == 100

    with patch.dict(os.environ, {"CARGO_TARGET_DIR": "/tmp/custom-target"}):
        assert dep._resolve_wasm_dir(None) == pathlib.Path("/tmp/custom-target/wasm32v1-none/release").resolve()

    # Payments, stakes and bonds are in Testnet USDC; 1 USDC bond and stake, as 1 XLM was before.
    assert args.sac_id == "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA"
    assert args.usdc_asset == "USDC:GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5"
    assert args.challenger_bond == 10_000_000 and args.min_stake == 10_000_000
    assert (args.buyer_usdc, args.provider_usdc, args.max_xlm_per_usdc) == (50, 10, 5)
    print("[PASS] test_deploy_testnet_stack_helpers")


def test_deploy_usdc_wallet_setup() -> None:
    """One classic tx: changeTrust first, then an XLM -> USDC path payment to the account itself."""
    dep = _load("deploy_testnet_stack")
    addr = "GDOLDCSQMBTUFDIKY5W6AXVOEWAM7NH5BYZV2LEOVY4V5Y4USK4M3SGV"
    asset = dep.DEFAULT_USDC_ASSET

    new_tx, add_op = dep.usdc_setup_commands(addr, asset=asset, buy_stroops=500_000_000, send_max_stroops=2_500_000_000)
    assert new_tx[:3] == ["tx", "new", "change-trust"] and add_op[:4] == ["tx", "op", "add", "path-payment-strict-receive"]
    flag = lambda cmd, name: cmd[cmd.index(name) + 1]  # noqa: E731
    assert flag(new_tx, "--line") == asset and flag(new_tx, "--inclusion-fee") == "200000" and "--build-only" in new_tx
    assert flag(add_op, "--send-asset") == "native" and flag(add_op, "--dest-asset") == asset
    assert flag(add_op, "--destination") == flag(add_op, "--source-account") == addr
    assert (flag(add_op, "--dest-amount"), flag(add_op, "--send-max")) == ("500000000", "2500000000")
    (only,) = dep.usdc_setup_commands(addr, asset=asset, buy_stroops=0, send_max_stroops=0)
    assert only[:3] == ["tx", "new", "change-trust"] and flag(only, "--inclusion-fee") == "100000"

    secret = "S" + "B" * 55
    calls = []
    balances = []

    def fake_run(args, *, retries=5, stdin=None, env=None):
        calls.append((args, stdin, env))
        if args[:2] == ["contract", "invoke"]:
            bal = balances.pop(0)
            if bal is None:
                raise RuntimeError("stellar contract invoke failed:\nHostError: Error(Contract, #13)")
            return f'"{bal}"'
        return f"xdr-{len(calls)}"

    with patch.object(dep, "_stellar_run", fake_run):
        balances[:] = [None, 50 * dep.UNITS_PER_USDC]
        assert dep.ensure_usdc("buyer", addr, secret, token_id=dep.DEFAULT_SAC_ID, asset=asset,
                               target_stroops=50 * dep.UNITS_PER_USDC, max_xlm_per_usdc=5) == 50 * dep.UNITS_PER_USDC
        steps = [c[0][:3] for c in calls]
        assert steps == [
            ["contract", "invoke", "--id"],
            ["tx", "new", "change-trust"],
            ["tx", "op", "add"],
            ["tx", "sign", "--network"],
            ["tx", "send", "--network"],
            ["contract", "invoke", "--id"],
        ], steps
        assert all(secret not in " ".join(c[0]) for c in calls), "secret leaked into argv"
        sign_env = calls[3][2]
        assert sign_env and sign_env["STELLAR_SIGN_WITH_KEY"] == secret
        assert all(c[2] is None for i, c in enumerate(calls) if i != 3), "only signing sees the secret"
        add_op = calls[2][0]
        assert flag(add_op, "--dest-amount") == str(50 * dep.UNITS_PER_USDC)
        assert flag(add_op, "--send-max") == str(250 * dep.UNITS_PER_USDC)

        # Enough USDC already: no transaction at all.
        calls.clear()
        balances[:] = [60 * dep.UNITS_PER_USDC]
        dep.ensure_usdc("buyer", addr, secret, token_id=dep.DEFAULT_SAC_ID, asset=asset,
                        target_stroops=50 * dep.UNITS_PER_USDC, max_xlm_per_usdc=5)
        assert len(calls) == 1

        # Trustline only (a payee): one operation, no path payment.
        calls.clear()
        balances[:] = [None, 0]
        dep.ensure_usdc("tier_b", addr, secret, token_id=dep.DEFAULT_SAC_ID, asset=asset,
                        target_stroops=0, max_xlm_per_usdc=5)
        assert [c[0][:3] for c in calls][1:5] == [["tx", "new", "change-trust"], ["tx", "sign", "--network"],
                                                    ["tx", "send", "--network"], ["contract", "invoke", "--id"]]

        # A send that leaves the balance short fails loudly.
        balances[:] = [None, None]
        try:
            dep.ensure_usdc("buyer", addr, secret, token_id=dep.DEFAULT_SAC_ID, asset=asset,
                            target_stroops=dep.UNITS_PER_USDC, max_xlm_per_usdc=5)
            raise AssertionError("Expected a short USDC balance to fail")
        except RuntimeError as exc:
            assert "USDC setup for buyer" in str(exc)
    print("[PASS] test_deploy_usdc_wallet_setup")


def test_e2e_live_testnet_phases_and_daemon_cleanup() -> None:
    e2e = _load("e2e_live_testnet")
    assert e2e.parse_phases("all") == list(e2e.ALL_PHASES)
    # Canonical ordering preserves `rotation` last even when requested first!
    assert e2e.parse_phases("rotation,web,gateway") == ["gateway", "web", "rotation"]
    try:
        e2e.parse_phases("gateway,bogus")
        raise AssertionError("Expected ValueError for unknown phase")
    except ValueError as exc:
        assert "bogus" in str(exc)

    # Verify ManagedDaemons terminates spawned processes and deletes tempdirs on exception
    td_ref = None
    proc_ref = None
    try:
        with e2e.ManagedDaemons() as daemons:
            td_ref = daemons.mkdtemp(prefix="starcast-test-cleanup-")
            proc_ref = daemons.spawn(
                "sleeper",
                [sys.executable, "-c", "import time; time.sleep(60)"],
                cwd=REPO_ROOT,
                env=os.environ.copy(),
                log_path=td_ref / "sleep.log",
            )
            assert proc_ref.poll() is None
            raise RuntimeError("simulated failure")
    except RuntimeError:
        pass
    assert proc_ref is not None and proc_ref.poll() is not None
    assert td_ref is not None and not td_ref.exists()
    print("[PASS] test_e2e_live_testnet_phases_and_daemon_cleanup")


def test_e2e_unpaid_payout_check() -> None:
    """The live check for a host without a trustline, against a simulated channel contract and token."""
    sys.path[:0] = [str(REPO_ROOT / "ml"), str(SCRIPTS_DIR)]
    import deploy_testnet_stack as deploy
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
    from mpp_wire import build_voucher_preimage_for_version, network_id_from_passphrase

    e2e = _load("e2e_live_testnet")
    channel_id = "CBH6LST3P3KZEDJ5ETZPNBPGYKA77IEOAFO2ETM3HUFAD63QUJNFUJVT"
    host = deploy._generate_stellar_keypair()
    buyer = deploy._generate_stellar_keypair()

    def run_check(*, records_unpaid: bool = True, window_error: str = "Error(Contract, #20)"):
        runner = object.__new__(e2e.LiveE2ERunner)
        runner.dep = {"mpp_channel_id": channel_id, "usdc_asset": deploy.DEFAULT_USDC_ASSET}
        runner.sec, runner.results = {}, []
        runner.token_id, runner.model_slot = deploy.DEFAULT_SAC_ID, 3
        runner.buyer_addr, runner.buyer_pk_hex = buyer["public"], buyer["pk_hex"]
        runner.buyer_sk = Ed25519PrivateKey.from_private_bytes(bytes.fromhex(buyer["seed_hex"]))
        runner.net_id = network_id_from_passphrase("Test SDF Network ; September 2015")
        balances = {buyer["public"]: 1_000_000}  # no entry: no trustline
        unpaid, sent, chan = {}, [], {}
        waits = [window_error, window_error]

        def invoke(contract_id, args, *, signer="provider", readonly=False):
            opts = dict(zip(args[1::2], args[2::2]))
            if not readonly:
                sent.append((args[0], signer))
            assert all(host["secret"] not in a for a in args), "secret leaked into argv"
            if contract_id == deploy.DEFAULT_SAC_ID:
                return str(balances[opts["--id"]])
            assert contract_id == channel_id
            if args[0] == "open_relay_channel":
                assert opts["--provider"] == host["public"] and opts["--token"] == deploy.DEFAULT_SAC_ID
                chan.update(deposit=int(opts["--deposit"]), price=int(opts["--price_per_token"]))
                balances[buyer["public"]] -= chan["deposit"]
                return "7"
            assert opts["--channel_id"] == "7"
            if args[0] == "initiate_relay_close":
                chan["claimed"] = int(opts["--cumulative_amount"])
                assert chan["claimed"] == int(opts["--cumulative_tokens"]) * chan["price"] < chan["deposit"]
                preimage = build_voucher_preimage_for_version(
                    voucher_version=2, channel_id=7, voucher_seq=int(opts["--voucher_seq"]),
                    cumulative_tokens=int(opts["--cumulative_tokens"]), cumulative_amount=chan["claimed"],
                    trace_root_bytes=bytes.fromhex(opts["--trace_root"]),
                    response_hash_bytes=bytes.fromhex(opts["--response_hash"]),
                    network_id_bytes=runner.net_id, channel_contract_id=channel_id,
                )
                runner.buyer_sk.public_key().verify(bytes.fromhex(opts["--client_ed25519_sig"]), preimage)
                return {"status": 1}
            if args[0] == "settle_channel":
                if waits:
                    raise RuntimeError(f"stellar invoke settle_channel failed: HostError: {waits.pop()}")
                balances[buyer["public"]] += chan["deposit"] - chan["claimed"]
                if records_unpaid:
                    unpaid[host["public"]] = chan["claimed"]
                return {"status": 2}
            if args[0] == "get_unpaid_payout":
                return str(unpaid.get(opts["--payee"], 0))
            assert args[0] == "claim_unpaid_payout", args[0]
            amount = unpaid.pop(opts["--payee"])
            balances[opts["--payee"]] += amount
            return str(amount)

        def add_trustline(_label, address, signer, *, target_stroops, **_kwargs):
            assert (address, signer, target_stroops) == (host["public"], host["secret"], 0)
            assert unpaid, "the trustline must come after the settlement"
            return balances.setdefault(address, 0)

        runner.stellar_invoke = invoke
        with patch.object(deploy, "_generate_stellar_keypair", lambda: host), \
                patch.object(deploy, "_fund_friendbot", lambda _addr: None), \
                patch.object(deploy, "_usdc_balance", lambda _token, addr: balances.get(addr)), \
                patch.object(deploy, "ensure_usdc", add_trustline), \
                patch.object(e2e.time, "sleep", lambda _s: None):
            runner.check_unpaid_payout()
        return runner, sent, balances

    runner, sent, balances = run_check()
    assert sent == [
        ("open_relay_channel", "buyer"),
        ("initiate_relay_close", "payout_host"),
        ("settle_channel", "buyer"),  # twice too early
        ("settle_channel", "buyer"),
        ("settle_channel", "buyer"),
        ("claim_unpaid_payout", "buyer"),
    ], sent
    assert balances == {buyer["public"]: 990_000, host["public"]: 10_000}
    (result,) = runner.results
    assert result["status"] == "PASS" and (result["claimed_stroops"], result["buyer_refund_stroops"]) == (10_000, 20_000)
    assert host["secret"] not in json.dumps(runner.results)

    # A contract that loses the host's share, or any other settlement error, fails the check.
    for kwargs, error in (({"records_unpaid": False}, AssertionError), ({"window_error": "Error(Contract, #33)"}, RuntimeError)):
        try:
            run_check(**kwargs)
        except error:
            continue
        raise AssertionError(f"Expected {error.__name__} with {kwargs}")
    print("[PASS] test_e2e_unpaid_payout_check")


def main() -> int:
    test_colab_gateway_vault_staging_and_scripts()
    test_colab_hosted_coordinator_checks()
    test_deploy_testnet_stack_helpers()
    test_deploy_usdc_wallet_setup()
    test_e2e_live_testnet_phases_and_daemon_cleanup()
    test_e2e_unpaid_payout_check()
    print("\nALL OFFLINE LIVE-SCRIPT TESTS PASSED!")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
