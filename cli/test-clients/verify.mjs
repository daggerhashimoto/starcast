/** Run the browser's copy examples verbatim. Each client gets its own profile and temporary
 * buyer, an encrypted loopback seller and the CLI's in-memory settlement implementation. */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { Keypair } from "@stellar/stellar-sdk";

const fixtures = fileURLToPath(new URL("./", import.meta.url));
const root = path.resolve(fixtures, "..");
const web = path.resolve(root, "../packages/starcast-web/src");
const model = "starcast-fixture-8b";
const origin = "http://127.0.0.1:8787";
const run = promisify(execFile);
const flags = (values) => new Map(Object.entries(values));
const quiet = () => {};
const read = (name) => fs.readFileSync(path.join(fixtures, name), "utf8");
const pythonPin = (client) => read("requirements.txt").split("\n")
  .find((row) => row.startsWith(client + "==")).split("==")[1];

function cliArgs(command) {
  const [program, ...args] = command.split(" ");
  assert.equal(program, "starcast");
  return args;
}

export async function verifySdkClients(stage, python) {
  stage = path.resolve(stage);
  const env = { HOME: stage, PATH: process.env.PATH, LANG: "C", SDK_ORIGIN: origin, SDK_PORT: "8787" };
  const file = (...parts) => path.join(stage, ...parts);
  const load = (name) => import(pathToFileURL(file(name + ".js")).href);
  const tsc = (...args) => run(process.execPath, [path.join(root, "node_modules/typescript/bin/tsc"), ...args], {
    cwd: stage, env, timeout: 180_000,
  }).catch((error) => { throw new Error(error.stdout || "Could not compile fixture"); });
  const modules = ["--target", "ES2022", "--module", "NodeNext", "--moduleResolution", "NodeNext"];
  // Use private build folders, even while another checkout test is rebuilding dist.
  await tsc(...modules, "--noCheck", "--rootDir", path.join(root, "src"), "--outDir", "buyer",
    ...["index", "v2_tests/fake_contracts", "v2_tests/strict_market"].map((name) => path.join(root, "src", name + ".ts")));
  await tsc(...modules, "--noCheck", "--rootDir", web, "--outDir", "web", path.join(web, "components/commands.ts"));
  const { sdkSnippet, commandsFor, RUN, RESTORE } = await load("web/components/commands");
  const versions = JSON.parse(read("package.json")).dependencies;
  const clients = ["openai", "anthropic"];
  for (const client of clients) {
    fs.mkdirSync(file(client), { mode: 0o700 });
    const write = (name, body) => fs.writeFileSync(file(client, name), body, { mode: 0o600 });
    write("verify.ts", read(client + ".ts"));
    write("example.ts", sdkSnippet(client, "TypeScript", model, 256) +
      '\nimport { verify } from "./verify.js";\nawait verify(client, reply);\n');
    write("check.py", read("check_" + client + ".py"));
    write("example.py", read("loopback.py") + "\nfrom importlib.metadata import version\n" +
      'assert version("' + client + '") == "' + pythonPin(client) + '"\n' +
      sdkSnippet(client, "Python", model, 256) +
      "\nfrom check import verify\nverify(client, reply)\n");
  }
  // Typecheck both copied examples and streamed continuations against the actual SDK declarations.
  await tsc(...modules, "--strict", "--skipLibCheck", "--types", "node", ...clients.map((c) => c + "/example.ts"));

  // Do not inherit wallet, provider, agent or proxy variables in the mock buyer.
  for (const name of Object.keys(process.env)) {
    if (/^(STARCAST|BITS|OPENAI|ANTHROPIC)_/.test(name)) delete process.env[name];
  }
  const { Market, say, until } = await load("buyer/v2_tests/market");
  const { fakeContracts, DEPOSITS } = await load("buyer/v2_tests/fake_contracts");
  const { syntheticSelection } = await load("buyer/v2_tests/strict_market");
  const { cmdV2Vault, openV2Proxy } = await load("buyer/v2_cli");
  const { clientKeyPath } = await load("buyer/v2_account");
  const { DirectoryDiscoveryAdapter } = await load("buyer/v2_router");
  const { verifyReceipt } = await load("buyer/v2_protocol");
  const { writePrivateFile } = await load("buyer/v2_market_store");
  const { redactSecrets } = await load("buyer/shared/safe_text");
  for (const client of clients) {
    const cwd = file(client);
    const state = path.join(cwd, "state");
    fs.mkdirSync(state, { mode: 0o700 });
    process.env.STARCAST_STATE_DIR = state;
    const execute = async (program, args) => {
      try {
        const result = await run(program, args, { cwd, env: { ...env, STARCAST_STATE_DIR: state }, timeout: 60_000 });
        return result.stdout.trim();
      } catch (error) {
        throw new Error(redactSecrets(error.stderr || "Local fixture did not finish").slice(-1600));
      }
    };
    const cli = (command, sdk = false) => execute(process.execPath, [
      ...sdk ? ["--import", path.join(fixtures, "loopback.mjs")] : [], file("buyer/index.js"), ...cliArgs(command),
    ]);
    const protocol = client === "openai" ? "openai-chat" : "anthropic-messages";
    const market = await Market.open(0n, [{
      e2ee: true, offering: {
        protocols: [protocol], supports_tools: true, service_id: model, aliases: ["starcast/local/" + model],
      },
      script: (request) => request.tool_choice?.name === "echo" ? {
        deltas: [
          { type: "delta", tool_call: { index: 0, id: "call_1", name: "echo", arguments: '{"word":' } },
          { type: "delta", tool_call: { index: 0, arguments: '"ready"}' } },
        ], finish: "tool_calls",
      } : { deltas: say("re", "ady") },
    }]);
    const restore = fakeContracts(market.ledger);
    let proxy;
    try {
      const [seller] = market.sellers;
      const network = { "channels-contract": market.ledger.domain.channelsContractId, "deposits-contract": DEPOSITS };
      writePrivateFile(clientKeyPath(), Keypair.random().secret());
      await cmdV2Vault(flags(network), ["deposit", "1"], quiet);
      const directory = market.directory.url;
      const candidates = await new DirectoryDiscoveryAdapter(directory, { allowLocalEndpoints: true }).query({});
      const selection = syntheticSelection(candidates, {
        protocol, max_output_tokens: 256, required: { tools: true, reasoning: false, verified_tee: false, encrypted: true },
      });
      const profile = path.join(cwd, "starcast-selection.json");
      fs.writeFileSync(profile, JSON.stringify(selection));
      // If the actual copied port is in use, fail before issuing a credential or starting a client.
      proxy = await openV2Proxy(flags({ ...network, profile, directory, "allow-local-sellers": true }),
        { host: "127.0.0.1", port: 8787 }, quiet);
      assert.equal(proxy.baseUrl, origin);
      const commands = commandsFor(client);
      assert.equal(JSON.parse(await cli(commands.issue)).key_written, true);
      const setup = JSON.parse(await cli(commands.setup));
      const packageName = client === "openai" ? client : "@anthropic-ai/sdk";
      assert.equal(setup.detected_version, versions[packageName]);
      assert.equal(setup.base_url, client === "openai" ? origin + "/v1" : origin);
      assert.deepEqual(JSON.parse(await cli(RUN, true)), [model]);
      assert.equal(seller.requests.length, 0);
      for (const language of ["TypeScript", "Python"]) {
        const before = seller.requests.length;
        const output = language === "Python"
          ? await execute(python, ["-I", "-S", "-B", "example.py"])
          : await execute(process.execPath, ["--import", path.join(fixtures, "loopback.mjs"), "example.js"]);
        assert.match(output, /ready/);
        const turns = seller.requests.slice(before);
        assert.deepEqual(turns.map((r) => r.max_output_tokens), [256, 64, 64]);
        assert.ok(turns.every((r) => r.service_id === model));
        assert.equal(turns[1].tool_choice.name, "echo");
        assert.equal(turns[2].messages.at(-1).content[0].type, "tool_result");
        assert.equal(seller.e2eeHeaders.length, seller.requests.length);
        const { receipts } = JSON.parse(await cli("starcast activity export --proof"));
        assert.equal(receipts.length, before + 3);
        for (const turn of turns) {
          const entry = receipts.find((r) => r.receipt.request_id === turn.request_id);
          assert.equal(entry?.selection_id, selection.selection_id);
          assert.ok(verifyReceipt(entry.receipt));
          assert.equal(entry.receipt.usage.input_tokens, 10);
          assert.equal(entry.receipt.usage.output_tokens, 5);
        }
        const version = language === "Python" ? pythonPin(client) : versions[packageName];
        console.log(client, language, version, "passed · copied example, streamed tool, continuation, terminal usage, three signed receipts");
      }
      await until(() => seller.paidStroops === 420n, "six synthetic bills");
      assert.equal(JSON.parse(await cli(RESTORE)).restored, true);
    } finally {
      try { await proxy?.shutdown(); }
      finally { restore(); await market.close(); }
    }
  }
}
