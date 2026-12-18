/**
 * Local verification suite for `starcast`:
 *   1. Cross-language JS (@stellar/stellar-sdk 17.4.0) <-> Python (`colab_qwen30b_vllm_server.py`)
 *      bit-exact 120-byte `BTSR_MPP_VOUCH_1` preimage & Ed25519 signature parity.
 *   2. Client-side Secret/PII Guard detection & clean-prompt pass tests.
 *   3. Live end-to-end HTTP 402 + SSE streaming + strict mid-stream & final Ed25519
 *      voucher signing + bait-and-switch dispute-bundle verification against local
 *      `MPP_MOCK_MODE=1` FastAPI server (Model Slot #3, 48 layers, d=2048).
 */

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Keypair } from "@stellar/stellar-sdk";
import { TESTNET_DEFAULTS, formatStroopsToXlm, xlmToStroops } from "./config.js";
import { fetchMppDisputeBundle, fetchMppInfo, probeMpp402 } from "./mpp.js";
import { formatPrivacyWarning, scanPromptForSecrets } from "./privacy.js";
import { startStarcastProxy } from "./proxy.js";
import {
  VOUCHER_DOMAIN_TAG,
  VOUCHER_PREIMAGE_LEN,
  ZERO_HASH_32_HEX,
  buildVoucherPreimage,
  bytesToHex,
  sha256Hex,
  signVoucher,
  verifyVoucher,
} from "./voucher.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const CLI_DIR = path.resolve(__dirname, "..");
const REPO_ROOT = path.resolve(CLI_DIR, "..");
const ML_DIR = path.join(REPO_ROOT, "ml");
const CLI_ENTRY = path.join(CLI_DIR, "dist", "index.js");

function findPython(): string {
  const venvPy = path.join(ML_DIR, ".venv", "bin", "python");
  if (fs.existsSync(venvPy)) return venvPy;
  return "python3";
}

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close();
        reject(new Error("Failed to acquire ephemeral localhost port"));
        return;
      }
      const { port } = addr;
      srv.close(() => resolve(port));
    });
  });
}

function runCli(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI_ENTRY, ...args], {
      cwd: CLI_DIR,
      env: { ...process.env, NO_COLOR: "1" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => {
      stdout += String(d);
    });
    child.stderr.on("data", (d) => {
      stderr += String(d);
    });
    child.on("error", reject);
    child.on("close", (code) => {
      resolve({ code: code ?? -1, stdout, stderr });
    });
  });
}

