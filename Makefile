export PATH := $(HOME)/.cargo/bin:$(PATH)

# Honor a shared `CARGO_TARGET_DIR` (e.g. git worktrees); defaults to the in-tree `target/`.
CARGO_TARGET_DIR ?= target
WASM_DIR := $(CARGO_TARGET_DIR)/wasm32v1-none/release

.PHONY: test build-wasm audit-wasm check-typecheck check-cli check-web check-ml check-all

test:
	cargo test -- --nocapture

build-wasm:
	stellar contract build

audit-wasm: build-wasm
	python3 scripts/audit_wasm_no_floats.py \
		$(WASM_DIR)/mpp_stream_channel.wasm \
		$(WASM_DIR)/opml_judge.wasm \
		$(WASM_DIR)/mpp_vault.wasm

check-typecheck:
	cd cli && npm run typecheck
	cd web && npx tsc --noEmit -p tsconfig.app.json && npx tsc --noEmit -p tsconfig.node.json

check-cli:
	cd cli && npm test

check-web:
	cd web && npm run build && npm run test:ui

check-ml:
	cd ml && uv run python test_mpp_server.py && uv run python test_bedrock_relay_server.py

check-all: test audit-wasm check-cli check-ml check-web
