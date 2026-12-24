export PATH := $(HOME)/.cargo/bin:$(PATH)

# Honor a shared `CARGO_TARGET_DIR` (e.g. git worktrees); defaults to the in-tree `target/`.
CARGO_TARGET_DIR ?= target
WASM_DIR := $(CARGO_TARGET_DIR)/wasm32v1-none/release
E2E_STATE_DIR ?= $(HOME)/.starcast/live-e2e
COLAB_GPU ?= L4
COLAB_SESSION ?= qwen30b
E2E_PHASES ?= all
E2E_TIER_B ?= auto

.PHONY: test build-wasm audit-wasm check-typecheck check-cli check-web check-ml check-scripts check-all \
        deploy-testnet colab-up colab-reload colab-stop e2e-live engine mirror start check-swarm

# Installs the web app and opens the AI without a server. It needs nothing but Node 22.12 or later.
start: web/node_modules
	cd web && npm run dev -- --open /swarm/

web/node_modules: web/package-lock.json
	cd web && npm ci
	touch web/node_modules

test:
	cargo test -- --nocapture

build-wasm:
	stellar contract build

audit-wasm: build-wasm
	python3 scripts/audit_wasm_no_floats.py \
		$(WASM_DIR)/mpp_stream_channel.wasm \
		$(WASM_DIR)/opml_judge.wasm \
		$(WASM_DIR)/mpp_vault.wasm \
		$(WASM_DIR)/starcast_swarm.wasm \
		$(WASM_DIR)/starcast_dares.wasm

check-typecheck:
	cd cli && npm run typecheck
	cd web && npx tsc --noEmit -p tsconfig.app.json && npx tsc --noEmit -p tsconfig.node.json

check-cli:
	cd cli && npm test

check-web:
	cd web && npm run build && npm run test:ui

check-ml:
	cd ml && uv run --frozen python test_vault_coordinator.py && uv run --frozen python test_mpp_server.py && uv run --frozen python test_bedrock_relay_server.py && uv run --frozen python test_relay_upstreams.py && uv run --frozen python test_final_charge.py

check-scripts:
	python3 -m py_compile scripts/audit_wasm_no_floats.py scripts/colab_qwen3_gateway.py scripts/deploy_testnet_stack.py scripts/e2e_live_testnet.py scripts/demo_mpp_streaming_testnet.py
	node --check scripts/soroban_multiauth.mjs
	cd ml && uv run --frozen python ../scripts/test_live_scripts.py

# Everything about the AI without a server. The tests with a Stellar network need Docker, and are left out
# if there is none. The browsers come with `cd web && npx playwright install`.
check-swarm: web/node_modules
	CARGO_INCREMENTAL=0 cargo test -p whole-ai -p whole-ai-engine -p starcast-swarm -p starcast-dares
	-node --no-warnings scripts/swarm_network.mjs local
	cd web && node --no-warnings --test --test-concurrency=1 --test-force-exit "tests/swarm-*.test.mjs"

check-all: test audit-wasm check-cli check-ml check-scripts check-web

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

# The engine is not a contract, so its crate type is given here: `stellar contract build` would
# otherwise try to build it too. It comes in two files that do the same, one for every browser and a
# quicker one. Where they were built is left out of them.
BUILD_ENGINE = CARGO_INCREMENTAL=0 RUSTFLAGS="-C target-feature=+simd128 --remap-path-prefix $(HOME)=~" cargo rustc --profile engine \
	--target wasm32-unknown-unknown -p whole-ai-engine --crate-type cdylib
BUILT_ENGINE = $(CARGO_TARGET_DIR)/wasm32-unknown-unknown/engine/whole_ai_engine.wasm

engine:
	$(BUILD_ENGINE)
	cp $(BUILT_ENGINE) web/src/swarm/engine.wasm
	$(BUILD_ENGINE) -- --cfg quick
	cp $(BUILT_ENGINE) web/src/swarm/engine-quick.wasm

# Folders with converted models, from which pages load them quicker than from the makers. It downloads the
# makers' files and uploads nothing. MIRROR_DIR=<folder> puts them somewhere else than web/public/models.
mirror:
	node --no-warnings scripts/swarm_mirror.mjs $(MIRROR_DIR)
