/** Client setup is a separate, reversible descriptor. It never edits a user's shell startup
 * files or agent configuration and never contains an inference credential. */
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";
import { resolveStateRootDir } from "./shared/state.js";
import { scopedRuntime } from "./v2_diagnose.js";
import { type ClientName, ENDPOINTS, type Selection, checkClient, conversationSeller } from "./v2_market.js";
import { MarketError, MarketStore, randomHex, readPrivateFile } from "./v2_market_store.js";
import { CLI_VERSION, type Runtime, localBase } from "./v2_runtime.js";
import { type Tool, Workspace } from "./v2_workspace.js";

interface Descriptor {
  schema: "starcast-client-v1";
  version: string;
  client: ClientName;
  detected_version: string | null;
  compatibility: "protocol_only";
  endpoint: string;
  base_url: string;
  port: number;
  model: string;
  output_limit: number;
  pinned_seller?: string;
  selection_id: string;
  key_file: string;
}

interface Backup { expected: string; previous: string | null; mode: number }
const customerRequire = () => createRequire(path.resolve("package.json"));
const sdk = (client: ClientName) => client === "openai" ? "openai" : "@anthropic-ai/sdk";
const executable = (client: ClientName) => client === "claude-code" ? "claude" : client;

/** Avoid forwarding unrelated wallet, provider or proxy credentials to an application. */
function environment(): NodeJS.ProcessEnv {
  const names = ["HOME", "PATH", "LANG", "LC_ALL", "TERM", "SHELL", "USER", "TMPDIR", "TEMP", "TMP",
    "USERPROFILE", "APPDATA", "LOCALAPPDATA", "SystemRoot", "PATHEXT", "ProgramFiles", "NO_COLOR", "COLORTERM"];
  return Object.fromEntries(names.flatMap((name) => process.env[name] ? [[name, process.env[name]]] : []));
}

export function clientVersion(client: ClientName): string | null {
  let raw: unknown;
  if (client === "openai" || client === "anthropic") {
    try {
      const req = customerRequire();
      let dir = path.dirname(req.resolve(sdk(client)));
      for (let depth = 0; depth < 4; depth++, dir = path.dirname(dir)) {
        const pkg = path.join(dir, "package.json");
        if (fs.existsSync(pkg)) {
          const meta = JSON.parse(fs.readFileSync(pkg, "utf8"));
          if (meta.name === sdk(client)) { raw = meta.version; break; }
        }
      }
    } catch { return null; }
  } else {
    const child = spawnSync(executable(client), ["--version"], {
      timeout: 3_000, maxBuffer: 16_384, env: environment(), encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
    });
    if (child.status !== 0) return null;
    raw = child.stdout;
  }
  return typeof raw === "string" ? /\b[0-9]{1,4}\.[0-9]{1,4}(?:\.[0-9]{1,4})?\b/.exec(raw)?.[0] ?? null : null;
}

function describe(listener: Runtime, tool: Tool, keyFile: string): Descriptor {
  const { client, profile } = tool;
  const root = localBase(listener);
  checkClient(profile, client);
  const seller = conversationSeller(profile, client);
  return {
    schema: "starcast-client-v1", version: CLI_VERSION, client,
    compatibility: "protocol_only", detected_version: clientVersion(client),
    endpoint: root + ENDPOINTS[profile.protocol],
    base_url: profile.protocol === "anthropic-messages" ? root : root + "/v1",
    port: listener.port, model: profile.service_id, output_limit: profile.max_output_tokens,
    ...(seller ? { pinned_seller: seller } : {}),
    selection_id: profile.selection_id, key_file: path.resolve(keyFile),
  };
}

function install(file: string, body: Buffer, mode: number): void {
  const tmp = file + ".starcast-" + randomHex(6);
  fs.writeFileSync(tmp, body, { flag: "wx", mode, flush: true });
  try {
    fs.chmodSync(tmp, mode);
    fs.renameSync(tmp, file);
  } finally { fs.rmSync(tmp, { force: true }); }
}

function existing(file: string): Buffer | null {
  if (!fs.existsSync(file)) return null;
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 1_048_576 ||
      (process.getuid && stat.uid !== process.getuid())) throw new Error("Use a regular, locally owned setup file.");
  return fs.readFileSync(file);
}

const modified = () => new MarketError("setup_changed",
  "The setup file changed or belongs to another device. Keep your changes and choose another output file.");

