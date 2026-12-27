export PATH := $(HOME)/.cargo/bin:$(PATH)

# Honor a shared `CARGO_TARGET_DIR` (e.g. git worktrees); defaults to the in-tree `target/`.
CARGO_TARGET_DIR ?= target
WASM_DIR := $(CARGO_TARGET_DIR)/wasm32v1-none/release
E2E_STATE_DIR ?= $(HOME)/.starcast/live-e2e
COLAB_GPU ?= L4
COLAB_SESSION ?= qwen30b
E2E_PHASES ?= all
E2E_TIER_B ?= auto
# In dependency order: each package links to the built files of the ones before it.
V2_PACKAGES := starcast-protocol starcast-directory starcast-node starcast-points

.PHONY: test build-wasm audit-wasm check-contracts check-typecheck check-cli check-web check-ml check-scripts \
        check-packages check-v2-scripts check-all deploy-testnet colab-up colab-reload colab-stop e2e-live

test:
	cargo test -- --nocapture

build-wasm:
	stellar contract build

audit-wasm: build-wasm
	python3 scripts/audit_wasm_no_floats.py \
		$(WASM_DIR)/mpp_stream_channel.wasm \
		$(WASM_DIR)/opml_judge.wasm \
		$(WASM_DIR)/mpp_vault.wasm \
		$(WASM_DIR)/starcast_deposits.wasm \
		$(WASM_DIR)/starcast_channels.wasm

# `test` skips the tests of the compiled v2 contracts when they are not built. Here they must run.
check-contracts: audit-wasm
	STARCAST_REQUIRE_WASM=1 cargo test -- --nocapture

check-typecheck:
	cd cli && npm run typecheck
	cd web && npx tsc --noEmit -p tsconfig.app.json && npx tsc --noEmit -p tsconfig.node.json

# The CLI's parity test compares it with the built protocol package.
check-cli:
	cd packages/starcast-protocol && { [ -d node_modules ] || npm ci --no-audit --no-fund; } && npm run build
	cd cli && npm test

check-web:
	cd web && npm run build && npm run test:ui

check-ml:
	cd ml && uv run --frozen python test_vault_coordinator.py && uv run --frozen python test_mpp_server.py && uv run --frozen python test_bedrock_relay_server.py && uv run --frozen python test_relay_upstreams.py && uv run --frozen python test_final_charge.py && uv run --frozen python test_free_tier.py && uv run --frozen python test_web_search.py

check-scripts:
	python3 -m py_compile scripts/audit_wasm_no_floats.py scripts/colab_qwen3_gateway.py scripts/deploy_testnet_stack.py scripts/e2e_live_testnet.py scripts/demo_mpp_streaming_testnet.py
	node --check scripts/soroban_multiauth.mjs
	cd ml && uv run --frozen python ../scripts/test_live_scripts.py

# `npm ci` builds a package too, through its `prepare` script.
check-packages:
	@set -e; for name in $(V2_PACKAGES); do \
		if [ ! -d "packages/$$name" ]; then echo "[packages] $$name is not here yet, skipped"; continue; fi; \
		echo "[packages] $$name"; \
		if [ -d "packages/$$name/node_modules" ]; then (cd "packages/$$name" && npm run build); \
		else (cd "packages/$$name" && npm ci --no-audit --no-fund); fi; \
		(cd "packages/$$name" && npm run typecheck && npm test); \
	done

check-v2-scripts:
	python3 -m py_compile scripts/deploy_testnet_v2.py scripts/colab_v2_node.py
	python3 -m unittest scripts/test_v2_scripts.py

check-all: check-contracts check-packages check-cli check-ml check-scripts check-v2-scripts check-web

# Replicable Live GPU + Stellar Testnet E2E Workflow
deploy-testnet: audit-wasm
	cd ml && uv run --frozen python ../scripts/deploy_testnet_stack.py --state-dir "$(E2E_STATE_DIR)" --wasm-dir "$(abspath $(WASM_DIR))"

colab-up:
	python3 scripts/colab_qwen3_gateway.py up --gpu "$(COLAB_GPU)" -s "$(COLAB_SESSION)" --deployment-file "$(E2E_STATE_DIR)/deployment.json" --no-supervise

colab-reload:
	python3 scripts/colab_qwen3_gateway.py reload-gateway -s "$(COLAB_SESSION)" --deployment-file "$(E2E_STATE_DIR)/deployment.json"

colab-stop:
	python3 scripts/colab_qwen3_gateway.py stop -s "$(COLAB_SESSION)"

e2e-live:
	cd ml && uv run --frozen python ../scripts/e2e_live_testnet.py --state-dir "$(E2E_STATE_DIR)" --phases "$(E2E_PHASES)" --tier-b "$(E2E_TIER_B)"
