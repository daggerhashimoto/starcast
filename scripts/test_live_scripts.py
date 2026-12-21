#!/usr/bin/env python3
"""Offline unit tests for Starcast deployment, Colab gateway, and live E2E scripts."""
from __future__ import annotations

import importlib.util
import json
import os
import pathlib
import sys
import tempfile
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
    gw = _load("colab_gpu_gateway")
    assert gw.DEFAULT_MAX_MODEL_LEN == 24576
    assert gw.DEFAULT_SESSION == "starcast-gpu"
    assert "tier_a_vllm_server.py" in gw.UPLOAD_FILES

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
            assert secrets_map["VAULT_PROVIDER_SIGNER_SECRET_HEX"] == sentinel_prov
            assert secrets_map["VAULT_COORDINATOR_TOKEN"] == sentinel_tok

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
            assert "VAULT_CONTRACT_ID" in src
            assert "gw_env" in src
            assert "tier_a_vllm_server:app" in src

        # Least privilege: vLLM receives `env`, uvicorn receives `gw_env`
        assert "vllm_cmd, cwd=\"/content\", env=env" in boot_src
        assert "env=gw_env" in boot_src
        assert "EXPECT_VAULT = True" in boot_src and "EXPECT_VAULT = True" in reload_src
    print("[PASS] test_colab_gateway_vault_staging_and_scripts")


def test_deploy_testnet_stack_helpers() -> None:
    dep = _load("deploy_testnet_stack")
    kp = dep._generate_stellar_keypair()
    assert kp["public"].startswith("G") and len(kp["public"]) == 56
    assert kp["secret"].startswith("S") and len(kp["secret"]) == 56
    assert len(kp["pk_hex"]) == 64 and len(kp["seed_hex"]) == 64

    args = dep.build_parser().parse_args(["--slot", "3", "--judge-window", "240", "--fee-bps", "100"])
    assert args.slot == 3 and args.judge_window == 240 and args.fee_bps == 100

    args5 = dep.build_parser().parse_args(["--slot", "5", "--weights-root", "ab" * 32])
    assert args5.slot == 5 and args5.weights_root == "ab" * 32
    assert dep.SLOT_SPECS[5]["model_id"] == "zai-org/GLM-4.7-Flash"
    assert dep.SLOT_SPECS[5]["num_layers"] == 47 and dep.SLOT_SPECS[5]["d_model"] == 2048

    with patch.dict(os.environ, {"CARGO_TARGET_DIR": "/tmp/custom-target"}):
        assert dep._resolve_wasm_dir(None) == pathlib.Path("/tmp/custom-target/wasm32v1-none/release").resolve()
    print("[PASS] test_deploy_testnet_stack_helpers")