function configurationFile(output: string) {
  const file = path.join(fs.realpathSync(path.dirname(output)), path.basename(output));
  const segment = path.relative(fs.realpathSync(resolveStateRootDir()), file).split(path.sep)[0].toLowerCase();
  if (["market-v1", "market-v1.key", "testnet-wallet.json", "client.key", "client-mainnet.key",
    "v2-channels", "channel-leases", "node", "running", "gateway-v1.json", "event-inbox"].includes(segment)) {
    throw new Error("Choose a setup file outside wallet, channel and gateway state.");
  }
  return file;
}

export async function setupClient(
  db: MarketStore, client: ClientName, keyFile: string, output: string, port?: number, replace = false,
) {
  const listener = await scopedRuntime(port);
  const principal = new Workspace(db).authenticate(readPrivateFile(keyFile), listener.profile);
  if (principal.tool.client !== client) throw new MarketError("client_mismatch", "Use a key issued for this client.");
  const file = configurationFile(output);
  if (file === fs.realpathSync(keyFile)) throw new Error("Choose a separate configuration file.");
  const descriptor = describe(listener, principal.tool, keyFile);
  const data = Buffer.from(JSON.stringify(descriptor, null, 2) + "\n");
  const id = db.digest("setup", file);
  const expected = db.digest("descriptor", data.toString("base64"));
  const before = existing(file);
  const previous = db.one<Backup>("SELECT * FROM setups WHERE path_digest=?", id);
  if (previous && (!before || db.digest("descriptor", before.toString("base64")) !== previous.expected)) throw modified();
  if (!previous && before && !replace) throw new Error("File exists. Use a new --out or --replace to back it up first.");
  if (previous && previous.expected === expected) return publicSetup(descriptor);
  const backup = previous ?? {
    previous: before && db.seal("backup/" + id, before.toString("base64")),
    mode: before ? fs.lstatSync(file).mode & 0o777 : 0o600,
  };
  // Persist recovery data before replacing anything, including across interruption.
  db.transaction(() => db.run("INSERT OR REPLACE INTO setups VALUES (?,?,?,?)",
    id, expected, backup.previous, backup.mode));
  try { install(file, data, 0o600); }
  catch (error) {
    if (previous) db.run("UPDATE setups SET expected=? WHERE path_digest=?", previous.expected, id);
    else db.run("DELETE FROM setups WHERE path_digest=?", id);
    throw error;
  }
  return publicSetup(descriptor);
}

function publicSetup({ key_file: _omitted, ...publicFields }: Descriptor) {
  return {
    ...publicFields, note: publicFields.client === "cursor"
      ? "Manual configuration only. Remote extensions may not reach loopback. Do not expose the proxy to the public internet." +
        (publicFields.pinned_seller ? " The proxy enforces pinned_seller even without an X-Starcast-Seller header." : "")
      : "Use starcast run --config with this file. The client has no verified application badge." +
        (publicFields.pinned_seller ? " The launcher pins the primary seller for this conversation." : ""),
  };
}

function checkedSetup(db: MarketStore, output: string) {
  const file = configurationFile(output);
  const id = db.digest("setup", file);
  const backup = db.one<Backup>("SELECT * FROM setups WHERE path_digest=?", id);
  const body = existing(file);
  if (!body || !backup || backup.expected !== db.digest("descriptor", body.toString("base64"))) throw modified();
  return { file, id, backup, descriptor: JSON.parse(body.toString("utf8")) as Descriptor };
}

export function restoreClient(db: MarketStore, output: string) {
  const { file, id, backup } = checkedSetup(db, output);
  if (backup.previous === null) fs.unlinkSync(file);
  else install(file, Buffer.from(db.unseal("backup/" + id, backup.previous), "base64"), backup.mode);
  db.run("DELETE FROM setups WHERE path_digest=?", id);
  return { restored: true, previous_file: backup.previous !== null };
}

function readTask(): string {
  if (process.stdin.isTTY) throw new Error("Pipe the task on stdin when using --send.");
  const buffer = Buffer.allocUnsafe(1_048_577);
  let bytes = 0;
  while (bytes < buffer.length) {
    const length = fs.readSync(0, buffer, bytes, buffer.length - bytes, null);
    if (!length) break;
    bytes += length;
  }
  const task = buffer.toString("utf8", 0, bytes);
  if (!task.trim() || bytes === buffer.length) throw new Error("Supply a nonempty task up to 1 MiB.");
  return task;
}

function spawnClient(name: string, args: string[], env: NodeJS.ProcessEnv, input?: string): number {
  const result = spawnSync(name, args, {
    env, ...(input ? { input, stdio: ["pipe", "inherit", "inherit"] as ["pipe", "inherit", "inherit"] } : { stdio: "inherit" }),
  });
  if (result.error) throw new Error("The selected client could not start. Install it locally and rerun setup.");
  return result.status ?? 1;
}

