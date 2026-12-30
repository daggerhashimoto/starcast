/** The only web server started by this drill is a loopback copy with an ephemeral port. */

import assert from "node:assert/strict";
import { test } from "node:test";
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { checkPolicies, checkRollback, readiness, record, verify } from "./release.mjs";

const source = dirname(dirname(fileURLToPath(import.meta.url)));
const oldRevision = "a".repeat(40);
const revision = "b".repeat(40);
const read = (p) => readFileSync(p, "utf8");

function fixture(t) {
  const path = mkdtempSync(join(tmpdir(), "starcast-release-"));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

function staged(dir, rev) {
  for (const name of ["directory", "protocol", "node", "points"]) {
    const relative = "packages/starcast-" + name;
    const pkg = join(dir, relative);
    mkdirSync(join(pkg, "dist"), { recursive: true });
    for (const file of ["package.json", "package-lock.json"]) cpSync(join(source, relative, file), join(pkg, file));
    for (const file of ["index.js", "cli.js"]) writeFileSync(join(pkg, "dist", file), "// offline drill " + rev);
  }
  const web = join(dir, "web-dist");
  mkdirSync(join(web, "assets"), { recursive: true });
  const html = read(join(source, "packages/starcast-web/index.html"));
  const index = html.replace(/src="\/src\/[^"]+"/, 'src="/assets/drill.js"');
  assert.notEqual(index, html);
  writeFileSync(join(web, "index.html"), index);
  writeFileSync(join(web, "assets/drill.js"), "// offline drill " + rev);
}

function copySource(dir) {
  for (const file of [
    "packages/starcast-node/src/operator.ts",
    "packages/starcast-protocol/testdata/v2_wire_vectors.json", "packages/starcast-web/index.html",
    "packages/starcast-web/package-lock.json", "packages/starcast-web/package.json", "packages/starcast-web/src/desktop/bridge.ts",
    "packages/starcast-web/src/lib/config.ts", "packages/starcast-web/src/lib/selection.ts", "packages/starcast-web/desktop.html",
    "packages/starcast-web/src/lib/activity.ts", "packages/starcast-web/src/lib/channel_records.ts",
    "packages/starcast-web/src/desktop/money.ts", "packages/starcast-web/src/desktop/useMoney.ts",
    "packages/starcast-web/src/lib/transfers.ts",
    "packages/starcast-web/src/lib/database.ts", "packages/starcast-web/src/lib/chat_history.ts",
    "packages/starcast-desktop/src/bridge.js", "packages/starcast-desktop/src-tauri/src/network.rs",
    "packages/starcast-desktop/src-tauri/src/commands.rs", "packages/starcast-desktop/src-tauri/src/main.rs",
    "packages/starcast-desktop/src-tauri/build.rs", "packages/starcast-desktop/src-tauri/capabilities/main.json",
    "packages/starcast-desktop/src-tauri/tauri.conf.json", "packages/starcast-desktop/src-tauri/Cargo.lock",
    "packages/starcast-desktop/src-tauri/Cargo.toml", "packages/starcast-desktop/package.json", "packages/starcast-desktop/package-lock.json",
    "cli/package.json", "cli/package-lock.json", "cli/src/shared/config.ts", "cli/src/v2_account.ts", "cli/src/v2_market.ts",
    "cli/src/v2_market_store.ts", "cli/src/v2_channel.ts", "cli/src/v2_gateway.ts", "cli/src/v2_journal.ts",
    "infra/shims", "infra/systemd", "infra/release-formats.json", "ml/bedrock_relay_server.py", "ml/relay_upstreams.py",
  ]) cpSync(join(source, file), join(dir, file), { recursive: true });
}

test("the deployment's real swap and rollback retain custody records, vouchers and recovery state", async (t) => {
  const root = fixture(t);
  const previous = join(root, "app");
  const next = join(previous, ".next");
  const state = join(root, "persistent");
  mkdirSync(state, { mode: 0o700 });
  const claims = JSON.stringify({ available_stroops: "38500", highest_voucher: "10000", close_after_ledger: 310 });
  writeFileSync(join(state, "obligations.json"), claims, { mode: 0o600 });
  staged(previous, oldRevision);
  staged(next, revision);
  writeFileSync(join(previous, "COMMIT"), oldRevision);
  await record({ payload: previous, source, revision: oldRevision });
  const current = await record({
    payload: next, source, revision,
    units: join(source, "infra/systemd"), shims: join(source, "infra/shims"), relay: join(source, "ml"),
  });
  assert.ok(current.observed.relay["relay_upstreams.py"]);
  assert.ok(current.policies.web["connect-src"].includes("https://starcast-gateway.0ai.run"));
  assert.ok(!current.policies.desktop_hosts.includes("starcast-gateway.0ai.run"));
  assert.equal(current.cli_version, JSON.parse(read(join(source, "cli/package.json"))).version);
  assert.equal(current.desktop_version, JSON.parse(read(join(source, "packages/starcast-desktop/package.json"))).version);
  assert.ok(current.cli["src/v2_market_store.ts"] && current.desktop["packages/starcast-desktop/src-tauri/Cargo.lock"]);
  assert.deepEqual(current.policies.desktop.csp["connect-src"], ["'self'", "http://ipc.localhost", "ipc:"]);
  assert.ok(current.policies.desktop.permissions.includes("allow-net-open"));
  assert.equal(current.observed.shims["web-server.mjs"], current.target.shims["web-server.mjs"]);
  assert.equal(checkRollback(next, previous, revision).revision, oldRevision);
  // No service calls. Source only the file-swap functions in an otherwise empty private test layout.
  const script = [
    "source infra/deploy-vps.sh", 'BUILD_DIR="$PWD"', 'SHA="$TEST_NEXT_REVISION"',
    '[[ "$APP_DIR" == "$TEST_DIRECTORY/app" ]] || exit 91',
    'restart_all() { echo "mock restart"; }', 'verify_up() { echo "mock health"; }', "swap_in",
    '[[ "$(cat "$APP_DIR/COMMIT")" == "$SHA" ]] || exit 92',
    'grep -q "$SHA" "$APP_DIR/web-dist/assets/drill.js"', "roll_back",
  ].join("\n");
  const outcome = spawnSync("bash", ["-c", script], {
    cwd: source, env: { PATH: process.env.PATH, BASE_DIR: root, TEST_DIRECTORY: root, TEST_NEXT_REVISION: revision }, encoding: "utf8",
  });
  assert.equal(outcome.status, 0, outcome.stderr);
  assert.match(outcome.stdout, /mock health/);
  assert.equal(read(join(previous, "COMMIT")).trim(), oldRevision);
  assert.equal(verify(previous, oldRevision).revision, oldRevision);
  assert.equal(read(join(state, "obligations.json")), claims);
  assert.match(read(join(previous, "web-dist/assets/drill.js")), new RegExp(oldRevision));
  appendFileSync(join(previous, "packages/starcast-node/dist/cli.js"), "// changed");
  assert.throws(() => verify(previous, oldRevision), /built assets/);
});

test("header drift and broadened desktop permissions block activation", async (t) => {
  const root = fixture(t);
  const web = join(root, "web-dist");
  staged(root, revision);
  const original = join(source, "infra/shims/web-server.mjs");
  const shim = join(root, "web.mjs");
  writeFileSync(shim, read(original).replace("https://points.0ai.run", "https://example.com"));
  await assert.rejects(checkPolicies(source, web, shim), /response headers/);
  for (const name of ["packages/starcast-web/index.html", "packages/starcast-desktop/src-tauri/src/network.rs"]) {
    const path = join(root, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, read(join(source, name)).replace('"directory.0ai.run"', '"starcast-gateway.0ai.run"'));
  }
  await assert.rejects(checkPolicies(root, web, original), /desktop admits the relay/);
  const units = join(root, "units");
  cpSync(join(source, "infra/systemd"), units, { recursive: true });
  appendFileSync(join(units, "starcast-node-modal.service"), "# incompatible");
  await assert.rejects(record({
    source, payload: root, revision, units, shims: join(source, "infra/shims"), relay: join(source, "ml"),
  }), /service template/);
});

async function deploymentFixture(t) {
  const root = fixture(t);
  const before = join(root, "before");
  const after = join(root, "after");
  staged(before, oldRevision);
  staged(after, revision);
  writeFileSync(join(before, "COMMIT"), oldRevision);
  await record({ payload: before, source, revision: oldRevision });
  await record({ payload: after, source, revision });
  // The real activation, health polling, EXIT trap, asset verification and recovery run in isolated
  // paths. No process reaches systemd, git, a network or a real package build.
  const script = `
    source infra/deploy-vps.sh
    [[ "$APP_DIR" == "$TEST_ROOT/app" && "$BUILD_DIR" == "$TEST_ROOT/.build" ]] || exit 91
    preflight() { SHA="$TEST_NEW_REVISION"; }
    export_source() {
      mkdir -p "$BUILD_DIR/infra"
      cp infra/release.mjs "$BUILD_DIR/infra"
    }
    build() { :; }
    stage() { :; }
    check_staged() {
      node "$BUILD_DIR/infra/release.mjs" rollback-check --payload "$NEXT_DIR" --previous "$APP_DIR" --revision "$SHA"
    }
    mv() {
      [[ "$1" == "$TEST_ROOT/app/"* && "$2" == "$TEST_ROOT/app/"* ]] || exit 92
      case "$MODE:$1" in
        "swap-points:$NEXT_DIR/packages/starcast-points"|"swap-inventory:$NEXT_DIR/RELEASE.json")
          [[ ! -e "$APP_DIR/COMMIT" && ! -e "$2" ]] || exit 93
          echo "Interrupted staged move" >&2
          return 1 ;;
        "fail-rollback:$PREVIOUS_DIR/packages/starcast-points")
          echo "Interrupted recovery move" >&2
          return 1 ;;
      esac
      command mv "$@"
    }
    sleep() { :; }
    systemctl() {
      case "$1" in
        show)
          if [[ "$2" == *.service ]]; then
            echo "LoadState=loaded"
            echo "FragmentPath=$UNIT_DIR/$2"
            echo "DropInPaths="
            echo "NeedDaemonReload=no"
          elif [[ "$4" == starcast-node-modal.service ]]; then echo active; else echo inactive; fi ;;
        restart)
          local revision
          revision=$(cat "$APP_DIR/COMMIT")
          echo "restart $revision $2"
          if [[ "$revision" == "$SHA" && "$2" == starcast-node-modal.service && "$MODE" == fail-* ]]; then return 1; fi
          if [[ "$revision" != "$SHA" && "$2" == starcast-points.service && "$MODE" == fail-both ]]; then return 1; fi ;;
        is-active) [[ "$3" != starcast-node-phala.service ]] ;;
        *) return 1 ;;
      esac
    }
    curl() {
      case "$*" in
        */v1/health) echo '{"ok":true,"stale":false}' ;;
        */v1/ready) [[ "$MODE" != delayed ]] && echo '{"indexed_through_unix":4102444800}' ;;
        */assets/none-*.js) echo 404 ;;
        */) cat "$APP_DIR/web-dist/index.html" ;;
        *) return 1 ;;
      esac
    }
    main
  `;
  return function deploy(mode, expected) {
    const dir = join(root, mode);
    const app = join(dir, "app");
    cpSync(before, app, { recursive: true });
    cpSync(after, join(app, ".next"), { recursive: true });
    const outcome = spawnSync("bash", ["-c", script], {
      cwd: source, encoding: "utf8", timeout: 10_000,
      env: {
        PATH: process.env.PATH, BASE_DIR: dir, TEST_ROOT: dir, TEST_NEW_REVISION: revision,
        MODE: mode, READY_TIMEOUT_SEC: "0", START_TIMEOUT_SEC: "0",
      },
    });
    assert.equal(outcome.status, expected, [mode, outcome.error?.message, outcome.stderr, outcome.stdout].join("\n"));
    assert.doesNotMatch(outcome.stdout, /restart \w+ starcast-node-phala/);
    return { before, after, app, outcome };
  };
}

test("failed service activation invokes the actual rollback trap and preserves stopped sellers", async (t) => {
  const deploy = await deploymentFixture(t);
  for (const [mode, expected, active] of [
    ["healthy", 0, revision], ["fail-start", 1, oldRevision], ["fail-both", 4, oldRevision], ["delayed", 3, revision],
  ]) {
    const { app, outcome } = deploy(mode, expected);
    assert.equal(read(join(app, "COMMIT")).trim(), active);
    assert.equal(verify(app, active).revision, active);
    assert.ok(outcome.stdout.includes("restart " + revision + " starcast-node-modal.service"));
    assert.equal(outcome.stdout.includes("restart " + oldRevision + " starcast-web.service"), active === oldRevision);
    if (mode === "fail-start") assert.ok(outcome.stdout.includes("restart " + oldRevision + " starcast-node-modal.service"));
  }
});

test("interrupted file swaps restore the old inventory and interrupted rollback leaves no active revision", async (t) => {
  const deploy = await deploymentFixture(t);
  for (const mode of ["swap-points", "swap-inventory"]) {
    const { app, before, outcome } = deploy(mode, 1);
    assert.match(outcome.stderr, /Interrupted staged move/);
    assert.equal(read(join(app, "COMMIT")).trim(), oldRevision);
    assert.equal(read(join(app, "RELEASE.json")), read(join(before, "RELEASE.json")));
    assert.deepEqual(verify(app, oldRevision), verify(before, oldRevision));
    for (const path of ["packages/starcast-protocol/dist/index.js", "packages/starcast-points/dist/cli.js",
      "packages/starcast-node/dist/index.js", "web-dist/assets/drill.js"]) {
      assert.equal(read(join(app, path)), read(join(before, path)), path);
    }
    assert.ok(!outcome.stdout.includes("restart " + revision));
    assert.ok(outcome.stdout.includes("restart " + oldRevision + " starcast-node-modal.service"));
  }

  // A service failure starts recovery after all staged assets and their COMMIT were installed.
  const { app, before, after, outcome } = deploy("fail-rollback", 4);
  const previous = join(app, ".previous");
  assert.match(outcome.stderr, /Interrupted recovery move/);
  assert.match(outcome.stderr, /version before is not back/);
  assert.ok(outcome.stderr.includes("Inspect " + app + " and " + previous));
  assert.ok(outcome.stdout.includes("restart " + revision + " starcast-node-modal.service"));
  assert.ok(!outcome.stdout.includes("restart " + oldRevision));
  assert.equal(read(join(previous, "COMMIT")).trim(), oldRevision);
  assert.equal(read(join(previous, "RELEASE.json")), read(join(before, "RELEASE.json")));
  assert.equal(read(join(app, "RELEASE.json")), read(join(after, "RELEASE.json")));
  const replaced = "packages/starcast-protocol/dist/index.js";
  const interrupted = "packages/starcast-points/dist/index.js";
  const untouched = "packages/starcast-node/dist/index.js";
  assert.equal(read(join(app, replaced)), read(join(before, replaced)));
  assert.equal(read(join(previous, interrupted)), read(join(before, interrupted)));
  assert.equal(read(join(app, untouched)), read(join(after, untouched)));
  assert.equal(existsSync(join(app, "COMMIT")), false, "a partial rollback cannot claim either release");
  assert.equal(existsSync(join(app, "COMMIT.next")), false);
});

test("a different loaded unit, reload requirement or untracked drop-in stops rollout", () => {
  const script = `
    source infra/deploy-vps.sh
    systemctl() {
      [[ "$1" == show && "$2" == *.service && "$*" != *Environment* ]] || return 1
      if [[ "$2" == starcast-phala-shim.service ]]; then
        case "$MODE" in
          wrong) echo "FragmentPath=/other/$2" ;;
          dropin) echo "DropInPaths=private" ;;
          stale) echo "NeedDaemonReload=yes" ;;
          missing) echo "LoadState=not-found" ;;
        esac
      else
        echo "LoadState=loaded"
        echo "FragmentPath=$UNIT_DIR/$2"
        echo "DropInPaths="
        echo "NeedDaemonReload=no"
        return 0
      fi
      if [[ "$MODE" != wrong ]]; then echo "FragmentPath=$UNIT_DIR/$2"; fi
      if [[ "$MODE" != dropin ]]; then echo "DropInPaths="; fi
      if [[ "$MODE" != stale ]]; then echo "NeedDaemonReload=no"; fi
      if [[ "$MODE" != missing ]]; then echo "LoadState=loaded"; fi
    }
    verify_unit_sources
  `;
  for (const MODE of ["wrong", "dropin", "stale", "missing"]) {
    const result = spawnSync("bash", ["-c", script], { cwd: source, env: { PATH: process.env.PATH, MODE }, encoding: "utf8" });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Check the loaded unit.*starcast-phala-shim/);
    assert.doesNotMatch(result.stderr, /private/);
  }
});