def test_slot5_glm47_flash_colab_preset() -> None:
    gw = _load("colab_gpu_gateway")
    with patch.dict(os.environ, {}, clear=False):
        for k in (
            "MPP_MAX_MODEL_LEN",
            "VLLM_TOOL_CALL_PARSER",
            "VLLM_REASONING_PARSER",
            "VLLM_GPU_MEMORY_UTILIZATION",
            "VLLM_MAX_NUM_SEQS",
            "VLLM_KV_CACHE_DTYPE",
            "STARCAST_WEIGHT_PROBE_KIND",
        ):
            os.environ.pop(k, None)

        args5 = gw.build_parser().parse_args(["up", "--model-slot", "5", "-s", "glm47flash", "--no-supervise"])
        cfg5 = gw.resolve_slot_settings(args5)
        assert cfg5["model_slot"] == 5
        assert cfg5["model_id"] == "cyankiwi/GLM-4.7-Flash-AWQ-4bit"
        assert cfg5["display_model_id"] == "zai-org/GLM-4.7-Flash"
        assert cfg5["num_layers"] == 47 and cfg5["d_model"] == 2048
        assert cfg5["cache_prefix"] == "glm47flash"
        assert cfg5["tool_call_parser"] == "glm47"
        assert cfg5["reasoning_parser"] == "glm45"
        assert cfg5["max_model_len"] == 16384
        assert cfg5["gpu_memory_utilization"] == "0.92"
        assert cfg5["max_num_seqs"] == 2
        assert cfg5["kv_cache_dtype"] == "fp8"
        assert cfg5["weight_probe_kind"] == "mla_shared_mlp"
        assert cfg5["min_transformers_major"] == 5
        assert cfg5["enforce_eager"] is False

        # Explicit overrides win over Slot #5 defaults
        args5_ovr = gw.build_parser().parse_args([
            "up", "--model-slot", "5", "--gpu", "A100",
            "--max-model-len", "32768", "--kv-cache-dtype", "auto", "--enforce-eager", "--no-supervise",
        ])
        cfg5_ovr = gw.resolve_slot_settings(args5_ovr)
        assert cfg5_ovr["max_model_len"] == 32768
        assert cfg5_ovr["kv_cache_dtype"] == "auto"
        assert cfg5_ovr["enforce_eager"] is True

        setup_src = gw._build_setup_and_cache_script(
            cfg5["model_id"],
            cfg5["expected_root"],
            num_layers=cfg5["num_layers"],
            d_model=cfg5["d_model"],
            quant_scheme=cfg5["quant_scheme"],
            cache_prefix=cfg5["cache_prefix"],
            weight_probe_kind=cfg5["weight_probe_kind"],
            min_transformers_major=cfg5["min_transformers_major"],
        )
        boot_src = gw._build_boot_script(
            model_id=cfg5["model_id"],
            max_model_len=cfg5["max_model_len"],
            tool_call_parser=cfg5["tool_call_parser"],
            use_named_tunnel=False,
            channel_contract_id=gw.DEFAULT_CHANNEL_CONTRACT_ID,
            opml_judge_v2_id=gw.DEFAULT_OPML_JUDGE_V2_ID,
            provider_address=gw.DEFAULT_PROVIDER_ADDRESS,
            price_stroops="1000",
            model_slot=5,
            display_model_id=cfg5["display_model_id"],
            num_layers=47,
            d_model=2048,
            cache_prefix="glm47flash",
            expected_root="",
            gpu_engine_label=cfg5["gpu_engine_label"],
            reasoning_parser=cfg5["reasoning_parser"],
            gpu_memory_utilization=cfg5["gpu_memory_utilization"],
            max_num_seqs=cfg5["max_num_seqs"],
            kv_cache_dtype=cfg5["kv_cache_dtype"],
            enforce_eager=True,
            weight_probe_kind=cfg5["weight_probe_kind"],
        )
        sup_src = gw._build_supervisor_cycle_script(
            cycle_ticks=45,
            interval_sec=60,
            model_id=cfg5["model_id"],
            max_model_len=cfg5["max_model_len"],
            tool_call_parser=cfg5["tool_call_parser"],
            use_named_tunnel=False,
            channel_contract_id=gw.DEFAULT_CHANNEL_CONTRACT_ID,
            opml_judge_v2_id=gw.DEFAULT_OPML_JUDGE_V2_ID,
            provider_address=gw.DEFAULT_PROVIDER_ADDRESS,
            price_stroops="1000",
            model_slot=5,
            display_model_id=cfg5["display_model_id"],
            num_layers=47,
            d_model=2048,
            cache_prefix="glm47flash",
            expected_root="",
            gpu_engine_label=cfg5["gpu_engine_label"],
            reasoning_parser=cfg5["reasoning_parser"],
            gpu_memory_utilization=cfg5["gpu_memory_utilization"],
            max_num_seqs=cfg5["max_num_seqs"],
            kv_cache_dtype=cfg5["kv_cache_dtype"],
            enforce_eager=True,
            weight_probe_kind=cfg5["weight_probe_kind"],
        )
        rel_src = gw._build_reload_gateway_script(
            model_id=cfg5["model_id"],
            max_model_len=cfg5["max_model_len"],
            channel_contract_id=gw.DEFAULT_CHANNEL_CONTRACT_ID,
            opml_judge_v2_id=gw.DEFAULT_OPML_JUDGE_V2_ID,
            provider_address=gw.DEFAULT_PROVIDER_ADDRESS,
            price_stroops="1000",
            model_slot=5,
            display_model_id=cfg5["display_model_id"],
            num_layers=47,
            d_model=2048,
            cache_prefix="glm47flash",
            expected_root="",
            gpu_engine_label=cfg5["gpu_engine_label"],
            weight_probe_kind=cfg5["weight_probe_kind"],
        )

        for label, src in (("setup5", setup_src), ("boot5", boot_src), ("sup5", sup_src), ("rel5", rel_src)):
            compile(src, f"<{label}>", "exec")
        for src in (boot_src, sup_src, rel_src):
            assert "tier_a_vllm_server:app" in src
        assert "WEIGHT_TREE_DEPTH = 17" in setup_src
        assert "WEIGHT_PROBE_KIND = 'mla_shared_mlp'" in setup_src
        assert "MIN_TRANSFORMERS_MAJOR = 5" in setup_src
        assert "mlp.shared_experts" in setup_src
        for src in (boot_src, sup_src):
            assert "'glm47'" in src
            assert '"--reasoning-parser", \'glm45\'' in src
            assert '"--kv-cache-dtype", \'fp8\'' in src
            assert "'0.92'" in src
            assert "STARCAST_WEIGHT_PROBE_KIND" in src
            assert "--enforce-eager" in src
        assert "47-layer GPU smoke test" in boot_src
        assert "STARCAST_WEIGHT_PROBE_KIND" in rel_src
    print("[PASS] test_slot5_glm47_flash_colab_preset")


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


def main() -> int:
    test_colab_gateway_vault_staging_and_scripts()
    test_deploy_testnet_stack_helpers()
    test_slot5_glm47_flash_colab_preset()
    test_e2e_live_testnet_phases_and_daemon_cleanup()
    print("\nALL OFFLINE LIVE-SCRIPT TESTS PASSED!")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