/** Keep this identical for the interactive launcher and the opt-in, isolated client tests.
 * The API credential belongs in the child environment only. No setting is written to a user's profile. */
export function codingClientLaunch(
  client: "codex" | "claude-code", profile: Selection, base: string, key: string,
): { command: string; args: string[]; env: Record<string, string> } {
  const { service_id: model, max_output_tokens: limit, required: { reasoning } } = profile;
  const pin = conversationSeller(profile, client);
  if (client === "claude-code") {
    return {
      command: "claude", args: ["--bare", "--model", model],
      env: {
        ANTHROPIC_BASE_URL: base, ANTHROPIC_AUTH_TOKEN: key,
        ...(pin ? { ANTHROPIC_CUSTOM_HEADERS: "X-Starcast-Seller: " + pin } : {}),
        ANTHROPIC_DEFAULT_HAIKU_MODEL: model, ANTHROPIC_DEFAULT_SONNET_MODEL: model, ANTHROPIC_DEFAULT_OPUS_MODEL: model,
        CLAUDE_CODE_MAX_OUTPUT_TOKENS: String(limit), CLAUDE_CODE_EFFORT_LEVEL: reasoning ? "high" : "unset",
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", CLAUDE_CODE_DISABLE_TERMINAL_TITLE: "1",
        CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: "1", CLAUDE_CODE_DISABLE_THINKING: "1",
      },
    };
  }
  return {
    command: "codex", env: { STARCAST_TOOL: key },
    args: [
      "-c", 'model_provider="starcast"',
      "-c", `model_providers.starcast={name="Starcast",base_url="${base}",env_key="STARCAST_TOOL",wire_api="responses",request_max_retries=0,stream_max_retries=0` +
        (pin ? `,http_headers={"X-Starcast-Seller"="${pin}"}}` : "}"),
      "-c", 'web_search="disabled"', "-c", 'model_reasoning_summary="none"',
      "-c", "features.multi_agent=false", "-c", "features.multi_agent_v2=false",
      ...(reasoning ? ["-c", 'model_reasoning_effort="medium"'] : []),
      "--model", model,
    ],
  };
}

/** Load the SDK from the caller's own project, without installing a new runtime dependency. */
interface Sdk {
  models: { list(): Promise<{ data: { id: string }[] }> };
  chat?: { completions: { create(body: unknown): Promise<unknown> } };
  messages?: { create(body: unknown): Promise<unknown> };
}

export async function runClient(db: MarketStore, file: string, send: boolean): Promise<number> {
  const { descriptor } = checkedSetup(db, file);
  const { client, key_file, port, model, base_url } = descriptor;
  const listener = await scopedRuntime(port);
  const key = readPrivateFile(key_file);
  const { tool } = new Workspace(db).authenticate(key, listener.profile);
  if (JSON.stringify(describe(listener, tool, key_file)) !== JSON.stringify(descriptor)) {
    throw new Error("The proxy or installed client changed. Run setup again.");
  }
  if (client === "cursor") {
    const fields = publicSetup(descriptor);
    process.stdout.write(JSON.stringify(fields, null, 2) + "\n");
    return 0;
  }
  const env = environment();
  if (client === "claude-code" || client === "codex") {
    if (send) throw new Error("Start the coding client interactively without --send.");
    const { command, args, env: settings } = codingClientLaunch(client, tool.profile, base_url, key);
    return spawnClient(command, args, { ...env, ...settings });
  }
  const body = send ? {
    model, max_tokens: tool.profile.max_output_tokens, messages: [{ role: "user", content: readTask() }],
  } : null;
  if (client === "curl") {
    // Neither the secret nor a user's prompt may appear in a child process argument.
    const config = [
      'header = "Authorization: Bearer ' + key + '"',
      'header = "Content-Type: application/json"',
      ...(body ? ["data-binary = " + JSON.stringify(JSON.stringify(body))] : []),
    ].join("\n") + "\n";
    return spawnClient("curl", ["--disable", "--silent", "--show-error", "--fail-with-body", "--noproxy", "*",
      "--config", "-", body ? descriptor.endpoint : base_url + "/models"], env, config);
  }
  try {
    const module = customerRequire()(sdk(client));
    const Client = module.default ?? module;
    const instance: Sdk = new Client({ apiKey: key, baseURL: base_url, maxRetries: 0 });
    const result = !body ? (await instance.models.list()).data.map(({ id }) => id) :
      client === "anthropic" ? await instance.messages!.create(body) : await instance.chat!.completions.create(body);
    process.stdout.write(JSON.stringify(result, null, 2) + "\n");
    return 0;
  } catch { throw new Error("The SDK did not complete. Check its installation and Activity before retrying."); }
}