test("old and new releases must agree on wire, state and network before any swap", async (t) => {
  const root = fixture(t);
  const previous = join(root, "previous");
  const next = join(root, "next");
  staged(previous, oldRevision);
  staged(next, revision);
  writeFileSync(join(previous, "COMMIT"), oldRevision);
  await record({ payload: previous, source, revision: oldRevision });
  // Produce an isolated source inventory with a deliberately incompatible format.
  const alternate = join(root, "alternate");
  copySource(alternate);
  const formats = join(alternate, "infra/release-formats.json");
  writeFileSync(formats, JSON.stringify({ ...JSON.parse(read(formats)), provider: 2 }));
  await record({ payload: next, source: alternate, revision });
  assert.throws(() => checkRollback(next, previous, revision), /compatibility/);
  assert.throws(() => verify(next, oldRevision), /revision/);
  const config = join(alternate, "packages/starcast-web/src/lib/config.ts");
  assert.equal(readiness(alternate).mainnet_allowed, false);
  writeFileSync(config, read(config).replace('chain: "stellar-testnet"', 'chain: "stellar-mainnet"'));
  assert.throws(() => readiness(alternate), /Testnet web setting/);
});

test("format, asset, startup or desktop IPC drift blocks release before an inventory is published", async (t) => {
  const root = fixture(t);
  const source = join(root, "source");
  const payload = join(root, "candidate");
  copySource(source);
  staged(payload, revision);
  for (const [name, original, changed, error] of [
    ["infra/release-formats.json", '"cli_authority": 1', '"cli_authority": 0', /compatibility generation/],
    ["packages/starcast-node/src/operator.ts", "const SELLER_STATE_VERSION = 2;", "const SELLER_STATE_VERSION = 3;", /generation mismatch for seller/],
    ["packages/starcast-web/src/lib/transfers.ts", "transfer.v1.", "transfer.v2.", /compatibility generation/],
    ["packages/starcast-web/src/desktop/money.ts", "const KEPT_VERSION = 2;", "const KEPT_VERSION = 3;", /generation mismatch for desktop_wallet/],
    ["cli/src/v2_journal.ts", "starcast-cli-receipts-v1", "starcast-cli-receipts-v2", /exchange format/],
    ["cli/src/v2_gateway.ts", "starcast-gateway-v1", "starcast-gateway-v3", /generation mismatch for gateway/],
    ["packages/starcast-web/src/lib/database.ts", "const VERSION = 2;", "const VERSION = 3;", /generation mismatch for web_database/],
    ["cli/src/shared/config.ts", 'assetCode: "USDC"', 'assetCode: "Other"', /Testnet CLI setting/],
    ["infra/systemd/starcast-directory.service", "--require-state", "--initialize-state", /state guard/],
    ["infra/systemd/starcast-points.service", "--lifecycle", "", /Missing lifecycle/],
    ["infra/systemd/starcast-points.service", "6438480", "6438481", /--start-ledger/],
    ["infra/systemd/starcast-points.service", "6424237", "6438478", /--deposits-start-ledger/],
    ["infra/systemd/starcast-points.service", "/probes.json", "/unknown.json", /activity-source/],
    ["infra/systemd/starcast-node-phala.service", "--config", "--publish --confirm-rights --config", /operator-controlled/],
    ["packages/starcast-web/desktop.html", "ipc: http://ipc.localhost", "ipc: https://example.com", /local IPC/],
    ["packages/starcast-desktop/src-tauri/capabilities/main.json", '"local": true', '"local": false', /desktop permissions/],
    ["packages/starcast-desktop/src-tauri/src/main.rs", "compile_error!", "println!", /test driver/],
  ]) {
    const path = join(source, name);
    const saved = read(path);
    assert.ok(saved.includes(original), name);
    writeFileSync(path, saved.replaceAll(original, changed));
    await assert.rejects(record({ payload, source, revision }), error, name);
    writeFileSync(path, saved);
  }
  const result = await record({ payload, source, revision });
  assert.equal(result.compatibility.state.provider, 1);
});

test("unit templates require existing state and explicit seller authorization", () => {
  for (const name of ["directory", "points", "node-modal", "node-phala"]) {
    const unit = read(join(source, "infra/systemd/starcast-" + name + ".service"));
    const launch = /^ExecStart=(.+)$/m.exec(unit)[1];
    assert.match(launch, /--require-state/);
    if (name.startsWith("node-")) {
      assert.match(launch, /\$STARCAST_SELLER_RELEASE_FLAGS$/);
      assert.doesNotMatch(launch, /--publish|--confirm-rights/);
    }
  }
});
