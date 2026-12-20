export PATH := $(HOME)/.cargo/bin:$(PATH)

.PHONY: test build-wasm audit-wasm check-cli check-web check-ml check-all

test:
	cargo test -- --nocapture

build-wasm:
	stellar contract build

audit-wasm: build-wasm
	python3 scripts/audit_wasm_no_floats.py \
		target/wasm32v1-none/release/mpp_stream_channel.wasm \
		target/wasm32v1-none/release/opml_judge.wasm

check-cli:
	cd cli && npm test

check-web:
	cd web && npm run build && npm run test:ui

check-ml:
	cd ml && uv run python test_mpp_server.py && uv run python test_bedrock_relay_server.py

check-all: test audit-wasm check-cli check-ml check-web
