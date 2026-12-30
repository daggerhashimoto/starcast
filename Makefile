# Offline checks for all of Starcast. `make check-all` runs every one but the browser and desktop tests,
# which have targets of their own. Nothing here needs a key, a wallet or a live network.

# Rustup's toolchain first: others on the PATH may not have the WASM target.
export PATH := $(HOME)/.cargo/bin:$(PATH)

# A shared `CARGO_TARGET_DIR` is used if there is one, for example with git worktrees.
CARGO_TARGET_DIR ?= target
WASM_DIR := $(CARGO_TARGET_DIR)/wasm32v1-none/release

# Python with the packages of `ml/pyproject.toml`: `cd ml && uv sync --frozen` makes one. Or name another:
# `make check-ml PYTHON=/path/to/python`. A path is made absolute, as some checks change the folder.
PYTHON ?= $(if $(wildcard ml/.venv/bin/python),ml/.venv/bin/python,python3)
PY := $(if $(findstring /,$(PYTHON)),$(abspath $(PYTHON)),$(PYTHON))

# In this order: the later ones use the built files of the earlier ones. `starcast-points` stands alone.
PACKAGES := starcast-protocol starcast-directory starcast-points starcast-node
ML_TESTS := test_mpp_wire test_bedrock_relay_server test_relay_upstreams test_final_charge test_free_tier test_web_search

# Installs what the lock file says, unless that has been done.
install = { [ -d node_modules ] || npm ci --no-audit --no-fund; }

.PHONY: check-all check-rust check-wasm check-packages check-web check-web-browser check-cli check-ml \
        check-scripts check-market check-market-browser check-desktop build-packages web-test-dependencies clean

# Some suites wait for real servers and time out on a busy machine, so `-j` changes nothing.
.NOTPARALLEL:

check-all: check-rust check-packages check-web check-cli check-ml check-scripts check-market
	@echo "All offline checks passed."

# The contracts are compiled before the tests. Those that run the compiled ones would be skipped otherwise.
check-rust:
	cargo clippy --all-targets -- -D warnings
	$(MAKE) check-wasm
	STARCAST_REQUIRE_WASM=1 cargo test

# Builds both contracts, and fails if one of them has a floating-point type or instruction.
check-wasm:
	stellar contract build
	python3 scripts/audit_wasm_no_floats.py $(WASM_DIR)/starcast_deposits.wasm $(WASM_DIR)/starcast_channels.wasm

check-packages:
	@set -e; for name in $(PACKAGES); do \
		echo "== $$name"; \
		(cd "packages/$$name" && $(install) && npm run typecheck && npm run build && npm test); \
	done

build-packages:
	@set -e; for name in $(PACKAGES); do (cd "packages/$$name" && $(install) && npm run build); done

# The web tests compile the protocol and the seller's setup command from source.
# npm runs prepare on the seller's linked dependencies. Install those first on a fresh checkout.
web-test-dependencies:
	cd packages/starcast-protocol && $(install)
	cd packages/starcast-directory && $(install)
	cd packages/starcast-node && $(install)
	cd packages/starcast-web && $(install)

check-web: web-test-dependencies
	cd packages/starcast-web && npm run typecheck && npm run build && npm test

# Needs Chromium: `cd packages/starcast-web && npx playwright install chromium`.
check-web-browser: web-test-dependencies
	cd packages/starcast-web && npm run test:browser

# One profile crosses the production web client, CLI, two sellers and the directory.
# Run separately so UI-only checks do not have to build every service.
check-market-browser: build-packages web-test-dependencies
	cd cli && $(install) && npm run build && npm run build:tests
	cd packages/starcast-web && npm run build && node test/build.mjs
	node --test scripts/market_browser.test.mjs

# One of its tests compares it with the built protocol package.
check-cli:
	cd packages/starcast-protocol && $(install) && npm run build
	cd cli && $(install) && npm run typecheck && npm run build && npm test && npm pack --dry-run

check-ml:
	@set -e; cd ml; for name in $(ML_TESTS); do echo "== $$name"; "$(PY)" "$$name.py"; done

# These run the real seller node and directory.
check-scripts: build-packages
	"$(PY)" -m py_compile scripts/*.py
	"$(PY)" -m unittest scripts/test_v2_scripts.py

# Local services only. Replays the seller task pack and checks Testnet operations and rollout controls.
check-market: build-packages
	cd cli && $(install) && npm run build
	node scripts/rehearse_sellers.mjs
	node --test packages/starcast-directory/test/owner_replica.integration.mjs
	node --test --test-concurrency=1 infra/shims/phala-shim.test.mjs
	node --test --test-concurrency=1 infra/*.test.mjs
	node --test --test-concurrency=1 experiments/operations/*.test.mjs

# Needs what Tauri needs on this system, and up to 3 GB for the build. `make clean` frees it.
check-desktop:
	cd packages/starcast-web && $(install)
	cd packages/starcast-desktop && npm run page && npm test
	cd packages/starcast-desktop/src-tauri && cargo check --locked && cargo test --locked

# Both Rust build folders. They are large, and are built again when needed.
clean:
	rm -rf target packages/starcast-desktop/src-tauri/target