async function waitForServer(baseUrl: string, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastErr = "";
  while (Date.now() < deadline) {
    try {
      const resp = await fetch(`${baseUrl}/api/mpp/info`);
      if (resp.ok) {
        const body = (await resp.json()) as { ready?: boolean };
        if (body.ready) return;
      }
      lastErr = `HTTP ${resp.status}`;
    } catch (err) {
      lastErr = err instanceof Error ? err.message : String(err);
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Mock MPP server at ${baseUrl} did not become ready: ${lastErr}`);
}

// ---------------------------------------------------------------------------
// Test 1: Cross-Language JS <-> Python 120-Byte Voucher & Ed25519 Parity
// ---------------------------------------------------------------------------

function testVoucherParityWithPython(): void {
  console.log("[Test 1] 120-byte BTSR_MPP_VOUCH_1 preimage + JS<->Python Ed25519 parity...");

  assert.equal(xlmToStroops(2), 20_000_000n);
  assert.equal(xlmToStroops("0.0001"), 1000n);
  assert.equal(formatStroopsToXlm(1000n), "0.0001");
  assert.equal(formatStroopsToXlm(20_000_000n), "2");

  const kp1 = Keypair.fromRawEd25519Seed(
    Buffer.from("11".repeat(32), "hex"),
  );
  const kp2 = Keypair.random();

  const vectors = [
    {
      label: "mid-stream interim voucher",
      kp: kp1,
      channelId: 1n,
      voucherSeq: 1n,
      cumulativeTokens: 8n,
      cumulativeAmount: 8000n,
      traceRootHex: ZERO_HASH_32_HEX,
      responseHashHex: sha256Hex("partial streamed tokens"),
    },
    {
      label: "final settlement voucher (Qwen3-30B-A3B Slot #3 weights root)",
      kp: kp2,
      channelId: 9007199254740991n,
      voucherSeq: 42n,
      cumulativeTokens: 256n,
      cumulativeAmount: 256_000n,
      traceRootHex: TESTNET_DEFAULTS.defaultWeightsRoot,
      responseHashHex: sha256Hex("final verified answer"),
    },
    {
      label: "large i128 (>64-bit) cumulative amount boundary",
      kp: kp1,
      channelId: 18446744073709551615n, // u64::MAX
      voucherSeq: 999999999999n,
      cumulativeTokens: 1_000_000n,
      cumulativeAmount: (1n << 90n) + 123456789n,
      traceRootHex: "aa".repeat(32),
      responseHashHex: "bb".repeat(32),
    },
  ];

  const payloadForPython = vectors.map((v) => {
    const signed = signVoucher(v.kp, {
      channelId: v.channelId,
      voucherSeq: v.voucherSeq,
      cumulativeTokens: v.cumulativeTokens,
      cumulativeAmount: v.cumulativeAmount,
      traceRootHex: v.traceRootHex,
      responseHashHex: v.responseHashHex,
    });
    assert.equal(signed.preimage.length, VOUCHER_PREIMAGE_LEN);
    assert.equal(
      Buffer.from(signed.preimage.slice(0, 16)).toString("ascii"),
      VOUCHER_DOMAIN_TAG,
    );
    assert.equal(verifyVoucher(v.kp, v, signed.signature), true);
    assert.equal(verifyVoucher(signed.clientEd25519PkHex, v, signed.signatureHex), true);
    assert.equal(
      verifyVoucher(v.kp, { ...v, cumulativeAmount: v.cumulativeAmount + 1n }, signed.signature),
      false,
    );

    return {
      label: v.label,
      channel_id: v.channelId.toString(),
      voucher_seq: v.voucherSeq.toString(),
      cumulative_tokens: v.cumulativeTokens.toString(),
      cumulative_amount: v.cumulativeAmount.toString(),
      trace_root_hex: signed.traceRootHex,
      response_hash_hex: signed.responseHashHex,
      js_preimage_hex: signed.preimageHex,
      pk_hex: signed.clientEd25519PkHex,
      sig_hex: signed.signatureHex,
    };
  });

  // Also check negative i128 two's complement preimage encoding against Python
  const negPreimage = buildVoucherPreimage(7n, 1n, 0n, -1n, "00".repeat(32), "00".repeat(32));
  assert.equal(bytesToHex(negPreimage.slice(40, 56)), "ff".repeat(16));

  const pythonBin = findPython();
  const pyScript = `
import json, sys, os
os.environ["MPP_MOCK_MODE"] = "1"
sys.path.insert(0, ${JSON.stringify(ML_DIR)})
import colab_qwen30b_vllm_server as srv

vectors = json.loads(sys.stdin.read())
for vec in vectors:
    pre = srv.build_voucher_preimage(
        channel_id=int(vec["channel_id"]),
        voucher_seq=int(vec["voucher_seq"]),
        cumulative_tokens=int(vec["cumulative_tokens"]),
        cumulative_amount=int(vec["cumulative_amount"]),
        trace_root_bytes=bytes.fromhex(vec["trace_root_hex"]),
        response_hash_bytes=bytes.fromhex(vec["response_hash_hex"]),
    )
    assert len(pre) == 120, f"bad len {len(pre)}"
    assert pre.hex() == vec["js_preimage_hex"], f"preimage mismatch for {vec['label']}"
    ok = srv.ed25519_verify_voucher(
        client_pk_bytes=bytes.fromhex(vec["pk_hex"]),
        channel_id=int(vec["channel_id"]),
        voucher_seq=int(vec["voucher_seq"]),
        cumulative_tokens=int(vec["cumulative_tokens"]),
        cumulative_amount=int(vec["cumulative_amount"]),
        trace_root_bytes=bytes.fromhex(vec["trace_root_hex"]),
        response_hash_bytes=bytes.fromhex(vec["response_hash_hex"]),
        sig_bytes=bytes.fromhex(vec["sig_hex"]),
    )
    assert ok is True, f"Python ed25519_verify_voucher rejected valid JS signature for {vec['label']}"
    bad_sig = bytearray(bytes.fromhex(vec["sig_hex"]))
    bad_sig[0] ^= 0x80
    ok_bad = srv.ed25519_verify_voucher(
        client_pk_bytes=bytes.fromhex(vec["pk_hex"]),
        channel_id=int(vec["channel_id"]),
        voucher_seq=int(vec["voucher_seq"]),
        cumulative_tokens=int(vec["cumulative_tokens"]),
        cumulative_amount=int(vec["cumulative_amount"]),
        trace_root_bytes=bytes.fromhex(vec["trace_root_hex"]),
        response_hash_bytes=bytes.fromhex(vec["response_hash_hex"]),
        sig_bytes=bytes(bad_sig),
    )
    assert ok_bad is False, "Python accepted forged signature!"
print(json.dumps({"verified_count": len(vectors), "backend": srv._ED25519_BACKEND}))
`;

  const pyRes = spawnSync(pythonBin, ["-c", pyScript], {
    input: JSON.stringify(payloadForPython),
    encoding: "utf8",
  });
  if (pyRes.status !== 0) {
    throw new Error(
      `Python cross-parity check failed (code=${pyRes.status}):\nSTDOUT:\n${pyRes.stdout}\nSTDERR:\n${pyRes.stderr}`,
    );
  }
  const pyOut = JSON.parse(pyRes.stdout.trim()) as { verified_count: number; backend: string };
  assert.equal(pyOut.verified_count, vectors.length);
  console.log(
    `  PASS: ${pyOut.verified_count}/${vectors.length} JS->Python 120-byte preimages & Ed25519 signatures bit-exact (backend=${pyOut.backend})`,
  );
}

// ---------------------------------------------------------------------------
// Test 2: Client-Side Secret / PII Privacy Guard
// ---------------------------------------------------------------------------

function testPrivacyGuard(): void {
  console.log("[Test 2] Client-side Secret/PII Guard...");

  const randomStellarSecret = Keypair.random().secret();
  const stellarScan = scanPromptForSecrets(`Please sign with ${randomStellarSecret} right now.`);
  assert.equal(stellarScan.safe, false);
  assert.equal(stellarScan.hasHighSeverity, true);
  assert.ok(stellarScan.findings.some((f) => f.kind.includes("Stellar Secret Seed")));
  const warningText = formatPrivacyWarning(stellarScan);
  assert.equal(
    warningText.includes(randomStellarSecret),
    false,
    "Privacy warning must redact the full secret key!",
  );

  const openaiToken = ["sk", "proj", "TestSecretKey1234567890abcdef"].join("-");
  const openaiScan = scanPromptForSecrets(`Use OPENAI_API_KEY=${openaiToken} to test.`);
  assert.equal(openaiScan.safe, false);
  assert.ok(openaiScan.findings.some((f) => f.kind.includes("API Secret Key")));

  const ghToken = "ghp_" + "ABCDEFGHIJKLMNOPQRSTUVWXYZ123456";
  const ghScan = scanPromptForSecrets(`token: ${ghToken}`);
  assert.equal(ghScan.safe, false);
  assert.ok(ghScan.findings.some((f) => f.kind.includes("GitHub")));

  const awsKey = "AKIA" + "IOSFODNN7EXAMPLE";
  const awsScan = scanPromptForSecrets(`aws key ${awsKey}`);
  assert.equal(awsScan.safe, false);
  assert.ok(awsScan.findings.some((f) => f.kind.includes("AWS")));

  const pemHeader = "-----BEGIN " + "PRIVATE KEY-----\nMIIEvAIBADANBg...";
  const pemScan = scanPromptForSecrets(pemHeader);
  assert.equal(pemScan.safe, false);
  assert.ok(pemScan.findings.some((f) => f.kind.includes("PEM")));

  const piiScan = scanPromptForSecrets("Contact alice@example.com with SSN 123-45-6789.");
  assert.equal(piiScan.safe, false);
  assert.ok(piiScan.findings.some((f) => f.kind.includes("Email")));
  assert.ok(piiScan.findings.some((f) => f.kind.includes("SSN")));

  // Clean prompts (including public Stellar G... addresses, Soroban C... IDs, and 64-char hashes) MUST pass!
  const cleanPrompts = [
    "Explain Stellar Protocol 30 MPP payment channels in 3 bullet points.",
    `Audit contract ${TESTNET_DEFAULTS.mppChannelId} owned by ${TESTNET_DEFAULTS.defaultProviderAddress} with Poseidon2 root ${TESTNET_DEFAULTS.defaultWeightsRoot}.`,
    "pub fn transfer(env: Env, from: Address, to: Address, amount: i128) { from.require_auth(); }",
  ];
  for (const p of cleanPrompts) {
    const res = scanPromptForSecrets(p);
    assert.equal(res.safe, true, `False positive on clean prompt: ${p} -> ${JSON.stringify(res.findings)}`);
  }

  console.log("  PASS: Caught Stellar S..., sk-..., ghp_..., AKIA..., PEM, SSN, Email; 0 false positives on clean prompts.");
}

// ---------------------------------------------------------------------------
// Test 3: Live End-to-End HTTP 402 + SSE Streaming + Ed25519 Vouchers
//         against local `MPP_MOCK_MODE=1` FastAPI server
// ---------------------------------------------------------------------------

async function testEndToEndMockServer(): Promise<void> {
  console.log("[Test 3] Live End-to-End HTTP 402 + SSE + Strict Ed25519 Vouchers against local MPP_MOCK_MODE=1 server...");

  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const pythonBin = findPython();

  const serverProc = spawn(
    pythonBin,
    [
      "-m",
      "uvicorn",
      "colab_qwen30b_vllm_server:app",
      "--host",
      "127.0.0.1",
      "--port",
      String(port),
      "--log-level",
      "warning",
    ],
    {
      cwd: ML_DIR,
      env: {
        ...process.env,
        MPP_MOCK_MODE: "1",
        MPP_MOCK_TOKEN_DELAY_MS: "1",
        MPP_CHANNEL_CONTRACT_ID: TESTNET_DEFAULTS.mppChannelId,
        OPML_JUDGE_V2_ID: TESTNET_DEFAULTS.opmlJudgeV2Id,
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );

  let serverLogs = "";
  serverProc.stdout.on("data", (d) => {
    serverLogs += String(d);
  });
  serverProc.stderr.on("data", (d) => {
    serverLogs += String(d);
  });

  try {
    await waitForServer(baseUrl);

    // 3a. Direct API sanity check: /api/mpp/info & HTTP 402 probe
    const info = await fetchMppInfo(baseUrl);
    assert.equal(info.ready, true);
    assert.equal(info.mock_mode, true);
    assert.equal(info.model_slot, 3);
    assert.equal(info.privacy_tier, "OPEN_TIER");

    const probe = await probeMpp402(baseUrl, "hello", 32, 8);
    assert.equal(probe.status, 402);
    assert.ok(probe.wwwAuthenticate.includes('MPP method="stellar-channel"'));
    assert.equal(probe.challenge.model_slot, 3);

    // 3b. CLI `check-voucher`
    const checkRes = await runCli(["check-voucher"]);
    assert.equal(checkRes.code, 0, `check-voucher failed: ${checkRes.stderr}`);
    assert.ok(checkRes.stderr.includes("PASS: 120-byte big-endian layout"));

    // 3c. CLI `info --no-onchain`
    const infoRes = await runCli(["info", "--provider", baseUrl, "--no-onchain"]);
    assert.equal(infoRes.code, 0, `info failed: ${infoRes.stderr}`);
    assert.ok(infoRes.stderr.includes("OPEN_TIER"));
    assert.ok(infoRes.stderr.includes("Model Slot #3"));

    // 3d. CLI `stream --strict-vouchers --no-onchain` (honest streaming + mid-stream & final Ed25519 vouchers)
    const honestRes = await runCli([
      "stream",
      "--provider",
      baseUrl,
      "--no-onchain",
      "--strict-vouchers",
      "--budget",
      "2",
      "--max-tokens",
      "32",
      "--cadence",
      "8",
      "--prompt",
      "Explain Stellar Protocol 30 MPP payment channels concisely.",
    ]);
    assert.equal(honestRes.code, 0, `honest strict stream failed:\n${honestRes.stderr}`);
    assert.ok(honestRes.stderr.includes("HTTP 402 Payment Required"), "Missing HTTP 402 log");
    assert.ok(honestRes.stderr.includes("Ed25519 verified | 0 gas"), "Missing mid-stream Ed25519 voucher ack");
    assert.ok(honestRes.stderr.includes("Tokens Streamed   : 32 tokens"), "Expected 32 streamed tokens");
    assert.ok(honestRes.stderr.includes("Total Cost        : 32000 stroops"), "Expected 32000 stroops cost");
    assert.ok(honestRes.stderr.includes("Tamper Flag       : HONEST"), "Expected HONEST receipt");
    assert.ok(honestRes.stdout.includes("Stellar Protocol 30 MPP"), "Missing streamed token text on stdout");

    // 3e. CLI `stream --simulate-fraud --no-onchain` (bait-and-switch detection + 5-round bisection convergence)
    const fraudRes = await runCli([
      "stream",
      "--provider",
      baseUrl,
      "--no-onchain",
      "--strict-vouchers",
      "--simulate-fraud",
      "--fraud-layer",
      "29",
      "--fraud-row",
      "412",
      "--budget",
      "2",
      "--max-tokens",
      "24",
      "--cadence",
      "8",
      "--prompt",
      "Audit Soroban withdraw_all missing require_auth.",
    ]);
    assert.equal(fraudRes.code, 0, `simulate-fraud dry-run failed:\n${fraudRes.stderr}`);
    assert.ok(fraudRes.stderr.includes("BAIT-AND-SWITCH DETECTED at Layer L29 Row R412"));
    assert.ok(fraudRes.stderr.includes("DRY-RUN COMPLETE: Bisection converged to Layer L29 (expected L29)"));

    // Extract stream_id from stderr and verify dispute-bundle directly too
    const sidMatch = fraudRes.stderr.match(/Stream ID\s*:\s*([a-f0-9]+)/i);
    assert.ok(sidMatch, "Could not parse Stream ID from CLI output");
    const bundle = await fetchMppDisputeBundle(baseUrl, sidMatch[1]);
    assert.equal(bundle.tampered, true);
    assert.equal(bundle.layer_idx, 29);
    assert.equal(bundle.row_idx, 412);
    assert.equal(bundle.weight_proof.length, 17);
    assert.equal(bundle.trace_layer_proof.length, 6);
    assert.equal(bundle.output_row_proof.length, 11);
    assert.notEqual(bundle.claimed_y_q10, bundle.computed_y_q10);

    // 3f. CLI Secret Guard blocks leaked Stellar S... secret key BEFORE sending!
    const leakSecret = Keypair.random().secret();
    const blockRes = await runCli([
      "stream",
      "--provider",
      baseUrl,
      "--no-onchain",
      "--prompt",
      `Audit my Stellar wallet seed ${leakSecret}`,
    ]);
    assert.equal(blockRes.code, 2, `Expected exit code 2 for leaked secret, got ${blockRes.code}`);
    assert.ok(blockRes.stderr.includes("PRIVACY GUARD WARNING"));
    assert.equal(blockRes.stderr.includes(leakSecret), false, "CLI echoed raw secret key!");

    console.log(
      "  PASS: HTTP 402, strict SSE + Ed25519 vouchers (32 tok), bait-and-switch L29 R412 5-round bisection, and Secret Guard abort all verified!",
    );

    // -------------------------------------------------------------------------
    // Test 4: Drop-In OpenAI-Compatible Local MPP Proxy (`starcast proxy`)
    // -------------------------------------------------------------------------
    console.log(
      "[Test 4] OpenAI-compatible local MPP proxy (/v1/models, /v1/chat/completions stream & JSON, multi-turn topup, Secret Guard, dispute)...",
    );

    const proxy = await startStarcastProxy({
      providerUrl: baseUrl,
      host: "127.0.0.1",
      port: 0,
      budgetXlm: 2,
      maxTokensDefault: 16,
      cadence: 8,
      strictVouchers: true,
      noOnchain: true,
      logger: () => {},
    });

    try {
      // 4a. GET /v1/models
      const modelsResp = await fetch(`${proxy.baseUrl}/v1/models`);
      assert.equal(modelsResp.status, 200);
      const modelsJson = (await modelsResp.json()) as {
        object: string;
        data: Array<{ id: string }>;
      };
      assert.equal(modelsJson.object, "list");
      assert.ok(modelsJson.data.some((m) => m.id === "Qwen/Qwen3-30B-A3B-Instruct-2507"));
      assert.ok(modelsJson.data.some((m) => m.id === "starcast"));

      // 4b. Turn 1: non-streaming OpenAI chat.completion JSON
      const t1Resp = await fetch(`${proxy.baseUrl}/v1/chat/completions`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer starcast",
        },
        body: JSON.stringify({
          model: "starcast",
          max_tokens: 16,
          stream: false,
          messages: [{ role: "user", content: "Explain Stellar payment channels." }],
        }),
      });
      assert.equal(t1Resp.status, 200);
      const t1 = (await t1Resp.json()) as {
        object: string;
        choices: Array<{ message: { role: string; content: string }; finish_reason: string }>;
        usage: { completion_tokens: number };
        starcast: { channel_id: number; turn_index: number; cumulative_tokens: number; trace_root: string };
      };
      assert.equal(t1.object, "chat.completion");
      assert.equal(t1.choices[0].message.role, "assistant");
      assert.ok(t1.choices[0].message.content.includes("Stellar Protocol 30 MPP"));
      assert.equal(t1.usage.completion_tokens, 16);
      assert.equal(t1.starcast.turn_index, 1);
      assert.equal(t1.starcast.cumulative_tokens, 16);
      assert.equal(t1.starcast.trace_root.length, 64);

      const channelId = t1.starcast.channel_id;

      // 4c. Turn 2: streaming OpenAI chat.completion.chunk SSE on the SAME channel
      const t2Resp = await fetch(`${proxy.baseUrl}/v1/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: "Qwen/Qwen3-30B-A3B-Instruct-2507",
          max_tokens: 16,
          stream: true,
          stream_options: { include_usage: true },
          messages: [
            { role: "user", content: [{ type: "text", text: "Explain Stellar payment channels." }] },
            { role: "assistant", content: t1.choices[0].message.content },
            { role: "user", content: "Continue with Poseidon2 fraud proofs." },
          ],
        }),
      });
      assert.equal(t2Resp.status, 200);
      assert.ok((t2Resp.headers.get("content-type") || "").includes("text/event-stream"));
      assert.equal(t2Resp.headers.get("x-starcast-channel-id"), String(channelId));

      const rawSse = await t2Resp.text();
      assert.ok(rawSse.includes("data: [DONE]"));
      const dataLines = rawSse
        .split("\n")
        .filter((l) => l.startsWith("data: ") && l !== "data: [DONE]")
        .map((l) => JSON.parse(l.slice(6)) as {
          object: string;
          choices: Array<{ delta: { content?: string }; finish_reason: string | null }>;
          usage?: { completion_tokens: number };
          starcast?: { channel_id: number; turn_index: number; cumulative_tokens: number };
        });
      const streamedContent = dataLines
        .map((chunk) => chunk.choices[0]?.delta?.content || "")
        .join("");
      assert.ok(streamedContent.includes("Stellar Protocol 30 MPP"));
      const finalChunk = dataLines[dataLines.length - 1];
      assert.equal(finalChunk.choices[0].finish_reason, "stop");
      assert.equal(finalChunk.usage?.completion_tokens, 16);
      assert.equal(finalChunk.starcast?.channel_id, channelId);
      assert.equal(finalChunk.starcast?.turn_index, 2);
      assert.equal(finalChunk.starcast?.cumulative_tokens, 32);

      // 4d. Mid-session top-up via POST /v1/mpp/topup
      const topupResp = await fetch(`${proxy.baseUrl}/v1/mpp/topup`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ extra_xlm: 2 }),
      });
      assert.equal(topupResp.status, 200);
      const topupJson = (await topupResp.json()) as { deposit_xlm: string; channel_id: number };
      assert.equal(topupJson.channel_id, channelId);
      assert.equal(topupJson.deposit_xlm, "4");

      // 4e. Secret/PII Guard blocks leaked secret with HTTP 400 and never echoes raw key
      const leaked = Keypair.random().secret();
      const blockedResp = await fetch(`${proxy.baseUrl}/v1/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: "starcast",
          messages: [{ role: "user", content: `Sign with ${leaked}` }],
        }),
      });
      assert.equal(blockedResp.status, 400);
      const blockedText = await blockedResp.text();
      assert.ok(blockedText.includes("privacy_guard_blocked"));
      assert.equal(blockedText.includes(leaked), false, "Proxy echoed raw Stellar secret!");

      // 4f. Fraud header + POST /v1/mpp/dispute converges to L29 in 5 rounds
      const t3Resp = await fetch(`${proxy.baseUrl}/v1/chat/completions`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Starcast-Simulate-Fraud": "true",
        },
        body: JSON.stringify({
          model: "starcast",
          max_tokens: 16,
          stream: false,
          messages: [{ role: "user", content: "Trigger bait-and-switch turn." }],
        }),
      });
      assert.equal(t3Resp.status, 200);
      const t3 = (await t3Resp.json()) as { starcast: { turn_index: number; tampered: boolean } };
      assert.equal(t3.starcast.turn_index, 3);
      assert.equal(t3.starcast.tampered, true);

      const disputeResp = await fetch(`${proxy.baseUrl}/v1/mpp/dispute`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      assert.equal(disputeResp.status, 200);
      const disputeJson = (await disputeResp.json()) as {
        turn_index: number;
        converged_layer: number;
        claimed_y_q10: number;
        computed_y_q10: number;
      };
      assert.equal(disputeJson.turn_index, 3);
      assert.equal(disputeJson.converged_layer, 29);
      assert.equal(disputeJson.claimed_y_q10 - disputeJson.computed_y_q10, 500);

      // 4g. POST /v1/mpp/close cleanly settles session
      const closeResp = await fetch(`${proxy.baseUrl}/v1/mpp/close`, { method: "POST" });
      assert.equal(closeResp.status, 200);
      const closeJson = (await closeResp.json()) as { cumulative_tokens: number };
      assert.equal(closeJson.cumulative_tokens, 48);

      console.log(
        "  PASS: OpenAI /v1/models, JSON + SSE streaming across 3 turns on 1 channel, top-up (2->4 XLM), Secret Guard HTTP 400, L29 dispute, and close all verified!",
      );
    } finally {
      await proxy.shutdown();
    }
  } catch (err) {
    console.error("Mock server logs:\n", serverLogs);
    throw err;
  } finally {
    serverProc.kill("SIGTERM");
  }
}

async function main(): Promise<void> {
  console.log("=== starcast CLI Verification Suite ===");
  testVoucherParityWithPython();
  testPrivacyGuard();
  await testEndToEndMockServer();
  console.log("\nALL CLI TESTS PASSED!");
}

main().catch((err) => {
  console.error("\nCLI TEST FAILED:", err);
  process.exit(1);
});
