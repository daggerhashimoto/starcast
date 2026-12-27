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
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import {
  Account,
  Address,
  Keypair,
  SorobanDataBuilder,
  StrKey,
  TransactionBuilder,
  nativeToScVal,
  rpc,
  scValToNative,
  xdr,
  type Transaction,
} from "@stellar/stellar-sdk";
import {
  TESTNET_DEFAULTS,
  coordinatorUrlFor,
  UNITS_PER_USDC,
  createNetworkConfig,
  formatPricePerToken,
  formatUsdc,
  formatUsdcUnits,
  usdcToUnits,
} from "./config.js";
import {
  type MppReceiptEvent,
  missedTokenEvents,
  type MppTokenEvent,
  PaymentTokenError,
  fetchMppChannelStatus,
  fetchMppDisputeBundle,
  fetchMppInfo,
  fetchMppReceipt,
  fetchProviderNoRedirect,
  probeMpp402,
  requireMidLayerProof,
  sentInputBytes,
  type MppUsageRates,
} from "./mpp.js";
import { formatPrivacyWarning, scanPromptForSecrets } from "./shared/privacy.js";
import { startStarcastProxy, startStarcastVaultProxy, type VaultProxyServerOptions } from "./proxy.js";
import {
  claimLiveChannel,
  claimSavedWallet,
  isChannelLeaseLost,
  listVaultCheckpoints,
  loadChannelCheckpoint,
  saveChannelCheckpoint,
  saveVaultCheckpoint,
  recordOwnedPendingOpen,
  resolveChannelLeaseDir,
  resolveChannelStateDir,
  resolvePendingOpenDir,
  resolveVaultStateDir,
} from "./pending_open_store.js";
import {
  MppChannelSession,
  PROXY_TTL_LEDGERS,
  PrivacyGuardError,
  TopUpSyncError,
  VoucherIntegrityError,
  type SessionTurnCallbacks,
  type SessionTurnRequest,
  type SessionTurnResult,
} from "./session.js";
import {
  MAX_SENDS,
  PaymentBalanceError,
  SorobanCallError,
  StellarMppClient,
  failedOutsideFootprint,
  resendDelayMs,
  paymentAsset,
  StellarVaultClient,
  VAULT_ERROR_NAMES,
  type StreamChannelRecord,
} from "./stellar.js";
import {
  StreamTurnValidator,
  affordableReplyTokens,
  computeFinalCharge,
  inputReserve,
  replyBudget,
  usageRatesProblem,
  voucherTotals,
  type FinalChargeVerdict,
  type OpenCharge,
} from "./stream_validator.js";
import { MppVaultSession, VaultError, type ActiveLeaseState, type VaultSessionOptions } from "./vault.js";
import { VAULT_VECTORS, checkVaultVectors } from "./vault_vectors.js";
import {
  VOUCHER_DOMAIN_TAG,
  VOUCHER_PREIMAGE_LEN,
  VOUCHER_V2_DOMAIN_TAG,
  VOUCHER_V2_PREIMAGE_LEN,
  ZERO_HASH_32_HEX,
  buildVaultLeasePreimage,
  buildVaultReleasePreimage,
  buildVaultVoucherPreimage,
  buildVaultWithdrawPreimage,
  buildVoucherPreimage,
  buildVoucherPreimageV2,
  bytesToHex,
  computeCanonicalResponseHash,
  decodeContractIdBytes,
  networkIdHexFromPassphrase,
  providerXdrHash,
  resolveVoucherVersion,
  sha256Hex,
  signVaultPreimage,
  signVoucher,
  verifyVaultPreimage,
  verifyVoucher,
  type VaultLeaseFields,
  type VaultWithdrawFields,
} from "./voucher.js";

const __filename = fileURLToPath(import.meta.url);
/**
 * Per-token price for suites whose expected amounts were worked out by hand (for example "3.9996
 * USDC left"). Those suites set it on their mock gateway explicitly; the end-to-end tests use the
 * gateway's own default (1 unit, $0.10 per 1M tokens) and derive their amounts from it.
 */
const ARITHMETIC_PRICE = 1000;
/** The real balance read; `main()` replaces it with a stub so no test asks the live Testnet. */
const realGetPaymentBalance = StellarMppClient.prototype.getPaymentBalance;
const __dirname = path.dirname(__filename);
const CLI_DIR =
  path.basename(__dirname) === ".test"
    ? path.resolve(__dirname, "../..")
    : path.resolve(__dirname, "..");
const REPO_ROOT = path.resolve(CLI_DIR, "..");
const ML_DIR = path.join(REPO_ROOT, "ml");
const CLI_ENTRY = path.join(CLI_DIR, "dist", "index.js");

function findPython(): string {
  const venvPy = path.join(ML_DIR, ".venv", "bin", "python");
  if (fs.existsSync(venvPy)) return venvPy;
  const siblingVenvPy = path.resolve(REPO_ROOT, "..", "starcast", "ml", ".venv", "bin", "python");
  if (fs.existsSync(siblingVenvPy)) return siblingVenvPy;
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

  assert.equal(usdcToUnits(2), 20_000_000n);
  assert.equal(usdcToUnits("0.0001"), 1000n);
  assert.equal(formatUsdcUnits(1000n), "0.0001");
  assert.equal(formatUsdcUnits(20_000_000n), "2");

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

  // Tool arguments, schemas and results are JSON, where a line break right before a secret is the
  // two characters "\\n". Nested and truncated JSON must not hide it either.
  for (const secret of [randomStellarSecret, openaiToken, ghToken, awsKey]) {
    for (const sep of ["\n", "\t", "\r\n"]) {
      const args = JSON.stringify({ filePath: "notes.txt", content: `# key${sep}${secret}${sep}` });
      for (const text of [args, JSON.stringify({ result: args }), args.slice(0, -4)]) {
        const scan = scanPromptForSecrets(text);
        assert.equal(scan.hasHighSeverity, true, `Missed a secret in ${JSON.stringify(text.slice(0, 40))}`);
        assert.equal(formatPrivacyWarning(scan).includes(secret), false);
      }
    }
  }

  // Every request rescans the whole history, so a large blob must not stall the proxy.
  const blob = "aZ9-_x7Q".repeat(12_500);
  const scanStartedAt = Date.now();
  assert.equal(scanPromptForSecrets(JSON.stringify({ r: JSON.stringify({ content: `data:\n${blob}\n` }) })).safe, true);
  assert.ok(Date.now() - scanStartedAt < 2_000, `Scanning a 100 KB blob took ${Date.now() - scanStartedAt} ms`);

  // Clean prompts (including public Stellar G... addresses, Soroban C... IDs, and 64-char hashes) MUST pass!
  const cleanPrompts = [
    "Explain Stellar Protocol 30 MPP payment channels in 3 bullet points.",
    `Audit contract ${TESTNET_DEFAULTS.mppChannelId} owned by ${TESTNET_DEFAULTS.defaultProviderAddress} with Poseidon2 root ${TESTNET_DEFAULTS.defaultWeightsRoot}.`,
    "pub fn transfer(env: Env, from: Address, to: Address, amount: i128) { from.require_auth(); }",
    JSON.stringify({ path: "C:\\new\\tools\\build.ts", regex: "/\\bS[A-Z2-7]{55}\\b/g", text: "a\n\tb\u00e9" }),
  ];
  for (const p of cleanPrompts) {
    const res = scanPromptForSecrets(p);
    assert.equal(res.safe, true, `False positive on clean prompt: ${p} -> ${JSON.stringify(res.findings)}`);
  }

  console.log("  PASS: Caught Stellar S..., sk-..., ghp_..., AKIA..., PEM, SSN, Email; 0 false positives on clean prompts.");
}

// ---------------------------------------------------------------------------
// Test 2b: USDC payment token — host token pin, wallet setup, `--wallet` balance check
// ---------------------------------------------------------------------------

const LEGACY_XLM_SAC_ID = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";

/** A minimal Tier A gateway: `/api/mpp/info` and the unpaid 402 probe, nothing else. */
async function startTokenProbeGateway(token: string | undefined) {
  const challenge = {
    protocol: "starcast-mpp-v1",
    channel_contract_id: TESTNET_DEFAULTS.mppChannelId,
    opml_judge_id: TESTNET_DEFAULTS.opmlJudgeV2Id,
    provider_address: TESTNET_DEFAULTS.defaultProviderAddress,
    model_slot: 3,
    model_id: "Qwen/Qwen3-30B-A3B-Instruct-2507",
    weights_root: TESTNET_DEFAULTS.defaultWeightsRoot,
    privacy_tier: "OPEN_TIER",
    price_per_token_stroops: 10,
    voucher_cadence_tokens: 8,
    suggested_deposit_stroops: 20_000_000,
    ...(token === undefined ? {} : { token_contract_id: token, asset_code: "USDC" }),
  };
  return startMockServer((req) => {
    if (req.path === "/api/mpp/info") {
      return {
        json: {
          ...challenge,
          protocol_version: 30,
          privacy_note: "mock",
          num_layers: 48,
          d_model: 2048,
          quant_scheme: 1,
          max_new_tokens_cap: 4096,
          gpu_name: "mock",
          device: "cpu",
          ready: true,
          mock_mode: true,
          ed25519_backend: "mock",
        },
      };
    }
    if (req.path === "/api/mpp/stream") {
      return { status: 402, json: { error: "payment_required", mpp_challenge: challenge } };
    }
    return { status: 404, json: { detail: "not found" } };
  });
}

async function testUsdcPaymentSuite(): Promise<void> {
  console.log("[Test 2b] USDC payment token: host token pin, one-transaction wallet setup, --wallet balance check...");
  const proto = StellarMppClient.prototype;
  const saved = {
    openChannel: proto.openChannel,
    openRelayChannel: proto.openRelayChannel,
    topUp: proto.topUp,
    getOpmlModel: proto.getOpmlModel,
    getPaymentBalance: proto.getPaymentBalance,
  };
  let opens = 0;
  let modelReads = 0;
  proto.openChannel = async () => {
    opens += 1;
    throw new Error("open_channel must not be reached");
  };
  proto.openRelayChannel = proto.openChannel;
  let topUps = 0;
  proto.topUp = async () => {
    topUps += 1;
    throw new Error("top_up must not be reached");
  };
  proto.getOpmlModel = async (slot: number) => {
    modelReads += 1;
    return {
      modelSlot: slot,
      modelId: "Qwen3-30B-A3B",
      numLayers: 48,
      dModel: 2048,
      quantScheme: 1,
      modelWeightsRootHex: TESTNET_DEFAULTS.defaultWeightsRoot,
      minStake: 100_000_000n,
    };
  };
  const wallet = Keypair.random();
  try {
    // 2b-1. Formatting: dollar-friendly amounts and per-1M prices; wire units unchanged.
    assert.equal(UNITS_PER_USDC, 10_000_000n);
    assert.equal(formatUsdc(42_000n), "0.0042 USDC");
    assert.equal(formatPricePerToken(10n), "0.000001 USDC/token ($1 per 1M tokens)");
    assert.equal(formatPricePerToken(275n), "0.0000275 USDC/token ($27.5 per 1M tokens)");
    assert.equal(TESTNET_DEFAULTS.tokenContractId, "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA");

    // 2b-2. The configured contract must be the classic asset's SAC on this network.
    const cfg = createNetworkConfig();
    assert.equal(paymentAsset(cfg).getCode(), "USDC");
    assert.throws(() => paymentAsset({ ...cfg, tokenContractId: LEGACY_XLM_SAC_ID }), /is not the contract of USDC:GBBD/);

    // 2b-3. A host charging in another token (here legacy XLM) is refused before any on-chain call.
    for (const [label, token, pattern] of [
      ["mismatch", LEGACY_XLM_SAC_ID, /charges in token CDLZ.*but this client pays in CBIELTK6.*Nothing was deposited/],
      ["missing", undefined, /no token_contract_id.*older Starcast version that charges in XLM/],
    ] as const) {
      const gateway = await startTokenProbeGateway(token);
      try {
        await assert.rejects(
          MppChannelSession.init({
            providerUrl: gateway.url,
            budgetUsdc: 2,
            walletSecret: wallet.secret(),
            eagerOpen: true,
            logger: () => {},
          }),
          (err: unknown) => {
            assert.ok(err instanceof PaymentTokenError, `${label}: ${String(err)}`);
            assert.equal(err.code, label === "mismatch" ? "token_mismatch" : "token_missing");
            assert.match(err.message, pattern);
            return true;
          },
        );
        // The standalone `starcast stream` command refuses the same way.
        const cli = await runCli(["stream", "--provider", gateway.url, "--wallet", wallet.secret(), "--prompt", "hi"]);
        assert.notEqual(cli.code, 0, `${label}: stream must refuse`);
        assert.match(cli.stderr, pattern);
        assert.doesNotMatch(cli.stderr, /Locking .* into mpp-stream-channel/);
      } finally {
        await gateway.close();
      }
    }
    assert.equal(opens, 0, "no channel may be opened for a host in another token");
    assert.equal(modelReads, 0, "the token is checked before anything is read on-chain");

    // 2b-4. A `--wallet` without a USDC trustline gets a clear error, and nothing is opened or bought.
    const gateway = await startTokenProbeGateway(TESTNET_DEFAULTS.tokenContractId);
    try {
      proto.getPaymentBalance = async () => null;
      const session = await MppChannelSession.init({
        providerUrl: gateway.url,
        budgetUsdc: 2,
        walletSecret: wallet.secret(),
        logger: () => {},
      });
      try {
        await assert.rejects(session.ensureOpen(), (err: unknown) => {
          assert.ok(err instanceof PaymentBalanceError, String(err));
          assert.equal(err.code, "trustline_missing");
          assert.match(err.message, /has no USDC trustline\. Opening the channel needs 2 USDC\./);
          assert.match(err.message, /GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5/);
          return true;
        });
        proto.getPaymentBalance = async () => 5_000_000n;
        await assert.rejects(session.ensureOpen(), /holds 0\.5 USDC, but opening the channel needs 2 USDC\. Get at least 1\.5 USDC more/);
        // The same check runs before a top-up on an open channel.
        (session as unknown as { channelId: bigint }).channelId = 7n;
        await assert.rejects(session.topUp(1), /holds 0\.5 USDC, but the top-up needs 1 USDC/);
      } finally {
        session.retire();
      }
      assert.equal(opens, 0);
      assert.equal(topUps, 0, "no top-up may be sent from a wallet that cannot pay it");
    } finally {
      await gateway.close();
      proto.getPaymentBalance = saved.getPaymentBalance;
    }

    // 2b-5. A missing trustline reads as `Error(Contract, #13)`, not as a zero balance.
    const reader = new StellarMppClient();
    let simError = "HostError: Error(Contract, #13)";
    (reader as unknown as { server: unknown }).server = {
      simulateTransaction: async () => ({ _parsed: true, id: "1", latestLedger: 100, events: [], error: simError }),
    };
    assert.equal(await realGetPaymentBalance.call(reader, wallet.publicKey()), null);
    simError = "HostError: Error(Contract, #10)";
    await assert.rejects(realGetPaymentBalance.call(reader, wallet.publicKey()), /Error\(Contract, #10\)/);

    // 2b-6. Wallet setup: one transaction, changeTrust then a strict-receive swap to itself, fee for both.
    const sent: Transaction[] = [];
    let balance: bigint | null = null;
    const setup = new StellarMppClient();
    setup.getPaymentBalance = async () => balance;
    (setup as unknown as { server: unknown }).server = {
      getAccount: async (pk: string) => new Account(pk, "41"),
      sendTransaction: async (tx: Transaction) => {
        sent.push(tx);
        const buy = tx.operations.find((op) => op.type === "pathPaymentStrictReceive");
        balance = (balance ?? 0n) + usdcToUnits(buy && "destAmount" in buy ? buy.destAmount : "0");
        return { status: "PENDING", hash: Buffer.from(tx.hash()).toString("hex") };
      },
      getTransaction: async () => ({ status: rpc.Api.GetTransactionStatus.SUCCESS, ledger: 7 }),
    };
    const logs: string[] = [];
    await setup.ensureSpendable(wallet, 2n * UNITS_PER_USDC, { autoFund: true, purpose: "Opening the channel", log: (l) => logs.push(l) });
    assert.equal(sent.length, 1, "trustline and swap go in one transaction");
    const [tx] = sent;
    assert.deepEqual(tx.operations.map((op) => op.type), ["changeTrust", "pathPaymentStrictReceive"]);
    assert.equal(tx.fee, "200000", "the fee limit covers both operations and outbids the 100 minimum");
    assert.equal(tx.source, wallet.publicKey());
    assert.ok(Keypair.fromPublicKey(wallet.publicKey()).verify(tx.hash(), tx.signatures[0].signature));
    const [trust, swap] = tx.operations;
    assert.ok(trust.type === "changeTrust" && "code" in trust.line && trust.line.code === "USDC");
    assert.ok(swap.type === "pathPaymentStrictReceive");
    assert.equal(swap.destination, wallet.publicKey(), "swap pays the wallet itself");
    assert.ok(swap.sendAsset.isNative());
    assert.equal(swap.destAsset.getCode(), "USDC");
    assert.equal(swap.destAsset.getIssuer(), TESTNET_DEFAULTS.assetIssuer);
    assert.equal(swap.destAmount, "50.0000000", "a new wallet buys 50 USDC");
    assert.equal(swap.sendMax, "250.0000000", "at most 5 XLM per USDC");
    assert.equal(swap.path.length, 0);
    assert.match(logs.join("\n"), /Bought 50 USDC with test XLM .*added the USDC trustline/);

    // Re-running on the same wallet sends nothing while it holds enough.
    await setup.ensureSpendable(wallet, 2n * UNITS_PER_USDC, { autoFund: true, purpose: "Opening the channel" });
    assert.equal(sent.length, 1, "a funded wallet is left alone");
    // Short of the amount needed: buy only what is missing, with no second trustline.
    balance = 1n * UNITS_PER_USDC;
    await setup.ensureSpendable(wallet, 2n * UNITS_PER_USDC, { autoFund: true, purpose: "Opening the channel" });
    assert.equal(sent.length, 2);
    assert.deepEqual(sent[1].operations.map((op) => op.type), ["pathPaymentStrictReceive"]);
    assert.equal(sent[1].fee, "100000");
    assert.equal((sent[1].operations[0] as { destAmount: string }).destAmount, "49.0000000");
    // A wallet the user passed is never swapped for.
    balance = null;
    await assert.rejects(
      setup.ensureSpendable(wallet, 2n * UNITS_PER_USDC, { autoFund: false, purpose: "The top-up" }),
      (err: unknown) => err instanceof PaymentBalanceError && err.code === "trustline_missing",
    );
    assert.equal(sent.length, 2);

    // Stakes and bonds: a judge in another token is refused; a --wallet short of the bond is told so.
    const judgeCheck = new StellarMppClient();
    judgeCheck.getJudgeConfig = async () => ({ stakeToken: LEGACY_XLM_SAC_ID, challengerBond: 5n * UNITS_PER_USDC });
    await assert.rejects(
      judgeCheck.prepareJudgeDeposit(wallet, null, { autoFund: false }),
      (err: unknown) => err instanceof PaymentTokenError && /takes stakes and bonds in token CDLZ.*Nothing was staked/.test(err.message),
    );
    judgeCheck.getJudgeConfig = async () => ({ stakeToken: TESTNET_DEFAULTS.tokenContractId, challengerBond: 5n * UNITS_PER_USDC });
    judgeCheck.getPaymentBalance = async () => UNITS_PER_USDC;
    await assert.rejects(judgeCheck.prepareJudgeDeposit(wallet, null, { autoFund: false }), /holds 1 USDC, but the challenger bond needs 5 USDC/);
    await assert.rejects(judgeCheck.prepareJudgeDeposit(wallet, 10n * UNITS_PER_USDC, { autoFund: false }), /but the stake needs 10 USDC/);

    // A failed swap is reported with its operation result.
    const failing = new StellarMppClient();
    failing.getPaymentBalance = async () => null;
    (failing as unknown as { server: unknown }).server = {
      getAccount: async (pk: string) => new Account(pk, "41"),
      sendTransaction: async (t: Transaction) => ({ status: "PENDING", hash: Buffer.from(t.hash()).toString("hex") }),
      getTransaction: async () => ({
        status: rpc.Api.GetTransactionStatus.FAILED,
        // Round-trip through XDR so the object has the same shape the RPC parser produces.
        resultXdr: xdr.TransactionResult.fromXdr(new xdr.TransactionResult({
          feeCharged: 200n,
          result: xdr.TransactionResultResult.txFailed([
            xdr.OperationResult.opInner(xdr.OperationResultTr.changeTrust(xdr.ChangeTrustResult.changeTrustSuccess())),
            xdr.OperationResult.opInner(
              xdr.OperationResultTr.pathPaymentStrictReceive(xdr.PathPaymentStrictReceiveResult.pathPaymentStrictReceiveOverSendmax()),
            ),
          ]),
          ext: xdr.TransactionResultExt.v0(),
        }).toXdr("base64"), "base64"),
      }),
    };
    await assert.rejects(
      failing.ensureSpendable(wallet, 1n, { autoFund: true, purpose: "Opening the channel" }),
      /failed: txFailed: changeTrustSuccess, pathPaymentStrictReceiveOverSendmax/,
    );
  } finally {
    Object.assign(proto, saved);
  }

  // 2b-7. Vaults: a host or Coordinator in another token is refused; nothing is opened.
  await withVaultWorld(async ({ chain, coordinator, open }) => {
    const xlmHost = await startMockVaultGateway(chain, { tier: 1, price: 10, info: { token_contract_id: LEGACY_XLM_SAC_ID } });
    try {
      await assert.rejects(open({ providerUrls: [xlmHost.url] }), /charges in token CDLZ.*Nothing was deposited/);
    } finally {
      await xlmHost.close();
    }
    // A session reads the Coordinator's settings once, so each case starts a new one.
    for (const [token, code] of [
      [LEGACY_XLM_SAC_ID, "token_mismatch"],
      [null, "token_missing"],
    ] as const) {
      coordinator.state.token = token;
      const session = await open();
      await assert.rejects(session.ensureOpen(), (err: unknown) => err instanceof PaymentTokenError && err.code === code);
      session.retire();
    }
    coordinator.state.token = TESTNET_DEFAULTS.tokenContractId;
    const session = await open();
    const stellar = session.stellar as { getPaymentBalance: StellarMppClient["getPaymentBalance"] };
    stellar.getPaymentBalance = async () => null;
    await assert.rejects(session.ensureOpen(), (err: unknown) => err instanceof PaymentBalanceError && /Opening the vault needs 2 USDC/.test(err.message));
    assert.ok(!chain.txs.includes("open_vault"), "no vault may be opened");
    // Funded, the vault opens; a later top-up the wallet cannot pay is refused before sending.
    stellar.getPaymentBalance = async () => 3n * UNITS_PER_USDC;
    await session.ensureOpen();
    assert.ok(chain.txs.includes("open_vault"));
    await assert.rejects(session.topUp(5), /holds 3 USDC, but the vault top-up needs 5 USDC/);
    assert.ok(!chain.txs.includes("top_up_vault"), "no vault top-up may be sent");
  });

  console.log(
    "  PASS: USDC formatting, SAC/asset check, mismatched or missing host/Coordinator token refused before any open, one-transaction trustline + swap setup (fee 200, skipped when funded), and --wallet trustline error verified!",
  );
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
        MPP_VOUCHER_CADENCE_TOKENS: "8", // shorter than the CLI asks for: the host's interval wins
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
    // Amounts below follow whatever the gateway charges by default.
    const price = BigInt(info.price_per_token_stroops);
    assert.ok(price > 0n);
    assert.equal(info.token_contract_id, TESTNET_DEFAULTS.tokenContractId, "mock gateway must advertise Testnet USDC");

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
      "--prompt",
      "Explain Stellar Protocol 30 MPP payment channels concisely.",
    ]);
    assert.equal(honestRes.code, 0, `honest strict stream failed:\n${honestRes.stderr}`);
    assert.ok(honestRes.stderr.includes("HTTP 402 Payment Required"), "Missing HTTP 402 log");
    assert.ok(honestRes.stderr.includes("Ed25519 verified | 0 gas"), "Missing mid-stream Ed25519 voucher ack");
    assert.ok(honestRes.stderr.includes("cadence=8"), "Expected the host's shorter voucher interval");
    for (const [command, cadence] of [["stream", "31"], ["v1-proxy", "8"], ["v1-proxy", "129"]] as const) {
      const refused = await runCli([command, "--provider", baseUrl, "--no-onchain", "--cadence", cadence, "--prompt", "Hi"]);
      assert.notEqual(refused.code, 0);
      assert.ok(refused.stderr.includes("--cadence must be between 32 and 128."), refused.stderr);
    }
    assert.ok(honestRes.stderr.includes("Tokens Streamed   : 32 tokens"), "Expected 32 streamed tokens");
    assert.ok(
      honestRes.stderr.includes(`Total Cost        : ${formatUsdc(32n * price)}`),
      `Expected ${formatUsdc(32n * price)} total cost`,
    );
    assert.ok(honestRes.stderr.includes(`Price / Token     : ${formatPricePerToken(price)}`), "price must be shown in USDC");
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
    // Test 4: Drop-In OpenAI-Compatible Local MPP Proxy (`starcast v1-proxy`)
    // -------------------------------------------------------------------------
    console.log(
      "[Test 4] OpenAI-compatible local MPP proxy (/v1/models, /v1/chat/completions stream & JSON, multi-turn topup, Secret Guard, dispute)...",
    );

    const proxy = await startStarcastProxy({
      providerUrl: baseUrl,
      host: "127.0.0.1",
      port: 0,
      budgetUsdc: 2,
      maxTokensDefault: 16,
      cadence: 8,
      strictVouchers: true,
      noOnchain: true,
      allowUnauthenticatedTopUp: true,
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

      // 4b. Turn 1: non-streaming OpenAI chat.completion JSON (truncated at max_tokens=1 -> finish_reason="length")
      const t1Resp = await fetch(`${proxy.baseUrl}/v1/chat/completions`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer starcast",
        },
        body: JSON.stringify({
          model: "starcast",
          max_tokens: 1,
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
      assert.equal(t1.choices[0].finish_reason, "length");
      assert.equal(t1.usage.completion_tokens, 1);
      assert.equal(t1.starcast.turn_index, 1);
      assert.equal(t1.starcast.cumulative_tokens, 1);
      assert.equal(t1.starcast.trace_root.length, 64);

      const channelId = t1.starcast.channel_id;

      // 4b2. Non-streaming natural completion (max_tokens=64 >= 41 mock tokens -> finish_reason="stop")
      const t1bResp = await fetch(`${proxy.baseUrl}/v1/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: "starcast",
          max_tokens: 64,
          stream: false,
          messages: [{ role: "user", content: "Explain Stellar payment channels in full." }],
        }),
      });
      assert.equal(t1bResp.status, 200);
      const t1b = (await t1bResp.json()) as {
        choices: Array<{ message: { content: string }; finish_reason: string }>;
        usage: { completion_tokens: number };
        starcast: { channel_id: number; turn_index: number; cumulative_tokens: number };
      };
      assert.equal(t1b.choices[0].finish_reason, "stop");
      assert.equal(t1b.usage.completion_tokens, 41);
      assert.ok(t1b.choices[0].message.content.includes("Stellar Protocol 30 MPP"));
      assert.equal(t1b.starcast.channel_id, channelId);
      assert.equal(t1b.starcast.turn_index, 2);
      assert.equal(t1b.starcast.cumulative_tokens, 42);

      // 4c. Turn 3: streaming OpenAI chat.completion.chunk SSE on the SAME channel
      //     Verifies BOTH finish_reason="length" on truncation AND separate final usage chunk with choices: []!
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
            { role: "assistant", content: t1b.choices[0].message.content },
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
      assert.ok(dataLines.length >= 3, "Expected role, token, finish, and separate usage chunks");
      const finishChunk = dataLines[dataLines.length - 2];
      const usageChunk = dataLines[dataLines.length - 1];
      assert.equal(finishChunk.choices.length, 1);
      assert.equal(finishChunk.choices[0].finish_reason, "length");
      assert.equal(finishChunk.usage, undefined, "Usage must not be attached to the finish choice chunk");
      assert.equal(usageChunk.choices.length, 0, "Final usage chunk must have choices: []");
      assert.equal(usageChunk.usage?.completion_tokens, 16);
      assert.equal(usageChunk.starcast?.channel_id, channelId);
      assert.equal(usageChunk.starcast?.turn_index, 3);
      assert.equal(usageChunk.starcast?.cumulative_tokens, 58);

      // 4c2. Streaming natural completion (max_tokens=64, without include_usage) -> finish_reason="stop"
      const t2bResp = await fetch(`${proxy.baseUrl}/v1/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: "starcast",
          max_tokens: 64,
          stream: true,
          messages: [{ role: "user", content: "Complete response in SSE mode." }],
        }),
      });
      assert.equal(t2bResp.status, 200);
      const rawSseStop = await t2bResp.text();
      const stopChunks = rawSseStop
        .split("\n")
        .filter((l) => l.startsWith("data: ") && l !== "data: [DONE]")
        .map((l) => JSON.parse(l.slice(6)) as {
          choices: Array<{ finish_reason: string | null }>;
          usage?: unknown;
        });
      const stopFinal = stopChunks[stopChunks.length - 1];
      assert.equal(stopFinal.choices.length, 1);
      assert.equal(stopFinal.choices[0].finish_reason, "stop");
      assert.equal(stopFinal.usage, undefined);

      // 4c3. Disputing an honest turn returns no discrepancy without selecting layer 47 (P1 #4)
      const honestDisputeResp = await fetch(`${proxy.baseUrl}/v1/mpp/dispute`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      assert.equal(honestDisputeResp.status, 200);
      const honestDisputeJson = (await honestDisputeResp.json()) as {
        disputed: boolean;
        discrepancy_found: boolean;
        converged_layer: number | null;
        rounds: number;
      };
      assert.equal(honestDisputeJson.disputed, false);
      assert.equal(honestDisputeJson.discrepancy_found, false);
      assert.equal(honestDisputeJson.converged_layer, null);
      assert.equal(honestDisputeJson.rounds, 0);

      // 4d. Mid-session top-up via POST /v1/mpp/topup
      const topupResp = await fetch(`${proxy.baseUrl}/v1/mpp/topup`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ extra_usdc: 2 }),
      });
      assert.equal(topupResp.status, 200);
      const topupJson = (await topupResp.json()) as {
        deposit_usdc: string;
        channel_id: number;
        gateway_synced: boolean;
      };
      assert.equal(topupJson.channel_id, channelId);
      assert.equal(topupJson.deposit_usdc, "4");
      assert.equal(topupJson.gateway_synced, true);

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
      assert.equal(t3.starcast.turn_index, 5);
      assert.equal(t3.starcast.tampered, true);

      const disputeResp = await fetch(`${proxy.baseUrl}/v1/mpp/dispute`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      assert.equal(disputeResp.status, 200);
      const disputeJson = (await disputeResp.json()) as {
        disputed: boolean;
        discrepancy_found: boolean;
        turn_index: number;
        converged_layer: number;
        claimed_y_q10: number;
        computed_y_q10: number;
      };
      assert.equal(disputeJson.disputed, false, "a dry run opens no on-chain dispute");
      assert.equal(disputeJson.discrepancy_found, true);
      assert.equal(disputeJson.turn_index, 5);
      assert.equal(disputeJson.converged_layer, 29);
      assert.equal(disputeJson.claimed_y_q10 - disputeJson.computed_y_q10, 500);

      // 4g. POST /v1/mpp/close cleanly closes mock session (1 + 41 + 16 + 41 + 16 = 115 tokens)
      const closeResp = await fetch(`${proxy.baseUrl}/v1/mpp/close`, { method: "POST" });
      assert.equal(closeResp.status, 200);
      const closeJson = (await closeResp.json()) as {
        cumulative_tokens: number;
        settlement_state: string;
        settled_on_chain: boolean;
      };
      assert.equal(closeJson.cumulative_tokens, 115);
      assert.equal(closeJson.settlement_state, "offline_mock");
      assert.equal(closeJson.settled_on_chain, false);

      console.log(
        "  PASS: OpenAI /v1/models, finish_reason length/stop, separate SSE usage chunk, honest no-discrepancy dispute, top-up (2->4 USDC), Secret Guard HTTP 400, L29 dispute, and close all verified!",
      );
    } finally {
      await proxy.shutdown();
    }

    // -------------------------------------------------------------------------
    // Test 5: Pre-Turn Top-Up (P2 #7) + CLI `--eager-open` Flag (P2 #9)
    // -------------------------------------------------------------------------
    console.log("[Test 5] Pre-turn top-up (P2 #7) and CLI `v1-proxy --no-onchain --eager-open` flag (P2 #9)...");

    const preTopUpProxy = await startStarcastProxy({
      providerUrl: baseUrl,
      host: "127.0.0.1",
      port: 0,
      budgetUsdc: 2,
      maxTokensDefault: 8,
      cadence: 4,
      strictVouchers: true,
      noOnchain: true,
      allowUnauthenticatedTopUp: true,
      logger: () => {},
    });
    try {
      const preResp = await fetch(`${preTopUpProxy.baseUrl}/v1/mpp/topup`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ extra_usdc: 2 }),
      });
      assert.equal(preResp.status, 200, "Pre-turn top-up must succeed without HTTP 404 from gateway");
      const preJson = (await preResp.json()) as { deposit_usdc: string; gateway_synced: boolean };
      assert.equal(preJson.deposit_usdc, "4");
      assert.equal(preJson.gateway_synced, false);

      const firstChatResp = await fetch(`${preTopUpProxy.baseUrl}/v1/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: "starcast",
          max_tokens: 8,
          stream: false,
          messages: [{ role: "user", content: "First turn after pre-turn top-up." }],
        }),
      });
      assert.equal(firstChatResp.status, 200);
      const statusAfterFirst = (await (await fetch(`${preTopUpProxy.baseUrl}/v1/mpp/status`)).json()) as {
        deposit_usdc: string;
        cumulative_tokens: number;
      };
      assert.equal(statusAfterFirst.deposit_usdc, "4");
      assert.equal(statusAfterFirst.cumulative_tokens, 8);

      // Second top-up now syncs directly to the gateway -> 6 USDC
      const postResp = await fetch(`${preTopUpProxy.baseUrl}/v1/mpp/topup`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ extra_usdc: 2 }),
      });
      assert.equal(postResp.status, 200);
      const postJson = (await postResp.json()) as { deposit_usdc: string; gateway_synced: boolean };
      assert.equal(postJson.deposit_usdc, "6");
      assert.equal(postJson.gateway_synced, true);
    } finally {
      await preTopUpProxy.shutdown();
    }

    // Spawn real CLI binary with `--eager-open` boolean flag (no `=true`)
    const eagerPort = await getFreePort();
    const eagerProc = spawn(
      process.execPath,
      [
        CLI_ENTRY,
        "v1-proxy",
        "--provider",
        baseUrl,
        "--no-onchain",
        "--eager-open",
        "--port",
        String(eagerPort),
      ],
      {
        cwd: CLI_DIR,
        env: { ...process.env, NO_COLOR: "1" },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let eagerLogs = "";
    eagerProc.stderr.on("data", (d) => {
      eagerLogs += String(d);
    });
    try {
      const deadline = Date.now() + 10_000;
      let statusJson: { open?: boolean; channel_id?: number | null } | null = null;
      while (Date.now() < deadline) {
        if (eagerProc.exitCode !== null) {
          throw new Error(`CLI v1-proxy --eager-open exited early (${eagerProc.exitCode}):\n${eagerLogs}`);
        }
        try {
          const r = await fetch(`http://127.0.0.1:${eagerPort}/v1/mpp/status`);
          if (r.ok) {
            statusJson = (await r.json()) as { open?: boolean; channel_id?: number | null };
            break;
          }
        } catch {
          // Wait for listen
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      assert.ok(statusJson, `CLI v1-proxy --eager-open did not become ready:\n${eagerLogs}`);
      assert.equal(statusJson.open, true);
      assert.equal(typeof statusJson.channel_id, "number");

      const exitCode = await new Promise<number | null>((resolve) => {
        eagerProc.once("close", (code) => resolve(code));
        eagerProc.kill("SIGINT");
      });
      assert.equal(exitCode, 0, `Expected clean exit 0 on SIGINT, got ${exitCode}:\n${eagerLogs}`);
    } finally {
      if (eagerProc.exitCode === null) {
        eagerProc.kill("SIGKILL");
      }
    }
    console.log("  PASS: Pre-turn top-up (2->4->6 USDC) and CLI `v1-proxy --no-onchain --eager-open` verified!");
  } catch (err) {
    console.error("Mock server logs:\n", serverLogs);
    throw err;
  } finally {
    serverProc.kill("SIGTERM");
  }
}

// ---------------------------------------------------------------------------
// Test 6: Mid-Turn Cancellation (P1 #2) & Close-During-Turn Serialization (P1 #3)
// ---------------------------------------------------------------------------

async function testCancelAndCloseSerialization(): Promise<void> {
  console.log("[Test 6] Mid-turn client cancellation (P1 #2) and close-during-turn serialization (P1 #3)...");

  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const pythonBin = findPython();
  const slowServer = spawn(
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
        MPP_MOCK_TOKEN_DELAY_MS: "25",
        MPP_CHANNEL_CONTRACT_ID: TESTNET_DEFAULTS.mppChannelId,
        OPML_JUDGE_V2_ID: TESTNET_DEFAULTS.opmlJudgeV2Id,
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );

  try {
    await waitForServer(baseUrl);

    // 6a. Cancel Turn 1 right after first content token -> Turn 2 succeeds cleanly (no 409/502)
    const cancelProxy = await startStarcastProxy({
      providerUrl: baseUrl,
      host: "127.0.0.1",
      port: 0,
      budgetUsdc: 2,
      maxTokensDefault: 32,
      cadence: 8,
      strictVouchers: true,
      noOnchain: true,
      logger: () => {},
    });
    try {
      const ac = new AbortController();
      const t1Resp = await fetch(`${cancelProxy.baseUrl}/v1/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        signal: ac.signal,
        body: JSON.stringify({
          model: "starcast",
          max_tokens: 32,
          stream: true,
          messages: [{ role: "user", content: "Stream tokens then cancel after the first token." }],
        }),
      });
      assert.equal(t1Resp.status, 200);
      assert.ok(t1Resp.body, "Expected SSE stream body");

      const reader = t1Resp.body.getReader();
      const decoder = new TextDecoder();
      let buf = "";
      let sawContent = false;
      try {
        while (!sawContent) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          for (const line of buf.split("\n")) {
            if (line.startsWith("data: ") && line !== "data: [DONE]") {
              const obj = JSON.parse(line.slice(6)) as {
                choices?: Array<{ delta?: { content?: string } }>;
              };
              if (obj.choices?.[0]?.delta?.content) {
                sawContent = true;
                ac.abort();
                break;
              }
            }
          }
        }
      } catch {
        // Expected AbortError when we abort mid-stream
      }
      assert.equal(sawContent, true, "Should have observed at least 1 token before aborting");

      // Follow-up turn queued immediately behind Turn 1's graceful /stop + partial receipt drain!
      const t2Resp = await fetch(`${cancelProxy.baseUrl}/v1/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: "starcast",
          max_tokens: 8,
          stream: false,
          messages: [{ role: "user", content: "Follow-up turn after cancelled turn." }],
        }),
      });
      assert.equal(t2Resp.status, 200, "Follow-up turn after cancellation must succeed (no 409/502)");
      const t2 = (await t2Resp.json()) as {
        usage: { completion_tokens: number };
        starcast: { turn_index: number; cumulative_tokens: number };
      };
      assert.equal(t2.usage.completion_tokens, 8);
      assert.equal(t2.starcast.turn_index, 2);
      assert.ok(
        t2.starcast.cumulative_tokens > 8 && t2.starcast.cumulative_tokens < 40,
        `Expected partial Turn 1 + 8 Turn 2 tokens, got ${t2.starcast.cumulative_tokens}`,
      );
    } finally {
      await cancelProxy.shutdown();
    }

    // 6b. Trigger overlapping POST /v1/mpp/close + rejected Turn 2 while Turn 1 is actively streaming
    const closeProxy = await startStarcastProxy({
      providerUrl: baseUrl,
      host: "127.0.0.1",
      port: 0,
      budgetUsdc: 2,
      maxTokensDefault: 24,
      cadence: 8,
      strictVouchers: true,
      noOnchain: true,
      logger: () => {},
    });
    try {
      const t1Resp = await fetch(`${closeProxy.baseUrl}/v1/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: "starcast",
          max_tokens: 16,
          stream: true,
          messages: [{ role: "user", content: "Active streaming turn during close." }],
        }),
      });
      assert.equal(t1Resp.status, 200);
      assert.ok(t1Resp.body);

      const reader = t1Resp.body.getReader();
      const decoder = new TextDecoder();
      let seenAll = "";
      let triggeredClose = false;
      let closePromise1: Promise<Response> | null = null;
      let closePromise2: Promise<Response> | null = null;
      let rejectedTurnPromise: Promise<Response> | null = null;

      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        const chunkText = decoder.decode(value, { stream: true });
        seenAll += chunkText;
        if (!triggeredClose && seenAll.includes('"content":"Stellar"')) {
          triggeredClose = true;
          closePromise1 = fetch(`${closeProxy.baseUrl}/v1/mpp/close`, { method: "POST" });
          closePromise2 = fetch(`${closeProxy.baseUrl}/v1/mpp/close`, { method: "POST" });
          // Small yield so close transitions lifecycle -> "closing" before next request
          await new Promise((r) => setTimeout(r, 20));
          rejectedTurnPromise = fetch(`${closeProxy.baseUrl}/v1/chat/completions`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              model: "starcast",
              max_tokens: 4,
              stream: false,
              messages: [{ role: "user", content: "Should be rejected while closing." }],
            }),
          });
        }
      }

      assert.equal(triggeredClose, true);
      assert.ok(closePromise1 && closePromise2 && rejectedTurnPromise);

      const [c1Resp, c2Resp, rejResp] = await Promise.all([
        closePromise1,
        closePromise2,
        rejectedTurnPromise,
      ]);
      assert.equal(rejResp.status, 409, "New turn during close must be rejected with HTTP 409");
      assert.equal(c1Resp.status, 200);
      assert.equal(c2Resp.status, 200);
      const c1 = (await c1Resp.json()) as { cumulative_tokens: number };
      const c2 = (await c2Resp.json()) as { cumulative_tokens: number };
      assert.equal(c1.cumulative_tokens, 16, "Close must wait for active turn and report final 16 tokens");
      assert.equal(c2.cumulative_tokens, 16, "Overlapping close must share the exact same final result");
    } finally {
      await closeProxy.shutdown();
    }

    console.log("  PASS: Graceful mid-turn cancellation and serialized overlapping close verified!");
  } finally {
    slowServer.kill("SIGTERM");
  }
}

// ---------------------------------------------------------------------------
// Test 7: Unit & Synthetic Fixture Regression Tests
//         (P1 #1 top_up unit return + sync retry, P1 #4 honest on-chain dispute,
//          P1 #5 pending_provider_close, P1 #6 synthetic overcharge voucher rejection,
//          P2 #8 VoidedFraudRefund accounting)
// ---------------------------------------------------------------------------

async function testAccountingSettlementAndVoucherIntegrity(): Promise<void> {
  console.log(
    "[Test 7] Unit-return top_up + sync retry (P1 #1), synthetic overcharge (P1 #6), honest dispute (P1 #4), pending close (P1 #5), and VoidedFraudRefund (P2 #8)...",
  );

  // 7a. Direct test of StellarMppClient.topUp handling Soroban unit `()` return + getChannel readback (P1 #1)
  {
    const client = new StellarMppClient(createNetworkConfig({}));
    const signer = Keypair.random();
    const expectedRecord: StreamChannelRecord = {
      channelId: 77n,
      client: signer.publicKey(),
      clientEd25519PkHex: bytesToHex(signer.rawPublicKey()),
      provider: Keypair.random().publicKey(),
      token: TESTNET_DEFAULTS.tokenContractId,
      modelSlot: 3,
      deposit: 40_000_000n,
      pricePerToken: 1000n,
      challengeWindowLedgers: 20,
      expiryLedger: 900_000,
      openedAtMs: 1_700_000_000_000n,
      status: "Open",
      claimedTokens: 0n,
      claimedAmount: 0n,
      voucherSeq: 0n,
      opmlJobId: 0n,
      closeInitiatedLedger: 0,
      closedAtMs: 0n,
    };

    let sawUnitParser = false;
    (client as unknown as { executeCall: (opts: { parser: (v: unknown) => unknown }) => Promise<unknown> }).executeCall =
      async (opts) => {
        const parsed = opts.parser(undefined);
        sawUnitParser = parsed === undefined;
        return { value: parsed, txHash: "tx_unit_topup_ok", ledger: 500_000 };
      };
    (client as unknown as { getChannel: () => Promise<StreamChannelRecord> }).getChannel = async () =>
      expectedRecord;

    const topUpRes = await client.topUp({
      clientSigner: signer,
      channelId: 77n,
      extraDepositStroops: 20_000_000n,
    });
    assert.equal(sawUnitParser, true, "topUp must parse Soroban unit () return");
    assert.equal(topUpRes.txHash, "tx_unit_topup_ok");
    assert.equal(topUpRes.channel?.deposit, 40_000_000n, "topUp must read back non-zero deposit via getChannel");
  }

  // 7b. Synthetic provider tests:
  //     - P1 #6: overcharging interim token & overcharging receipt -> 0 vouchers signed!
  //     - P1 #1: failed gateway topup sync -> TopUpSyncError preserves txHash & retry does NOT double-fund!
  //     - P1 #4 / P1 #5 / P2 #8: honest dispute 0 contract calls, pending_provider_close, VoidedFraudRefund!
  type ScenarioMode =
    | "honest_4tok"
    | "overcharge_interim"
    | "overcharge_receipt"
    | "exceed_max_tokens"
    | "lost_receipt"
    | "tampered_4tok";

  let mode: ScenarioMode = "honest_4tok";
  let topUpFailRemaining = 0;
  let receivedVouchers: Array<Record<string, unknown>> = [];
  const fakeWeightsRoot = "ab".repeat(32);
  const honestLayers = Array.from({ length: 48 }, (_, i) => i.toString(16).padStart(64, "0"));
  const tamperedLayers = honestLayers.map((h, i) =>
    i >= 29 ? (0xf000 + i).toString(16).padStart(64, "0") : h,
  );

  const fakeProvider = http.createServer(async (req, res) => {
    const urlPath = (req.url || "/").split("?")[0];
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.from(c));
    const rawBody = Buffer.concat(chunks).toString("utf8");
    const body = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {};

    if (req.method === "GET" && urlPath === "/api/mpp/info") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          protocol: "stellar-mpp-stream-v1",
          protocol_version: 30,
          privacy_tier: "OPEN_TIER",
          privacy_note: "test",
          provider_address: TESTNET_DEFAULTS.defaultProviderAddress,
          channel_contract_id: TESTNET_DEFAULTS.mppChannelId,
          token_contract_id: TESTNET_DEFAULTS.tokenContractId,
          opml_judge_id: TESTNET_DEFAULTS.opmlJudgeV2Id,
          model_slot: 3,
          model_id: "fake/qwen3-test",
          num_layers: 48,
          d_model: 2048,
          quant_scheme: 1,
          weights_root: fakeWeightsRoot,
          price_per_token_stroops: 1000,
          voucher_cadence_tokens: 1,
          max_new_tokens_cap: 2048,
          gpu_name: "synthetic",
          device: "cpu",
          ready: true,
          mock_mode: true,
          ed25519_backend: "test",
        }),
      );
      return;
    }

    if (req.method === "POST" && urlPath === "/api/mpp/stream" && body.channel_id === undefined) {
      res.writeHead(402, {
        "Content-Type": "application/json",
        "WWW-Authenticate": 'MPP method="stellar-channel", model_slot="3", price_per_token_stroops="1000"',
      });
      res.end(
        JSON.stringify({
          error: "payment_required",
          mpp_challenge: {
            protocol: "stellar-mpp-stream-v1",
            protocol_version: 30,
            method: "stellar-channel",
            privacy_tier: "OPEN_TIER",
            provider_address: TESTNET_DEFAULTS.defaultProviderAddress,
            channel_contract_id: TESTNET_DEFAULTS.mppChannelId,
            token_contract_id: TESTNET_DEFAULTS.tokenContractId,
            opml_judge_id: TESTNET_DEFAULTS.opmlJudgeV2Id,
            model_slot: 3,
            model_id: "fake/qwen3-test",
            weights_root: fakeWeightsRoot,
            price_per_token_stroops: 1000,
            voucher_cadence_tokens: 1,
            suggested_deposit_stroops: 20_000_000,
            max_new_tokens_cap: 2048,
          },
        }),
      );
      return;
    }

    if (req.method === "POST" && urlPath === "/api/mpp/voucher") {
      receivedVouchers.push(body);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          ok: true,
          stream_id: body.stream_id,
          channel_id: body.channel_id,
          voucher_seq: body.voucher_seq,
          cumulative_tokens: body.cumulative_tokens,
          cumulative_amount_stroops: body.cumulative_amount_stroops,
          verified_ed25519: true,
          is_final_settlement_voucher: body.trace_root_hex !== ZERO_HASH_32_HEX,
        }),
      );
      return;
    }

    if (req.method === "POST" && urlPath === "/api/mpp/channel/topup") {
      if (topUpFailRemaining > 0) {
        topUpFailRemaining -= 1;
        res.writeHead(503, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ detail: "transient gateway sync outage" }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          ok: true,
          channel_id: body.channel_id,
          deposit_stroops: body.new_deposit_stroops,
          remaining_stroops: body.new_deposit_stroops,
          remaining_tokens: Math.floor(Number(body.new_deposit_stroops) / 1000),
        }),
      );
      return;
    }

    if (
      (req.method === "GET" && urlPath.startsWith("/api/mpp/dispute-bundle/")) ||
      (req.method === "POST" && urlPath === "/api/mpp/dispute-bundle")
    ) {
      const requestedSid =
        req.method === "POST" ? String(body.stream_id ?? "") : urlPath.split("/").pop() ?? "";
      const isTampered = requestedSid.includes("tampered");
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          stream_id: isTampered ? "stream_tampered" : "stream_honest",
          channel_id: 99,
          model_slot: 3,
          model_id: "fake/qwen3-test",
          num_layers: 48,
          d_model: 2048,
          quant_scheme: 1,
          hash_scheme: "protocol25_poseidon2_bn254",
          weights_root: fakeWeightsRoot,
          prompt_hash: "11".repeat(32),
          response_hash: sha256Hex("T1T2T3T4"),
          worker_trace_root: isTampered ? "ee".repeat(32) : "dd".repeat(32),
          honest_trace_root: "dd".repeat(32),
          worker_layer_hashes: isTampered ? tamperedLayers : honestLayers,
          honest_layer_hashes: honestLayers,
          tampered: isTampered,
          tampered_layer: 29,
          tampered_row: 412,
          layer_idx: 29,
          row_idx: 412,
          claimed_y_q10: isTampered ? 1500 : 1000,
          computed_y_q10: 1000,
          weight_proof: [],
          trace_layer_proof: [],
          output_row_proof: [],
          fraud_proof: {
            layer_idx: 29,
            row_idx: 412,
            d_model: 2048,
            quant_scheme: 1,
            input_max_abs_q10: 1024,
            eff_scale: 1024,
            claimed_y_q10: isTampered ? 1500 : 1000,
            computed_y_q10: 1000,
            input_qx_hex: "01".repeat(2048),
            weight_row_hex: "01".repeat(2048),
            output_rows_root: "33".repeat(32),
            weight_proof: [],
            trace_layer_proof: [],
            output_row_proof: [],
          },
        }),
      );
      return;
    }

    if (req.method === "POST" && urlPath === "/api/mpp/stream") {
      const prior = Number(body.expected_prior_channel_tokens ?? 0);
      const streamId = mode === "tampered_4tok" ? "stream_tampered" : "stream_honest";
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      const sendEv = (ev: string, data: unknown) => {
        res.write(`event: ${ev}\ndata: ${JSON.stringify(data)}\n\n`);
      };
      sendEv("meta", {
        stream_id: streamId,
        channel_id: body.channel_id,
        protocol: "stellar-mpp-stream-v1",
        model_slot: 3,
        model_id: "fake/qwen3-test",
        weights_root: fakeWeightsRoot,
        price_per_token_stroops: 1000,
        deposit_stroops: body.deposit_stroops,
        voucher_cadence_tokens: 1,
        strict_vouchers: false,
        max_new_tokens: body.max_new_tokens,
        privacy_tier: "OPEN_TIER",
        simulate_fraud: mode === "tampered_4tok",
      });

      if (mode === "overcharge_interim") {
        // 1 token event claiming cumulative_tokens = prior + 2 on max_tokens=1!
        sendEv("token", {
          stream_id: streamId,
          seq: 1,
          token_text: "One",
          turn_tokens: 1,
          cumulative_tokens: prior + 2,
          cumulative_amount_stroops: (prior + 2) * 1000,
          elapsed_ms: 5,
          in_think: false,
          needs_voucher: true,
        });
        res.end();
        return;
      }

      if (mode === "overcharge_receipt") {
        sendEv("token", {
          stream_id: streamId,
          seq: 1,
          token_text: "One",
          turn_tokens: 1,
          cumulative_tokens: prior + 1,
          cumulative_amount_stroops: (prior + 1) * 1000,
          elapsed_ms: 5,
          in_think: false,
          needs_voucher: false,
        });
        sendEv("receipt", {
          stream_id: streamId,
          channel_id: body.channel_id,
          turn_index: 1,
          turn_tokens: 1,
          tokens_streamed: prior + 2,
          channel_cumulative_tokens: prior + 2,
          cumulative_amount_stroops: (prior + 2) * 1000,
          channel_cumulative_amount_stroops: (prior + 2) * 1000,
          finish_reason: "length",
          model_slot: 3,
          weights_root: fakeWeightsRoot,
          prompt_hash: "11".repeat(32),
          response_hash: sha256Hex("One"),
          trace_root: "dd".repeat(32),
          layer_hashes: honestLayers,
          elapsed_ms: 10,
          tok_per_sec: 100,
          bait_and_switch_tampered: false,
          tampered_layer: 29,
          tampered_row: 412,
          full_text: "One",
        });
        res.end();
        return;
      }

      if (mode === "exceed_max_tokens") {
        for (let i = 1; i <= 2; i++) {
          sendEv("token", {
            stream_id: streamId,
            seq: i,
            token_text: `T${i}`,
            turn_tokens: i,
            cumulative_tokens: prior + i,
            cumulative_amount_stroops: (prior + i) * 1000,
            elapsed_ms: 5 * i,
            in_think: false,
            needs_voucher: false,
          });
        }
        res.end();
        return;
      }

      if (mode === "lost_receipt") {
        sendEv("token", {
          stream_id: streamId,
          seq: 1,
          token_text: "Partial",
          turn_tokens: 1,
          cumulative_tokens: prior + 1,
          cumulative_amount_stroops: (prior + 1) * 1000,
          elapsed_ms: 5,
          in_think: false,
          needs_voucher: false,
        });
        res.end();
        return;
      }

      // Honest or tampered 4-token stream
      for (let i = 1; i <= 4; i++) {
        sendEv("token", {
          stream_id: streamId,
          seq: i,
          token_text: `T${i}`,
          turn_tokens: i,
          cumulative_tokens: prior + i,
          cumulative_amount_stroops: (prior + i) * 1000,
          elapsed_ms: 5 * i,
          in_think: false,
          needs_voucher: false,
        });
      }
      sendEv("receipt", {
        stream_id: streamId,
        channel_id: body.channel_id,
        turn_index: 1,
        turn_tokens: 4,
        tokens_streamed: prior + 4,
        channel_cumulative_tokens: prior + 4,
        cumulative_amount_stroops: (prior + 4) * 1000,
        channel_cumulative_amount_stroops: (prior + 4) * 1000,
        finish_reason: "stop",
        model_slot: 3,
        weights_root: fakeWeightsRoot,
        prompt_hash: "11".repeat(32),
        response_hash: sha256Hex("T1T2T3T4"),
        trace_root: mode === "tampered_4tok" ? "ee".repeat(32) : "dd".repeat(32),
        layer_hashes: mode === "tampered_4tok" ? tamperedLayers : honestLayers,
        elapsed_ms: 20,
        tok_per_sec: 200,
        bait_and_switch_tampered: mode === "tampered_4tok",
        tampered_layer: 29,
        tampered_row: 412,
        full_text: "T1T2T3T4",
      });
      res.end();
      return;
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => fakeProvider.listen(0, "127.0.0.1", () => resolve()));
  const fakeAddr = fakeProvider.address();
  assert.ok(fakeAddr && typeof fakeAddr !== "string");
  const fakeUrl = `http://127.0.0.1:${fakeAddr.port}`;

  try {
    // Test P1 #6: overcharging interim token, overcharging receipt, and exceeding max_tokens -> 0 vouchers signed!
    for (const badMode of ["overcharge_interim", "overcharge_receipt", "exceed_max_tokens"] as const) {
      mode = badMode;
      receivedVouchers = [];
      const s = await MppChannelSession.init({
        providerUrl: fakeUrl,
        budgetUsdc: 2,
        maxTokensDefault: 1,
        cadence: 1,
        noOnchain: true,
      });
      await assert.rejects(
        () =>
          s.runTurn({
            messages: [{ role: "user", content: "One token only." }],
            maxTokens: 1,
          }),
        (err: unknown) => err instanceof VoucherIntegrityError,
        `Mode ${badMode} must throw VoucherIntegrityError`,
      );
      assert.equal(
        receivedVouchers.length,
        0,
        `Mode ${badMode} must sign ZERO vouchers when totals disagree or exceed max_tokens`,
      );
    }

    // Test P1 #2 lost receipt: stream ends after 1 token with no receipt -> explicit desynced state
    {
      mode = "lost_receipt";
      receivedVouchers = [];
      const s = await MppChannelSession.init({
        providerUrl: fakeUrl,
        budgetUsdc: 2,
        maxTokensDefault: 8,
        cadence: 8,
        noOnchain: true,
      });
      await assert.rejects(
        () => s.runTurn({ messages: [{ role: "user", content: "Drop before receipt." }], maxTokens: 8 }),
        /without a final Poseidon2 receipt/,
      );
      const snap = s.getStatusSnapshot();
      assert.equal(snap.ok, false);
      assert.ok(snap.desynced_reason && snap.desynced_reason.includes("waiting to agree on usage"));
      await assert.rejects(
        () => s.runTurn({ messages: [{ role: "user", content: "Follow-up on desynced session." }], maxTokens: 8 }),
        /api\/mpp\/channel\/.* failed \(HTTP 404\)/,
      );
    }

    // Test P1 #1 (failed gateway sync retry without double-funding), P1 #4 (honest dispute 0 contract calls),
    // and P1 #5 (default on-chain close without provider wallet -> pending_provider_close)!
    {
      mode = "honest_4tok";
      receivedVouchers = [];
      const s = await MppChannelSession.init({
        providerUrl: fakeUrl,
        budgetUsdc: 2,
        maxTokensDefault: 16,
        cadence: 8,
        noOnchain: true,
      });
      // Flip to simulated on-chain mode with stubbed StellarMppClient (no providerKeypair)
      (s as unknown as { noOnchain: boolean }).noOnchain = false;
      let openCalls = 0;
      let topUpCalls = 0;
      let disputeOnChainCalls = 0;
      let coopCloseCalls = 0;

      const stubStellar = s.stellar as unknown as Record<string, unknown>;
      stubStellar.openChannel = async () => {
        openCalls += 1;
        return { channelId: 99n, txHash: "tx_open_99", ledger: 100 };
      };
      stubStellar.topUp = async () => {
        topUpCalls += 1;
        return {
          txHash: `tx_topup_${topUpCalls}`,
          ledger: 101,
          channel: {
            channelId: 99n,
            deposit: 40_000_000n,
            expiryLedger: 987654,
            status: "Open",
          },
        };
      };
      stubStellar.getChannel = async () => ({
        channelId: 99n,
        deposit: s.depositStroops,
        expiryLedger: 987654,
        status: "Open",
      });
      stubStellar.submitInference = async () => {
        disputeOnChainCalls += 1;
        throw new Error("Should not call submitInference on honest turn");
      };
      stubStellar.cooperativeClose = async () => {
        coopCloseCalls += 1;
        throw new Error("Should not call cooperativeClose without providerKeypair");
      };

      await s.runTurn({ messages: [{ role: "user", content: "Honest turn 1." }], maxTokens: 16 });
      assert.equal(openCalls, 1);

      // Simulate gateway 503 on top-up sync after confirmed on-chain tx
      topUpFailRemaining = 1;
      await assert.rejects(
        () => s.topUp(2),
        (err: unknown) =>
          err instanceof TopUpSyncError &&
          err.txHash === "tx_topup_1" &&
          err.confirmedDepositStroops === 40_000_000n,
      );
      assert.equal(topUpCalls, 1);
      assert.equal(s.depositStroops, 40_000_000n);

      // Retry sync only -> succeeds without submitting a second on-chain top_up!
      const retried = await s.topUp(undefined, { syncOnly: true });
      assert.equal(topUpCalls, 1, "Retry must NOT double-fund on-chain");
      assert.equal(retried.retriedSyncOnly, true);
      assert.equal(retried.txHash, "tx_topup_1");
      assert.equal(retried.newDepositStroops, 40_000_000n);
      assert.equal(retried.gatewaySynced, true);

      // Disputing honest turn -> 0 on-chain calls!
      const honestDispute = await s.disputeTurn();
      assert.equal(honestDispute.disputed, false);
      assert.equal(honestDispute.discrepancyFound, false);
      assert.equal(honestDispute.convergedLayer, null);
      assert.equal(honestDispute.rounds, 0);
      assert.equal(disputeOnChainCalls, 0);

      // Default close without providerKeypair -> pending_provider_close (NOT falsely settled!)
      const closed = await s.close();
      assert.equal(coopCloseCalls, 0);
      assert.equal(closed.settledOnChain, false);
      assert.equal(closed.settlementState, "pending_provider_close");
      assert.equal(closed.settledPaidStroops, null);
      assert.equal(closed.settledRefundStroops, null);
      assert.equal(closed.usageAmountStroops, 4_000n);
      assert.equal(closed.expectedRefundStroops, 39_996_000n);
      assert.equal(closed.expiryLedger, 987654);
      assert.ok(closed.note.includes("pending provider close"));
      assert.match(closed.note, /starcast refund --id/);
    }

    // Test P2 #8: VoidedFraudRefund sets settled paid = 0 and refund = 100% of deposit in status AND close!
    {
      mode = "tampered_4tok";
      receivedVouchers = [];
      const providerKp = Keypair.random();
      const s = await MppChannelSession.init({
        providerUrl: fakeUrl,
        budgetUsdc: 2,
        maxTokensDefault: 16,
        cadence: 8,
        noOnchain: true,
        providerWalletSecret: providerKp.secret(),
      });
      (s as unknown as { noOnchain: boolean }).noOnchain = false;

      let lo = 0;
      let hi = 47;
      const stubStellar = s.stellar as unknown as Record<string, unknown>;
      stubStellar.openChannel = async () => ({ channelId: 100n, txHash: "tx_open_100", ledger: 200 });
      stubStellar.getChannel = async () => ({
        channelId: 100n,
        deposit: 20_000_000n,
        expiryLedger: 900_000,
        status: "Open",
      });
      stubStellar.submitInference = async () => ({ jobId: 55n, txHash: "tx_submit_55", ledger: 201 });
      stubStellar.initiateClose = async () => ({ txHash: "tx_init_close", ledger: 202, value: {} });
      stubStellar.openDispute = async () => ({ txHash: "tx_open_disp", ledger: 203, value: { lo, hi, round: 0 } });
      stubStellar.workerCommitMid = async () => ({ txHash: "tx_mid", ledger: 204, value: {} });
      stubStellar.challengerSelectHalf = async (p: { agreesWithMid: boolean }) => {
        const mid = Math.floor((lo + hi) / 2);
        if (p.agreesWithMid) lo = mid + 1;
        else hi = mid;
        return { txHash: "tx_sel", ledger: 205, value: { lo, hi, round: 1 } };
      };
      stubStellar.resolveSingleRowFraud = async () => ({
        txHash: "tx_slash_55",
        ledger: 206,
        value: { fraudProven: true, layerIdx: 29, rowIdx: 412, slashedStake: 100_000_000n },
      });
      stubStellar.settleChannel = async () => ({
        txHash: "tx_void_refund",
        ledger: 207,
        value: {
          channelId: 100n,
          deposit: 20_000_000n,
          expiryLedger: 900_000,
          status: "VoidedFraudRefund",
        },
      });

      await s.runTurn({ messages: [{ role: "user", content: "Tampered 4-token turn." }], maxTokens: 16 });
      const disp = await s.disputeTurn();
      assert.equal(disp.disputed, true);
      assert.equal(disp.dryRun, false);
      assert.equal(disp.convergedLayer, 29);
      assert.equal(disp.settledChannel?.status, "VoidedFraudRefund");

      const snap = s.getStatusSnapshot();
      assert.equal(snap.settlement_state, "settled_fraud_refund");
      assert.equal(snap.settled_on_chain, true);
      assert.equal(snap.usage_usdc, "0.0004");
      assert.equal(snap.spent_usdc, "0");
      assert.equal(snap.settled_paid_usdc, "0");
      assert.equal(snap.settled_refund_usdc, "2");
      assert.equal(snap.remaining_usdc, "2");

      const afterClose = await s.close();
      assert.equal(afterClose.alreadyClosed, true);
      assert.equal(afterClose.settledOnChain, true);
      assert.equal(afterClose.settlementState, "settled_fraud_refund");
      assert.equal(afterClose.settledPaidStroops, 0n);
      assert.equal(afterClose.settledRefundStroops, 20_000_000n);
      assert.equal(afterClose.usageAmountStroops, 4_000n);
    }

    console.log(
      "  PASS: Unit top_up readback, sync-only retry, 0-voucher overcharge guard, honest dispute 0-tx guard, pending_provider_close, and VoidedFraudRefund 100% refund all verified!",
    );
  } finally {
    await new Promise<void>((resolve) => fakeProvider.close(() => resolve()));
  }
}

// ---------------------------------------------------------------------------
// Test 8: Recovery & Boundary Regression Suite (Second Review Findings #1-#7)
//         1. Lost final voucher ack on Turn 1 & Turn 2 + unreconcilable close block
//         2. Stale ledger read after confirmed top_up (sync_only + ordinary retry -> 1 tx, 4 USDC)
//         3. Partial on-chain dispute blocks new turns/top-ups & resumes original job (1 submission)
//         4. Transient close failure is retryable, uncertain close checks ledger, sequential already_closed
//         5. Eager startup on busy port binds first and locks 0 channels
//         6. External SettledHonest / ExpiredRefunded / ClosingPending readback
//         7. Invalid completion limits (0, -2, 0.1) rejected with HTTP 400 before channel open/voucher
// ---------------------------------------------------------------------------

async function testRecoveryAndBoundaryEdgeCases(): Promise<void> {
  console.log(
    "[Test 8] Lost voucher ack (T1/T2), stale top-up readback, partial dispute resume, close retry, eager busy-port, external settlement, and invalid max_tokens...",
  );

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
        MPP_MOCK_MODE: "1", MPP_PRICE_PER_TOKEN_STROOPS: String(ARITHMETIC_PRICE),
        MPP_MOCK_TOKEN_DELAY_MS: "1",
        MPP_CHANNEL_CONTRACT_ID: TESTNET_DEFAULTS.mppChannelId,
        OPML_JUDGE_V2_ID: TESTNET_DEFAULTS.opmlJudgeV2Id,
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );

  const origFetch = globalThis.fetch;
  const origGetOpmlModel = StellarMppClient.prototype.getOpmlModel;
  const origOpenChannel = StellarMppClient.prototype.openChannel;

  try {
    await waitForServer(baseUrl);
    const info = await fetchMppInfo(baseUrl);

    // 8a. Invalid completion limits rejected with HTTP 400 BEFORE opening channel or signing voucher (Finding #7)
    {
      const p = await startStarcastProxy({
        providerUrl: baseUrl,
        host: "127.0.0.1",
        port: 0,
        budgetUsdc: 2,
        noOnchain: true,
        logger: () => {},
      });
      try {
        for (const badBody of [
          { max_tokens: 0 },
          { max_completion_tokens: -2 },
          { max_tokens: 0.1 },
          { max_tokens: 4.5 },
        ]) {
          const r = await fetch(`${p.baseUrl}/v1/chat/completions`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              ...badBody,
              model: "starcast",
              messages: [{ role: "user", content: "Hello" }],
            }),
          });
          assert.equal(r.status, 400, `Expected HTTP 400 for ${JSON.stringify(badBody)}, got ${r.status}`);
          const snap = p.session.getStatusSnapshot();
          assert.equal(snap.channel_id, null, "Invalid max_tokens must not open channel");
          assert.equal(snap.voucher_seq, 0, "Invalid max_tokens must not sign voucher");
        }
        const okResp = await fetch(`${p.baseUrl}/v1/chat/completions`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            max_tokens: 1,
            model: "starcast",
            messages: [{ role: "user", content: "Hello" }],
          }),
        });
        assert.equal(okResp.status, 200);
        const okJson = (await okResp.json()) as {
          usage: { completion_tokens: number };
          choices: Array<{ finish_reason: string }>;
          starcast: { voucher_seq: number };
        };
        assert.equal(okJson.usage.completion_tokens, 1);
        assert.equal(okJson.choices[0].finish_reason, "length");
        assert.equal(okJson.starcast.voucher_seq, 1);
      } finally {
        await p.shutdown();
      }
    }

    // Patch prototype methods for simulated on-chain tests (restored in finally)
    let openChannelCalls = 0;
    StellarMppClient.prototype.getOpmlModel = async () => ({
      modelSlot: 3,
      modelId: info.model_id,
      numLayers: 48,
      dModel: 2048,
      quantScheme: 1,
      modelWeightsRootHex: info.weights_root,
      minStake: 100_000_000n,
    });
    StellarMppClient.prototype.openChannel = async () => {
      openChannelCalls += 1;
      return {
        channelId: BigInt(Math.floor(Math.random() * 1_000_000_000) + 1),
        txHash: `sim-open-${openChannelCalls}`,
        ledger: 100,
      };
    };

    // 8b. Eager startup on a busy loopback port throws EADDRINUSE with 0 channels opened (Finding #5)
    {
      const blocker = await startStarcastProxy({
        providerUrl: baseUrl,
        host: "127.0.0.1",
        port: 0,
        budgetUsdc: 2,
        noOnchain: true,
        logger: () => {},
      });
      try {
        openChannelCalls = 0;
        await assert.rejects(
          () =>
            startStarcastProxy({
              providerUrl: baseUrl,
              host: "127.0.0.1",
              port: blocker.port,
              budgetUsdc: 2,
              eagerOpen: true,
              walletSecret: Keypair.random().secret(),
              providerWalletSecret: Keypair.random().secret(),
              logger: () => {},
            }),
          (err: unknown) => (err as NodeJS.ErrnoException)?.code === "EADDRINUSE",
        );
        assert.equal(openChannelCalls, 0, "Eager startup on busy port must not open or lock any channel");
      } finally {
        await blocker.shutdown();
      }
    }

    // Helper for simulated on-chain proxy instances
    async function withSimProxy(
      withProviderSigner: boolean,
      fn: (ctx: {
        proxy: Awaited<ReturnType<typeof startStarcastProxy>>;
        channel: StreamChannelRecord;
        post: (subpath: string, body?: Record<string, unknown>) => Promise<{ status: number; body: Record<string, unknown> }>;
      }) => Promise<void>,
    ): Promise<void> {
      const clientKp = Keypair.random();
      const providerKp = withProviderSigner ? Keypair.random() : null;
      const proxy = await startStarcastProxy({
        providerUrl: baseUrl,
        host: "127.0.0.1",
        port: 0,
        budgetUsdc: 2,
        maxTokensDefault: 4,
        walletSecret: clientKp.secret(),
        providerWalletSecret: providerKp?.secret(),
        allowUnauthenticatedTopUp: true,
        logger: () => {},
      });
      const id = await proxy.session.ensureOpen();
      const channel: StreamChannelRecord = {
        channelId: id,
        client: clientKp.publicKey(),
        clientEd25519PkHex: bytesToHex(clientKp.rawPublicKey()),
        provider: providerKp?.publicKey() ?? TESTNET_DEFAULTS.defaultProviderAddress,
        token: TESTNET_DEFAULTS.tokenContractId,
        modelSlot: 3,
        deposit: 20_000_000n,
        pricePerToken: 1000n,
        challengeWindowLedgers: 20,
        expiryLedger: 500,
        openedAtMs: 1_700_000_000_000n,
        status: "Open",
        claimedTokens: 0n,
        claimedAmount: 0n,
        voucherSeq: 0n,
        opmlJobId: 0n,
        closeInitiatedLedger: 0,
        closedAtMs: 0n,
      };
      const st = proxy.session.stellar as unknown as Record<string, unknown>;
      st.executeCall = async ({ method }: { method: string }) => {
        throw new Error(`Unexpected live RPC executeCall: ${method}`);
      };
      st.simulateCall = async ({ method }: { method: string }) => {
        throw new Error(`Unexpected live RPC simulateCall: ${method}`);
      };
      st.getChannel = async () => ({ ...channel });
      st.cooperativeClose = async (args: { cumulativeAmountStroops: bigint; cumulativeTokens: bigint }) => {
        channel.claimedAmount = args.cumulativeAmountStroops;
        channel.claimedTokens = args.cumulativeTokens;
        channel.status = "SettledHonest";
        return { txHash: "sim-close", ledger: 150, value: { ...channel } };
      };
      const post = async (subpath: string, body: Record<string, unknown> = {}) => {
        const r = await origFetch(`${proxy.baseUrl}/v1/${subpath}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
        const json = (await r.json()) as Record<string, unknown>;
        return { status: r.status, body: json };
      };
      try {
        await fn({ proxy, channel, post });
      } finally {
        globalThis.fetch = origFetch;
        await proxy.shutdown();
      }
    }

    // 8c. Stale ledger readback after confirmed top_up: sync_only retry AND ordinary retry -> 1 tx, 4 USDC (Finding #2)
    for (const useSyncOnly of [true, false]) {
      await withSimProxy(true, async ({ proxy, channel, post }) => {
        const c1 = await post("chat/completions", {
          model: "starcast",
          max_tokens: 4,
          messages: [{ role: "user", content: "Hello" }],
        });
        assert.equal(c1.status, 200);

        let topUpCalls = 0;
        let readCount = 0;
        const st = proxy.session.stellar as unknown as Record<string, unknown>;
        st.executeCall = async (opts: { method: string; parser: (v: unknown) => unknown }) => {
          assert.equal(opts.method, "top_up");
          channel.deposit += 20_000_000n;
          topUpCalls += 1;
          return { value: opts.parser(undefined), txHash: `sim-topup-${topUpCalls}`, ledger: 110 + topUpCalls };
        };
        st.getChannel = async () => ({
          ...channel,
          deposit: ++readCount === 1 ? 20_000_000n : channel.deposit,
        });

        const t1 = await post("mpp/topup", { extra_usdc: 2 });
        assert.equal(t1.status, 502, "Stale readback must return 502 with confirmed tx_hash");
        const errObj = t1.body.error as { tx_hash?: string; confirmed_deposit_usdc?: string };
        assert.equal(errObj.tx_hash, "sim-topup-1");
        assert.equal(proxy.session.getStatusSnapshot().pending_topup_sync_tx, "sim-topup-1");

        const t2 = await post("mpp/topup", useSyncOnly ? { sync_only: true } : { extra_usdc: 2 });
        assert.equal(t2.status, 200);
        assert.equal(t2.body.retried_sync_only, true);
        assert.equal(t2.body.tx_hash, "sim-topup-1");
        assert.equal(t2.body.deposit_usdc, "4");
        assert.equal(topUpCalls, 1, `useSyncOnly=${useSyncOnly}: must NOT double-fund on-chain`);
        assert.equal(channel.deposit, 40_000_000n);
      });
    }

    // 8d. Lost final voucher ack on Turn 1 AND Turn 2 reconciles via latest_voucher (Finding #1)
    for (const dropOnTurn of [1, 2] as const) {
      await withSimProxy(true, async ({ proxy, channel, post }) => {
        if (dropOnTurn === 2) {
          const t1 = await post("chat/completions", {
            model: "starcast",
            max_tokens: 4,
            messages: [{ role: "user", content: "Turn 1 succeeds cleanly." }],
          });
          assert.equal(t1.status, 200);
        }

        let acceptedTokens = 0;
        let closeTokens: bigint | null = null;
        globalThis.fetch = (async (url: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
          if (String(url) === `${baseUrl}/api/mpp/voucher`) {
            const resp = await origFetch(url, init);
            const ack = (await resp.json()) as {
              ok: boolean;
              verified_ed25519: boolean;
              is_final_settlement_voucher: boolean;
              cumulative_tokens: number;
            };
            assert.equal(ack.ok, true);
            assert.equal(ack.verified_ed25519, true);
            assert.equal(ack.is_final_settlement_voucher, true);
            acceptedTokens = ack.cumulative_tokens;
            throw new Error("simulated lost response after gateway acceptance");
          }
          return origFetch(url, init);
        }) as typeof fetch;

        const st = proxy.session.stellar as unknown as Record<string, unknown>;
        st.cooperativeClose = async (args: { cumulativeTokens: bigint; cumulativeAmountStroops: bigint }) => {
          closeTokens = args.cumulativeTokens;
          channel.claimedTokens = args.cumulativeTokens;
          channel.claimedAmount = args.cumulativeAmountStroops;
          channel.status = "SettledHonest";
          return { txHash: "sim-close-reconciled", ledger: 160, value: { ...channel } };
        };

        const lostTurn = await post("chat/completions", {
          model: "starcast",
          max_tokens: 4,
          messages: [{ role: "user", content: `Turn ${dropOnTurn} drops voucher ack.` }],
        });
        assert.equal(lostTurn.status, 200, "a complete, paid reply must be delivered");
        assert.equal(proxy.session.getStatusSnapshot().desynced_reason, null, "gateway state settles the lost ack");
        assert.equal(acceptedTokens, dropOnTurn * 4);

        const closed = await post("mpp/close");
        assert.equal(closed.status, 200);
        assert.equal(closeTokens, BigInt(dropOnTurn * 4), `Turn ${dropOnTurn}: must settle at full ${dropOnTurn * 4} tokens, never 0 or stale`);
        assert.equal(closed.body.settlement_state, "settled_honest");
        assert.equal(closed.body.cumulative_tokens, dropOnTurn * 4);
      });
    }

    // 8d2. Unreconcilable lost voucher ack (gateway also unreachable during close) refuses stale cooperativeClose!
    await withSimProxy(true, async ({ proxy, post }) => {
      let coopCalls = 0;
      globalThis.fetch = (async (url: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        if (String(url) === `${baseUrl}/api/mpp/voucher`) {
          await origFetch(url, init);
          throw new Error("lost voucher ack");
        }
        if (String(url) === `${baseUrl}/api/mpp/dispute-bundle`) {
          throw new Error("gateway unreachable during close");
        }
        return origFetch(url, init);
      }) as typeof fetch;
      (proxy.session.stellar as unknown as Record<string, unknown>).cooperativeClose = async () => {
        coopCalls += 1;
        throw new Error("Should not call cooperativeClose while unreconciled");
      };
      const lost = await post("chat/completions", {
        model: "starcast",
        max_tokens: 4,
        messages: [{ role: "user", content: "Drop ack and dispute bundle." }],
      });
      assert.equal(lost.status, 200, "a complete, paid reply must be delivered");
      const badClose = await post("mpp/close");
      assert.equal(badClose.status, 500);
      assert.equal(coopCalls, 0, "Must refuse stale cooperativeClose when voucher cannot be reconciled");
    });

    // 8e. Failed dispute after initiateClose blocks new turns/top-ups & resumes original job with 1 submission (Finding #3)
    await withSimProxy(true, async ({ proxy, channel, post }) => {
      const t1 = await proxy.session.runTurn({
        messages: [{ role: "user", content: "Tampered turn." }],
        maxTokens: 4,
        simulateFraud: true,
      });
      assert.equal(t1.turn.tampered, true);

      let submittedJobs = 0;
      let initCloseCalls = 0;
      let openDisputeCalls = 0;
      let lo = 0;
      let hi = 47;
      const st = proxy.session.stellar as unknown as Record<string, unknown>;
      st.submitInference = async () => ({ jobId: BigInt(++submittedJobs), txHash: "sim-submit", ledger: 120 });
      st.initiateClose = async (args: { opmlJobId: bigint }) => {
        initCloseCalls += 1;
        if (channel.status !== "Open") throw new Error("InvalidChannelStatus");
        channel.status = "ClosingPending";
        channel.opmlJobId = args.opmlJobId;
        return { txHash: "sim-init-close", ledger: 121, value: { ...channel } };
      };
      st.openDispute = async () => {
        openDisputeCalls += 1;
        if (openDisputeCalls === 1) throw new Error("simulated RPC failure after initiateClose");
        return { txHash: "sim-open-disp", ledger: 122, value: { lo, hi, round: 0 } };
      };
      st.workerCommitMid = async () => ({ txHash: "sim-mid", ledger: 123, value: {} });
      st.challengerSelectHalf = async (p: { agreesWithMid: boolean }) => {
        const mid = Math.floor((lo + hi) / 2);
        if (p.agreesWithMid) lo = mid + 1;
        else hi = mid;
        return { txHash: "sim-sel", ledger: 124, value: { lo, hi, round: 1 } };
      };
      st.resolveSingleRowFraud = async () => ({
        txHash: "sim-slash",
        ledger: 125,
        value: { fraudProven: true, layerIdx: 29, rowIdx: 412, slashedStake: 100_000_000n },
      });
      st.settleChannel = async () => {
        channel.status = "VoidedFraudRefund";
        return { txHash: "sim-void", ledger: 126, value: { ...channel } };
      };

      const failDisp = await post("mpp/dispute", { turn_index: 1 });
      assert.equal(failDisp.status, 400);
      const snap = proxy.session.getStatusSnapshot();
      assert.equal(snap.lifecycle, "disputing");
      assert.equal(snap.ok, false);
      assert.equal(snap.active_dispute_job_id, 1);

      const blockedChat = await post("chat/completions", {
        model: "starcast",
        max_tokens: 4,
        messages: [{ role: "user", content: "Must be rejected on ClosingPending channel." }],
      });
      assert.equal(blockedChat.status, 409);

      const blockedTopUp = await post("mpp/topup", { extra_usdc: 2 });
      assert.equal(blockedTopUp.status, 409);

      const retryDisp = await post("mpp/dispute", { turn_index: 1 });
      assert.equal(retryDisp.status, 200);
      assert.equal(submittedJobs, 1, "Resuming dispute must NOT submit a second staked job");
      assert.equal(initCloseCalls, 1, "Resuming dispute must NOT call initiateClose twice");
      assert.equal(retryDisp.body.converged_layer, 29);
      assert.equal(retryDisp.body.settled_status, "VoidedFraudRefund");
    });

    // 8f. Transient close failure is retryable, sequential close sets already_closed: true, and uncertain close checks ledger (Finding #4)
    await withSimProxy(true, async ({ proxy, channel, post }) => {
      assert.equal(
        (await post("chat/completions", { model: "starcast", max_tokens: 4, messages: [{ role: "user", content: "Hello" }] })).status,
        200,
      );
      let attempts = 0;
      const st = proxy.session.stellar as unknown as Record<string, unknown>;
      st.cooperativeClose = async (args: { cumulativeAmountStroops: bigint; cumulativeTokens: bigint }) => {
        attempts += 1;
        if (attempts === 1) throw new Error("simulated transient failure before submission");
        channel.claimedAmount = args.cumulativeAmountStroops;
        channel.claimedTokens = args.cumulativeTokens;
        channel.status = "SettledHonest";
        return { txHash: "sim-close-retry-ok", ledger: 170, value: { ...channel } };
      };
      const first = await post("mpp/close");
      assert.equal(first.status, 500);
      const second = await post("mpp/close");
      assert.equal(second.status, 200);
      assert.equal(second.body.already_closed, false);
      assert.equal(second.body.settlement_state, "settled_honest");
      assert.equal(second.body.settlement_tx_hash, "sim-close-retry-ok");
      const third = await post("mpp/close");
      assert.equal(third.status, 200);
      assert.equal(third.body.already_closed, true);
      assert.equal(third.body.settlement_tx_hash, "sim-close-retry-ok");
      assert.equal(attempts, 2);
    });

    // Uncertain outcome: first cooperativeClose actually landed on-chain then threw -> retry sees SettledHonest on ledger and does not resubmit!
    await withSimProxy(true, async ({ proxy, channel, post }) => {
      assert.equal(
        (await post("chat/completions", { model: "starcast", max_tokens: 4, messages: [{ role: "user", content: "Hello" }] })).status,
        200,
      );
      let attempts = 0;
      const st = proxy.session.stellar as unknown as Record<string, unknown>;
      st.cooperativeClose = async (args: { cumulativeAmountStroops: bigint }) => {
        attempts += 1;
        channel.claimedAmount = args.cumulativeAmountStroops;
        channel.status = "SettledHonest";
        throw new Error("simulated RPC timeout after on-chain confirmation");
      };
      const first = await post("mpp/close");
      assert.equal(first.status, 500);
      const second = await post("mpp/close");
      assert.equal(second.status, 200);
      assert.equal(second.body.settled_on_chain, true);
      assert.equal(second.body.settlement_state, "settled_honest");
      assert.equal(second.body.spent_usdc, "0.0004");
      assert.equal(second.body.refund_usdc, "1.9996");
      assert.equal(attempts, 1, "Retry must detect confirmed ledger settlement and skip duplicate submission");
    });

    // 8g. External settlement (SettledHonest, ExpiredRefunded, ClosingPending) without provider signer (Finding #6)
    await withSimProxy(false, async ({ channel, post }) => {
      assert.equal(
        (await post("chat/completions", { model: "starcast", max_tokens: 4, messages: [{ role: "user", content: "Hello" }] })).status,
        200,
      );
      channel.status = "SettledHonest";
      channel.claimedAmount = 4000n;
      const c = await post("mpp/close");
      assert.equal(c.status, 200);
      assert.equal(c.body.settled_on_chain, true);
      assert.equal(c.body.settlement_state, "settled_honest");
      assert.equal(c.body.spent_usdc, "0.0004");
      assert.equal(c.body.refund_usdc, "1.9996");
    });

    await withSimProxy(false, async ({ channel, post }) => {
      assert.equal(
        (await post("chat/completions", { model: "starcast", max_tokens: 4, messages: [{ role: "user", content: "Hello" }] })).status,
        200,
      );
      channel.status = "ClosingPending";
      const c = await post("mpp/close");
      assert.equal(c.status, 200);
      assert.equal(c.body.settled_on_chain, false);
      assert.equal(c.body.settlement_state, "closing_pending");
      assert.equal(c.body.refund_usdc, null);
      assert.ok(String(c.body.note).includes("emergency_refund only applies to Open channels"));
    });

    console.log(
      "  PASS: All 7 CLI recovery & boundary edge cases (lost ack T1/T2, stale top-up read, partial dispute resume, close retry, eager busy-port, external settlement, invalid max_tokens) verified!",
    );
  } finally {
    globalThis.fetch = origFetch;
    StellarMppClient.prototype.getOpmlModel = origGetOpmlModel;
    StellarMppClient.prototype.openChannel = origOpenChannel;
    serverProc.kill("SIGTERM");
  }
}

// ---------------------------------------------------------------------------
// Test 9: Third-Review Recovery Suite (All 6 Findings)
//   1. Real Stellar SDK tx assembly/signing + confirmation poll disconnect on open_channel,
//      top_up, and submit_inference -> exactly 1 signed submission per intended action!
//   2. Losing confirmation after EVERY dispute transition (submitInference, initiateClose,
//      openDispute, workerCommitMid, challengerSelectHalf, resolveSingleRowFraud, settleChannel)
//      resumes via ledger state with 1 job and 1 full refund!
//   3. Intervening POST /v1/mpp/close during an interrupted dispute keeps the job resumable
//      while continuing to reject new chats and top-ups with HTTP 409!
//   4. Losing an interim voucher HTTP response when SSE voucher_ack + receipt arrive still
//      completes Turn 1, Turn 2, and close cleanly!
//   5. Default close (no provider wallet) reconciles/redelivers a pending final voucher and
//      stays retryable with unresolved amounts exposed when the gateway is unavailable!
//   6. Closing after a stale top-up readback applies fresh deposit and clears pending sync!
// ---------------------------------------------------------------------------

async function testTxPollAndFullRecoverySuite(): Promise<void> {
  console.log(
    "[Test 9] Real-SDK lost poll confirmation (open/topup/submit), all 7 dispute step drops, close-during-dispute, lost interim ack, default close voucher sync, and stale top-up close...",
  );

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
        MPP_MOCK_MODE: "1", MPP_PRICE_PER_TOKEN_STROOPS: String(ARITHMETIC_PRICE),
        MPP_MOCK_TOKEN_DELAY_MS: "1",
        MPP_CHANNEL_CONTRACT_ID: TESTNET_DEFAULTS.mppChannelId,
        OPML_JUDGE_V2_ID: TESTNET_DEFAULTS.opmlJudgeV2Id,
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );

  const origFetch = globalThis.fetch;
  const origGetOpmlModel = StellarMppClient.prototype.getOpmlModel;
  const origOpenChannel = StellarMppClient.prototype.openChannel;

  try {
    await waitForServer(baseUrl);
    const info = await fetchMppInfo(baseUrl);

    StellarMppClient.prototype.getOpmlModel = async () => ({
      modelSlot: 3,
      modelId: info.model_id,
      numLayers: 48,
      dModel: 2048,
      quantScheme: 1,
      modelWeightsRootHex: info.weights_root,
      minStake: 100_000_000n,
    });

    // 9a. Real Stellar SDK assembly + signing + simulated RPC disconnect during confirmation poll (Finding #1)
    for (const fault of ["open_channel", "top_up"] as const) {
      const proxy = await startStarcastProxy({
        providerUrl: baseUrl,
        host: "127.0.0.1",
        port: 0,
        budgetUsdc: 2,
        maxTokensDefault: 4,
        walletSecret: Keypair.random().secret(),
        allowUnauthenticatedTopUp: true,
        logger: () => {},
      });
      const stellar = proxy.session.stellar as unknown as {
        getChannel: (id: bigint) => Promise<StreamChannelRecord>;
        server: Record<string, unknown>;
      };
      let sequence = 342n;
      let channelCount = 0;
      let disconnected = false;
      const submitted: Array<{ method: string; hash: string; sequence: string }> = [];
      const ledger = new Map<string, { method: string; returnValue?: unknown }>();
      const channels = new Map<bigint, StreamChannelRecord>();
      const baseId = BigInt(Math.floor(Math.random() * 1_000_000_000) + 1);

      stellar.getChannel = async (id: bigint) => ({ ...channels.get(id)! });
      stellar.server = {
        getAccount: async (pk: string) => new Account(pk, sequence.toString()),
        simulateTransaction: async () => ({
          _parsed: true,
          events: [],
          id: "1",
          latestLedger: 100,
          minResourceFee: "100",
          result: { auth: [], retval: nativeToScVal(0, { type: "u32" }) },
          transactionData: new SorobanDataBuilder(),
        }),
        sendTransaction: async (tx: {
          signatures: unknown[];
          operations: Array<{ func: { invokeContract: { functionName: string; args: unknown[] } } }>;
          hash: () => Buffer;
          sequence: string;
        }) => {
          assert.equal(tx.signatures.length, 1);
          const invocation = tx.operations[0].func.invokeContract;
          const method = String(invocation.functionName);
          const args = invocation.args.map((a) => scValToNative(a as Parameters<typeof scValToNative>[0]));
          const hash = Buffer.from(tx.hash()).toString("hex");
          sequence += 1n;
          assert.equal(tx.sequence, sequence.toString());

          let returnValue: unknown;
          if (method === "open_channel") {
            const id = baseId + BigInt(channelCount++);
            channels.set(id, {
              channelId: id,
              client: proxy.session.clientKeypair.publicKey(),
              clientEd25519PkHex: proxy.session.clientEd25519PkHex,
              provider: proxy.session.providerAddress,
              token: TESTNET_DEFAULTS.tokenContractId,
              modelSlot: 3,
              deposit: args[5] as bigint,
              pricePerToken: 1000n,
              challengeWindowLedgers: 20,
              expiryLedger: 800,
              openedAtMs: 1_700_000_000_000n,
              status: "Open",
              claimedTokens: 0n,
              claimedAmount: 0n,
              voucherSeq: 0n,
              opmlJobId: 0n,
              closeInitiatedLedger: 0,
              closedAtMs: 0n,
            });
            returnValue = nativeToScVal(id, { type: "u64" });
          } else if (method === "top_up") {
            const id = args[0] as bigint;
            const extra = args[1] as bigint;
            channels.get(id)!.deposit += extra;
          } else {
            throw new Error(`Unexpected contract call ${method}`);
          }
          submitted.push({ method, hash, sequence: tx.sequence });
          ledger.set(hash, { method, returnValue });
          return { status: "PENDING", hash };
        },
        getTransaction: async (hash: string) => {
          const entry = ledger.get(hash)!;
          if (!disconnected && entry.method === fault) {
            disconnected = true;
            throw new Error("simulated RPC disconnect during confirmation poll");
          }
          return {
            status: rpc.Api.GetTransactionStatus.SUCCESS,
            ledger: 102,
            returnValue: entry.returnValue,
          };
        },
      };

      const post = async (subpath: string, body: Record<string, unknown> = {}) => {
        const r = await origFetch(`${proxy.baseUrl}/v1/${subpath}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
        return { status: r.status, body: (await r.json()) as Record<string, unknown> };
      };

      try {
        if (fault === "top_up") {
          const chat1 = await post("chat/completions", {
            model: "starcast",
            max_tokens: 4,
            messages: [{ role: "user", content: "Hello" }],
          });
          assert.equal(chat1.status, 200);
          const firstTopUp = await post("mpp/topup", { extra_usdc: 2 });
          assert.equal(firstTopUp.status, 502, "Lost top_up poll must return 502 with tx_hash");
          const topUpErr = firstTopUp.body.error as { tx_hash?: string };
          assert.ok(topUpErr.tx_hash && topUpErr.tx_hash.length === 64);
          assert.equal(proxy.session.getStatusSnapshot().pending_topup_sync_tx, topUpErr.tx_hash);

          const retryTopUp = await post("mpp/topup", { extra_usdc: 2 });
          assert.equal(retryTopUp.status, 200);
          assert.equal(retryTopUp.body.retried_sync_only, true);
          assert.equal(retryTopUp.body.deposit_usdc, "4");
          const topUpSubmissions = submitted.filter((s) => s.method === "top_up");
          assert.equal(topUpSubmissions.length, 1, "Lost top_up poll retry must sign exactly 1 top_up tx");
          assert.equal(channels.get(proxy.session.channelId!)!.deposit, 40_000_000n);
        } else {
          const firstChat = await post("chat/completions", {
            model: "starcast",
            max_tokens: 4,
            messages: [{ role: "user", content: "Hello" }],
          });
          assert.equal(firstChat.status, 502);
          assert.ok(proxy.session.getStatusSnapshot().pending_open_tx);
          assert.equal(proxy.session.getStatusSnapshot().channel_id, null);

          const retryChat = await post("chat/completions", {
            model: "starcast",
            max_tokens: 4,
            messages: [{ role: "user", content: "Hello" }],
          });
          assert.equal(retryChat.status, 200);
          const openSubmissions = submitted.filter((s) => s.method === "open_channel");
          assert.equal(openSubmissions.length, 1, "Lost open_channel poll retry must sign exactly 1 open_channel tx");
          assert.equal(channels.size, 1);
          assert.equal(proxy.session.getStatusSnapshot().channel_id, Number(baseId));
        }
      } finally {
        await proxy.shutdown();
      }
    }

    // Patch openChannel for remaining simulated-ledger scenarios
    StellarMppClient.prototype.openChannel = async () => ({
      channelId: BigInt(Math.floor(Math.random() * 1_000_000_000) + 1),
      txHash: "sim-open-t9",
      ledger: 100,
    });

    // 9b. Real SDK confirmation poll disconnect on submit_inference + ALL 7 dispute steps + close during dispute (Findings #2 & #3)
    type DisputeStepName =
      | "submitInference"
      | "initiateClose"
      | "openDispute"
      | "workerCommitMid"
      | "challengerSelectHalf"
      | "resolveSingleRowFraud"
      | "settleChannel";

    async function runDisputeRecoveryCase(
      step: DisputeStepName,
      closeDuring: boolean,
      judgeVerifiesMid = true,
    ): Promise<void> {
      const clientKp = Keypair.random();
      const providerKp = Keypair.random();
      const proxy = await startStarcastProxy({
        providerUrl: baseUrl,
        host: "127.0.0.1",
        port: 0,
        budgetUsdc: 2,
        maxTokensDefault: 4,
        walletSecret: clientKp.secret(),
        providerWalletSecret: providerKp.secret(),
        allowUnauthenticatedTopUp: true,
        logger: () => {},
      });
      const id = await proxy.session.ensureOpen();
      const channel: StreamChannelRecord = {
        channelId: id,
        client: clientKp.publicKey(),
        clientEd25519PkHex: bytesToHex(clientKp.rawPublicKey()),
        provider: providerKp.publicKey(),
        token: TESTNET_DEFAULTS.tokenContractId,
        modelSlot: 3,
        deposit: 20_000_000n,
        pricePerToken: 1000n,
        challengeWindowLedgers: 20,
        expiryLedger: 500,
        openedAtMs: 1_700_000_000_000n,
        status: "Open",
        claimedTokens: 0n,
        claimedAmount: 0n,
        voucherSeq: 0n,
        opmlJobId: 0n,
        closeInitiatedLedger: 0,
        closedAtMs: 0n,
      };
      let injected = false;
      let jobs = 0;
      let phase: "None" | "Pending" | "Disputed" | "Slashed" = "None";
      const bisection = {
        jobId: 1n,
        challenger: clientKp.publicKey(),
        lo: 0,
        hi: 47,
        round: 0,
        awaitingChallenger: false,
        pendingMidIdx: 0,
        pendingMidHashHex: ZERO_HASH_32_HEX,
        resolved: false,
        ...(judgeVerifiesMid ? { turnDeadlineLedger: 1_000 } : {}),
      };
      let midCommits = 0;
      let gatewayProofs: string[][] = [];

      const st = proxy.session.stellar as unknown as Record<string, unknown>;
      st.executeCall = async ({ method }: { method: string }) => {
        throw new Error(`Unexpected live RPC executeCall: ${method}`);
      };
      st.simulateCall = async ({ method }: { method: string }) => {
        throw new Error(`Unexpected live RPC simulateCall: ${method}`);
      };
      st.getChannel = async () => ({ ...channel });
      st.getOpmlJob = async (jobId: bigint) => ({
        id: jobId,
        modelSlot: 3,
        worker: providerKp.publicKey(),
        promptHashHex: ZERO_HASH_32_HEX,
        responseHashHex: ZERO_HASH_32_HEX,
        traceRootHex: ZERO_HASH_32_HEX,
        stake: 100_000_000n,
        status: phase === "None" ? "Pending" : phase,
        createdLedger: 101,
      });
      st.getOpmlDispute = async () => ({ ...bisection });

      const wrapStep = <TArgs, TRes>(name: DisputeStepName, fn: (args: TArgs) => TRes) => {
        st[name] = async (args: TArgs) => {
          const result = fn(args);
          if (!injected && step === name) {
            injected = true;
            const err = new Error(`simulated lost confirmation after ${name}`);
            if (name === "submitInference") {
              (err as Error & { txHash?: string }).txHash = "sim-submit-tx-hash";
            }
            throw err;
          }
          return { ...result, ledger: 120, txHash: `sim-${name}` };
        };
      };

      st.lookupSubmitInferenceTx = async (txHash: string) => {
        assert.equal(txHash, "sim-submit-tx-hash");
        return { status: "SUCCESS", value: BigInt(jobs), txHash, ledger: 120 };
      };
      wrapStep("submitInference", () => {
        phase = "Pending";
        jobs += 1;
        return { jobId: BigInt(jobs) };
      });
      wrapStep("initiateClose", (args: { opmlJobId: bigint }) => {
        if (channel.status !== "Open") throw new Error("InvalidChannelStatus");
        channel.status = "ClosingPending";
        channel.opmlJobId = args.opmlJobId;
        return { value: { ...channel } };
      });
      wrapStep("openDispute", () => {
        if (phase !== "Pending") throw new Error("InvalidJobStatus");
        phase = "Disputed";
        return { value: { ...bisection } };
      });
      wrapStep("workerCommitMid", (args: { midLayerProof?: string[] }) => {
        if (bisection.resolved) throw new Error("DisputeAlreadyResolved");
        if (bisection.lo >= bisection.hi) throw new Error("BisectionAlreadyConverged");
        if (bisection.awaitingChallenger) throw new Error("InvalidTurn");
        bisection.awaitingChallenger = true;
        bisection.pendingMidIdx = Math.floor((bisection.lo + bisection.hi) / 2);
        assert.deepEqual(
          args.midLayerProof,
          judgeVerifiesMid ? gatewayProofs[bisection.pendingMidIdx] : undefined,
        );
        midCommits += 1;
        return { value: { ...bisection } };
      });
      wrapStep("challengerSelectHalf", (args: { agreesWithMid: boolean }) => {
        if (!bisection.awaitingChallenger) throw new Error("InvalidTurn");
        if (args.agreesWithMid) bisection.lo = bisection.pendingMidIdx + 1;
        else bisection.hi = bisection.pendingMidIdx;
        bisection.round += 1;
        bisection.awaitingChallenger = false;
        return { value: { ...bisection } };
      });
      wrapStep("resolveSingleRowFraud", () => {
        if (phase !== "Disputed") throw new Error("InvalidJobStatus");
        assert.equal(bisection.lo, 29);
        assert.equal(bisection.hi, 29);
        phase = "Slashed";
        bisection.resolved = true;
        return { value: { fraudProven: true, layerIdx: 29, rowIdx: 412, slashedStake: 100_000_000n } };
      });
      wrapStep("settleChannel", () => {
        if (channel.status !== "ClosingPending") throw new Error("InvalidChannelStatus");
        if (phase !== "Slashed") throw new Error("DisputeInProgress");
        channel.status = "VoidedFraudRefund";
        return { value: { ...channel } };
      });

      const post = async (subpath: string, body: Record<string, unknown> = {}) => {
        const r = await origFetch(`${proxy.baseUrl}/v1/${subpath}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
        return { status: r.status, body: (await r.json()) as Record<string, unknown> };
      };

      try {
        const turnRes = await proxy.session.runTurn({
          messages: [{ role: "user", content: "Tampered turn." }],
          maxTokens: 4,
          simulateFraud: true,
        });
        assert.equal(turnRes.turn.tampered, true);
        const bundle = await fetchMppDisputeBundle(baseUrl, turnRes.turn.streamId);
        gatewayProofs = bundle.worker_layer_proofs ?? [];
        assert.equal(gatewayProofs.length, 48);
        assert.throws(
          () => requireMidLayerProof({ ...bundle, worker_layer_proofs: undefined }, 23),
          /no Merkle proof for layer 23/,
        );

        const first = await post("mpp/dispute", { turn_index: 1 });
        assert.equal(first.status, 400, `step=${step}: expected initial injected failure`);
        assert.equal(injected, true);

        if (closeDuring) {
          const midClose = await post("mpp/close");
          assert.equal(midClose.status, 200);
          assert.equal(midClose.body.settlement_state, "closing_pending");
          assert.equal(proxy.session.getStatusSnapshot().lifecycle, "disputing");

          // New chats and top-ups must stay blocked after close during active dispute!
          const blockedChat = await post("chat/completions", {
            model: "starcast",
            max_tokens: 4,
            messages: [{ role: "user", content: "Blocked" }],
          });
          assert.equal(blockedChat.status, 409);
          const blockedTopUp = await post("mpp/topup", { extra_usdc: 2 });
          assert.equal(blockedTopUp.status, 409);
        }

        const retry = await post("mpp/dispute", { turn_index: 1 });
        assert.equal(retry.status, 200, `step=${step} (closeDuring=${closeDuring}) retry failed: ${JSON.stringify(retry.body)}`);
        assert.equal(jobs, 1, `step=${step}: must submit exactly 1 staked job`);
        assert.ok(midCommits >= 5, `step=${step}: bisection must commit every midpoint`);
        assert.equal(channel.status, "VoidedFraudRefund", `step=${step}: must finish with VoidedFraudRefund`);
        assert.equal(retry.body.settled_status, "VoidedFraudRefund");
        assert.equal(proxy.session.getStatusSnapshot().settled_refund_usdc, "2");
        assert.equal(proxy.session.getStatusSnapshot().settled_paid_usdc, "0");
      } finally {
        await proxy.shutdown();
      }
    }

    for (const step of [
      "submitInference",
      "initiateClose",
      "openDispute",
      "workerCommitMid",
      "challengerSelectHalf",
      "resolveSingleRowFraud",
      "settleChannel",
    ] as const) {
      await runDisputeRecoveryCase(step, false);
    }
    await runDisputeRecoveryCase("workerCommitMid", true);
    // The judge deployed before midpoint proofs takes two arguments and must not receive a third.
    await runDisputeRecoveryCase("workerCommitMid", false, false);

    // 9c. Losing an interim voucher HTTP ack when SSE voucher_ack + receipt arrive (Finding #4)
    {
      const proxy = await startStarcastProxy({
        providerUrl: baseUrl,
        host: "127.0.0.1",
        port: 0,
        budgetUsdc: 2,
        maxTokensDefault: 10,
        cadence: 8,
        strictVouchers: true,
        walletSecret: Keypair.random().secret(),
        providerWalletSecret: Keypair.random().secret(),
        logger: () => {},
      });
      const id = await proxy.session.ensureOpen();
      const channel: StreamChannelRecord = {
        channelId: id,
        client: proxy.session.clientKeypair.publicKey(),
        clientEd25519PkHex: proxy.session.clientEd25519PkHex,
        provider: proxy.session.providerAddress,
        token: TESTNET_DEFAULTS.tokenContractId,
        modelSlot: 3,
        deposit: 20_000_000n,
        pricePerToken: 1000n,
        challengeWindowLedgers: 20,
        expiryLedger: 500,
        openedAtMs: 1_700_000_000_000n,
        status: "Open",
        claimedTokens: 0n,
        claimedAmount: 0n,
        voucherSeq: 0n,
        opmlJobId: 0n,
        closeInitiatedLedger: 0,
        closedAtMs: 0n,
      };
      const st = proxy.session.stellar as unknown as Record<string, unknown>;
      st.executeCall = async ({ method }: { method: string }) => {
        throw new Error(`Unexpected live RPC executeCall: ${method}`);
      };
      st.simulateCall = async ({ method }: { method: string }) => {
        throw new Error(`Unexpected live RPC simulateCall: ${method}`);
      };
      st.getChannel = async () => ({ ...channel });
      st.cooperativeClose = async (args: { cumulativeAmountStroops: bigint; cumulativeTokens: bigint }) => {
        channel.claimedAmount = args.cumulativeAmountStroops;
        channel.claimedTokens = args.cumulativeTokens;
        channel.status = "SettledHonest";
        return { txHash: "sim-close-interim", ledger: 140, value: { ...channel } };
      };

      globalThis.fetch = (async (url: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        const r = await origFetch(url, init);
        if (String(url) === `${baseUrl}/api/mpp/voucher`) {
          const ack = (await r.clone().json()) as { is_final_settlement_voucher?: boolean };
          if (!ack.is_final_settlement_voucher) {
            throw new Error("sim-lost-interim-ack");
          }
        }
        return r;
      }) as typeof fetch;

      const post = async (subpath: string, body: Record<string, unknown> = {}) => {
        const r = await origFetch(`${proxy.baseUrl}/v1/${subpath}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
        return { status: r.status, body: (await r.json()) as Record<string, unknown> };
      };

      try {
        const t1 = await post("chat/completions", {
          model: "starcast",
          max_tokens: 10,
          messages: [{ role: "user", content: "Ten tokens with dropped interim HTTP ack." }],
        });
        assert.equal(t1.status, 200, `Lost interim HTTP ack should still succeed: ${JSON.stringify(t1.body)}`);
        globalThis.fetch = origFetch;
        const t2 = await post("chat/completions", {
          model: "starcast",
          max_tokens: 4,
          messages: [{ role: "user", content: "Follow-up turn." }],
        });
        assert.equal(t2.status, 200);
        const c1 = await post("mpp/close");
        assert.equal(c1.status, 200);
        assert.equal(c1.body.cumulative_tokens, 14);
        const c2 = await post("mpp/close");
        assert.equal(c2.status, 200);
        assert.equal(c2.body.already_closed, true);
      } finally {
        globalThis.fetch = origFetch;
        await proxy.shutdown();
      }
    }

    // 9d. Default close (no provider signer) reconciles/redelivers pending final voucher & stays retryable on outage (Finding #5)
    for (const beforePost of [false, true]) {
      const proxy = await startStarcastProxy({
        providerUrl: baseUrl,
        host: "127.0.0.1",
        port: 0,
        budgetUsdc: 2,
        maxTokensDefault: 4,
        walletSecret: Keypair.random().secret(),
        logger: () => {},
      });
      const id = await proxy.session.ensureOpen();
      const channel: StreamChannelRecord = {
        channelId: id,
        client: proxy.session.clientKeypair.publicKey(),
        clientEd25519PkHex: proxy.session.clientEd25519PkHex,
        provider: proxy.session.providerAddress,
        token: TESTNET_DEFAULTS.tokenContractId,
        modelSlot: 3,
        deposit: 20_000_000n,
        pricePerToken: 1000n,
        challengeWindowLedgers: 20,
        expiryLedger: 500,
        openedAtMs: 1_700_000_000_000n,
        status: "Open",
        claimedTokens: 0n,
        claimedAmount: 0n,
        voucherSeq: 0n,
        opmlJobId: 0n,
        closeInitiatedLedger: 0,
        closedAtMs: 0n,
      };
      (proxy.session.stellar as unknown as Record<string, unknown>).getChannel = async () => ({ ...channel });

      let streamId = "";
      let failVoucherOnce = true;
      let blockGateway = false;
      globalThis.fetch = (async (url: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        if (blockGateway && String(url).startsWith(baseUrl)) {
          throw new Error("gateway temporarily unavailable");
        }
        if (failVoucherOnce && String(url) === `${baseUrl}/api/mpp/voucher`) {
          failVoucherOnce = false;
          streamId = (JSON.parse(String(init?.body ?? "{}")) as { stream_id: string }).stream_id;
          if (!beforePost) {
            await origFetch(url, init);
          }
          blockGateway = true;
          throw new Error(beforePost ? "disconnect before POST" : "disconnect after POST");
        }
        return origFetch(url, init);
      }) as typeof fetch;

      const post = async (subpath: string, body: Record<string, unknown> = {}) => {
        const r = await origFetch(`${proxy.baseUrl}/v1/${subpath}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
        return { status: r.status, body: (await r.json()) as Record<string, unknown> };
      };

      try {
        const lost = await post("chat/completions", {
          model: "starcast",
          max_tokens: 4,
          messages: [{ role: "user", content: "Hello" }],
        });
        assert.equal(lost.status, 200, "a complete, paid reply must be delivered");

        // First close while gateway is unreachable: must expose unresolved amount & remain retryable
        const failedClose = await post("mpp/close");
        assert.equal(failedClose.status, 500);
        const closeErr = failedClose.body.error as { unreconciled_tokens?: number; unreconciled_usdc?: string };
        assert.equal(closeErr.unreconciled_tokens, 4);
        assert.equal(closeErr.unreconciled_usdc, "0.0004");

        // Gateway recovers: retry default close reconciles/redelivers final voucher!
        blockGateway = false;
        const okClose = await post("mpp/close");
        assert.equal(okClose.status, 200);
        assert.equal(okClose.body.settlement_state, "pending_provider_close");
        assert.equal(okClose.body.cumulative_tokens, 4);
        assert.equal(okClose.body.expected_spent_usdc, "0.0004");
        assert.equal(okClose.body.expected_refund_usdc, "1.9996");
        assert.equal(proxy.session.getStatusSnapshot().unreconciled_voucher_seq, null);

        const bundle = await fetchMppDisputeBundle(baseUrl, streamId);
        assert.equal(
          (bundle.latest_voucher as { cumulative_tokens?: number } | null)?.cumulative_tokens,
          4,
          `beforePost=${beforePost}: gateway must have accepted final voucher after default close`,
        );
      } finally {
        globalThis.fetch = origFetch;
        await proxy.shutdown();
      }
    }

    // 9e. Closing after stale top-up readback applies fresh 4 USDC deposit & clears pending sync (Finding #6)
    for (const withSigner of [false, true]) {
      const proxy = await startStarcastProxy({
        providerUrl: baseUrl,
        host: "127.0.0.1",
        port: 0,
        budgetUsdc: 2,
        maxTokensDefault: 4,
        walletSecret: Keypair.random().secret(),
        providerWalletSecret: withSigner ? Keypair.random().secret() : undefined,
        allowUnauthenticatedTopUp: true,
        logger: () => {},
      });
      const id = await proxy.session.ensureOpen();
      const channel: StreamChannelRecord = {
        channelId: id,
        client: proxy.session.clientKeypair.publicKey(),
        clientEd25519PkHex: proxy.session.clientEd25519PkHex,
        provider: proxy.session.providerAddress,
        token: TESTNET_DEFAULTS.tokenContractId,
        modelSlot: 3,
        deposit: 20_000_000n,
        pricePerToken: 1000n,
        challengeWindowLedgers: 20,
        expiryLedger: 500,
        openedAtMs: 1_700_000_000_000n,
        status: "Open",
        claimedTokens: 0n,
        claimedAmount: 0n,
        voucherSeq: 0n,
        opmlJobId: 0n,
        closeInitiatedLedger: 0,
        closedAtMs: 0n,
      };
      let readCount = 0;
      const st = proxy.session.stellar as unknown as Record<string, unknown>;
      st.executeCall = async (opts: { method: string; parser: (v: unknown) => unknown }) => {
        assert.equal(opts.method, "top_up");
        channel.deposit += 20_000_000n;
        return { value: opts.parser(undefined), txHash: "sim-topup-stale", ledger: 112 };
      };
      st.getChannel = async () => ({
        ...channel,
        deposit: ++readCount === 1 ? 20_000_000n : channel.deposit,
      });
      st.cooperativeClose = async (args: { cumulativeAmountStroops: bigint }) => {
        channel.claimedAmount = args.cumulativeAmountStroops;
        channel.status = "SettledHonest";
        return { txHash: "sim-close-stale-topup", ledger: 115, value: { ...channel } };
      };

      const post = async (subpath: string, body: Record<string, unknown> = {}) => {
        const r = await origFetch(`${proxy.baseUrl}/v1/${subpath}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
        return { status: r.status, body: (await r.json()) as Record<string, unknown> };
      };

      try {
        assert.equal(
          (await post("chat/completions", { model: "starcast", max_tokens: 4, messages: [{ role: "user", content: "Hi" }] })).status,
          200,
        );
        const staleTopUp = await post("mpp/topup", { extra_usdc: 2 });
        assert.equal(staleTopUp.status, 502);

        const c = await post("mpp/close");
        assert.equal(c.status, 200);
        assert.equal(c.body.expected_refund_usdc, "3.9996", `withSigner=${withSigner}: expected refund must reflect fresh 4 USDC deposit`);
        if (withSigner) {
          assert.equal(c.body.refund_usdc, "3.9996");
        }
        const snap = proxy.session.getStatusSnapshot();
        assert.equal(snap.deposit_stroops, 40_000_000);
        assert.equal(snap.pending_topup_sync_tx, null);
      } finally {
        await proxy.shutdown();
      }
    }

    console.log(
      "  PASS: All 6 third-review recovery scenarios (SDK poll disconnects, all 7 dispute drops, close-during-dispute, lost interim ack, default close voucher sync, stale top-up close) verified!",
    );
  } finally {
    globalThis.fetch = origFetch;
    StellarMppClient.prototype.getOpmlModel = origGetOpmlModel;
    StellarMppClient.prototype.openChannel = origOpenChannel;
    serverProc.kill("SIGTERM");
  }
}

// ---------------------------------------------------------------------------
// Test 10: Fourth-Review Transport, Rejection & Edge-Case Recovery Suite
//   1. Lost HTTP sendTransaction response (socket destroyed pre-reply) on open_channel,
//      top_up, and submit_inference -> 1 distinct tx hash, zero duplicate charges/jobs!
//   2. Definitive send rejection (`status: ERROR`) & `FAILED` tx clear pending work,
//      allow retries, and never advertise false `confirmed_deposit_usdc`!
//   3. Close while `open_channel` is `NOT_FOUND` stays retryable (never caches `not_opened`),
//      then recovers the funded channel on retry!
//   4. Close after `submitInference` (before `initiateClose` reaches `ClosingPending`) refuses
//      `cooperativeClose`, reports `settlement_state: "closing_pending"` in status too, and
//      keeps the dispute resumable to `VoidedFraudRefund`!
//   5. Eager startup poll failure followed by a second `startStarcastProxy` recovers the
//      original opening tx without opening a second 2 USDC channel!
//   6. External `ClosingPending` / `SettledHonest` after lost final voucher ack reconciles
//      usage against channel claim even with gateway offline and never posts to settled channel!
// ---------------------------------------------------------------------------

async function testTransportRejectionAndFinalEdgeCases(): Promise<void> {
  console.log(
    "[Test 10] Pre-reply send socket drops, definitive rejections/FAILED, late-open close, early-dispute close guard, eager restart recovery, and external claim voucher reconciliation...",
  );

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
        MPP_MOCK_MODE: "1", MPP_PRICE_PER_TOKEN_STROOPS: String(ARITHMETIC_PRICE),
        MPP_MOCK_TOKEN_DELAY_MS: "1",
        MPP_CHANNEL_CONTRACT_ID: TESTNET_DEFAULTS.mppChannelId,
        OPML_JUDGE_V2_ID: TESTNET_DEFAULTS.opmlJudgeV2Id,
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );

  const origFetch = globalThis.fetch;
  const origGetOpmlModel = StellarMppClient.prototype.getOpmlModel;
  const origOpenChannel = StellarMppClient.prototype.openChannel;

  try {
    await waitForServer(baseUrl);
    const info = await fetchMppInfo(baseUrl);

    StellarMppClient.prototype.getOpmlModel = async () => ({
      modelSlot: 3,
      modelId: info.model_id,
      numLayers: 48,
      dModel: 2048,
      quantScheme: 1,
      modelWeightsRootHex: info.weights_root,
      minStake: 100_000_000n,
    });

    // 10a. Real HTTP sendTransaction socket drop (`send`), definitive rejection (`rejected`),
    //      `FAILED` top-up (`failed`), late-open close (`late-open`), and submit_inference poll+close!
    async function runTransportProbe(
      method: "open_channel" | "top_up" | "submit_inference",
      fault: "send" | "rejected" | "failed" | "late-open" | "poll",
      action: "retry" | "close" = "retry",
    ): Promise<void> {
      const proxy = await startStarcastProxy({
        providerUrl: baseUrl,
        host: "127.0.0.1",
        port: 0,
        budgetUsdc: 2,
        maxTokensDefault: 4,
        walletSecret: Keypair.random().secret(),
        providerWalletSecret: method === "submit_inference" ? Keypair.random().secret() : undefined,
        allowUnauthenticatedTopUp: true,
        logger: () => {},
      });
      const s = proxy.session;
      const st = s.stellar as unknown as Record<string, unknown>;
      const ledger = new Map<string, { fn: string; returnValue?: unknown; failed?: boolean }>();
      const channels = new Map<bigint, StreamChannelRecord>();
      const seqMap = new Map<string, number>();
      const attempts: Array<{ hash: string; sequence: string }> = [];
      let jobCount = 0;
      let injected = false;
      let returnedNotFoundOnce = false;
      let nextChannelId = BigInt(Math.floor(Math.random() * 1_000_000_000) + 1);
      let currentTx: {
        signatures: unknown[];
        operations: Array<{ func: { invokeContract: { functionName: string; args: unknown[] } } }>;
        hash: () => Buffer;
        sequence: string;
        source: string;
        toXDR: () => string;
      } | null = null;

      const modelSend = async (
        tx: NonNullable<typeof currentTx>,
      ): Promise<{ status: string; hash: string } | null> => {
        assert.equal(tx.signatures.length, 1);
        const inv = tx.operations[0].func.invokeContract;
        const fn = String(inv.functionName);
        const args = inv.args.map((a) => scValToNative(a as Parameters<typeof scValToNative>[0]));
        const hash = Buffer.from(tx.hash()).toString("hex");
        assert.equal(tx.sequence, String((seqMap.get(tx.source) ?? 342) + 1));
        if (fn === method) attempts.push({ hash, sequence: tx.sequence });
        if (fn === method && !injected && fault === "rejected") {
          injected = true;
          return { status: "ERROR", hash };
        }
        seqMap.set(tx.source, Number(tx.sequence));
        let returnValue: unknown;
        const failed = fn === method && !injected && fault === "failed";
        if (failed) {
          injected = true;
        } else if (fn === "open_channel") {
          const id = nextChannelId++;
          channels.set(id, {
            channelId: id,
            client: s.clientKeypair.publicKey(),
            clientEd25519PkHex: s.clientEd25519PkHex,
            provider: s.providerAddress,
            token: TESTNET_DEFAULTS.tokenContractId,
            modelSlot: 3,
            deposit: args[5] as bigint,
            pricePerToken: 1000n,
            challengeWindowLedgers: 20,
            expiryLedger: 800,
            openedAtMs: 1_700_000_000_000n,
            status: "Open",
            claimedTokens: 0n,
            claimedAmount: 0n,
            voucherSeq: 0n,
            opmlJobId: 0n,
            closeInitiatedLedger: 0,
            closedAtMs: 0n,
          });
          returnValue = nativeToScVal(id, { type: "u64" });
        } else if (fn === "top_up") {
          channels.get(args[0] as bigint)!.deposit += args[1] as bigint;
        } else if (fn === "submit_inference") {
          jobCount += 1;
          returnValue = nativeToScVal(BigInt(jobCount), { type: "u64" });
        } else {
          throw new Error(`Unhandled contract method ${fn}`);
        }
        ledger.set(hash, { fn, returnValue, failed });
        if (fn === method && !injected && fault === "send") {
          injected = true;
          return null;
        }
        return { status: "PENDING", hash };
      };

      const wire = http.createServer(async (req, res) => {
        let raw = "";
        for await (const chunk of req) raw += String(chunk);
        const body = JSON.parse(raw) as { id: number; method: string; params: { transaction: string } };
        assert.equal(body.method, "sendTransaction");
        assert.equal(body.params.transaction, currentTx!.toXDR());
        const result = await modelSend(currentTx!);
        if (!result) {
          req.socket.destroy();
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            id: body.id,
            jsonrpc: "2.0",
            result: { latestLedger: 101, latestLedgerCloseTime: 1700000000, ...result },
          }),
        );
      });
      await new Promise<void>((resolve) => wire.listen(0, "127.0.0.1", () => resolve()));
      const wireAddr = wire.address();
      assert.ok(wireAddr && typeof wireAddr !== "string");
      const netRpc = new rpc.Server(`http://127.0.0.1:${wireAddr.port}`, { allowHttp: true });

      st.getChannel = async (chId: bigint) => ({ ...channels.get(chId)! });
      st.server = {
        getAccount: async (pk: string) => new Account(pk, String(seqMap.get(pk) ?? 342)),
        simulateTransaction: async () => ({
          _parsed: true,
          events: [],
          id: "1",
          latestLedger: 100,
          minResourceFee: "100",
          result: { auth: [], retval: nativeToScVal(0, { type: "u32" }) },
          transactionData: new SorobanDataBuilder(),
        }),
        sendTransaction: async (tx: NonNullable<typeof currentTx>) => {
          currentTx = tx;
          return netRpc.sendTransaction(tx as unknown as Parameters<typeof netRpc.sendTransaction>[0]);
        },
        getTransaction: async (hash: string) => {
          const row = ledger.get(hash);
          if (!row) return { status: rpc.Api.GetTransactionStatus.NOT_FOUND, latestLedger: 102 };
          if (row.fn === method && !injected && (fault === "poll" || fault === "late-open")) {
            injected = true;
            throw new Error("simulated confirmation lookup disconnect");
          }
          if (fault === "late-open" && !returnedNotFoundOnce && row.fn === method) {
            returnedNotFoundOnce = true;
            return { status: rpc.Api.GetTransactionStatus.NOT_FOUND, latestLedger: 102 };
          }
          if (row.failed) {
            return { status: rpc.Api.GetTransactionStatus.FAILED, resultXdr: { result: { type: "txFailed" } } };
          }
          return { status: rpc.Api.GetTransactionStatus.SUCCESS, ledger: 103, returnValue: row.returnValue };
        },
      };

      let phase: "Pending" | "Disputed" | "Slashed" = "Pending";
      let coopCalls = 0;
      const b = { lo: 0, hi: 47, round: 0, awaitingChallenger: false, resolved: false };
      st.getOpmlJob = async (jobId: bigint) => ({ id: jobId, status: phase });
      st.getOpmlDispute = async () => ({ ...b });
      st.initiateClose = async (arg: { opmlJobId: bigint }) => {
        const ch = channels.get(s.channelId!)!;
        if (ch.status !== "Open") throw new Error("InvalidChannelStatus");
        ch.status = "ClosingPending";
        ch.opmlJobId = arg.opmlJobId;
        return { txHash: "sim-init", ledger: 110, value: { ...ch } };
      };
      st.openDispute = async () => {
        phase = "Disputed";
        return { txHash: "sim-od", ledger: 111, value: { ...b } };
      };
      st.workerCommitMid = async () => {
        b.awaitingChallenger = true;
        return { txHash: "sim-mid", ledger: 112, value: { ...b } };
      };
      st.challengerSelectHalf = async (arg: { agreesWithMid: boolean }) => {
        const mid = (b.lo + b.hi) >> 1;
        if (arg.agreesWithMid) b.lo = mid + 1;
        else b.hi = mid;
        b.awaitingChallenger = false;
        b.round += 1;
        return { txHash: "sim-sel", ledger: 113, value: { ...b } };
      };
      st.resolveSingleRowFraud = async () => {
        assert.equal(b.lo, 29);
        phase = "Slashed";
        b.resolved = true;
        return { txHash: "sim-slash", ledger: 114, value: { fraudProven: true, layerIdx: 29, rowIdx: 412, slashedStake: 100_000_000n } };
      };
      st.settleChannel = async () => {
        assert.equal(phase, "Slashed");
        const ch = channels.get(s.channelId!)!;
        ch.status = "VoidedFraudRefund";
        return { txHash: "sim-void", ledger: 115, value: { ...ch } };
      };
      st.cooperativeClose = async (arg: { cumulativeAmountStroops: bigint }) => {
        coopCalls += 1;
        const ch = channels.get(s.channelId!)!;
        ch.status = "SettledHonest";
        ch.claimedAmount = arg.cumulativeAmountStroops;
        return { txHash: "sim-coop", ledger: 116, value: { ...ch } };
      };

      const post = async (subpath: string, body: Record<string, unknown> = {}) => {
        const r = await origFetch(`${proxy.baseUrl}/v1/${subpath}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
        return { status: r.status, body: (await r.json()) as Record<string, unknown> };
      };
      const chat = () =>
        post("chat/completions", { model: "starcast", max_tokens: 4, messages: [{ role: "user", content: "Hello" }] });
      const topup = () => post("mpp/topup", { extra_usdc: 2 });
      const dispute = () => post("mpp/dispute", { turn_index: 1 });
      const close = () => post("mpp/close");
      const op = method === "open_channel" ? chat : method === "top_up" ? topup : dispute;

      try {
        if (method === "top_up") assert.equal((await chat()).status, 200);
        if (method === "submit_inference") {
          const turn = await s.runTurn({
            messages: [{ role: "user", content: "Tampered" }],
            maxTokens: 4,
            simulateFraud: true,
          });
          assert.equal(turn.turn.tampered, true);
        }

        const first = await op();
        assert.equal(injected, true);
        assert.ok(first.status >= 400);

        if (fault === "rejected" || fault === "failed") {
          // Definitive failure: pending state MUST be cleared and NO false confirmed_deposit_usdc!
          const snapAfter = s.getStatusSnapshot();
          assert.equal(snapAfter.pending_open_tx, null);
          assert.equal(snapAfter.pending_topup_sync_tx, null);
          const errObj = first.body.error as { confirmed_deposit_usdc?: string } | undefined;
          assert.equal(errObj?.confirmed_deposit_usdc, undefined, "Rejected/failed tx must never advertise confirmed_deposit_usdc");

          const retry = await op();
          assert.equal(retry.status, 200, `${method}/${fault}: retry after definitive failure must succeed`);
          if (method === "top_up") {
            assert.equal(channels.get(s.channelId!)!.deposit, 40_000_000n);
            assert.equal((await chat()).status, 200);
          }
          if (method === "open_channel") {
            assert.equal(channels.size, 1);
          }
          if (method === "submit_inference") {
            assert.equal(retry.body.settled_status, "VoidedFraudRefund");
            assert.equal(jobCount, 1);
          }
          return;
        }

        if (fault === "send") {
          // Dropped sendTransaction response: retry MUST recover the single original tx!
          if (method === "top_up") {
            const errObj = first.body.error as { tx_confirmed?: boolean; confirmed_deposit_usdc?: string; expected_deposit_usdc?: string };
            assert.equal(first.status, 502);
            assert.equal(errObj.tx_confirmed, false);
            assert.equal(errObj.confirmed_deposit_usdc, undefined);
            assert.equal(errObj.expected_deposit_usdc, "4");
          }
          const retry = await op();
          assert.equal(retry.status, 200, `${method}/send retry must recover original tx: ${JSON.stringify(retry.body)}`);
          assert.equal(attempts.length, 1, `${method}/send must have exactly 1 signed submission`);
          if (method === "open_channel") assert.equal(channels.size, 1);
          if (method === "top_up") assert.equal(channels.get(s.channelId!)!.deposit, 40_000_000n);
          if (method === "submit_inference") {
            assert.equal(jobCount, 1);
            assert.equal(retry.body.settled_status, "VoidedFraudRefund");
          }
          return;
        }

        if (fault === "late-open" && action === "close") {
          const c1 = await close();
          assert.equal(c1.status, 500, "Close while open_channel is NOT_FOUND must fail cleanly instead of caching not_opened");
          const c1Err = c1.body.error as { pending_open_tx?: string };
          assert.equal(c1Err.pending_open_tx, attempts[0].hash);

          const c2 = await close();
          assert.equal(c2.status, 200);
          assert.equal(c2.body.settlement_state, "pending_provider_close");
          assert.equal(typeof c2.body.channel_id, "number");
          assert.equal(attempts.length, 1);
          return;
        }

        if (method === "submit_inference" && fault === "poll" && action === "close") {
          const mid = await close();
          assert.equal(mid.status, 200);
          assert.equal(mid.body.settlement_state, "closing_pending");
          assert.equal(mid.body.spent_usdc, null);
          assert.equal(coopCalls, 0, "Close after submit_inference must NOT run cooperativeClose");

          const statusResp = await origFetch(`${proxy.baseUrl}/v1/mpp/status`);
          const statusJson = (await statusResp.json()) as { settlement_state: string; lifecycle: string };
          assert.equal(statusJson.settlement_state, "closing_pending");
          assert.equal(statusJson.lifecycle, "disputing");

          const retry = await dispute();
          assert.equal(retry.status, 200);
          assert.equal(jobCount, 1);
          assert.equal(retry.body.settled_status, "VoidedFraudRefund");
          assert.equal(coopCalls, 0);
        }
      } finally {
        await proxy.shutdown();
        wire.closeAllConnections();
        await new Promise<void>((resolve) => wire.close(() => resolve()));
      }
    }

    let nextCh11b = BigInt(Math.floor(Math.random() * 1_000_000_000) + 1);
    for (const method of ["open_channel", "top_up", "submit_inference"] as const) {
      await runTransportProbe(method, "send");
      await runTransportProbe(method, "rejected");
    }
    await runTransportProbe("top_up", "failed");
    await runTransportProbe("open_channel", "late-open", "close");
    await runTransportProbe("submit_inference", "poll", "close");

    // 10b. Early dispute failure (initiateClose fails BEFORE changing channel) + intervening close (Finding #4)
    //      A job the contract calls too old (#31) or finalized (#25) is replaced; any other failure keeps it.
    for (const staleCode of [null, 25, 31]) {
      const lines: string[] = [];
      StellarMppClient.prototype.openChannel = async () => ({
        channelId: BigInt(Math.floor(Math.random() * 1_000_000_000) + 1),
        txHash: "sim-open-10b",
        ledger: 100,
      });
      const proxy = await startStarcastProxy({
        providerUrl: baseUrl,
        host: "127.0.0.1",
        port: 0,
        budgetUsdc: 2,
        maxTokensDefault: 4,
        walletSecret: Keypair.random().secret(),
        providerWalletSecret: Keypair.random().secret(),
        logger: (l) => lines.push(l),
      });
      const id = await proxy.session.ensureOpen();
      const channel: StreamChannelRecord = {
        channelId: id,
        client: proxy.session.clientKeypair.publicKey(),
        clientEd25519PkHex: proxy.session.clientEd25519PkHex,
        provider: proxy.session.providerAddress,
        token: TESTNET_DEFAULTS.tokenContractId,
        modelSlot: 3,
        deposit: 20_000_000n,
        pricePerToken: 1000n,
        challengeWindowLedgers: 20,
        expiryLedger: 500,
        openedAtMs: 1_700_000_000_000n,
        status: "Open",
        claimedTokens: 0n,
        claimedAmount: 0n,
        voucherSeq: 0n,
        opmlJobId: 0n,
        closeInitiatedLedger: 0,
        closedAtMs: 0n,
      };
      let jobs = 0;
      let initAttempts = 0;
      let coopCalls = 0;
      let phase: "Pending" | "Disputed" | "Slashed" = "Pending";
      const b = { lo: 0, hi: 47, round: 0, awaitingChallenger: false, resolved: false };
      const st = proxy.session.stellar as unknown as Record<string, unknown>;
      st.getChannel = async () => ({ ...channel });
      st.getOpmlJob = async (jobId: bigint) => ({ id: jobId, status: phase });
      st.getOpmlDispute = async () => ({ ...b });
      st.submitInference = async () => ({ jobId: BigInt(++jobs), txHash: "sim-sub", ledger: 101 });
      st.initiateClose = async (arg: { opmlJobId: bigint }) => {
        initAttempts += 1;
        if (initAttempts === 1) {
          if (staleCode === null) throw new Error("simulated failure before initiateClose");
          throw new SorobanCallError({
            message: `stale job (Error #${staleCode})`,
            contractLabel: "mpp-stream-channel",
            code: staleCode,
            outcome: "rejected",
          });
        }
        channel.status = "ClosingPending";
        channel.opmlJobId = arg.opmlJobId;
        return { txHash: "sim-ic", ledger: 102, value: { ...channel } };
      };
      st.openDispute = async () => {
        phase = "Disputed";
        return { txHash: "sim-od", ledger: 103, value: { ...b } };
      };
      st.workerCommitMid = async () => {
        b.awaitingChallenger = true;
        return { txHash: "sim-mid", ledger: 104, value: { ...b } };
      };
      st.challengerSelectHalf = async (arg: { agreesWithMid: boolean }) => {
        const mid = (b.lo + b.hi) >> 1;
        if (arg.agreesWithMid) b.lo = mid + 1;
        else b.hi = mid;
        b.awaitingChallenger = false;
        b.round += 1;
        return { txHash: "sim-sel", ledger: 105, value: { ...b } };
      };
      st.resolveSingleRowFraud = async () => {
        phase = "Slashed";
        b.resolved = true;
        return { txHash: "sim-slash", ledger: 106, value: { fraudProven: true, layerIdx: 29, rowIdx: 412, slashedStake: 100_000_000n } };
      };
      st.settleChannel = async () => {
        channel.status = "VoidedFraudRefund";
        return { txHash: "sim-void", ledger: 107, value: { ...channel } };
      };
      st.cooperativeClose = async () => {
        coopCalls += 1;
        throw new Error("Should not call cooperativeClose after job submission");
      };

      const post = async (subpath: string, body: Record<string, unknown> = {}) => {
        const r = await origFetch(`${proxy.baseUrl}/v1/${subpath}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
        return { status: r.status, body: (await r.json()) as Record<string, unknown> };
      };

      try {
        await proxy.session.runTurn({
          messages: [{ role: "user", content: "Tampered" }],
          maxTokens: 4,
          simulateFraud: true,
        });
        assert.equal((await post("mpp/dispute", { turn_index: 1 })).status, 400);
        const midClose = await post("mpp/close");
        assert.equal(midClose.status, 200);
        assert.equal(midClose.body.settlement_state, "closing_pending");
        assert.equal(midClose.body.spent_usdc, null);
        assert.equal(coopCalls, 0);

        const stSnap = proxy.session.getStatusSnapshot();
        assert.equal(stSnap.settlement_state, "closing_pending");
        assert.equal(stSnap.lifecycle, "disputing");

        const retry = await post("mpp/dispute", { turn_index: 1 });
        assert.equal(retry.status, 200);
        assert.equal(jobs, staleCode === null ? 1 : 2);
        assert.equal(lines.some((l) => l.includes("cannot close with OpML job #1;")), staleCode !== null);
        assert.equal(channel.opmlJobId, BigInt(jobs));
        assert.equal(retry.body.settled_status, "VoidedFraudRefund");
      } finally {
        await proxy.shutdown();
      }
    }

    // 10c. Eager startup drops first confirmation poll -> second startStarcastProxy recovers original channel (Finding #5)
    {
      StellarMppClient.prototype.openChannel = origOpenChannel;
      const clientKp = Keypair.random();
      const ledger = new Map<string, bigint>();
      const lookups: string[] = [];
      let dropOnce = true;

      StellarMppClient.prototype.getOpmlModel = async function () {
        const self = this as unknown as {
          server: Record<string, unknown>;
          getChannel: (id: bigint) => Promise<StreamChannelRecord>;
        };
        self.server = {
          getAccount: async (pk: string) => new Account(pk, String(781 + ledger.size)),
          simulateTransaction: async () => ({
            _parsed: true,
            events: [],
            id: "1",
            latestLedger: 100,
            minResourceFee: "100",
            result: { auth: [], retval: nativeToScVal(0, { type: "u32" }) },
            transactionData: new SorobanDataBuilder(),
          }),
          sendTransaction: async (tx: { hash: () => Buffer }) => {
            const hash = Buffer.from(tx.hash()).toString("hex");
            ledger.set(hash, BigInt(ledger.size + 1));
            return { status: "PENDING", hash };
          },
          getTransaction: async (hash: string) => {
            lookups.push(hash);
            if (dropOnce) {
              dropOnce = false;
              throw new Error("dropped only first confirmation poll");
            }
            return {
              status: rpc.Api.GetTransactionStatus.SUCCESS,
              ledger: 102,
              returnValue: nativeToScVal(ledger.get(hash)!, { type: "u64" }),
            };
          },
        };
        self.getChannel = async (id: bigint) => ({
          channelId: id,
          client: clientKp.publicKey(),
          clientEd25519PkHex: bytesToHex(clientKp.rawPublicKey()),
          provider: TESTNET_DEFAULTS.defaultProviderAddress,
          token: TESTNET_DEFAULTS.tokenContractId,
          modelSlot: 3,
          deposit: 20_000_000n,
          pricePerToken: 1000n,
          challengeWindowLedgers: 20,
          expiryLedger: 800,
          openedAtMs: 1_700_000_000_000n,
          status: "Open",
          claimedTokens: 0n,
          claimedAmount: 0n,
          voucherSeq: 0n,
          opmlJobId: 0n,
          closeInitiatedLedger: 0,
          closedAtMs: 0n,
        });
        return {
          modelSlot: 3,
          modelId: info.model_id,
          numLayers: 48,
          dModel: 2048,
          quantScheme: 1,
          modelWeightsRootHex: info.weights_root,
          minStake: 100_000_000n,
        };
      };

      const cfg = {
        providerUrl: baseUrl,
        host: "127.0.0.1",
        port: 0,
        budgetUsdc: 2,
        eagerOpen: true,
        walletSecret: clientKp.secret(),
        logger: () => {},
      };
      await assert.rejects(() => startStarcastProxy(cfg), /dropped only first confirmation poll/);
      const proxy2 = await startStarcastProxy(cfg);
      try {
        assert.equal(ledger.size, 1, "Eager restart must recover original open tx instead of opening a second channel");
        assert.equal(proxy2.session.getStatusSnapshot().channel_id, 1);
        assert.equal(lookups.length, 2);
      } finally {
        await proxy2.shutdown();
      }
    }

    // 10d. External ClosingPending / SettledHonest after lost final voucher ack reconciles usage even with gateway offline (Finding #6)
    StellarMppClient.prototype.getOpmlModel = async () => ({
      modelSlot: 3,
      modelId: info.model_id,
      numLayers: 48,
      dModel: 2048,
      quantScheme: 1,
      modelWeightsRootHex: info.weights_root,
      minStake: 100_000_000n,
    });
    StellarMppClient.prototype.openChannel = async () => ({
      channelId: BigInt(Math.floor(Math.random() * 1_000_000_000) + 1),
      txHash: "sim-open-10d",
      ledger: 100,
    });

    for (const stage of ["ClosingPending", "SettledHonest"] as const) {
      const proxy = await startStarcastProxy({
        providerUrl: baseUrl,
        host: "127.0.0.1",
        port: 0,
        budgetUsdc: 2,
        maxTokensDefault: 4,
        walletSecret: Keypair.random().secret(),
        logger: () => {},
      });
      const id = await proxy.session.ensureOpen();
      const channel: StreamChannelRecord = {
        channelId: id,
        client: proxy.session.clientKeypair.publicKey(),
        clientEd25519PkHex: proxy.session.clientEd25519PkHex,
        provider: proxy.session.providerAddress,
        token: TESTNET_DEFAULTS.tokenContractId,
        modelSlot: 3,
        deposit: 20_000_000n,
        pricePerToken: 1000n,
        challengeWindowLedgers: 20,
        expiryLedger: 500,
        openedAtMs: 1_700_000_000_000n,
        status: "Open",
        claimedTokens: 0n,
        claimedAmount: 0n,
        voucherSeq: 0n,
        opmlJobId: 0n,
        closeInitiatedLedger: 0,
        closedAtMs: 0n,
      };
      (proxy.session.stellar as unknown as Record<string, unknown>).getChannel = async () => ({ ...channel });

      const ackState: {
        value: { cumulative_tokens: number; cumulative_amount_stroops: number; voucher_seq: number } | null;
      } = { value: null };
      let voucherPostsAfterAdvance = 0;
      let gatewayOffline = false;
      globalThis.fetch = (async (url: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        if (gatewayOffline && String(url).startsWith(baseUrl)) {
          if (String(url) === `${baseUrl}/api/mpp/voucher`) voucherPostsAfterAdvance += 1;
          throw new Error("gateway offline during external close");
        }
        const r = await origFetch(url, init);
        if (String(url) === `${baseUrl}/api/mpp/voucher`) {
          gatewayOffline = true;
          ackState.value = (await r.json()) as {
            cumulative_tokens: number;
            cumulative_amount_stroops: number;
            voucher_seq: number;
          };
          throw new Error("proxy misses accepted voucher response");
        }
        return r;
      }) as typeof fetch;

      const post = async (subpath: string, body: Record<string, unknown> = {}) => {
        const r = await origFetch(`${proxy.baseUrl}/v1/${subpath}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
        return { status: r.status, body: (await r.json()) as Record<string, unknown> };
      };

      try {
        const lost = await post("chat/completions", {
          model: "starcast",
          max_tokens: 4,
          messages: [{ role: "user", content: "Hello" }],
        });
        assert.equal(lost.status, 200, "a complete, paid reply must be delivered");
        const ack = ackState.value;
        assert.ok(ack);
        voucherPostsAfterAdvance = 0;

        // Provider advances channel on-chain AND gateway goes offline before local close!
        channel.status = stage;
        channel.opmlJobId = 13n;
        channel.claimedTokens = BigInt(ack.cumulative_tokens);
        channel.claimedAmount = BigInt(ack.cumulative_amount_stroops);
        channel.voucherSeq = BigInt(ack.voucher_seq);
        gatewayOffline = true;

        const c = await post("mpp/close");
        assert.equal(c.status, 200);
        assert.equal(c.body.cumulative_tokens, 4, `${stage}: must reconcile 4 tokens against on-chain claim`);
        assert.equal(c.body.usage_usdc, "0.0004");
        assert.equal(c.body.expected_spent_usdc, "0.0004");
        if (stage === "SettledHonest") {
          assert.equal(c.body.settlement_state, "settled_honest");
          assert.equal(c.body.settled_paid_usdc, "0.0004");
          assert.equal(c.body.settled_refund_usdc, "1.9996");
        } else {
          assert.equal(c.body.settlement_state, "closing_pending");
        }
        const snap = proxy.session.getStatusSnapshot();
        assert.equal(snap.unreconciled_voucher_seq, null);
        assert.equal(snap.desynced_reason, null);
        assert.equal(voucherPostsAfterAdvance, 0, `${stage}: must never POST a new voucher to an advanced channel`);
      } finally {
        globalThis.fetch = origFetch;
        await proxy.shutdown();
      }
    }

    console.log(
      "  PASS: All 6 fourth-review transport, rejection, and edge-case recovery scenarios verified!",
    );
  } finally {
    globalThis.fetch = origFetch;
    StellarMppClient.prototype.getOpmlModel = origGetOpmlModel;
    StellarMppClient.prototype.openChannel = origOpenChannel;
    serverProc.kill("SIGTERM");
  }
}

async function testFifthReviewOwnershipExpiryAndAccountingSuite(): Promise<void> {
  console.log(
    "[Test 11] Overlapping session ownership, undelivered expiry non-inclusion, cross-process CLI restart, resume deposit validation, dispute sim retry, and external top-up close...",
  );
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
        MPP_MOCK_MODE: "1", MPP_PRICE_PER_TOKEN_STROOPS: String(ARITHMETIC_PRICE),
        MPP_MOCK_TOKEN_DELAY_MS: "1",
        MPP_CHANNEL_CONTRACT_ID: TESTNET_DEFAULTS.mppChannelId,
        OPML_JUDGE_V2_ID: TESTNET_DEFAULTS.opmlJudgeV2Id,
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  const origFetch = globalThis.fetch;
  const origGetOpmlModel = StellarMppClient.prototype.getOpmlModel;
  const origOpenChannel = StellarMppClient.prototype.openChannel;
  const origStateDir = process.env.STARCAST_STATE_DIR;
  const tmpStateDir = fs.mkdtempSync(path.join(os.tmpdir(), "starcast-test11-state-"));
  process.env.STARCAST_STATE_DIR = tmpStateDir;

  try {
    await waitForServer(baseUrl);
    const info = await fetchMppInfo(baseUrl);
    const mockModelRecord = {
      modelSlot: 3,
      modelId: info.model_id,
      numLayers: 48,
      dModel: 2048,
      quantScheme: 1,
      modelWeightsRootHex: info.weights_root,
      minStake: 100_000_000n,
    };

    // -----------------------------------------------------------------------
    // 11a. P1 #1: Overlapping live sessions never share or settle the same channel
    // -----------------------------------------------------------------------
    {
      const client = Keypair.random();
      const provider = Keypair.random();
      const cfg = {
        port: 0,
        providerUrl: baseUrl,
        walletSecret: client.secret(),
        providerWalletSecret: provider.secret(),
        budgetUsdc: 2,
        logger: () => {},
      };
      const ledger = new Map<string, bigint>();
      const channels = new Map<bigint, StreamChannelRecord>();
      const closed: Array<{ channel: number; tokens: number; amount: number }> = [];
      let nextId = 8000n;
      let firstPoll = true;
      let markPollStarted!: () => void;
      let releasePoll!: () => void;
      const pollStarted = new Promise<void>((r) => {
        markPollStarted = r;
      });
      const resumePoll = new Promise<void>((r) => {
        releasePoll = r;
      });

      StellarMppClient.prototype.getOpmlModel = async function () {
        const self = this as unknown as Record<string, unknown>;
        self.server = {
          getAccount: async (pk: string) => new Account(pk, String(781 + ledger.size)),
          simulateTransaction: async () => ({
            _parsed: true,
            events: [],
            id: "1",
            latestLedger: 100,
            minResourceFee: "100",
            result: { auth: [], retval: nativeToScVal(0, { type: "u32" }) },
            transactionData: new SorobanDataBuilder(),
          }),
          sendTransaction: async (tx: {
            signatures: unknown[];
            operations: Array<{ func: { invokeContract: { functionName: string; args: unknown[] } } }>;
            hash: () => Buffer;
          }) => {
            assert.equal(tx.signatures.length, 1);
            const inv = tx.operations[0].func.invokeContract;
            assert.equal(String(inv.functionName), "open_channel");
            const hash = Buffer.from(tx.hash()).toString("hex");
            const chId = nextId++;
            ledger.set(hash, chId);
            channels.set(chId, {
              channelId: chId,
              client: client.publicKey(),
              clientEd25519PkHex: "",
              provider: provider.publicKey(),
              token: TESTNET_DEFAULTS.tokenContractId,
              modelSlot: 3,
              deposit: 20_000_000n,
              pricePerToken: 1000n,
              challengeWindowLedgers: 60,
              expiryLedger: 800,
              openedAtMs: 1_700_000_000_000n,
              status: "Open",
              claimedTokens: 0n,
              claimedAmount: 0n,
              voucherSeq: 0n,
              opmlJobId: 0n,
              closeInitiatedLedger: 0,
              closedAtMs: 0n,
            });
            return { status: "PENDING", hash };
          },
          getTransaction: async (hash: string) => {
            assert.ok(ledger.has(hash));
            if (firstPoll) {
              firstPoll = false;
              markPollStarted();
              await resumePoll;
            }
            return {
              status: rpc.Api.GetTransactionStatus.SUCCESS,
              ledger: 102,
              returnValue: nativeToScVal(ledger.get(hash)!, { type: "u64" }),
            };
          },
        };
        self.getChannel = async (id: bigint) => ({ ...channels.get(id)! });
        self.cooperativeClose = async (arg: {
          channelId: bigint;
          voucherSeq: bigint;
          cumulativeTokens: bigint;
          cumulativeAmountStroops: bigint;
        }) => {
          const ch = channels.get(arg.channelId)!;
          assert.equal(ch.status, "Open");
          ch.status = "SettledHonest";
          ch.claimedTokens = arg.cumulativeTokens;
          ch.claimedAmount = arg.cumulativeAmountStroops;
          ch.voucherSeq = arg.voucherSeq;
          closed.push({
            channel: Number(ch.channelId),
            tokens: Number(ch.claimedTokens),
            amount: Number(ch.claimedAmount),
          });
          return { txHash: "sim-coop-overlap", value: { ...ch } };
        };
        return mockModelRecord;
      };

      const post = async (proxyUrl: string, subpath: string, body: Record<string, unknown> = {}) => {
        const r = await origFetch(`${proxyUrl}/v1/${subpath}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
        return { http: r.status, body: (await r.json()) as Record<string, unknown> };
      };

      let a: Awaited<ReturnType<typeof startStarcastProxy>> | undefined;
      let b: Awaited<ReturnType<typeof startStarcastProxy>> | undefined;
      try {
        a = await startStarcastProxy(cfg);
        const runningChatA = post(a.baseUrl, "chat/completions", {
          model: "starcast",
          max_tokens: 4,
          messages: [{ role: "user", content: "Hello" }],
        });
        await pollStarted;

        // Explicit resume conflict while A is actively owning its pending open tx
        const inFlightHash = [...ledger.keys()][0];
        await assert.rejects(
          () => startStarcastProxy({ ...cfg, eagerOpen: true, resumeOpenTxHash: inFlightHash }),
          /already owned by another active Starcast session/i,
        );

        // Concurrent normal start opens an independent channel instead of sharing A's channel
        b = await startStarcastProxy({ ...cfg, eagerOpen: true });
        releasePoll();

        const r1 = await runningChatA;
        assert.equal(r1.http, 200);
        const r2 = await post(b.baseUrl, "chat/completions", {
          model: "starcast",
          max_tokens: 4,
          messages: [{ role: "user", content: "Hello" }],
        });
        assert.equal(r2.http, 200);

        const snapA = a.session.getStatusSnapshot();
        const snapB = b.session.getStatusSnapshot();
        assert.equal(ledger.size, 2, "overlapping live sessions must open 2 distinct channels");
        assert.notEqual(snapA.channel_id, snapB.channel_id);

        const closeB = await post(b.baseUrl, "mpp/close");
        const closeA = await post(a.baseUrl, "mpp/close");
        assert.equal(closeB.body.settlement_state, "settled_honest");
        assert.equal(closeB.body.settled_paid_usdc, "0.0004");
        assert.equal(closeA.body.settlement_state, "settled_honest");
        assert.equal(closeA.body.settled_paid_usdc, "0.0004");
        assert.equal(closed.length, 2);
        assert.ok(closed.every((c) => c.tokens === 4 && c.amount === 4000));
      } finally {
        releasePoll();
        await a?.shutdown();
        await b?.shutdown();
      }
    }

    // -----------------------------------------------------------------------
    // 11b. P1 #2: Undelivered tx expiry non-inclusion vs incomplete history
    // -----------------------------------------------------------------------
    StellarMppClient.prototype.getOpmlModel = async () => mockModelRecord;

    let nextCh11b = BigInt(Math.floor(Math.random() * 1_000_000_000) + 1);
    for (const [method, proof] of [
      ["open_channel", "history"],
      ["top_up", "history"],
      ["submit_inference", "history"],
      ["open_channel", "sequence"],
      ["top_up", "sequence"],
      ["submit_inference", "sequence"],
    ] as const) {
      const proxy = await startStarcastProxy({
        port: 0,
        providerUrl: baseUrl,
        walletSecret: Keypair.random().secret(),
        providerWalletSecret: method === "submit_inference" ? Keypair.random().secret() : undefined,
        budgetUsdc: 2,
        allowUnauthenticatedTopUp: true,
        logger: () => {},
      });
      const s = proxy.session;
      const st = s.stellar as unknown as Record<string, unknown>;
      const ledger = new Map<string, { fn: string; returnValue: unknown }>();
      const channels = new Map<bigint, StreamChannelRecord>();
      const seqMap = new Map<string, number>();
      const attempts: string[] = [];
      let currentTx:
        | {
            signatures: unknown[];
            operations: Array<{ func: { invokeContract: { functionName: string; args: unknown[] } } }>;
            hash: () => Buffer;
            sequence: string;
            source: string;
            timeBounds?: { maxTime?: string };
            toXDR: () => string;
          }
        | undefined;
      let injected = false;
      let jobCount = 0;
      let capturedMaxTime = 0;
      let capturedSubmittedAt = 0;
      let clockPhase: "before_expiry" | "missing_times" | "pruned_history" | "proven_expired" =
        "before_expiry";

      const modelSend = async (tx: NonNullable<typeof currentTx>) => {
        const inv = tx.operations[0].func.invokeContract;
        const fn = String(inv.functionName);
        const args = inv.args.map((a) => scValToNative(a as Parameters<typeof scValToNative>[0]));
        const hash = Buffer.from(tx.hash()).toString("hex");
        if (fn === method) attempts.push(hash);
        seqMap.set(tx.source, Number(tx.sequence));
        let returnValue: unknown;
        if (fn === "open_channel") {
          const id = nextCh11b++;
          channels.set(id, {
            channelId: id,
            client: s.clientKeypair.publicKey(),
            clientEd25519PkHex: "",
            provider: s.providerAddress,
            token: TESTNET_DEFAULTS.tokenContractId,
            modelSlot: 3,
            deposit: 20_000_000n,
            pricePerToken: 1000n,
            challengeWindowLedgers: 60,
            expiryLedger: 800,
            openedAtMs: 1_700_000_000_000n,
            status: "Open",
            claimedTokens: 0n,
            claimedAmount: 0n,
            voucherSeq: 0n,
            opmlJobId: 0n,
            closeInitiatedLedger: 0,
            closedAtMs: 0n,
          });
          returnValue = nativeToScVal(id, { type: "u64" });
        } else if (fn === "top_up") {
          channels.get(args[0] as bigint)!.deposit += args[1] as bigint;
        } else if (fn === "submit_inference") {
          returnValue = nativeToScVal(BigInt(++jobCount), { type: "u64" });
        }
        ledger.set(hash, { fn, returnValue });
        return { status: "PENDING", hash };
      };

      const wire = http.createServer(async (req, res) => {
        let text = "";
        for await (const chunk of req) text += chunk;
        const body = JSON.parse(text) as { id: number };
        if (
          !injected &&
          currentTx &&
          String(currentTx.operations[0].func.invokeContract.functionName) === method
        ) {
          injected = true;
          capturedMaxTime = Number(currentTx.timeBounds?.maxTime ?? 0);
          capturedSubmittedAt = Math.floor(Date.now() / 1000);
          assert.ok(capturedMaxTime > capturedSubmittedAt);
          attempts.push(Buffer.from(currentTx.hash()).toString("hex"));
          req.socket.destroy();
          return;
        }
        const result = await modelSend(currentTx!);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: body.id,
            jsonrpc: "2.0",
            result: { latestLedger: 101, latestLedgerCloseTime: 1700000000, ...result },
          }),
        );
      });
      await new Promise<void>((resolve) => wire.listen(0, "127.0.0.1", () => resolve()));
      const wireAddr = wire.address() as net.AddressInfo;
      const netRpc = new rpc.Server(`http://127.0.0.1:${wireAddr.port}`, { allowHttp: true });

      st.getChannel = async (id: bigint) => ({ ...channels.get(id)! });
      st.server = {
        getAccount: async (pk: string) => new Account(pk, String(seqMap.get(pk) ?? 342)),
        simulateTransaction: async () => ({
          _parsed: true,
          events: [],
          id: "1",
          latestLedger: 100,
          minResourceFee: "100",
          result: { auth: [], retval: nativeToScVal(0, { type: "u32" }) },
          transactionData: new SorobanDataBuilder(),
        }),
        sendTransaction: async (tx: NonNullable<typeof currentTx>) => {
          currentTx = tx;
          return netRpc.sendTransaction(tx as unknown as Parameters<typeof netRpc.sendTransaction>[0]);
        },
        getTransaction: async (hash: string) => {
          const row = ledger.get(hash);
          if (!row) {
            if (clockPhase === "missing_times") {
              return { status: rpc.Api.GetTransactionStatus.NOT_FOUND, latestLedger: 150 };
            }
            if (clockPhase === "pruned_history") {
              return {
                status: rpc.Api.GetTransactionStatus.NOT_FOUND,
                latestLedger: 150,
                latestLedgerCloseTime: capturedMaxTime + 5,
                oldestLedger: 140,
                oldestLedgerCloseTime: capturedSubmittedAt + 10,
              };
            }
            if (clockPhase === "proven_expired") {
              return {
                status: rpc.Api.GetTransactionStatus.NOT_FOUND,
                latestLedger: 150,
                latestLedgerCloseTime: capturedMaxTime + 3,
                oldestLedger: 90,
                oldestLedgerCloseTime: capturedSubmittedAt - 60,
              };
            }
            return {
              status: rpc.Api.GetTransactionStatus.NOT_FOUND,
              latestLedger: 102,
              latestLedgerCloseTime: capturedSubmittedAt + 1,
              oldestLedger: 90,
              oldestLedgerCloseTime: capturedSubmittedAt - 60,
            };
          }
          return {
            status: rpc.Api.GetTransactionStatus.SUCCESS,
            ledger: 103,
            returnValue: row.returnValue,
          };
        },
      };

      let jobPhase = "Pending";
      const bisection = { lo: 0, hi: 47, round: 0, awaitingChallenger: false, resolved: false };
      st.getOpmlJob = async (jobId: bigint) => ({ id: jobId, status: jobPhase });
      st.getOpmlDispute = async () => ({ ...bisection });
      st.initiateClose = async (arg: { opmlJobId: bigint }) => {
        const ch = channels.get(s.channelId!)!;
        ch.status = "ClosingPending";
        ch.opmlJobId = arg.opmlJobId;
        return { value: { ...ch }, txHash: "sim-init" };
      };
      st.openDispute = async () => {
        jobPhase = "Disputed";
        return { value: { ...bisection }, txHash: "sim-od" };
      };
      st.workerCommitMid = async () => {
        bisection.awaitingChallenger = true;
        return { value: { ...bisection }, txHash: "sim-w" };
      };
      st.challengerSelectHalf = async ({ agreesWithMid }: { agreesWithMid: boolean }) => {
        const mid = (bisection.lo + bisection.hi) >> 1;
        if (agreesWithMid) bisection.lo = mid + 1;
        else bisection.hi = mid;
        bisection.awaitingChallenger = false;
        bisection.round++;
        return { value: { ...bisection }, txHash: "sim-c" };
      };
      st.resolveSingleRowFraud = async () => {
        assert.equal(bisection.lo, 29);
        jobPhase = "Slashed";
        bisection.resolved = true;
        return { value: { fraudProven: true, layerIdx: 29, rowIdx: 412, slashedStake: 100_000_000n }, txHash: "sim-slash" };
      };
      st.settleChannel = async () => {
        const ch = channels.get(s.channelId!)!;
        ch.status = "VoidedFraudRefund";
        return { value: { ...ch }, txHash: "sim-void" };
      };

      const post = async (subpath: string, body: Record<string, unknown> = {}) => {
        const r = await origFetch(`${proxy.baseUrl}/v1/${subpath}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
        return { http: r.status, body: (await r.json()) as Record<string, unknown> };
      };
      const op =
        method === "open_channel"
          ? () => post("chat/completions", { model: "starcast", max_tokens: 4, messages: [{ role: "user", content: "Hello" }] })
          : method === "top_up"
            ? () => post("mpp/topup", { extra_usdc: 2 })
            : () => post("mpp/dispute", { turn_index: 1 });

      try {
        if (method === "top_up") {
          assert.equal(
            (await post("chat/completions", { model: "starcast", max_tokens: 4, messages: [{ role: "user", content: "Hello" }] })).http,
            200,
          );
        }
        if (method === "submit_inference") {
          const turn = await s.runTurn({
            messages: [{ role: "user", content: "Hello" }],
            maxTokens: 4,
            simulateFraud: true,
          });
          assert.equal(turn.turn.tampered, true);
        }

        const first = await op();
        assert.ok(first.http >= 400);
        assert.equal(attempts.length, 1);

        // Before expiry: stays blocked, no second tx
        clockPhase = "before_expiry";
        assert.ok((await op()).http >= 400);
        assert.equal(attempts.length, 1, `${method}: must not resubmit before maxTime`);

        // Missing close times: incomplete evidence -> stays blocked
        clockPhase = "missing_times";
        assert.ok((await op()).http >= 400);
        assert.equal(attempts.length, 1, `${method}: must not resubmit without ledger close times`);

        // Pruned history (oldestLedgerCloseTime > submittedAt): incomplete evidence -> stays blocked
        // while the account's sequence number was used, since this transaction may have used it.
        clockPhase = "pruned_history";
        const { source, sequence } = currentTx!;
        seqMap.set(source, Number(sequence));
        assert.ok((await op()).http >= 400);
        assert.equal(attempts.length, 1, `${method}: must not resubmit when history does not cover submission`);

        // Proven non-inclusion, by full history or (history still pruned) by an unused sequence
        // number: clears expired tx and submits replacement
        seqMap.set(source, Number(sequence) - 1);
        if (proof === "history") clockPhase = "proven_expired";
        const recovered = await op();
        assert.equal(recovered.http, 200, `${method}: must recover after proven expired non-inclusion`);
        assert.equal(attempts.length, 2);
        if (method === "open_channel") {
          assert.deepEqual([...channels.values()].map((c) => Number(c.deposit) / 1e7), [2]);
        } else if (method === "top_up") {
          assert.deepEqual([...channels.values()].map((c) => Number(c.deposit) / 1e7), [4]);
          assert.equal(
            (await post("chat/completions", { model: "starcast", max_tokens: 4, messages: [{ role: "user", content: "Hello" }] })).http,
            200,
          );
        } else {
          assert.equal(recovered.body.settled_status, "VoidedFraudRefund");
          assert.equal(jobCount, 1);
        }
      } finally {
        await proxy.shutdown();
        wire.closeAllConnections();
        await new Promise<void>((resolve) => wire.close(() => resolve()));
      }
    }

    // -----------------------------------------------------------------------
    // 11c. P2 #3: Cross-process CLI restart recovery + --resume-open-tx validation
    // -----------------------------------------------------------------------
    {
      const restartDir = fs.mkdtempSync(path.join(os.tmpdir(), "starcast-test11-restart-"));
      const dbPath = path.join(restartDir, "rpc.json");
      const fixturePath = path.join(restartDir, "fixture.mjs");
      const cliWallet = Keypair.random();
      fs.writeFileSync(dbPath, JSON.stringify({ drop: true, channels: [], lookups: [] }), { mode: 0o600 });
      fs.writeFileSync(
        fixturePath,
        `import { readFileSync, writeFileSync } from "node:fs";
import { Account, SorobanDataBuilder, nativeToScVal, scValToNative, rpc } from "${path.join(CLI_DIR, "node_modules/@stellar/stellar-sdk/lib/esm/index.js").replaceAll("\\", "/")}";
import { StellarMppClient } from "${path.join(CLI_DIR, "dist/stellar.js").replaceAll("\\", "/")}";
import { StellarMppClient as TestStellarMppClient } from "${path.join(__dirname, "stellar.js").replaceAll("\\", "/")}";
import { fetchMppInfo } from "${path.join(CLI_DIR, "dist/mpp.js").replaceAll("\\", "/")}";
const info = await fetchMppInfo(process.env.PROBE_PROVIDER);
const dbPath = process.env.PROBE_LEDGER;
const db = JSON.parse(readFileSync(dbPath, "utf8"));
const save = () => writeFileSync(dbPath, JSON.stringify(db), { mode: 0o600 });
process.argv.push("--wallet", process.env.PROBE_WALLET);
if (process.env.PROBE_TOKEN) {
  // The operator moved both sides to another token: the gateway advertises it too.
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const res = await realFetch(url, init);
    if (!String(url).startsWith(process.env.PROBE_PROVIDER)) return res;
    if (!String(url).endsWith("/api/mpp/info") && res.status !== 402) return res;
    const text = (await res.text()).replaceAll(${JSON.stringify(TESTNET_DEFAULTS.tokenContractId)}, process.env.PROBE_TOKEN);
    const headers = { "content-type": "application/json" };
    if (res.headers.get("www-authenticate")) headers["www-authenticate"] = res.headers.get("www-authenticate");
    return new Response(text, { status: res.status, headers });
  };
}
StellarMppClient.prototype.getPaymentBalance = async () => 10n ** 13n;
StellarMppClient.prototype.getJudgeConfig = async () => null;
StellarMppClient.prototype.getOpmlModel = async function () {
  this.server = {
    getAccount: async (pk) => new Account(pk, String(781 + db.channels.length)),
    simulateTransaction: async () => ({
      _parsed: true, events: [], id: "1", latestLedger: 100, minResourceFee: "100",
      result: { auth: [], retval: nativeToScVal(0, { type: "u32" }) }, transactionData: new SorobanDataBuilder()
    }),
    sendTransaction: async (tx) => {
      const inv = tx.operations[0].func.invokeContract;
      const hash = Buffer.from(tx.hash()).toString("hex");
      if (!db.channels.find((c) => c.hash === hash)) {
        db.channels.push({ hash, id: db.channels.length + 1, source: tx.source, sequence: tx.sequence, budget: Number(scValToNative(inv.args[5])) / 1e7 });
      }
      save();
      return { status: "PENDING", hash };
    },
    getTransaction: async (hash) => {
      db.lookups.push(hash);
      if (db.drop) { db.drop = false; save(); throw new Error("dropped only first confirmation poll"); }
      save();
      const ch = db.channels.find((c) => c.hash === hash);
      if (!ch) return { status: rpc.Api.GetTransactionStatus.NOT_FOUND };
      return { status: rpc.Api.GetTransactionStatus.SUCCESS, ledger: 102, returnValue: nativeToScVal(BigInt(ch.id), { type: "u64" }) };
    },
  };
  this.getChannel = async (id) => ({ channelId: id, status: "Open", deposit: 20000000n, expiryLedger: 800 });
  return { modelWeightsRootHex: info.weights_root, minStake: 100000000n };
};
`,
      );

      const launchCli = () =>
        new Promise<{ code: number | null; ready: boolean; output: string }>((resolve, reject) => {
          const child = spawn(
            process.execPath,
            [
              "--import",
              fixturePath,
              CLI_ENTRY,
              "v1-proxy",
              "--provider",
              baseUrl,
              "--port",
              "0",
              "--eager-open",
              "--budget",
              "2",
              "--no-color",
            ],
            {
              cwd: CLI_DIR,
              env: {
                ...process.env,
                STARCAST_STATE_DIR: tmpStateDir,
                PROBE_PROVIDER: baseUrl,
                PROBE_LEDGER: dbPath,
                PROBE_WALLET: cliWallet.secret(),
              },
            },
          );
          let output = "";
          let ready = false;
          const timer = setTimeout(() => child.kill("SIGKILL"), 12_000);
          for (const stream of [child.stdout, child.stderr]) {
            stream.on("data", (chunk: Buffer) => {
              output += chunk.toString();
              if (!ready && output.includes("PROXY READY")) {
                ready = true;
                setTimeout(() => child.kill("SIGTERM"), 100);
              }
            });
          }
          child.on("error", reject);
          child.on("close", (code) => {
            clearTimeout(timer);
            resolve({ code, ready, output });
          });
        });

      try {
        const firstRun = await launchCli();
        assert.equal(firstRun.code, 1);
        const dbAfterFirst = JSON.parse(fs.readFileSync(dbPath, "utf8")) as {
          channels: Array<{ hash: string; id: number; budget: number }>;
          lookups: string[];
        };
        assert.equal(dbAfterFirst.channels.length, 1);
        assert.ok(firstRun.output.includes(dbAfterFirst.channels[0].hash));

        const secondRun = await launchCli();
        assert.equal(secondRun.code, 0, secondRun.output);
        assert.equal(secondRun.ready, true);
        assert.ok(secondRun.output.includes("Channel State     : #1 (OPEN)"), secondRun.output);
        const dbAfterSecond = JSON.parse(fs.readFileSync(dbPath, "utf8")) as {
          channels: Array<{ hash: string; id: number; budget: number }>;
          lookups: string[];
        };
        assert.equal(
          dbAfterSecond.channels.length,
          1,
          "second CLI process must recover channel #1 instead of funding a second channel",
        );
        assert.ok(
          dbAfterSecond.lookups.filter((h) => h === dbAfterFirst.channels[0].hash).length >= 2,
        );

        // Invalid --resume-open-tx flag rejected cleanly
        const badResume = spawnSync(
          process.execPath,
          [CLI_ENTRY, "v1-proxy", "--resume-open-tx", "not-a-hash", "--no-color"],
          { cwd: CLI_DIR, encoding: "utf8" },
        );
        assert.equal(badResume.status, 1);
        assert.match(badResume.stderr, /64-character hex/i);
      } finally {
        fs.rmSync(restartDir, { recursive: true, force: true });
      }
    }

    // -----------------------------------------------------------------------
    // 11d. P2 #4: Explicit resume loads & validates channel and uses actual deposit
    // -----------------------------------------------------------------------
    {
      for (const nextBudget of [2, 5]) {
        const ledger = new Map<string, bigint>();
        const client = Keypair.random();
        let dropFirst = true;
        let reads = 0;
        const startId = 9400n + BigInt(nextBudget);
        const cfg = {
          port: 0,
          providerUrl: baseUrl,
          walletSecret: client.secret(),
          eagerOpen: true,
          budgetUsdc: 2,
          logger: () => {},
        };
        StellarMppClient.prototype.getOpmlModel = async function () {
          const self = this as unknown as Record<string, unknown>;
          self.server = {
            getAccount: async (pk: string) => new Account(pk, String(781 + ledger.size)),
            simulateTransaction: async () => ({
              _parsed: true,
              events: [],
              id: "1",
              latestLedger: 100,
              minResourceFee: "100",
              result: { auth: [], retval: nativeToScVal(0, { type: "u32" }) },
              transactionData: new SorobanDataBuilder(),
            }),
            sendTransaction: async (tx: { hash: () => Buffer }) => {
              const hash = Buffer.from(tx.hash()).toString("hex");
              ledger.set(hash, startId + BigInt(ledger.size));
              return { status: "PENDING", hash };
            },
            getTransaction: async (hash: string) => {
              if (dropFirst) {
                dropFirst = false;
                throw new Error("dropped first confirmation poll");
              }
              return {
                status: rpc.Api.GetTransactionStatus.SUCCESS,
                ledger: 102,
                returnValue: nativeToScVal(ledger.get(hash)!, { type: "u64" }),
              };
            },
          };
          self.getChannel = async (id: bigint) => {
            reads++;
            return {
              channelId: id,
              status: "Open",
              client: client.publicKey(),
              deposit: 20_000_000n,
              expiryLedger: 800,
            };
          };
          return mockModelRecord;
        };

        let firstErr: unknown;
        let proxy: Awaited<ReturnType<typeof startStarcastProxy>> | undefined;
        try {
          try {
            proxy = await startStarcastProxy(cfg);
          } catch (e) {
            firstErr = e;
          }
          assert.ok(!proxy && firstErr);
          const originalHash = [...ledger.keys()][0];

          // Wrong wallet attempting to resume must be rejected
          await assert.rejects(
            () =>
              startStarcastProxy({
                ...cfg,
                walletSecret: Keypair.random().secret(),
                resumeOpenTxHash: originalHash,
              }),
            /belongs to client/i,
          );

          proxy = await startStarcastProxy({
            ...cfg,
            budgetUsdc: nextBudget,
            resumeOpenTxHash: originalHash,
          });
          const s = proxy.session.getStatusSnapshot();
          assert.equal(ledger.size, 1);
          assert.equal(s.channel_id, Number(startId));
          assert.ok(reads >= 1, "must read on-chain channel during recovery");
          assert.equal(s.deposit_usdc, "2", `budget=${nextBudget}: must use actual 2 USDC deposit`);
          assert.equal(s.remaining_tokens, 20000);

          const chatRes = await origFetch(`${proxy.baseUrl}/v1/chat/completions`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              model: "starcast",
              max_tokens: 4,
              messages: [{ role: "user", content: "Hello" }],
            }),
          });
          assert.equal(chatRes.status, 200);
          await chatRes.json();

          const closeBody = (await (
            await origFetch(`${proxy.baseUrl}/v1/mpp/close`, { method: "POST" })
          ).json()) as Record<string, unknown>;
          assert.equal(closeBody.usage_usdc, "0.0004");
          assert.equal(
            closeBody.expected_refund_usdc,
            "1.9996",
            `budget=${nextBudget}: expected refund must reflect actual 2 USDC deposit`,
          );
        } finally {
          await proxy?.shutdown();
        }
      }
    }

    // -----------------------------------------------------------------------
    // 11e. P2 #5: Failed dispute retry simulation restores open lifecycle
    // -----------------------------------------------------------------------
    {
      StellarMppClient.prototype.getOpmlModel = async () => mockModelRecord;

      const proxy = await startStarcastProxy({
        port: 0,
        providerUrl: baseUrl,
        walletSecret: Keypair.random().secret(),
        providerWalletSecret: Keypair.random().secret(),
        budgetUsdc: 2,
        logger: () => {},
      });
      const s = proxy.session;
      const st = s.stellar as unknown as Record<string, unknown>;
      const ledger = new Map<string, { fn: string; returnValue: unknown; failed: boolean }>();
      const channels = new Map<bigint, StreamChannelRecord>();
      const seqMap = new Map<string, number>();
      let injected = false;
      let simFaultInjected = false;
      let jobCount = 0;
      let nextId = 9700n;
      let jobPhase = "Pending";
      const bisection = { lo: 0, hi: 47, round: 0, awaitingChallenger: false, resolved: false };

      st.getChannel = async (id: bigint) => ({ ...channels.get(id)! });
      st.server = {
        getAccount: async (pk: string) => new Account(pk, String(seqMap.get(pk) ?? 342)),
        simulateTransaction: async (tx: {
          operations: Array<{ func?: { invokeContract?: { functionName: string } } }>;
        }) => {
          const fn = String(tx.operations[0]?.func?.invokeContract?.functionName ?? "");
          if (injected && !simFaultInjected && fn === "submit_inference") {
            simFaultInjected = true;
            throw new TypeError("simulated socket loss in simulateTransaction");
          }
          return {
            _parsed: true,
            events: [],
            id: "1",
            latestLedger: 100,
            minResourceFee: "100",
            result: { auth: [], retval: nativeToScVal(0, { type: "u32" }) },
            transactionData: new SorobanDataBuilder(),
          };
        },
        sendTransaction: async (tx: {
          operations: Array<{ func: { invokeContract: { functionName: string } } }>;
          hash: () => Buffer;
          sequence: string;
          source: string;
        }) => {
          const fn = String(tx.operations[0].func.invokeContract.functionName);
          const hash = Buffer.from(tx.hash()).toString("hex");
          seqMap.set(tx.source, Number(tx.sequence));
          if (fn === "open_channel") {
            const id = nextId++;
            channels.set(id, {
              channelId: id,
              client: s.clientKeypair.publicKey(),
              clientEd25519PkHex: "",
              provider: s.providerAddress,
              token: TESTNET_DEFAULTS.tokenContractId,
              modelSlot: 3,
              deposit: 20_000_000n,
              pricePerToken: 1000n,
              challengeWindowLedgers: 60,
              expiryLedger: 800,
              openedAtMs: 1_700_000_000_000n,
              status: "Open",
              claimedTokens: 0n,
              claimedAmount: 0n,
              voucherSeq: 0n,
              opmlJobId: 0n,
              closeInitiatedLedger: 0,
              closedAtMs: 0n,
            });
            ledger.set(hash, { fn, returnValue: nativeToScVal(id, { type: "u64" }), failed: false });
            return { status: "PENDING", hash };
          }
          if (fn === "submit_inference" && !injected) {
            injected = true;
            ledger.set(hash, { fn, returnValue: undefined, failed: true });
            throw new TypeError("fetch failed");
          }
          const jobId = BigInt(++jobCount);
          ledger.set(hash, { fn, returnValue: nativeToScVal(jobId, { type: "u64" }), failed: false });
          return { status: "PENDING", hash };
        },
        getTransaction: async (hash: string) => {
          const row = ledger.get(hash);
          if (!row) return { status: rpc.Api.GetTransactionStatus.NOT_FOUND, latestLedger: 102 };
          if (row.failed) {
            return { status: rpc.Api.GetTransactionStatus.FAILED, resultXdr: { result: { type: "txFailed" } } };
          }
          return { status: rpc.Api.GetTransactionStatus.SUCCESS, ledger: 103, returnValue: row.returnValue };
        },
      };
      st.getOpmlJob = async (jobId: bigint) => ({ id: jobId, status: jobPhase });
      st.getOpmlDispute = async () => ({ ...bisection });
      st.initiateClose = async (arg: { opmlJobId: bigint }) => {
        const ch = channels.get(s.channelId!)!;
        ch.status = "ClosingPending";
        ch.opmlJobId = arg.opmlJobId;
        return { value: { ...ch }, txHash: "sim-init" };
      };
      st.openDispute = async () => {
        jobPhase = "Disputed";
        return { value: { ...bisection }, txHash: "sim-od" };
      };
      st.workerCommitMid = async () => {
        bisection.awaitingChallenger = true;
        return { value: { ...bisection }, txHash: "sim-w" };
      };
      st.challengerSelectHalf = async ({ agreesWithMid }: { agreesWithMid: boolean }) => {
        const mid = (bisection.lo + bisection.hi) >> 1;
        if (agreesWithMid) bisection.lo = mid + 1;
        else bisection.hi = mid;
        bisection.awaitingChallenger = false;
        bisection.round++;
        return { value: { ...bisection }, txHash: "sim-c" };
      };
      st.resolveSingleRowFraud = async () => {
        jobPhase = "Slashed";
        bisection.resolved = true;
        return { value: { fraudProven: true, layerIdx: 29, rowIdx: 412, slashedStake: 100_000_000n }, txHash: "sim-slash" };
      };
      st.settleChannel = async () => {
        const ch = channels.get(s.channelId!)!;
        ch.status = "VoidedFraudRefund";
        return { value: { ...ch }, txHash: "sim-void" };
      };

      const post = async (subpath: string, body: Record<string, unknown> = {}) => {
        const r = await origFetch(`${proxy.baseUrl}/v1/${subpath}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
        return { http: r.status, body: (await r.json()) as Record<string, unknown> };
      };

      try {
        const turn = await s.runTurn({
          messages: [{ role: "user", content: "Hello" }],
          maxTokens: 4,
          simulateFraud: true,
        });
        assert.equal(turn.turn.tampered, true);

        const firstDispute = await post("mpp/dispute", { turn_index: 1 });
        assert.equal(firstDispute.http, 400);
        assert.equal(s.getStatusSnapshot().lifecycle, "disputing");

        // Retry finds FAILED then hits simulateTransaction error before signing
        const simFailedRetry = await post("mpp/dispute", { turn_index: 1 });
        assert.equal(simFailedRetry.http, 400);
        assert.equal(simFaultInjected, true);
        const snapAfterSim = s.getStatusSnapshot();
        assert.equal(snapAfterSim.lifecycle, "open", "must restore lifecycle=open when unsubmitted dispute clears");
        assert.equal(snapAfterSim.settlement_state, "open");
        assert.equal(snapAfterSim.active_dispute_job_id, null);

        // Intervening chat succeeds instead of HTTP 409
        const chatAfterSim = await post("chat/completions", {
          model: "starcast",
          max_tokens: 4,
          messages: [{ role: "user", content: "Hello again" }],
        });
        assert.equal(chatAfterSim.http, 200);

        // Subsequent dispute completes to VoidedFraudRefund
        const finalDispute = await post("mpp/dispute", { turn_index: 1 });
        assert.equal(finalDispute.http, 200);
        assert.equal(finalDispute.body.settled_status, "VoidedFraudRefund");
        assert.equal(jobCount, 1);
      } finally {
        await proxy.shutdown();
      }
    }

    // -----------------------------------------------------------------------
    // 11f. P2 #6: External close with confirmed top-up and stale/offline reads
    // -----------------------------------------------------------------------
    {
      let nextCh11f = BigInt(Math.floor(Math.random() * 1_000_000_000) + 1);
      for (const fault of ["fresh", "stale", "offline"] as const) {
        const chId11f = nextCh11f++;
        StellarMppClient.prototype.openChannel = async () => ({
          channelId: chId11f,
          ledger: 100,
          txHash: "sim-open-topup-close",
        });
        const proxy = await startStarcastProxy({
          port: 0,
          providerUrl: baseUrl,
          walletSecret: Keypair.random().secret(),
          budgetUsdc: 2,
          allowUnauthenticatedTopUp: true,
          logger: () => {},
        });
        const s = proxy.session;
        const st = s.stellar as unknown as Record<string, unknown>;
        const channel: StreamChannelRecord = {
          channelId: chId11f,
          client: s.clientKeypair.publicKey(),
          clientEd25519PkHex: "",
          provider: s.providerAddress,
          token: TESTNET_DEFAULTS.tokenContractId,
          modelSlot: 3,
          deposit: 20_000_000n,
          pricePerToken: 1000n,
          challengeWindowLedgers: 60,
          expiryLedger: 500,
          openedAtMs: 1_700_000_000_000n,
          status: "Open",
          claimedTokens: 0n,
          claimedAmount: 0n,
          voucherSeq: 0n,
          opmlJobId: 0n,
          closeInitiatedLedger: 0,
          closedAtMs: 0n,
        };
        let reads = 0;
        st.executeCall = async ({
          method,
          parser,
          onSubmitted,
        }: {
          method: string;
          parser: (v: unknown) => unknown;
          onSubmitted?: (h: string) => void;
        }) => {
          assert.equal(method, "top_up");
          onSubmitted?.("sim-confirmed-topup");
          channel.deposit += 20_000_000n;
          return { value: parser(undefined), txHash: "sim-confirmed-topup", ledger: 112 };
        };
        st.getChannel = async () => {
          reads++;
          if (reads === 2 && fault === "offline") {
            throw new TypeError("simulated read disconnect");
          }
          const stale = reads === 1 || (reads === 2 && fault === "stale");
          return { ...channel, deposit: stale ? 20_000_000n : channel.deposit };
        };

        const post = async (subpath: string, body: Record<string, unknown> = {}) => {
          const r = await origFetch(`${proxy.baseUrl}/v1/${subpath}`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body),
          });
          return { http: r.status, body: (await r.json()) as Record<string, unknown> };
        };

        try {
          assert.equal(
            (await post("chat/completions", { model: "starcast", max_tokens: 4, messages: [{ role: "user", content: "Hello" }] })).http,
            200,
          );
          const top = await post("mpp/topup", { extra_usdc: 2 });
          assert.equal(top.http, 502);
          const topErr = top.body.error as Record<string, unknown>;
          assert.equal(topErr.tx_confirmed, true);
          assert.equal(topErr.confirmed_deposit_usdc, "4");

          const firstClose = await post("mpp/close");
          assert.equal(firstClose.http, 200);
          assert.equal(firstClose.body.settlement_state, "pending_provider_close");
          assert.equal(firstClose.body.usage_usdc, "0.0004");
          assert.equal(
            firstClose.body.expected_refund_usdc,
            "3.9996",
            `${fault}: confirmed 4 USDC deposit must be carried into expected refund`,
          );

          const secondClose = await post("mpp/close");
          assert.equal(secondClose.http, 200);
          assert.equal(secondClose.body.expected_refund_usdc, "3.9996");
          const snap = s.getStatusSnapshot();
          assert.equal(snap.closed, true);
          assert.equal(snap.deposit_usdc, "4");
          assert.equal(
            snap.pending_topup_sync_tx,
            null,
            `${fault}: fresh readback on close retry must clear pending_topup_sync_tx`,
          );
        } finally {
          await proxy.shutdown();
        }
      }
    }

    console.log(
      "  PASS: All 6 fifth-review ownership, expiry, CLI restart, resume deposit, dispute retry, and external top-up close scenarios verified!",
    );
  } finally {
    if (origStateDir === undefined) {
      delete process.env.STARCAST_STATE_DIR;
    } else {
      process.env.STARCAST_STATE_DIR = origStateDir;
    }
    fs.rmSync(tmpStateDir, { recursive: true, force: true });
    globalThis.fetch = origFetch;
    StellarMppClient.prototype.getOpmlModel = origGetOpmlModel;
    StellarMppClient.prototype.openChannel = origOpenChannel;
    serverProc.kill("SIGTERM");
  }
}

async function testSixthReviewDurabilityLeasesIdentityAndRefreshSuite(): Promise<void> {
  console.log(
    "[Test 12] Paid-channel voucher resume, cross-process channel leases, RPC/token identity, invalid explicit resume isolation, clock-skew ledger coverage, strict persistence, and close refresh...",
  );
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
        MPP_MOCK_MODE: "1", MPP_PRICE_PER_TOKEN_STROOPS: String(ARITHMETIC_PRICE),
        MPP_MOCK_TOKEN_DELAY_MS: "1",
        MPP_CHANNEL_CONTRACT_ID: TESTNET_DEFAULTS.mppChannelId,
        OPML_JUDGE_V2_ID: TESTNET_DEFAULTS.opmlJudgeV2Id,
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  const origFetch = globalThis.fetch;
  const origGetOpmlModel = StellarMppClient.prototype.getOpmlModel;
  const origOpenChannel = StellarMppClient.prototype.openChannel;
  const origStateDir = process.env.STARCAST_STATE_DIR;
  const fixtureWorkDir = fs.mkdtempSync(path.join(os.tmpdir(), "starcast-test12-fixture-"));
  const fixtureModulePath = path.join(fixtureWorkDir, "fixture-live.mjs");

  fs.writeFileSync(
    fixtureModulePath,
    `import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { Account, SorobanDataBuilder, nativeToScVal, scValToNative, rpc } from "${path.join(CLI_DIR, "node_modules/@stellar/stellar-sdk/lib/esm/index.js").replaceAll("\\", "/")}";
import { StellarMppClient } from "${path.join(CLI_DIR, "dist/stellar.js").replaceAll("\\", "/")}";
import { StellarMppClient as TestStellarMppClient } from "${path.join(__dirname, "stellar.js").replaceAll("\\", "/")}";
import { fetchMppInfo } from "${path.join(CLI_DIR, "dist/mpp.js").replaceAll("\\", "/")}";
import { signVoucher } from "${path.join(CLI_DIR, "dist/voucher.js").replaceAll("\\", "/")}";
const src = process.env.PROBE_PROVIDER;
const dbPath = process.env.PROBE_LEDGER;
const read = () => JSON.parse(readFileSync(dbPath, "utf8"));
const save = (db) => writeFileSync(dbPath, JSON.stringify(db), { mode: 0o600 });
const origFetch = globalThis.fetch;
globalThis.fetch = async (url, ...args) => {
  if (process.env.PROBE_BLOCK_CHANNEL_STATUS === "1" && String(url).includes("/api/mpp/channel/")) {
    throw new Error("simulated gateway channel status offline");
  }
  const r = await origFetch(url, ...args);
  if (String(url) === src + "/api/mpp/voucher") {
    const ack = await r.clone().json();
    if (ack.is_final_settlement_voucher) {
      const db = read();
      db.verified.push({ tokens: ack.cumulative_tokens, amount: ack.cumulative_amount_stroops, seq: ack.voucher_seq });
      save(db);
    }
  }
  return r;
};
const info = await fetchMppInfo(src);
if (process.env.PROBE_PUSH_ARGV !== "0") {
  process.argv.push("--wallet", process.env.PROBE_WALLET, "--provider-wallet", process.env.PROBE_SIGNER);
}
const toRecord = (c) => ({
  channelId: BigInt(c.id), status: c.status, client: c.source, provider: c.provider, modelSlot: c.model,
  pricePerToken: BigInt(c.price), deposit: BigInt(c.budget * 1e7), expiryLedger: 800,
  claimedAmount: BigInt(c.amount), claimedTokens: BigInt(c.tokens), voucherSeq: BigInt(c.seq), opmlJobId: 0n, token: c.token
});
if (process.env.PROBE_TOKEN) {
  // The operator moved both sides to another token: the gateway advertises it too.
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const res = await realFetch(url, init);
    if (!String(url).startsWith(process.env.PROBE_PROVIDER)) return res;
    if (!String(url).endsWith("/api/mpp/info") && res.status !== 402) return res;
    const text = (await res.text()).replaceAll(${JSON.stringify(TESTNET_DEFAULTS.tokenContractId)}, process.env.PROBE_TOKEN);
    const headers = { "content-type": "application/json" };
    if (res.headers.get("www-authenticate")) headers["www-authenticate"] = res.headers.get("www-authenticate");
    return new Response(text, { status: res.status, headers });
  };
}
StellarMppClient.prototype.getPaymentBalance = async () => 10n ** 13n;
StellarMppClient.prototype.getJudgeConfig = async () => null;
StellarMppClient.prototype.getOpmlModel = async function () {
  this.server = {
    getAccount: async (pk) => new Account(pk, String(781 + read().channels.length)),
    simulateTransaction: async () => ({
      _parsed: true, events: [], id: "1", latestLedger: 100, minResourceFee: "100",
      result: { auth: [], retval: nativeToScVal(0, { type: "u32" }) }, transactionData: new SorobanDataBuilder()
    }),
    sendTransaction: async (tx) => {
      const db = read();
      const inv = tx.operations[0].func.invokeContract;
      const hash = Buffer.from(tx.hash()).toString("hex");
      const args = inv.args.map((a) => scValToNative(a));
      if (!db.channels.find((c) => c.hash === hash)) {
        db.channels.push({
          hash, id: db.start + db.channels.length, source: tx.source,
          provider: String(args[2]), token: String(args[3]), model: args[4], price: Number(args[6]),
          sequence: tx.sequence, budget: 2, status: "Open", tokens: 0, amount: 0, seq: 0
        });
      }
      save(db);
      return { status: "PENDING", hash };
    },
    getTransaction: async (hash) => {
      const db = read();
      const c = db.channels.find((x) => x.hash === hash);
      db.lookups.push(hash);
      if (db.drop) { db.drop = false; save(db); throw new Error("dropped only first confirmation poll"); }
      save(db);
      if (!c) {
        return {
          status: rpc.Api.GetTransactionStatus.NOT_FOUND, latestLedger: 103, oldestLedger: 40,
          latestLedgerCloseTime: Math.floor(Date.now() / 1000) + 300,
          oldestLedgerCloseTime: Math.floor(Date.now() / 1000) - 120
        };
      }
      return { status: rpc.Api.GetTransactionStatus.SUCCESS, ledger: 102, returnValue: nativeToScVal(BigInt(c.id), { type: "u64" }) };
    },
  };
  this.getChannel = async (id) => {
    const c = read().channels.find((x) => x.id === Number(id));
    assert.ok(c);
    return toRecord(c);
  };
  this.cooperativeClose = async (arg) => {
    const db = read();
    const c = db.channels.find((x) => x.id === Number(arg.channelId));
    assert.ok(c);
    assert.equal(c.status, "Open");
    const sig = signVoucher(arg.clientSigner, {
      channelId: arg.channelId, voucherSeq: arg.voucherSeq, cumulativeTokens: arg.cumulativeTokens,
      cumulativeAmount: arg.cumulativeAmountStroops, traceRootHex: arg.traceRootHex, responseHashHex: arg.responseHashHex,
      voucherVersion: info.voucher_version ?? 1, networkPassphrase: this.config.networkPassphrase, channelContractId: this.config.mppChannelId
    });
    assert.equal(arg.clientSigHex, sig.signatureHex);
    Object.assign(c, { status: "SettledHonest", seq: Number(arg.voucherSeq), amount: Number(arg.cumulativeAmountStroops), tokens: Number(arg.cumulativeTokens) });
    db.closes.push({ id: c.id, tokens: c.tokens, amount: c.amount, seq: c.seq });
    save(db);
    return { txHash: "sim-close", value: toRecord(c) };
  };
  return { modelSlot: 3, modelId: info.model_id, numLayers: 48, dModel: 2048, quantScheme: 1, modelWeightsRootHex: info.weights_root, minStake: 100000000n };
};
if (TestStellarMppClient !== StellarMppClient) {
  TestStellarMppClient.prototype.getOpmlModel = StellarMppClient.prototype.getOpmlModel;
}
`,
  );

  interface SpawnedProxyHandle {
    ready: boolean;
    id?: number;
    snap?: Record<string, unknown>;
    error?: string;
    output: string;
    code?: number | null;
    stop: (signal?: NodeJS.Signals) => Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
    chat?: () => Promise<{ http: number; [k: string]: unknown }>;
    close?: () => Promise<{ http: number; [k: string]: unknown }>;
    status?: () => Promise<{ http: number; [k: string]: unknown }>;
  }

  function makeLiveFixture(drop = false) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "starcast-test12-case-"));
    const dbPath = path.join(dir, "rpc.json");
    const wallet = Keypair.random();
    const signer = Keypair.random();
    const children = new Set<SpawnedProxyHandle>();
    fs.writeFileSync(
      dbPath,
      JSON.stringify({
        drop,
        start: Math.floor(Math.random() * 1e9) + 100,
        channels: [],
        lookups: [],
        verified: [],
        closes: [],
      }),
      { mode: 0o600 },
    );
    const ledger = () =>
      JSON.parse(fs.readFileSync(dbPath, "utf8")) as {
        drop: boolean;
        start: number;
        channels: Array<{
          hash: string;
          id: number;
          source: string;
          provider: string;
          token: string;
          model?: number;
          price?: number;
          sequence: string;
          budget: number;
          status: string;
          tokens?: number;
          amount?: number;
          seq?: number;
        }>;
        lookups: string[];
        verified: Array<{ tokens: number; amount: number; seq: number }>;
        closes: Array<{ id: number; tokens: number; amount: number; seq: number }>;
      };
    const pendingFiles = () => {
      const p = path.join(dir, "pending-opens");
      return fs.existsSync(p) && fs.statSync(p).isDirectory()
        ? fs.readdirSync(p).filter((n) => n.endsWith(".json")).length
        : 0;
    };
    const launch = async (
      hash: string | null = null,
      opts: { rpc?: string; token?: string; stateDir?: string; blockChannelStatus?: boolean } = {},
    ): Promise<SpawnedProxyHandle> => {
      const argv = [
        "--import",
        fixtureModulePath,
        CLI_ENTRY,
        "v1-proxy",
        "--provider",
        baseUrl,
        "--port",
        "0",
        "--eager-open",
        "--budget",
        "2",
        "--no-color",
      ];
      if (hash !== null) argv.push("--resume-open-tx", hash);
      if (opts.rpc) argv.push("--rpc-url", opts.rpc);
      if (opts.token) argv.push("--token-contract", opts.token);
      const child = spawn(process.execPath, argv, {
        cwd: CLI_DIR,
        env: {
          ...process.env,
          STARCAST_STATE_DIR: opts.stateDir ?? dir,
          PROBE_PROVIDER: baseUrl,
          PROBE_TOKEN: opts.token ?? "",
          PROBE_LEDGER: dbPath,
          PROBE_WALLET: wallet.secret(),
          PROBE_SIGNER: signer.secret(),
          PROBE_BLOCK_CHANNEL_STATUS: opts.blockChannelStatus ? "1" : "0",
        },
      });
      let output = "";
      let ready = false;
      let setReady!: (val: string | null) => void;
      let setDone!: (val: { code: number | null; signal: NodeJS.Signals | null }) => void;
      const running = new Promise<string | null>((r) => {
        setReady = r;
      });
      const finished = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((r) => {
        setDone = r;
      });
      const timeout = setTimeout(() => child.kill("SIGKILL"), 15_000);
      const stop = async (signal: NodeJS.Signals = "SIGTERM") => {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill(signal);
        }
        return await finished;
      };
      for (const stream of [child.stdout, child.stderr]) {
        stream.on("data", (chunk: Buffer) => {
          output += chunk.toString();
          const m = output.match(/PROXY READY\s+: (http:\/\/127\.0\.0\.1:\d+)\/v1/);
          if (!ready && m) {
            ready = true;
            clearTimeout(timeout);
            setReady(m[1]);
          }
        });
      }
      child.on("error", () => {
        setReady(null);
        setDone({ code: 1, signal: null });
      });
      child.on("close", (code, signal) => {
        clearTimeout(timeout);
        setDone({ code, signal });
        setReady(null);
      });
      const base = await running;
      if (!base) {
        const res = await finished;
        const errLine = output.trim().split("\n").at(-1) || "";
        const h: SpawnedProxyHandle = { ready: false, error: errLine, output, code: res.code, stop };
        return h;
      }
      const call = async (
        subpath: string,
        body?: Record<string, unknown>,
      ): Promise<{ http: number; [k: string]: unknown }> => {
        const r = await origFetch(
          `${base}/v1/${subpath}`,
          body === undefined
            ? {}
            : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) },
        );
        return { http: r.status, ...((await r.json()) as Record<string, unknown>) };
      };
      const status = () => call("mpp/status");
      const close = () => call("mpp/close", {});
      const chat = () =>
        call("chat/completions", {
          model: "starcast",
          messages: [{ role: "user", content: "Hello" }],
          max_tokens: 4,
        });
      const snap = await status();
      const h: SpawnedProxyHandle = {
        ready: true,
        id: Number(snap.channel_id),
        snap,
        output,
        stop,
        chat,
        close,
        status,
      };
      children.add(h);
      return h;
    };
    const cleanup = async () => {
      for (const h of children) {
        await h.stop("SIGKILL");
      }
      fs.rmSync(dir, { recursive: true, force: true });
    };
    return { dir, dbPath, wallet, signer, ledger, pendingFiles, launch, cleanup };
  }

  try {
    await waitForServer(baseUrl);
    const info = await fetchMppInfo(baseUrl);
    const mockModelRecord = {
      modelSlot: 3,
      modelId: info.model_id,
      numLayers: 48,
      dModel: 2048,
      quantScheme: 1,
      modelWeightsRootHex: info.weights_root,
      minStake: 100_000_000n,
    };

    // -----------------------------------------------------------------------
    // 12a. P1 #1: Resumed paid channel settles exact paid voucher (local checkpoint,
    //             gateway fallback after state wipe, and refusal when both unavailable)
    // -----------------------------------------------------------------------
    {
      // 1) Local checkpoint preserves 4-token voucher across SIGKILL & closes at 0.0004 USDC
      const f = makeLiveFixture();
      try {
        const a = await f.launch();
        assert.equal(a.ready, true, a.error);
        assert.equal((await a.chat!()).http, 200);
        const before = await a.status!();
        await a.stop("SIGKILL");

        const b = await f.launch(String(before.opened_tx_hash));
        assert.equal(b.ready, true, b.error);
        assert.equal(b.id, a.id);
        assert.equal(b.snap!.cumulative_tokens, 4, "resumed paid channel must restore 4 tokens");
        const closeB = await b.close!();
        assert.equal(closeB.settlement_state, "settled_honest");
        assert.equal(closeB.settled_paid_usdc, "0.0004", "must settle restored 4-token voucher, never 0");
        assert.equal(f.ledger().closes[0].amount, 4000);
        await b.stop();
      } finally {
        await f.cleanup();
      }

      // 2) Resumed paid channel can continue chatting (Turn 2) and settle 8 tokens (0.0008 USDC)
      const f2 = makeLiveFixture();
      try {
        const a = await f2.launch();
        assert.equal(a.ready, true, a.error);
        assert.equal((await a.chat!()).http, 200);
        const hash = String((await a.status!()).opened_tx_hash);
        await a.stop("SIGKILL");

        const b = await f2.launch(hash);
        assert.equal(b.ready, true, b.error);
        assert.equal((await b.chat!()).http, 200, "second chat on resumed paid channel must succeed");
        const closeB = await b.close!();
        assert.equal(closeB.settled_paid_usdc, "0.0008");
        await b.stop();
      } finally {
        await f2.cleanup();
      }

      // 3) Wiped local state recovers client-signed 4-token voucher from gateway;
      //    and if gateway is ALSO offline, refuses zero-token cooperative_close
      const f3 = makeLiveFixture();
      const emptyStateA = fs.mkdtempSync(path.join(os.tmpdir(), "starcast-test12-empty-a-"));
      const emptyStateB = fs.mkdtempSync(path.join(os.tmpdir(), "starcast-test12-empty-b-"));
      try {
        const a = await f3.launch();
        assert.equal(a.ready, true, a.error);
        assert.equal((await a.chat!()).http, 200);
        const hash = String((await a.status!()).opened_tx_hash);
        await a.stop("SIGKILL");

        // Wiped state + gateway offline -> refuses zero-token close
        const bOffline = await f3.launch(hash, { stateDir: emptyStateA, blockChannelStatus: true });
        assert.equal(bOffline.ready, true, bOffline.error);
        const refusedClose = await bOffline.close!();
        assert.equal(refusedClose.http, 500, "must refuse zero-token close when prior usage is unknown");
        assert.equal(f3.ledger().closes.length, 0);
        await bOffline.stop("SIGKILL");

        // Wiped state + gateway online -> verifies client Ed25519 signature & settles 0.0004 USDC
        const bGateway = await f3.launch(hash, { stateDir: emptyStateB });
        assert.equal(bGateway.ready, true, bGateway.error);
        assert.equal(bGateway.snap!.cumulative_tokens, 4);
        const gwClose = await bGateway.close!();
        assert.equal(gwClose.settled_paid_usdc, "0.0004");
        await bGateway.stop();
      } finally {
        fs.rmSync(emptyStateA, { recursive: true, force: true });
        fs.rmSync(emptyStateB, { recursive: true, force: true });
        await f3.cleanup();
      }
    }

    // -----------------------------------------------------------------------
    // 12b. P1 #2: Cross-process active channel leases + no stale in-memory mirror
    // -----------------------------------------------------------------------
    {
      // Path 1: explicit resume while original CLI process is live must be rejected
      const f = makeLiveFixture();
      try {
        const a = await f.launch();
        assert.equal(a.ready, true, a.error);
        assert.equal((await a.chat!()).http, 200);
        const hash = String((await a.status!()).opened_tx_hash);

        const b = await f.launch(hash);
        assert.equal(b.ready, false, "second process must not adopt an actively leased channel");
        assert.match(b.error || "", /already owned by active Starcast process/i);

        const closeA = await a.close!();
        assert.equal(closeA.settled_paid_usdc, "0.0004");
        await a.stop();
      } finally {
        await f.cleanup();
      }

      // Path 2: in-process failed eager start + child recovery -> parent retry opens independent ch2
      const f2 = makeLiveFixture(true);
      process.env.STARCAST_STATE_DIR = f2.dir;
      try {
        const cfg = {
          port: 0,
          providerUrl: baseUrl,
          walletSecret: f2.wallet.secret(),
          providerWalletSecret: f2.signer.secret(),
          eagerOpen: true,
          budgetUsdc: 2,
          logger: () => {},
        };
        const readDb = () => f2.ledger();
        StellarMppClient.prototype.getOpmlModel = async function () {
          const self = this as unknown as Record<string, unknown>;
          self.server = {
            getAccount: async (pk: string) => new Account(pk, String(781 + readDb().channels.length)),
            simulateTransaction: async () => ({
              _parsed: true,
              events: [],
              id: "1",
              latestLedger: 100,
              minResourceFee: "100",
              result: { auth: [], retval: nativeToScVal(0, { type: "u32" }) },
              transactionData: new SorobanDataBuilder(),
            }),
            sendTransaction: async (tx: {
              operations: Array<{ func: { invokeContract: { args: unknown[] } } }>;
              hash: () => Buffer;
              source: string;
              sequence: string;
            }) => {
              const db = readDb();
              const hash = Buffer.from(tx.hash()).toString("hex");
              const args = tx.operations[0].func.invokeContract.args.map((a) =>
                scValToNative(a as Parameters<typeof scValToNative>[0]),
              );
              if (!db.channels.find((c) => c.hash === hash)) {
                db.channels.push({
                  hash,
                  id: db.start + db.channels.length,
                  source: tx.source,
                  provider: String(args[2]),
                  token: String(args[3]),
                  model: Number(args[4]),
                  price: Number(args[6]),
                  sequence: tx.sequence,
                  budget: 2,
                  status: "Open",
                  tokens: 0,
                  amount: 0,
                  seq: 0,
                });
              }
              fs.writeFileSync(f2.dbPath, JSON.stringify(db), { mode: 0o600 });
              return { status: "PENDING", hash };
            },
            getTransaction: async (hash: string) => {
              const db = readDb();
              const c = db.channels.find((x) => x.hash === hash);
              db.lookups.push(hash);
              if (db.drop) {
                db.drop = false;
                fs.writeFileSync(f2.dbPath, JSON.stringify(db), { mode: 0o600 });
                throw new Error("dropped only first confirmation poll");
              }
              fs.writeFileSync(f2.dbPath, JSON.stringify(db), { mode: 0o600 });
              if (!c) return { status: rpc.Api.GetTransactionStatus.NOT_FOUND, latestLedger: 102 };
              return {
                status: rpc.Api.GetTransactionStatus.SUCCESS,
                ledger: 102,
                returnValue: nativeToScVal(BigInt(c.id), { type: "u64" }),
              };
            },
          };
          self.getChannel = async (id: bigint) => {
            const c = readDb().channels.find((x) => x.id === Number(id))!;
            return {
              channelId: BigInt(c.id),
              status: c.status,
              client: c.source,
              provider: c.provider,
              token: c.token,
              modelSlot: 3,
              pricePerToken: 1000n,
              deposit: 20_000_000n,
              expiryLedger: 800,
              claimedAmount: 0n,
              claimedTokens: 0n,
              voucherSeq: 0n,
            };
          };
          self.cooperativeClose = async (arg: { channelId: bigint; cumulativeAmountStroops: bigint }) => {
            const db = readDb();
            const c = db.channels.find((x) => x.id === Number(arg.channelId))!;
            c.status = "SettledHonest";
            db.closes.push({ id: c.id, tokens: 0, amount: Number(arg.cumulativeAmountStroops), seq: 1 });
            fs.writeFileSync(f2.dbPath, JSON.stringify(db), { mode: 0o600 });
            return {
              txHash: "sim-close-parent",
              value: { channelId: BigInt(c.id), status: "SettledHonest", deposit: 20_000_000n, expiryLedger: 800 },
            };
          };
          return mockModelRecord;
        };

        await assert.rejects(() => startStarcastProxy(cfg), /dropped only first confirmation poll/);
        assert.equal(f2.pendingFiles(), 1);

        const childB = await f2.launch();
        assert.equal(childB.ready, true, childB.error);
        assert.equal((await childB.chat!()).http, 200);
        assert.equal(f2.pendingFiles(), 0);

        const parentC = await startStarcastProxy(cfg);
        try {
          assert.notEqual(
            parentC.session.getStatusSnapshot().channel_id,
            childB.id,
            "parent retry must not resurrect deleted pending record from stale memory",
          );
          await parentC.session.close();
          const closeB = await childB.close!();
          assert.equal(closeB.settled_paid_usdc, "0.0004");
        } finally {
          await parentC.shutdown();
          await childB.stop();
        }
      } finally {
        await f2.cleanup();
      }
    }

    // -----------------------------------------------------------------------
    // 12c. P1 #3 & P2 #4: Stable network identity across RPC URLs + token mismatch
    // -----------------------------------------------------------------------
    {
      const rpcUrl = "https://rpc-a.example.invalid";
      for (const mode of ["trailing-slash", "backup", "token-changed", "token-explicit"] as const) {
        const f = makeLiveFixture(true);
        try {
          const first = await f.launch(null, { rpc: rpcUrl });
          assert.equal(first.ready, false);
          const origCh = f.ledger().channels[0];
          const opts: { rpc?: string; token?: string } = {
            rpc: mode === "backup" ? "https://rpc-b.example.invalid" : mode === "trailing-slash" ? `${rpcUrl}/` : rpcUrl,
          };
          if (mode.startsWith("token-")) {
            opts.token = "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4";
          }
          const second = await f.launch(mode === "token-explicit" ? origCh.hash : null, opts);
          const db = f.ledger();
          if (mode === "trailing-slash" || mode === "backup") {
            assert.equal(second.ready, true, `${mode}: ${second.error}`);
            assert.equal(second.id, origCh.id);
            assert.equal(db.channels.length, 1, `${mode}: must not fund duplicate channel`);
            assert.equal(f.pendingFiles(), 0);
          } else if (mode === "token-changed") {
            assert.equal(second.ready, true, second.error);
            assert.notEqual(second.id, origCh.id);
            const chosen = db.channels.find((c) => c.id === second.id)!;
            assert.equal(chosen.token, opts.token, "must open channel with requested token");
          } else {
            assert.equal(second.ready, false, "token-explicit must reject changed token contract");
            assert.match(second.error || "", /token contract/i);
          }
          await second.stop();
        } finally {
          await f.cleanup();
        }
      }
    }

    // -----------------------------------------------------------------------
    // 12d. P2 #5: Rejected explicit resume never poisons subsequent launches
    // -----------------------------------------------------------------------
    {
      for (const scenario of ["closed-hash", "unknown-hash"] as const) {
        const f = makeLiveFixture();
        try {
          const a = await f.launch();
          assert.equal(a.ready, true, a.error);
          const hash = String(a.snap!.opened_tx_hash);
          assert.equal((await a.close!()).settlement_state, "settled_honest");
          await a.stop();
          assert.equal(f.pendingFiles(), 0);

          const tried =
            scenario === "closed-hash" ? hash : hash.slice(0, -1) + (hash.endsWith("7") ? "6" : "7");
          const b = await f.launch(tried);
          assert.equal(b.ready, false);
          await b.stop();
          assert.equal(f.pendingFiles(), 0, `${scenario}: failed explicit resume must leave 0 pending files`);

          const c = await f.launch();
          assert.equal(c.ready, true, `${scenario}: next ordinary launch must succeed: ${c.error}`);
          await c.stop();
        } finally {
          await f.cleanup();
        }
      }
    }

    // -----------------------------------------------------------------------
    // 12e. P2 #6: Fast client clock cannot accept pruned ledger history
    // -----------------------------------------------------------------------
    {
      const clock = Date;
      const wall = Math.floor(clock.now() / 1000);
      const atLedger = (n: number) => wall + 5 * (n - 100);
      const latest = 17_400;
      const ahead = 20;
      let now = wall + ahead;
      const fakeDate = class extends clock {
        constructor(...args: unknown[]) {
          if (args.length) {
            super(...(args as [string | number | Date]));
          } else {
            super(now * 1000);
          }
        }
        static override now(): number {
          return now * 1000;
        }
      };
      const histStateDir = fs.mkdtempSync(path.join(os.tmpdir(), "starcast-test12-hist-"));
      process.env.STARCAST_STATE_DIR = histStateDir;
      const client = Keypair.random();
      const submittedLedgers: Array<{ hash: string; seq: string }> = [];
      let dropFirst = true;

      StellarMppClient.prototype.getOpmlModel = async function () {
        const self = this as unknown as Record<string, unknown>;
        self.server = {
          getAccount: async (pk: string) => new Account(pk, String(781 + submittedLedgers.length)),
          simulateTransaction: async () => ({
            _parsed: true,
            events: [],
            id: "1",
            latestLedger: submittedLedgers.length ? latest : 100,
            minResourceFee: "100",
            result: { auth: [], retval: nativeToScVal(0, { type: "u32" }) },
            transactionData: new SorobanDataBuilder(),
          }),
          sendTransaction: async (tx: { hash: () => Buffer; sequence: string }) => {
            const hash = Buffer.from(tx.hash()).toString("hex");
            submittedLedgers.push({ hash, seq: tx.sequence });
            return { status: "PENDING", hash };
          },
          getTransaction: async () => {
            if (dropFirst) {
              dropFirst = false;
              throw new Error("lost only first confirmation");
            }
            // Pruned history: oldestLedger = 102 > preBroadcastLedger (100),
            // even though oldestLedgerCloseTime (wall+10) <= fast client submittedAt (wall+20)!
            return {
              status: rpc.Api.GetTransactionStatus.NOT_FOUND,
              latestLedger: latest,
              latestLedgerCloseTime: String(atLedger(latest)),
              oldestLedger: 102,
              oldestLedgerCloseTime: String(atLedger(102)),
            };
          },
        };
        return mockModelRecord;
      };

      const cfg = {
        port: 0,
        providerUrl: baseUrl,
        walletSecret: client.secret(),
        eagerOpen: true,
        budgetUsdc: 2,
        logger: () => {},
      };
      try {
        globalThis.Date = fakeDate as unknown as DateConstructor;
        await assert.rejects(() => startStarcastProxy(cfg), /lost only first confirmation/);
        now = atLedger(latest) + ahead;
        await assert.rejects(
          () => startStarcastProxy(cfg),
          /may or may not have funded a channel/i,
          "fast client clock must not bypass oldestLedger <= preBroadcastLedger coverage check",
        );
        assert.equal(submittedLedgers.length, 1, "must not submit a duplicate open_channel");
      } finally {
        globalThis.Date = clock;
        fs.rmSync(histStateDir, { recursive: true, force: true });
      }
    }

    // -----------------------------------------------------------------------
    // 12f. P2 #7: Unwritable pending-opens fails BEFORE broadcast
    // -----------------------------------------------------------------------
    {
      const f = makeLiveFixture(true);
      try {
        fs.writeFileSync(path.join(f.dir, "pending-opens"), "blocking-file");
        const first = await f.launch();
        assert.equal(first.ready, false);
        assert.match(first.output, /pending-opens|ENOTDIR|EEXIST/i);
        assert.equal(f.ledger().channels.length, 0, "must not broadcast open_channel when storage fails");

        fs.unlinkSync(path.join(f.dir, "pending-opens"));
        const second = await f.launch();
        assert.equal(second.ready, false); // drops first poll now
        assert.equal(f.ledger().channels.length, 1);
        const third = await f.launch();
        assert.equal(third.ready, true, third.error);
        assert.equal(f.ledger().channels.length, 1, "writable storage recovers single channel");
        await third.stop();
      } finally {
        await f.cleanup();
      }
    }

    // -----------------------------------------------------------------------
    // 12g. P2 #8: Close refresh transitions to ClosingPending & then SettledHonest
    // -----------------------------------------------------------------------
    {
      const refreshStateDir = fs.mkdtempSync(path.join(os.tmpdir(), "starcast-test12-refresh-"));
      process.env.STARCAST_STATE_DIR = refreshStateDir;
      StellarMppClient.prototype.getOpmlModel = async () => mockModelRecord;
      const chId = BigInt(Math.floor(Math.random() * 1e9) + 1);
      StellarMppClient.prototype.openChannel = async () => ({
        channelId: chId,
        ledger: 100,
        txHash: "sim-open-refresh",
      });

      const proxy = await startStarcastProxy({
        port: 0,
        providerUrl: baseUrl,
        walletSecret: Keypair.random().secret(),
        budgetUsdc: 2,
        allowUnauthenticatedTopUp: true,
        logger: () => {},
      });
      const s = proxy.session;
      const st = s.stellar as unknown as Record<string, unknown>;
      const channel: StreamChannelRecord = {
        channelId: chId,
        client: s.clientKeypair.publicKey(),
        clientEd25519PkHex: "",
        provider: s.providerAddress,
        token: TESTNET_DEFAULTS.tokenContractId,
        modelSlot: 3,
        deposit: 20_000_000n,
        pricePerToken: 1000n,
        challengeWindowLedgers: 60,
        expiryLedger: 500,
        openedAtMs: 1_700_000_000_000n,
        status: "Open",
        claimedTokens: 0n,
        claimedAmount: 0n,
        voucherSeq: 0n,
        opmlJobId: 0n,
        closeInitiatedLedger: 0,
        closedAtMs: 0n,
      };
      let readIdx = 0;
      st.executeCall = async ({
        parser,
        onSubmitted,
      }: {
        parser: (v: unknown) => unknown;
        onSubmitted?: (h: string) => void;
      }) => {
        onSubmitted?.("confirmed-topup-refresh");
        channel.deposit += 20_000_000n;
        return { value: parser(undefined), txHash: "confirmed-topup-refresh", ledger: 112 };
      };
      st.getChannel = async () => {
        const stale = readIdx === 0 || readIdx === 1;
        readIdx++;
        return { ...channel, deposit: stale ? 20_000_000n : channel.deposit };
      };

      const post = async (subpath: string, body: Record<string, unknown> = {}) => {
        const r = await origFetch(`${proxy.baseUrl}/v1/${subpath}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
        return { http: r.status, body: (await r.json()) as Record<string, unknown> };
      };

      try {
        assert.equal(
          (await post("chat/completions", { model: "starcast", max_tokens: 4, messages: [{ role: "user", content: "Hello" }] })).http,
          200,
        );
        assert.equal((await post("mpp/topup", { extra_usdc: 2 })).http, 502);

        const c1 = await post("mpp/close");
        assert.equal(c1.body.settlement_state, "pending_provider_close");

        channel.status = "ClosingPending";
        channel.claimedTokens = 4n;
        channel.claimedAmount = 4000n;
        channel.voucherSeq = 1n;
        channel.opmlJobId = 33n;
        const c2 = await post("mpp/close");
        assert.equal(c2.body.settlement_state, "closing_pending", "refresh must transition to closing_pending");
        assert.equal(s.getStatusSnapshot().pending_topup_sync_tx, null);
        assert.equal(s.getStatusSnapshot().settlement_state, "closing_pending");

        channel.status = "SettledHonest";
        const c3 = await post("mpp/close");
        assert.equal(c3.body.settlement_state, "settled_honest", "third close must refresh to settled_honest");
        assert.equal(c3.body.settled_on_chain, true);
        assert.equal(c3.body.settled_refund_usdc, "3.9996");
      } finally {
        await proxy.shutdown();
        fs.rmSync(refreshStateDir, { recursive: true, force: true });
      }
    }

    console.log(
      "  PASS: All 8 sixth-review voucher resume, cross-process lease, identity, explicit isolation, clock-skew, strict persistence, and close-refresh scenarios verified!",
    );
  } finally {
    if (origStateDir === undefined) {
      delete process.env.STARCAST_STATE_DIR;
    } else {
      process.env.STARCAST_STATE_DIR = origStateDir;
    }
    fs.rmSync(fixtureWorkDir, { recursive: true, force: true });
    globalThis.fetch = origFetch;
    StellarMppClient.prototype.getOpmlModel = origGetOpmlModel;
    StellarMppClient.prototype.openChannel = origOpenChannel;
    serverProc.kill("SIGTERM");
  }
}

// ---------------------------------------------------------------------------
// Test 13: Seventh-Review Upgrade, Leases, Restart & Write-Resilience Suite
//   13a. P1 #1: Legacy 7-field pending-open upgrade adoption (and mismatched token isolation)
//   13b. P1 #2: Lazy explicit `--resume-open-tx` retries (busy/released/token/settled)
//   13c. P1 #3 & P2 #10: Unknown accounting persistence (unknown-twice, unknown-then-online,
//        fresh-empty refusal) + fresh-local gateway restart restoration via `prior_voucher`
//   13d. P1 #4: Serialized cross-process lease mutex under forced creation & stale-lock races
//   13e. P1 #5: Restarted top-up reconciliation (dropSync & dropPoll x sync_only & retry)
//   13f. P1 #6: Restart preserves recorded turns & active dispute guard (blocks honest close)
//   13g. P1 #7: Unreadable (EACCES) & truncated (SyntaxError) pending-open records fail closed
//   13h. P2 #8: Lazy recovery reconciles restored pendingFinalVoucherCandidate on Turn 1
//   13i. P2 #9: Interim zero-trace voucher & unvouchered delivery gap refuse chat & close
//   13j. P2 #11: Failed first checkpoint releases channel lease & allows immediate recovery
//   13k. P2 #12: Pre-POST candidate write failure keeps accurate reason; post-ACK write failure
//        returns 200 on paid turn and settles cleanly
// ---------------------------------------------------------------------------
async function testSeventhReviewUpgradeLeasesRestartAndWriteResilienceSuite(): Promise<void> {
  console.log(
    "[Test 13] Upgrade adoption, explicit retries, unknown/fresh gateway, lease races, top-up/dispute restarts, strict records, lazy/interim/write/startup resilience...",
  );

  const pythonBin = findPython();
  const portA = 18800 + Math.floor(Math.random() * 500);
  const portB = portA + 1;
  const baseUrl = `http://127.0.0.1:${portA}`;
  const backupUrl = `http://127.0.0.1:${portB}`;

  const spawnGateway = (port: number) =>
    spawn(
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
          MPP_MOCK_MODE: "1", MPP_PRICE_PER_TOKEN_STROOPS: String(ARITHMETIC_PRICE),
          MPP_MOCK_TOKEN_DELAY_MS: "2",
          MPP_CHANNEL_CONTRACT_ID: TESTNET_DEFAULTS.mppChannelId,
          OPML_JUDGE_V2_ID: TESTNET_DEFAULTS.opmlJudgeV2Id,
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );

  const serverA = spawnGateway(portA);
  const serverB = spawnGateway(portB);
  const origFetch = globalThis.fetch;
  const origGetOpmlModel = StellarMppClient.prototype.getOpmlModel;
  const origStateDir = process.env.STARCAST_STATE_DIR;
  const fixtureWorkDir = fs.mkdtempSync(path.join(os.tmpdir(), "starcast-test13-fixture-"));
  const fixtureModulePath = path.join(fixtureWorkDir, "fixture-r7.mjs");

  fs.writeFileSync(
    fixtureModulePath,
    `import assert from "node:assert/strict";
import fs, { readFileSync, writeFileSync } from "node:fs";
import { Account, SorobanDataBuilder, nativeToScVal, scValToNative, rpc } from "${path.join(CLI_DIR, "node_modules/@stellar/stellar-sdk/lib/esm/index.js").replaceAll("\\", "/")}";
import { StellarMppClient } from "${path.join(CLI_DIR, "dist/stellar.js").replaceAll("\\", "/")}";
import { StellarMppClient as TestStellarMppClient } from "${path.join(__dirname, "stellar.js").replaceAll("\\", "/")}";
import { fetchMppInfo } from "${path.join(CLI_DIR, "dist/mpp.js").replaceAll("\\", "/")}";
import { signVoucher } from "${path.join(CLI_DIR, "dist/voucher.js").replaceAll("\\", "/")}";

const options = JSON.parse(process.env.R7_OPTIONS || "{}");
const stateBase = process.env.STARCAST_STATE_DIR;
const src = process.env.PROBE_PROVIDER;
const dbPath = process.env.PROBE_LEDGER;
const read = () => JSON.parse(readFileSync(dbPath, "utf8"));
const save = (db) => writeFileSync(dbPath, JSON.stringify(db), { mode: 0o600 });

let held = false;
function hold() {
  if (held) return;
  held = true;
  fs.writeFileSync(stateBase + "/held", "1");
  const view = new Int32Array(new SharedArrayBuffer(4));
  const end = Date.now() + 15000;
  while (!fs.existsSync(stateBase + "/go") && Date.now() < end) {
    Atomics.wait(view, 0, 0, 10);
  }
}

if (options.pause === "stale") {
  const origRead = fs.readFileSync;
  fs.readFileSync = function (p, ...args) {
    const data = origRead.call(this, p, ...args);
    if (String(p).endsWith(".lock")) hold();
    return data;
  };
}
if (options.pause === "creation") {
  const origWrite = fs.writeFileSync;
  fs.writeFileSync = function (p, ...args) {
    const out = origWrite.call(this, p, ...args);
    if (String(p).includes("/channel-leases/") && String(p).includes(".lock.") && String(p).endsWith(".tmp")) {
      hold();
    }
    return out;
  };
}
if (options.pause === "candidate" || options.pause === "committed") {
  const origWrite = fs.writeFileSync;
  fs.writeFileSync = function (p, data, ...args) {
    if (String(p).includes("/channel-state/")) {
      const cp = JSON.parse(String(data));
      if (options.pause === "candidate" && cp.pendingFinalVoucherCandidate) hold();
      if (options.pause === "committed" && cp.latestFinalVoucher && !cp.pendingFinalVoucherCandidate) hold();
    }
    return origWrite.call(this, p, data, ...args);
  };
}

const origFetch = globalThis.fetch;
globalThis.fetch = async (url, ...args) => {
  if (options.blockChannelStatus && String(url).includes("/api/mpp/channel/")) {
    throw new Error("simulated gateway channel status offline");
  }
  if (options.pause === "beforePost" && String(url) === src + "/api/mpp/voucher") {
    const body = JSON.parse(args[0].body);
    if (body.trace_root_hex !== "0".repeat(64)) hold();
  }
  if (options.dropSync && String(url) === src + "/api/mpp/channel/topup") {
    const db = read();
    if (!db.syncDropped) {
      db.syncDropped = true;
      save(db);
      return new Response("offline", { status: 503 });
    }
  }
  const r = await origFetch(url, ...args);
  if (String(url) === src + "/api/mpp/voucher") {
    const ack = await r.clone().json();
    if (ack.is_final_settlement_voucher) {
      const db = read();
      db.verified.push({ tokens: ack.cumulative_tokens, amount: ack.cumulative_amount_stroops, seq: ack.voucher_seq });
      save(db);
    }
  }
  return r;
};

const info = await fetchMppInfo(src);
if (process.env.PROBE_PUSH_ARGV !== "0") {
  process.argv.push("--wallet", process.env.PROBE_WALLET, "--provider-wallet", process.env.PROBE_SIGNER);
}
const toRecord = (c) => ({
  channelId: BigInt(c.id), status: c.status, client: c.source, provider: c.provider, modelSlot: c.model,
  pricePerToken: BigInt(c.price), deposit: BigInt(Math.round(c.budget * 1e7)), expiryLedger: 800,
  claimedAmount: BigInt(c.amount), claimedTokens: BigInt(c.tokens), voucherSeq: BigInt(c.seq), opmlJobId: 0n, token: c.token
});

if (process.env.PROBE_TOKEN) {
  // The operator moved both sides to another token: the gateway advertises it too.
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const res = await realFetch(url, init);
    if (!String(url).startsWith(process.env.PROBE_PROVIDER)) return res;
    if (!String(url).endsWith("/api/mpp/info") && res.status !== 402) return res;
    const text = (await res.text()).replaceAll(${JSON.stringify(TESTNET_DEFAULTS.tokenContractId)}, process.env.PROBE_TOKEN);
    const headers = { "content-type": "application/json" };
    if (res.headers.get("www-authenticate")) headers["www-authenticate"] = res.headers.get("www-authenticate");
    return new Response(text, { status: res.status, headers });
  };
}
StellarMppClient.prototype.getPaymentBalance = async () => 10n ** 13n;
StellarMppClient.prototype.getJudgeConfig = async () => null;
StellarMppClient.prototype.getOpmlModel = async function () {
  this.server = {
    getAccount: async (pk) => {
      const db = read();
      return new Account(pk, String(781 + db.channels.length + (db.topups?.length ?? 0)));
    },
    simulateTransaction: async () => ({
      _parsed: true, events: [], id: "1", latestLedger: 100, minResourceFee: "100",
      result: { auth: [], retval: nativeToScVal(0, { type: "u32" }) }, transactionData: new SorobanDataBuilder()
    }),
    sendTransaction: async (tx) => {
      const db = read();
      const inv = tx.operations[0].func.invokeContract;
      const hash = Buffer.from(tx.hash()).toString("hex");
      const args = inv.args.map((a) => scValToNative(a));
      if (String(inv.functionName) === "top_up") {
        const c = db.channels.find((x) => x.id === Number(args[0]));
        assert.ok(c);
        db.topups ??= [];
        if (!db.topups.find((t) => t.hash === hash)) {
          c.budget += Number(args[1]) / 1e7;
          db.topups.push({ hash, id: c.id, deposit: c.budget });
        }
        save(db);
        return { status: "PENDING", hash };
      }
      if (!db.channels.find((c) => c.hash === hash)) {
        db.channels.push({
          hash, id: db.start + db.channels.length, source: tx.source,
          provider: String(args[2]), token: String(args[3]), model: args[4], price: Number(args[6]),
          sequence: tx.sequence, budget: 2, status: "Open", tokens: 0, amount: 0, seq: 0
        });
      }
      save(db);
      return { status: "PENDING", hash };
    },
    getTransaction: async (hash) => {
      const db = read();
      const c = db.channels.find((x) => x.hash === hash) ?? db.topups?.find((t) => t.hash === hash);
      db.lookups.push(hash);
      if (options.dropPoll && db.topups?.some((t) => t.hash === hash) && !db.pollDropped) {
        db.pollDropped = true;
        save(db);
        throw new Error("topup confirmation offline");
      }
      if (db.drop) { db.drop = false; save(db); throw new Error("dropped only first confirmation poll"); }
      save(db);
      if (!c) {
        return {
          status: rpc.Api.GetTransactionStatus.NOT_FOUND, latestLedger: 103, oldestLedger: 40,
          latestLedgerCloseTime: Math.floor(Date.now() / 1000) + 300,
          oldestLedgerCloseTime: Math.floor(Date.now() / 1000) - 120
        };
      }
      return { status: rpc.Api.GetTransactionStatus.SUCCESS, ledger: 102, returnValue: nativeToScVal(BigInt(c.id), { type: "u64" }) };
    },
  };
  if (options.jobFault) {
    this.submitInference = async (arg) => {
      const db = read();
      db.jobs = (db.jobs ?? 0) + 1;
      save(db);
      arg.onSubmitted?.("simulated-job");
      return { jobId: BigInt(db.jobs), txHash: "simulated-job" };
    };
    this.initiateClose = async () => {
      throw new Error("RPC unavailable before initiateClose");
    };
  }
  this.getChannel = async (id) => {
    const c = read().channels.find((x) => x.id === Number(id));
    assert.ok(c);
    return toRecord(c);
  };
  this.cooperativeClose = async (arg) => {
    const db = read();
    const c = db.channels.find((x) => x.id === Number(arg.channelId));
    assert.ok(c);
    assert.equal(c.status, "Open");
    const sig = signVoucher(arg.clientSigner, {
      channelId: arg.channelId, voucherSeq: arg.voucherSeq, cumulativeTokens: arg.cumulativeTokens,
      cumulativeAmount: arg.cumulativeAmountStroops, traceRootHex: arg.traceRootHex, responseHashHex: arg.responseHashHex,
      voucherVersion: info.voucher_version ?? 1, networkPassphrase: this.config.networkPassphrase, channelContractId: this.config.mppChannelId
    });
    assert.equal(arg.clientSigHex, sig.signatureHex);
    db.closedVoucher = { trace: arg.traceRootHex, response: arg.responseHashHex, sig: arg.clientSigHex };
    Object.assign(c, { status: "SettledHonest", seq: Number(arg.voucherSeq), amount: Number(arg.cumulativeAmountStroops), tokens: Number(arg.cumulativeTokens) });
    db.closes.push({ id: c.id, tokens: c.tokens, amount: c.amount, seq: c.seq });
    save(db);
    return { txHash: "sim-close", value: toRecord(c) };
  };
  return { modelSlot: 3, modelId: info.model_id, numLayers: 48, dModel: 2048, quantScheme: 1, modelWeightsRootHex: info.weights_root, minStake: 100000000n };
};
if (TestStellarMppClient !== StellarMppClient) {
  TestStellarMppClient.prototype.getOpmlModel = StellarMppClient.prototype.getOpmlModel;
}
`,
  );

  interface R7Handle {
    ready: boolean;
    id?: number;
    snap?: Record<string, unknown>;
    error?: string;
    output: string;
    stop: (signal?: NodeJS.Signals) => Promise<void>;
    call?: (subpath: string, body?: Record<string, unknown>) => Promise<{ http: number; [k: string]: unknown }>;
    chat?: (maxTokens?: number) => Promise<{ http: number; [k: string]: unknown }>;
    close?: () => Promise<{ http: number; [k: string]: unknown }>;
    status?: () => Promise<{ http: number; [k: string]: unknown }>;
  }

  interface R7LaunchOpts {
    lazy?: boolean;
    token?: string;
    fresh?: boolean;
    blockChannelStatus?: boolean;
    pause?: string;
    dropSync?: boolean;
    dropPoll?: boolean;
    fraud?: boolean;
    jobFault?: boolean;
  }

  function makeR7Fixture(drop = false) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "starcast-test13-case-"));
    const dbPath = path.join(dir, "rpc.json");
    const wallet = Keypair.random();
    const signer = Keypair.random();
    const children = new Set<R7Handle>();
    fs.writeFileSync(
      dbPath,
      JSON.stringify({
        drop,
        start: Math.floor(Math.random() * 1e9) + 100,
        channels: [],
        lookups: [],
        verified: [],
        closes: [],
        topups: [],
      }),
      { mode: 0o600 },
    );
    const ledger = () =>
      JSON.parse(fs.readFileSync(dbPath, "utf8")) as {
        channels: Array<{ hash: string; id: number; budget: number; status: string }>;
        lookups: string[];
        verified: Array<{ tokens: number; amount: number; seq: number }>;
        closes: Array<{ id: number; tokens: number; amount: number; seq: number }>;
        topups: Array<{ hash: string; id: number; deposit: number }>;
        closedVoucher?: { trace: string; response: string; sig: string };
      };
    const pendingFiles = () => {
      const p = path.join(dir, "pending-opens");
      return fs.existsSync(p) && fs.statSync(p).isDirectory()
        ? fs.readdirSync(p).filter((n) => n.endsWith(".json")).length
        : 0;
    };
    const waitBarrier = async () => {
      const end = Date.now() + 8000;
      while (!fs.existsSync(path.join(dir, "held")) && Date.now() < end) {
        await new Promise((r) => setTimeout(r, 12));
      }
      assert.ok(fs.existsSync(path.join(dir, "held")), "expected child to pause at barrier");
    };
    const releaseBarrier = () => fs.writeFileSync(path.join(dir, "go"), "1");
    const launch = async (
      hash: string | null = null,
      opts: R7LaunchOpts = {},
    ): Promise<R7Handle> => {
      const provider = opts.fresh ? backupUrl : baseUrl;
      const argv = [
        "--import",
        fixtureModulePath,
        CLI_ENTRY,
        "v1-proxy",
        "--provider",
        provider,
        "--port",
        "0",
        ...(opts.lazy ? [] : ["--eager-open"]),
        ...(opts.fraud ? ["--simulate-fraud"] : []),
        "--budget",
        "2",
        "--allow-unauthenticated-topup",
        "--no-color",
      ];
      if (hash !== null) argv.push("--resume-open-tx", hash);
      if (opts.token) argv.push("--token-contract", opts.token);
      const child = spawn(process.execPath, argv, {
        cwd: CLI_DIR,
        env: {
          ...process.env,
          STARCAST_STATE_DIR: dir,
          PROBE_PROVIDER: provider,
          PROBE_TOKEN: opts.token ?? "",
          PROBE_LEDGER: dbPath,
          PROBE_WALLET: wallet.secret(),
          PROBE_SIGNER: signer.secret(),
          R7_OPTIONS: JSON.stringify(opts),
        },
      });
      let output = "";
      let ready = false;
      let setReady!: (val: string | null) => void;
      let setDone!: () => void;
      const running = new Promise<string | null>((r) => {
        setReady = r;
      });
      const finished = new Promise<void>((r) => {
        setDone = r;
      });
      const timeout = setTimeout(() => child.kill("SIGKILL"), 15_000);
      const stop = async (signal: NodeJS.Signals = "SIGTERM") => {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill(signal);
        }
        await finished;
      };
      for (const stream of [child.stdout, child.stderr]) {
        stream.on("data", (chunk: Buffer) => {
          output += chunk.toString();
          const m = output.match(/PROXY READY\s+: (http:\/\/127\.0\.0\.1:\d+)\/v1/);
          if (!ready && m) {
            ready = true;
            clearTimeout(timeout);
            setReady(m[1]);
          }
        });
      }
      child.on("error", () => {
        setReady(null);
        setDone();
      });
      child.on("close", () => {
        clearTimeout(timeout);
        setDone();
        setReady(null);
      });
      const base = await running;
      if (!base) {
        await finished;
        const errLine = output.trim().split("\n").at(-1) || "";
        return { ready: false, error: errLine, output, stop };
      }
      const call = async (
        subpath: string,
        body?: Record<string, unknown>,
      ): Promise<{ http: number; [k: string]: unknown }> => {
        const r = await origFetch(
          `${base}/v1/${subpath}`,
          body === undefined
            ? {}
            : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) },
        );
        return { http: r.status, ...((await r.json()) as Record<string, unknown>) };
      };
      const status = () => call("mpp/status");
      const close = () => call("mpp/close", {});
      const chat = (maxTokens = 4) =>
        call("chat/completions", {
          model: "starcast",
          messages: [{ role: "user", content: "Hello" }],
          max_tokens: maxTokens,
        });
      const snap = await status();
      const handle: R7Handle = {
        ready: true,
        id: snap.channel_id === null ? undefined : Number(snap.channel_id),
        snap,
        output,
        stop,
        call,
        chat,
        close,
        status,
      };
      children.add(handle);
      return handle;
    };
    const cleanup = async () => {
      for (const h of children) {
        await h.stop("SIGKILL");
      }
      fs.rmSync(dir, { recursive: true, force: true });
    };
    return { dir, dbPath, wallet, signer, ledger, pendingFiles, waitBarrier, releaseBarrier, launch, cleanup };
  }

  try {
    await waitForServer(baseUrl);
    await waitForServer(backupUrl);

    // 13a. P1 #1: Legacy 7-field pending-open record adopted cleanly without duplicate deposit
    {
      const f = makeR7Fixture(true);
      try {
        const first = await f.launch();
        assert.equal(first.ready, false);
        assert.equal(f.pendingFiles(), 1);
        const c = f.ledger().channels[0];
        const recPath = path.join(f.dir, "pending-opens", `${c.hash}.json`);
        const rec = JSON.parse(fs.readFileSync(recPath, "utf8")) as Record<string, unknown>;
        // Rewrite registryKey to legacy 7-field format (799d419)
        rec.registryKey = [
          TESTNET_DEFAULTS.rpcUrl,
          TESTNET_DEFAULTS.mppChannelId,
          f.wallet.publicKey(),
          f.signer.publicKey(),
          "3",
          "20000000",
          "1000",
        ].join("|");
        fs.writeFileSync(recPath, JSON.stringify(rec), { mode: 0o600 });

        // Mismatched token must fail recovery WITHOUT corrupting the legacy record
        const badTok = await f.launch(null, {
          token: "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4",
        });
        assert.equal(badTok.ready, false);
        assert.equal(f.ledger().channels.length, 1);

        // Matching config adopts the legacy 7-field record and recovers the single channel
        const resumed = await f.launch();
        assert.equal(resumed.ready, true, resumed.error);
        assert.equal(resumed.id, c.id);
        assert.equal(f.ledger().channels.length, 1);
        assert.equal(f.pendingFiles(), 0);
        await resumed.stop();
      } finally {
        await f.cleanup();
      }
    }

    // 13b. P1 #2: Lazy explicit --resume-open-tx retries never fall through to openChannel
    for (const mode of ["busy", "released", "token", "settled"] as const) {
      const f = makeR7Fixture();
      try {
        const a = await f.launch();
        assert.equal(a.ready, true, a.error);
        if (mode === "settled") {
          await a.close!();
          await a.stop();
        }
        if (mode === "token") {
          await a.stop("SIGKILL");
        }
        const b = await f.launch(String(a.snap!.opened_tx_hash), {
          lazy: true,
          ...(mode === "token"
            ? { token: "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4" }
            : {}),
        });
        assert.equal(b.ready, true, b.error);
        const turn1 = await b.chat!();
        assert.equal(turn1.http, 502, `explicit mode=${mode} first chat must fail`);
        const s1 = await b.status!();
        assert.equal(Boolean(s1.pending_open_tx), true, `explicit mode=${mode} must keep pending_open_tx`);
        if (mode === "released") {
          await a.stop("SIGKILL");
        }
        const turn2 = await b.chat!();
        const s2 = await b.status!();
        assert.equal(f.ledger().channels.length, 1, `explicit mode=${mode} must never fund a duplicate channel`);
        if (mode === "released") {
          assert.equal(turn2.http, 200, "released mode must recover original channel after owner exits");
          assert.equal(s2.channel_id, a.id);
        } else {
          assert.equal(turn2.http, 502, `explicit mode=${mode} retry must keep failing without fallback`);
          assert.equal(s2.channel_id, null);
        }
        await b.stop();
        await a.stop();
      } finally {
        await f.cleanup();
      }
    }

    // 13c. P1 #3 & P2 #10: Unknown accounting persistence + fresh-empty refusal + fresh-local prior_voucher
    for (const mode of ["unknown-twice", "unknown-then-online", "fresh-empty", "fresh-local"] as const) {
      const f = makeR7Fixture();
      try {
        const a = await f.launch();
        assert.equal(a.ready, true, a.error);
        assert.equal((await a.chat!()).http, 200);
        const h = String(a.snap!.opened_tx_hash);
        await a.stop("SIGKILL");

        if (mode !== "fresh-local") {
          fs.renameSync(path.join(f.dir, "channel-state"), path.join(f.dir, "unmounted"));
        }
        const b = await f.launch(h, {
          blockChannelStatus: mode.startsWith("unknown"),
          fresh: mode.startsWith("fresh"),
        });
        assert.equal(b.ready, true, b.error);

        if (mode === "fresh-local") {
          assert.equal(b.snap!.ok, true);
          assert.equal(b.snap!.cumulative_tokens, 4);
          assert.equal((await b.chat!()).http, 200, "fresh-local Turn 1 must restore via prior_voucher");
          assert.equal((await b.chat!()).http, 200, "fresh-local Turn 2 must succeed");
          const closed = await b.close!();
          assert.equal(closed.http, 200);
          assert.equal(closed.settled_paid_usdc, "0.0012");
          await b.stop();
        } else if (mode === "fresh-empty") {
          assert.equal(b.snap!.ok, false);
          assert.equal((await b.close!()).http, 500, "fresh-empty must refuse zero-token close");
          assert.equal(f.ledger().closes.length, 0);
          await b.stop();
        } else {
          assert.equal(b.snap!.ok, false);
          assert.equal((await b.close!()).http, 500);
          await b.stop("SIGKILL");
          const c = await f.launch(h, { blockChannelStatus: mode === "unknown-twice" });
          assert.equal(c.ready, true, c.error);
          const second = await c.close!();
          if (mode === "unknown-twice") {
            assert.equal(second.http, 500, "unknown-twice must still refuse zero-token close on second restart");
            assert.equal(f.ledger().closes.length, 0);
          } else {
            assert.equal(second.http, 200, "unknown-then-online must reconcile against online gateway");
            assert.equal(second.settled_paid_usdc, "0.0004");
          }
          await c.stop();
        }
      } finally {
        await f.cleanup();
      }
    }

    // 13d. P1 #4: Serialized cross-process lease mutex under forced creation & stale races
    for (const pauseMode of ["creation", "stale"] as const) {
      const f = makeR7Fixture();
      try {
        const a = await f.launch();
        assert.equal(a.ready, true, a.error);
        const h = String(a.snap!.opened_tx_hash);
        await a.stop("SIGKILL");

        const pB = f.launch(h, { pause: pauseMode });
        await f.waitBarrier();
        const c = await f.launch(h);
        f.releaseBarrier();
        const b = await pB;

        assert.equal(b.ready, true, `lease ${pauseMode}: owner B must acquire lease`);
        assert.equal(c.ready, false, `lease ${pauseMode}: competing process C must be rejected`);
        assert.equal((await b.chat!()).http, 200);
        const closed = await b.close!();
        assert.equal(closed.http, 200);
        assert.equal(closed.settled_paid_usdc, "0.0004");
        assert.equal(f.ledger().closes.length, 1);
        await b.stop();
        await c.stop();
      } finally {
        await f.cleanup();
      }
    }

    // 13e. P1 #5: Restarted top-up reconciliation (dropSync & dropPoll x sync_only & retry)
    for (const failure of ["dropSync", "dropPoll"] as const) {
      for (const syncOnly of [true, false]) {
        const f = makeR7Fixture();
        try {
          const a = await f.launch(null, { [failure]: true });
          assert.equal(a.ready, true, a.error);
          assert.equal((await a.chat!()).http, 200);
          const first = await a.call!("mpp/topup", { extra_usdc: 1 });
          assert.equal(first.http, 502);
          const prev = await a.status!();
          assert.ok(prev.pending_topup_sync_tx);
          await a.stop("SIGKILL");

          const b = await f.launch(String(prev.opened_tx_hash));
          assert.equal(b.ready, true, b.error);
          assert.ok(b.snap!.pending_topup_sync_tx, `${failure} syncOnly=${syncOnly}: must restore pending_topup_sync_tx`);
          const retry = await b.call!(
            "mpp/topup",
            syncOnly ? { sync_only: true } : { extra_usdc: 1 },
          );
          assert.equal(retry.http, 200, `${failure} syncOnly=${syncOnly}: retry must succeed`);
          assert.equal(retry.retried_sync_only, true);
          const db = f.ledger();
          assert.equal(db.channels[0].budget, 3, "must stay at 3 USDC without double top-up");
          assert.equal(new Set(db.topups.map((t) => t.hash)).size, 1);
          const gwSnap = (await fetchMppChannelStatus(baseUrl, Number(b.id), f.wallet)) as {
            deposit_stroops: number;
          };
          assert.equal(gwSnap.deposit_stroops, 30_000_000);
          await b.stop();
        } finally {
          await f.cleanup();
        }
      }
    }

    // 13f. P1 #6: Restart preserves recorded turns & active dispute guard
    for (const fraud of [false, true]) {
      const f = makeR7Fixture();
      try {
        const a = await f.launch(null, { fraud, jobFault: true });
        assert.equal(a.ready, true, a.error);
        assert.equal((await a.chat!()).http, 200);
        const d1 = await a.call!("mpp/dispute", { turn_index: 1 });
        assert.equal(d1.http, fraud ? 400 : 200);
        const before = await a.status!();
        await a.stop("SIGKILL");

        const b = await f.launch(String(before.opened_tx_hash), { jobFault: true });
        assert.equal(b.ready, true, b.error);
        assert.equal((b.snap!.turns as unknown[]).length, 1, "must restore recorded turns");
        assert.equal(b.snap!.active_dispute_job_id, fraud ? 1 : null);
        const retry = await b.call!("mpp/dispute", { turn_index: 1 });
        assert.equal(retry.http, fraud ? 400 : 200);
        const closeRes = await b.close!();
        if (fraud) {
          assert.equal(closeRes.settlement_state, "closing_pending");
          assert.equal(closeRes.settled_paid_usdc, null, "must block cooperative settlement during restored dispute");
          assert.equal(f.ledger().closes.length, 0);
        } else {
          assert.equal(closeRes.settled_paid_usdc, "0.0004");
        }
        await b.stop();
      } finally {
        await f.cleanup();
      }
    }

    // 13g. P1 #7: Unreadable (EACCES) & truncated (SyntaxError) pending-open records fail closed
    for (const mode of ["unreadable", "truncated"] as const) {
      const f = makeR7Fixture(true);
      let corruptedPath: string | null = null;
      try {
        const a = await f.launch();
        assert.equal(a.ready, false);
        assert.equal(f.pendingFiles(), 1);
        const c = f.ledger().channels[0];
        corruptedPath = path.join(f.dir, "pending-opens", `${c.hash}.json`);
        if (mode === "unreadable") fs.chmodSync(corruptedPath, 0);
        if (mode === "truncated") fs.writeFileSync(corruptedPath, "{");

        const b = await f.launch();
        assert.equal(b.ready, false, `corrupt record (${mode}) must fail closed`);
        assert.equal(f.ledger().channels.length, 1, `corrupt record (${mode}) must never fund a duplicate deposit`);
        await b.stop();
      } finally {
        if (corruptedPath && fs.existsSync(corruptedPath)) {
          try {
            fs.chmodSync(corruptedPath, 0o600);
          } catch {
            // ignore
          }
        }
        await f.cleanup();
      }
    }

    // 13h. P2 #8: Lazy recovery reconciles restored pendingFinalVoucherCandidate on Turn 1
    {
      const f = makeR7Fixture();
      try {
        const a = await f.launch(null, { pause: "beforePost" });
        assert.equal(a.ready, true, a.error);
        const pendingChat = a.chat!().catch(() => null);
        await f.waitBarrier();
        await a.stop("SIGKILL");
        await pendingChat;

        const b = await f.launch(String(a.snap!.opened_tx_hash), { lazy: true });
        assert.equal(b.ready, true, b.error);
        const x = await b.chat!();
        assert.equal(x.http, 200, "lazy Turn 1 must reconcile pending voucher and succeed");
        const mid = await b.status!();
        assert.equal(mid.cumulative_tokens, 8);
        assert.equal(mid.unreconciled_tokens, null);
        assert.equal((await b.chat!()).http, 200);
        const closed = await b.close!();
        assert.equal(closed.settled_paid_usdc, "0.0012");
        await b.stop();
      } finally {
        await f.cleanup();
      }
    }

    // 13i. P2 #9: Interim zero-trace voucher & unvouchered delivery gap refuse chat & close
    for (const [prior, n] of [
      [0, 8],
      [0, 10],
      [4, 4],
    ] as const) {
      const f = makeR7Fixture();
      try {
        let h: string | null = null;
        if (prior > 0) {
          const a = await f.launch();
          assert.equal(a.ready, true, a.error);
          assert.equal((await a.chat!(4)).http, 200);
          h = String(a.snap!.opened_tx_hash);
          await a.stop("SIGKILL");
        }
        const b = await f.launch(h, { pause: "candidate" });
        assert.equal(b.ready, true, b.error);
        const pendingChat = b.chat!(n).catch(() => null);
        await f.waitBarrier();
        await b.stop("SIGKILL");
        await pendingChat;

        const c = await f.launch(String(b.snap!.opened_tx_hash));
        assert.equal(c.ready, true, c.error);
        assert.equal(c.snap!.ok, false, `interim [${prior},${n}] must surface ok=false`);
        assert.equal((await c.chat!(4)).http, 502, `interim [${prior},${n}] must refuse new chat`);
        assert.equal((await c.close!()).http, 500, `interim [${prior},${n}] must refuse zero-trace/incomplete close`);
        assert.equal(f.ledger().closes.length, 0);
        await c.stop();
      } finally {
        await f.cleanup();
      }
    }

    // 13j. P2 #11: Failed first checkpoint releases channel lease & allows immediate recovery
    {
      const f = makeR7Fixture();
      let liveProxy: Awaited<ReturnType<typeof startStarcastProxy>> | null = null;
      try {
        Object.assign(process.env, {
          PROBE_PROVIDER: baseUrl,
          PROBE_LEDGER: f.dbPath,
          PROBE_WALLET: f.wallet.secret(),
          PROBE_SIGNER: f.signer.secret(),
          STARCAST_STATE_DIR: f.dir,
          PROBE_PUSH_ARGV: "0",
          R7_OPTIONS: "{}",
        });
        await import(`${fixtureModulePath}?startup=${Date.now()}`);
        const cfg = {
          port: 0,
          providerUrl: baseUrl,
          walletSecret: f.wallet.secret(),
          providerWalletSecret: f.signer.secret(),
          eagerOpen: true,
          budgetUsdc: 2,
          logger: () => {},
        };
        const channelStateDir = path.join(f.dir, "channel-state");
        fs.writeFileSync(channelStateDir, "not a directory");
        await assert.rejects(() => startStarcastProxy(cfg), /Failed to access channel-state directory/);
        assert.equal(f.ledger().channels.length, 0, "unreadable saved channels must stop a new deposit");
        fs.unlinkSync(channelStateDir);
        fs.mkdirSync(channelStateDir, { mode: 0o500 });
        await assert.rejects(
          () => startStarcastProxy(cfg),
          /Failed to persist channel voucher checkpoint/,
        );
        fs.chmodSync(channelStateDir, 0o700);
        const remainingLocks = fs
          .readdirSync(path.join(f.dir, "channel-leases"))
          .filter((n) => n.endsWith(".lock")).length;
        assert.equal(remainingLocks, 0, "failed first checkpoint must release channel lease");
        liveProxy = await startStarcastProxy(cfg);
        assert.equal(f.ledger().channels.length, 1, "retry must recover the single funded channel");
        assert.equal(f.pendingFiles(), 0);
      } finally {
        await liveProxy?.shutdown();
        delete process.env.PROBE_PUSH_ARGV;
        delete process.env.R7_OPTIONS;
        StellarMppClient.prototype.getOpmlModel = origGetOpmlModel;
        globalThis.fetch = origFetch;
        if (origStateDir === undefined) {
          delete process.env.STARCAST_STATE_DIR;
        } else {
          process.env.STARCAST_STATE_DIR = origStateDir;
        }
        await f.cleanup();
      }
    }

    // 13k. P2 #12: Pre-POST candidate & post-ACK committed checkpoint write failures
    for (const mode of ["candidate", "committed"] as const) {
      const f = makeR7Fixture();
      const stateDir = path.join(f.dir, "channel-state");
      try {
        const a = await f.launch(null, { pause: mode });
        assert.equal(a.ready, true, a.error);
        const chatPromise = a.chat!();
        await f.waitBarrier();
        fs.chmodSync(stateDir, 0o500);
        f.releaseBarrier();
        let chatRes: { http: number; [k: string]: unknown };
        try {
          chatRes = await chatPromise;
        } finally {
          fs.chmodSync(stateDir, 0o700);
        }
        const st = await a.status!();
        const closeRes = await a.close!();
        if (mode === "candidate") {
          assert.equal(chatRes.http, 502);
          assert.match(String(st.desynced_reason), /Failed to persist pending final voucher checkpoint/);
          assert.equal(closeRes.http, 200);
          assert.equal(closeRes.settled_paid_usdc, "0.0004");
        } else {
          assert.equal(chatRes.http, 200, "post-ACK write failure must still return 200 for paid chat");
          assert.equal(st.cumulative_tokens, 4);
          assert.equal(st.desynced_reason, null);
          assert.equal(closeRes.http, 200, "close must succeed cleanly after post-ACK write warning");
          assert.equal(closeRes.settled_paid_usdc, "0.0004");
        }
        await a.stop();
      } finally {
        try {
          if (fs.existsSync(stateDir)) fs.chmodSync(stateDir, 0o700);
        } catch {
          // ignore
        }
        await f.cleanup();
      }
    }

    console.log(
      "  PASS: All 12 seventh-review upgrade, explicit-retry, unknown/fresh-gateway, lease-race, top-up/dispute-restart, strict-record, lazy/interim/write/startup scenarios verified!",
    );
  } finally {
    if (origStateDir === undefined) {
      delete process.env.STARCAST_STATE_DIR;
    } else {
      process.env.STARCAST_STATE_DIR = origStateDir;
    }
    fs.rmSync(fixtureWorkDir, { recursive: true, force: true });
    globalThis.fetch = origFetch;
    StellarMppClient.prototype.getOpmlModel = origGetOpmlModel;
    serverA.kill("SIGTERM");
    serverB.kill("SIGTERM");
  }
}

// ---------------------------------------------------------------------------
// Test 14: Eighth-Review Kernel Flock, Top-Up, Interim, Upgrade & Candidate Suite
//   14a. Finding A (P1): Lost top-up confirmation preserves pending op across no-turn,
//        gateway-restart, and warm restarts (both sync_only and retry keep 1 tx / 3 USDC)
//   14b. Finding B (P1): Interrupted stream with interim voucher blocks zero close across
//        online, offline, fresh gateway, and legacy zero-trace checkpoints
//   14c. Finding C (P1): Legacy v1 empty checkpoint (missing accountingVerified) stays
//        unverified offline, reconciles online, and preserves signed v1 vouchers offline
//   14d. Finding D (P1): Kernel flock crash-in-lease recovery leaves zero stale mutex and
//        admits strictly one contender under paused and simultaneous two-contender races
//   14e. Finding E (P1): Unreadable/truncated .lock rejects contenders both while live and
//        after owner death until repaired
//   14f. Finding F (P1) & 14g. Finding G (P2): Paid turn after failed post-ACK write
//        preserves turn history & dispute guard against warm gateway and resumes chats &
//        settlement against a fresh restarted gateway (with idempotent turn history)
// ---------------------------------------------------------------------------
async function testEighthReviewFlockTopUpInterimUpgradeAndCandidateSuite(): Promise<void> {
  console.log(
    "[Test 14] Kernel flock crash/race & unreadable lease, no-turn/fresh top-up, offline interim guard, v1 checkpoint migration, and paid-crash turn/fresh recovery...",
  );

  const pythonBin = findPython();
  const portA = 19400 + Math.floor(Math.random() * 400);
  const portB = portA + 1;
  const baseUrl = `http://127.0.0.1:${portA}`;
  const backupUrl = `http://127.0.0.1:${portB}`;

  const spawnGateway = (port: number) =>
    spawn(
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
          MPP_MOCK_MODE: "1", MPP_PRICE_PER_TOKEN_STROOPS: String(ARITHMETIC_PRICE),
          MPP_MOCK_TOKEN_DELAY_MS: "2",
          MPP_CHANNEL_CONTRACT_ID: TESTNET_DEFAULTS.mppChannelId,
          OPML_JUDGE_V2_ID: TESTNET_DEFAULTS.opmlJudgeV2Id,
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );

  const serverA = spawnGateway(portA);
  const serverB = spawnGateway(portB);
  const origFetch = globalThis.fetch;
  const fixtureWorkDir = fs.mkdtempSync(path.join(os.tmpdir(), "starcast-test14-fixture-"));
  const fixtureModulePath = path.join(fixtureWorkDir, "fixture-r8.mjs");

  fs.writeFileSync(
    fixtureModulePath,
    `import assert from "node:assert/strict";
import fs, { readFileSync, writeFileSync } from "node:fs";
import { Account, SorobanDataBuilder, nativeToScVal, scValToNative, rpc } from "${path.join(CLI_DIR, "node_modules/@stellar/stellar-sdk/lib/esm/index.js").replaceAll("\\", "/")}";
import { StellarMppClient } from "${path.join(CLI_DIR, "dist/stellar.js").replaceAll("\\", "/")}";
import { StellarMppClient as TestStellarMppClient } from "${path.join(__dirname, "stellar.js").replaceAll("\\", "/")}";
import { fetchMppInfo } from "${path.join(CLI_DIR, "dist/mpp.js").replaceAll("\\", "/")}";
import { signVoucher } from "${path.join(CLI_DIR, "dist/voucher.js").replaceAll("\\", "/")}";

const options = JSON.parse(process.env.R8_OPTIONS || "{}");
const stateBase = process.env.STARCAST_STATE_DIR;
const src = process.env.PROBE_PROVIDER;
const dbPath = process.env.PROBE_LEDGER;
const read = () => JSON.parse(readFileSync(dbPath, "utf8"));
const save = (db) => writeFileSync(dbPath, JSON.stringify(db), { mode: 0o600 });

let held = false;
function hold() {
  if (held) return;
  held = true;
  fs.writeFileSync(stateBase + "/held", "1");
  const view = new Int32Array(new SharedArrayBuffer(4));
  const end = Date.now() + 15000;
  while (!fs.existsSync(stateBase + "/go") && Date.now() < end) {
    Atomics.wait(view, 0, 0, 10);
  }
}

if (options.pause === "stale" || options.pause === "crashInLease") {
  const origRead = fs.readFileSync;
  fs.readFileSync = function (p, ...args) {
    const data = origRead.call(this, p, ...args);
    if (String(p).endsWith(".lock")) {
      if (options.pause === "crashInLease") process.kill(process.pid, "SIGKILL");
      hold();
    }
    return data;
  };
}
if (options.pause === "candidate" || options.pause === "committed") {
  const origWrite = fs.writeFileSync;
  fs.writeFileSync = function (p, data, ...args) {
    if (String(p).includes("/channel-state/")) {
      const cp = JSON.parse(String(data));
      if (options.pause === "candidate" && cp.pendingFinalVoucherCandidate) hold();
      if (options.pause === "committed" && cp.latestFinalVoucher && !cp.pendingFinalVoucherCandidate) hold();
    }
    return origWrite.call(this, p, data, ...args);
  };
}

const origFetch = globalThis.fetch;
globalThis.fetch = async (url, ...args) => {
  if (options.blockChannelStatus && String(url).includes("/api/mpp/channel/")) {
    throw new Error("simulated gateway channel status offline");
  }
  const r = await origFetch(url, ...args);
  if (String(url) === src + "/api/mpp/voucher") {
    const ack = await r.clone().json();
    if (ack.is_final_settlement_voucher) {
      const db = read();
      db.verified.push({ tokens: ack.cumulative_tokens, amount: ack.cumulative_amount_stroops, seq: ack.voucher_seq });
      save(db);
    }
  }
  return r;
};

const info = await fetchMppInfo(src);
process.argv.push("--wallet", process.env.PROBE_WALLET, "--provider-wallet", process.env.PROBE_SIGNER);
const toRecord = (c) => ({
  channelId: BigInt(c.id), status: c.status, client: c.source, provider: c.provider, modelSlot: c.model,
  pricePerToken: BigInt(c.price), deposit: BigInt(Math.round(c.budget * 1e7)), expiryLedger: 800,
  claimedAmount: BigInt(c.amount), claimedTokens: BigInt(c.tokens), voucherSeq: BigInt(c.seq), opmlJobId: 0n, token: c.token
});

if (process.env.PROBE_TOKEN) {
  // The operator moved both sides to another token: the gateway advertises it too.
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const res = await realFetch(url, init);
    if (!String(url).startsWith(process.env.PROBE_PROVIDER)) return res;
    if (!String(url).endsWith("/api/mpp/info") && res.status !== 402) return res;
    const text = (await res.text()).replaceAll(${JSON.stringify(TESTNET_DEFAULTS.tokenContractId)}, process.env.PROBE_TOKEN);
    const headers = { "content-type": "application/json" };
    if (res.headers.get("www-authenticate")) headers["www-authenticate"] = res.headers.get("www-authenticate");
    return new Response(text, { status: res.status, headers });
  };
}
StellarMppClient.prototype.getPaymentBalance = async () => 10n ** 13n;
StellarMppClient.prototype.getJudgeConfig = async () => null;
StellarMppClient.prototype.getOpmlModel = async function () {
  this.server = {
    getAccount: async (pk) => {
      const db = read();
      return new Account(pk, String(781 + db.channels.length + (db.topups?.length ?? 0)));
    },
    simulateTransaction: async () => ({
      _parsed: true, events: [], id: "1", latestLedger: 100, minResourceFee: "100",
      result: { auth: [], retval: nativeToScVal(0, { type: "u32" }) }, transactionData: new SorobanDataBuilder()
    }),
    sendTransaction: async (tx) => {
      const db = read();
      const inv = tx.operations[0].func.invokeContract;
      const hash = Buffer.from(tx.hash()).toString("hex");
      const args = inv.args.map((a) => scValToNative(a));
      if (String(inv.functionName) === "top_up") {
        const c = db.channels.find((x) => x.id === Number(args[0]));
        assert.ok(c);
        db.topups ??= [];
        if (!db.topups.find((t) => t.hash === hash)) {
          c.budget += Number(args[1]) / 1e7;
          db.topups.push({ hash, id: c.id, deposit: c.budget });
        }
        save(db);
        return { status: "PENDING", hash };
      }
      if (!db.channels.find((c) => c.hash === hash)) {
        db.channels.push({
          hash, id: db.start + db.channels.length, source: tx.source,
          provider: String(args[2]), token: String(args[3]), model: args[4], price: Number(args[6]),
          sequence: tx.sequence, budget: 2, status: "Open", tokens: 0, amount: 0, seq: 0
        });
      }
      save(db);
      return { status: "PENDING", hash };
    },
    getTransaction: async (hash) => {
      const db = read();
      const c = db.channels.find((x) => x.hash === hash) ?? db.topups?.find((t) => t.hash === hash);
      if (options.dropPoll && db.topups?.some((t) => t.hash === hash) && !db.pollDropped) {
        db.pollDropped = true;
        save(db);
        throw new Error("topup confirmation offline");
      }
      if (!c) {
        return {
          status: rpc.Api.GetTransactionStatus.NOT_FOUND, latestLedger: 103, oldestLedger: 40,
          latestLedgerCloseTime: Math.floor(Date.now() / 1000) + 300,
          oldestLedgerCloseTime: Math.floor(Date.now() / 1000) - 120
        };
      }
      return { status: rpc.Api.GetTransactionStatus.SUCCESS, ledger: 102, returnValue: nativeToScVal(BigInt(c.id), { type: "u64" }) };
    },
  };
  if (options.jobFault) {
    this.submitInference = async (arg) => {
      const db = read();
      db.jobs = (db.jobs ?? 0) + 1;
      save(db);
      arg.onSubmitted?.("simulated-job");
      return { jobId: BigInt(db.jobs), txHash: "simulated-job" };
    };
    this.initiateClose = async () => {
      throw new Error("RPC unavailable before initiateClose");
    };
  }
  this.getChannel = async (id) => {
    const c = read().channels.find((x) => x.id === Number(id));
    assert.ok(c);
    return toRecord(c);
  };
  this.cooperativeClose = async (arg) => {
    const db = read();
    const c = db.channels.find((x) => x.id === Number(arg.channelId));
    assert.ok(c);
    assert.equal(c.status, "Open");
    const sig = signVoucher(arg.clientSigner, {
      channelId: arg.channelId, voucherSeq: arg.voucherSeq, cumulativeTokens: arg.cumulativeTokens,
      cumulativeAmount: arg.cumulativeAmountStroops, traceRootHex: arg.traceRootHex, responseHashHex: arg.responseHashHex,
      voucherVersion: info.voucher_version ?? 1, networkPassphrase: this.config.networkPassphrase, channelContractId: this.config.mppChannelId
    });
    assert.equal(arg.clientSigHex, sig.signatureHex);
    db.closedVoucher = { trace: arg.traceRootHex, response: arg.responseHashHex, sig: arg.clientSigHex };
    Object.assign(c, { status: "SettledHonest", seq: Number(arg.voucherSeq), amount: Number(arg.cumulativeAmountStroops), tokens: Number(arg.cumulativeTokens) });
    db.closes.push({ id: c.id, tokens: c.tokens, amount: c.amount, seq: c.seq });
    save(db);
    return { txHash: "sim-close", value: toRecord(c) };
  };
  return { modelSlot: 3, modelId: info.model_id, numLayers: 48, dModel: 2048, quantScheme: 1, modelWeightsRootHex: info.weights_root, minStake: 100000000n };
};
if (TestStellarMppClient !== StellarMppClient) {
  TestStellarMppClient.prototype.getOpmlModel = StellarMppClient.prototype.getOpmlModel;
}
`,
  );

  interface R8Handle {
    ready: boolean;
    id?: number;
    snap?: Record<string, unknown>;
    error?: string;
    stop: (signal?: NodeJS.Signals) => Promise<void>;
    call?: (subpath: string, body?: Record<string, unknown>) => Promise<{ http: number; [k: string]: unknown }>;
    chat?: (maxTokens?: number) => Promise<{ http: number; [k: string]: unknown }>;
    close?: () => Promise<{ http: number; [k: string]: unknown }>;
    status?: () => Promise<{ http: number; [k: string]: unknown }>;
  }

  function makeR8Fixture() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "starcast-test14-case-"));
    const dbPath = path.join(dir, "rpc.json");
    const wallet = Keypair.random();
    const signer = Keypair.random();
    const children = new Set<R8Handle>();
    fs.writeFileSync(
      dbPath,
      JSON.stringify({
        start: Math.floor(Math.random() * 1e9) + 100,
        channels: [],
        verified: [],
        closes: [],
        topups: [],
      }),
      { mode: 0o600 },
    );
    const ledger = () =>
      JSON.parse(fs.readFileSync(dbPath, "utf8")) as {
        channels: Array<{ hash: string; id: number; budget: number; status: string }>;
        verified: Array<{ tokens: number; amount: number; seq: number }>;
        closes: Array<{ id: number; tokens: number; amount: number; seq: number }>;
        topups: Array<{ hash: string; id: number; deposit: number }>;
      };
    const fileIn = (sub: string, ext: string) => {
      const d = path.join(dir, sub);
      const name = fs.readdirSync(d).find((x) => x.endsWith(ext));
      assert.ok(name, `expected ${ext} in ${sub}`);
      return path.join(d, name);
    };
    const waitBarrier = async () => {
      const end = Date.now() + 8000;
      while (!fs.existsSync(path.join(dir, "held")) && Date.now() < end) {
        await new Promise((r) => setTimeout(r, 12));
      }
      assert.ok(fs.existsSync(path.join(dir, "held")), "expected barrier");
    };
    const releaseBarrier = () => fs.writeFileSync(path.join(dir, "go"), "1");
    const launch = async (
      hash: string | null = null,
      opts: {
        fresh?: boolean;
        blockChannelStatus?: boolean;
        pause?: string;
        dropPoll?: boolean;
        fraud?: boolean;
        jobFault?: boolean;
      } = {},
    ): Promise<R8Handle> => {
      const provider = opts.fresh ? backupUrl : baseUrl;
      const argv = [
        "--import",
        fixtureModulePath,
        CLI_ENTRY,
        "v1-proxy",
        "--provider",
        provider,
        "--port",
        "0",
        "--eager-open",
        ...(opts.fraud ? ["--simulate-fraud"] : []),
        "--budget",
        "2",
        "--allow-unauthenticated-topup",
        "--no-color",
      ];
      if (hash !== null) argv.push("--resume-open-tx", hash);
      const child = spawn(process.execPath, argv, {
        cwd: CLI_DIR,
        env: {
          ...process.env,
          STARCAST_STATE_DIR: dir,
          PROBE_PROVIDER: provider,
          PROBE_LEDGER: dbPath,
          PROBE_WALLET: wallet.secret(),
          PROBE_SIGNER: signer.secret(),
          R8_OPTIONS: JSON.stringify(opts),
        },
      });
      let output = "";
      let ready = false;
      let setReady!: (val: string | null) => void;
      let setDone!: () => void;
      const running = new Promise<string | null>((r) => {
        setReady = r;
      });
      const finished = new Promise<void>((r) => {
        setDone = r;
      });
      const timeout = setTimeout(() => child.kill("SIGKILL"), 15_000);
      const stop = async (signal: NodeJS.Signals = "SIGTERM") => {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill(signal);
        }
        await finished;
      };
      for (const stream of [child.stdout, child.stderr]) {
        stream.on("data", (chunk: Buffer) => {
          output += chunk.toString();
          const m = output.match(/PROXY READY\s+: (http:\/\/127\.0\.0\.1:\d+)\/v1/);
          if (!ready && m) {
            ready = true;
            clearTimeout(timeout);
            setReady(m[1]);
          }
        });
      }
      child.on("error", () => {
        setReady(null);
        setDone();
      });
      child.on("close", () => {
        clearTimeout(timeout);
        setDone();
        setReady(null);
      });
      const base = await running;
      if (!base) {
        await finished;
        return { ready: false, error: output.trim().split("\n").at(-1) || "", stop };
      }
      const call = async (
        subpath: string,
        body?: Record<string, unknown>,
      ): Promise<{ http: number; [k: string]: unknown }> => {
        const r = await origFetch(
          `${base}/v1/${subpath}`,
          body === undefined
            ? {}
            : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) },
        );
        return { http: r.status, ...((await r.json()) as Record<string, unknown>) };
      };
      const status = () => call("mpp/status");
      const close = () => call("mpp/close", {});
      const chat = (maxTokens = 4) =>
        call("chat/completions", {
          model: "starcast",
          messages: [{ role: "user", content: "Hello" }],
          max_tokens: maxTokens,
        });
      const snap = await status();
      const handle: R8Handle = {
        ready: true,
        id: Number(snap.channel_id),
        snap,
        stop,
        call,
        chat,
        close,
        status,
      };
      children.add(handle);
      return handle;
    };
    const cleanup = async () => {
      for (const h of children) {
        await h.stop("SIGKILL");
      }
      fs.rmSync(dir, { recursive: true, force: true });
    };
    return { dir, ledger, fileIn, waitBarrier, releaseBarrier, launch, cleanup };
  }

  try {
    await waitForServer(baseUrl);
    await waitForServer(backupUrl);

    // 14a. Finding A (P1): Lost top-up confirmation across no-turn, gateway-restart, and warm
    for (const mode of ["no-turn", "gateway-restart", "warm"] as const) {
      for (const syncOnly of [true, false]) {
        const f = makeR8Fixture();
        try {
          const a = await f.launch(null, { dropPoll: true });
          assert.equal(a.ready, true, a.error);
          if (mode !== "no-turn") assert.equal((await a.chat!()).http, 200);
          assert.equal((await a.call!("mpp/topup", { extra_usdc: 1 })).http, 502);
          const before = await a.status!();
          await a.stop("SIGKILL");

          const b = await f.launch(String(before.opened_tx_hash), {
            fresh: mode === "gateway-restart",
          });
          assert.equal(b.ready, true, b.error);
          assert.ok(b.snap!.pending_topup_sync_tx, `extra-topup ${mode} must preserve pending_topup_sync_tx`);
          const retry = await b.call!(
            "mpp/topup",
            syncOnly ? { sync_only: true } : { extra_usdc: 1 },
          );
          assert.equal(retry.http, 200, `extra-topup ${mode} sync=${syncOnly} must return 200`);
          assert.equal(retry.retried_sync_only, true);
          assert.equal(f.ledger().channels[0].budget, 3);
          assert.equal(new Set(f.ledger().topups.map((t) => t.hash)).size, 1);
          await b.stop();
        } finally {
          await f.cleanup();
        }
      }
    }

    // 14b. Finding B (P1): Interrupted stream with interim voucher blocks zero close offline & fresh
    for (const mode of ["online", "offline", "fresh"] as const) {
      const f = makeR8Fixture();
      try {
        const a = await f.launch(null, { pause: "candidate" });
        assert.equal(a.ready, true, a.error);
        const pending = a.chat!(10).catch(() => null);
        await f.waitBarrier();
        await a.stop("SIGKILL");
        await pending;

        const b = await f.launch(String(a.snap!.opened_tx_hash), {
          fresh: mode === "fresh",
          blockChannelStatus: mode === "offline",
        });
        assert.equal(b.ready, true, b.error);
        assert.equal(b.snap!.ok, false, `interim-restart ${mode} must surface ok=false`);
        assert.equal((await b.close!()).http, 500, `interim-restart ${mode} must block zero close`);
        assert.equal(f.ledger().closes.length, 0);
        await b.stop();
      } finally {
        await f.cleanup();
      }
    }

    // 14c. Finding C (P1): Legacy v1 checkpoint migration (empty unverified vs online vs signed v1)
    for (const mode of ["empty-offline", "empty-online", "signed-v1-offline"] as const) {
      const f = makeR8Fixture();
      try {
        const a = await f.launch();
        assert.equal(a.ready, true, a.error);
        assert.equal((await a.chat!()).http, 200);
        const h = String(a.snap!.opened_tx_hash);
        await a.stop("SIGKILL");

        const cpPath = f.fileIn("channel-state", ".json");
        const cp = JSON.parse(fs.readFileSync(cpPath, "utf8")) as Record<string, unknown>;
        delete cp.accountingVerified;
        delete cp.unreconciledReason;
        delete cp.inFlightTurn;
        cp.version = 1;
        if (mode !== "signed-v1-offline") {
          cp.voucherSeq = "0";
          cp.cumulativeTokens = "0";
          cp.cumulativeAmountStroops = "0";
          cp.latestFinalVoucher = null;
          cp.turns = [];
          cp.turnsCount = 0;
        }
        fs.writeFileSync(cpPath, JSON.stringify(cp), { mode: 0o600 });

        const b = await f.launch(h, { blockChannelStatus: mode !== "empty-online" });
        assert.equal(b.ready, true, b.error);
        const closed = await b.close!();
        if (mode === "empty-offline") {
          assert.equal(b.snap!.ok, false);
          assert.equal(closed.http, 500, "legacy empty v1 checkpoint must refuse zero close offline");
          assert.equal(f.ledger().closes.length, 0);
        } else {
          assert.equal(b.snap!.ok, true);
          assert.equal(closed.http, 200);
          assert.equal(closed.settled_paid_usdc, "0.0004");
        }
        await b.stop();
      } finally {
        await f.cleanup();
      }
    }

    // 14d. Finding D (P1): Kernel flock crash-in-lease recovery + two-contender exclusion
    for (const concurrent of [false, true]) {
      const f = makeR8Fixture();
      try {
        const a = await f.launch();
        assert.equal(a.ready, true, a.error);
        const h = String(a.snap!.opened_tx_hash);
        await a.stop("SIGKILL");

        const dead = await f.launch(h, { pause: "crashInLease" });
        assert.equal(dead.ready, false);
        assert.equal(
          fs.readdirSync(path.join(f.dir, "channel-leases")).some((x) => x.endsWith(".mtx")),
          false,
          "kernel flock must leave no stale .mtx directory after crash",
        );

        let b: R8Handle;
        let c: R8Handle;
        if (!concurrent) {
          const pB = f.launch(h, { pause: "stale" });
          await f.waitBarrier();
          c = await f.launch(h);
          f.releaseBarrier();
          b = await pB;
        } else {
          [b, c] = await Promise.all([f.launch(h), f.launch(h)]);
        }

        const winners = [b, c].filter((x) => x.ready);
        assert.equal(winners.length, 1, "strictly one contender must acquire lease after crash");
        const winner = winners[0];
        assert.equal((await winner.chat!()).http, 200);
        const closed = await winner.close!();
        assert.equal(closed.http, 200);
        assert.equal(closed.settled_paid_usdc, "0.0004");
        assert.equal(f.ledger().closes.length, 1);
        await b.stop();
        await c.stop();
      } finally {
        await f.cleanup();
      }
    }

    // 14e. Finding E (P1): Unreadable & truncated .lock fails closed both live and after crash
    for (const mode of ["unreadable", "truncated"] as const) {
      for (const killFirst of [false, true]) {
        const f = makeR8Fixture();
        let lockPath: string | null = null;
        try {
          const a = await f.launch();
          assert.equal(a.ready, true, a.error);
          const h = String(a.snap!.opened_tx_hash);
          lockPath = f.fileIn("channel-leases", ".lock");
          const savedLock = fs.readFileSync(lockPath);
          if (killFirst) await a.stop("SIGKILL");
          if (mode === "unreadable") fs.chmodSync(lockPath, 0);
          if (mode === "truncated") fs.writeFileSync(lockPath, "{");

          const b = await f.launch(h);
          assert.equal(b.ready, false, `active-lease ${mode} killFirst=${killFirst} must reject rival`);

          if (!killFirst) {
            assert.equal((await a.chat!()).http, 200);
            const y = await a.close!();
            assert.equal(y.settled_paid_usdc, "0.0004");
            await a.stop();
          } else {
            fs.chmodSync(lockPath, 0o600);
            fs.writeFileSync(lockPath, savedLock);
            const c = await f.launch(h);
            assert.equal(c.ready, true, "repaired dead lease must recover cleanly");
            await c.stop();
          }
        } finally {
          if (lockPath && fs.existsSync(lockPath)) {
            try {
              fs.chmodSync(lockPath, 0o600);
            } catch {
              // ignore
            }
          }
          await f.cleanup();
        }
      }
    }

    // 14f. Finding F (P1) & 14g. Finding G (P2): Paid crash restores turn history (warm) & chats (fresh)
    for (const mode of ["warm", "fresh"] as const) {
      const f = makeR8Fixture();
      const stateDir = path.join(f.dir, "channel-state");
      try {
        const a = await f.launch(null, { pause: "committed", fraud: true, jobFault: true });
        assert.equal(a.ready, true, a.error);
        const turnP = a.chat!();
        await f.waitBarrier();
        fs.chmodSync(stateDir, 0o500);
        f.releaseBarrier();
        let answer: { http: number; [k: string]: unknown };
        try {
          answer = await turnP;
        } finally {
          fs.chmodSync(stateDir, 0o700);
        }
        assert.equal(answer.http, 200);
        const h = String(a.snap!.opened_tx_hash);
        await a.stop("SIGKILL");

        const b = await f.launch(h, { fresh: mode === "fresh", jobFault: true });
        assert.equal(b.ready, true, b.error);
        assert.equal(b.snap!.cumulative_tokens, 4);
        assert.equal((b.snap!.turns as unknown[]).length, 1, `paid-crash ${mode} must restore Turn 1`);

        if (mode === "warm") {
          // Repeated recovery must preserve Turn 1 exactly once
          await b.stop("SIGKILL");
          const b2 = await f.launch(h, { jobFault: true });
          assert.equal(b2.ready, true, b2.error);
          assert.equal((b2.snap!.turns as unknown[]).length, 1, "repeated recovery must not duplicate turns");
          const d = await b2.call!("mpp/dispute", { turn_index: 1 });
          assert.equal(d.http, 400);
          assert.match(String((d.error as Record<string, unknown>)?.message), /initiateClose/);
          const c = await b2.close!();
          assert.equal(c.settlement_state, "closing_pending");
          assert.equal(c.settled_paid_usdc, null);
          assert.equal(f.ledger().closes.length, 0);
          await b2.stop();
        } else {
          assert.equal((await b.chat!()).http, 200, "paid-crash fresh Turn 2 must succeed");
          assert.equal((await b.chat!()).http, 200, "paid-crash fresh Turn 3 must succeed");
          assert.equal((await b.close!()).http, 409, "close must not pay for a tampered turn");
          assert.equal(f.ledger().closes.length, 0);
          const c = await b.call!("mpp/close", { accept_tampered: true });
          assert.equal(c.http, 200);
          assert.equal(c.settled_paid_usdc, "0.0012");
          await b.stop();
        }
      } finally {
        try {
          if (fs.existsSync(stateDir)) fs.chmodSync(stateDir, 0o700);
        } catch {
          // ignore
        }
        await f.cleanup();
      }
    }

    console.log(
      "  PASS: All 7 eighth-review kernel-flock, active-lease, extra-topup, interim-restart, v1-migration, and paid-crash scenarios verified!",
    );
  } finally {
    fs.rmSync(fixtureWorkDir, { recursive: true, force: true });
    globalThis.fetch = origFetch;
    serverA.kill("SIGTERM");
    serverB.kill("SIGTERM");
  }
}

// ---------------------------------------------------------------------------
// Test 15: Ninth-Review Ordering, Split-Gateway, v1-True, Evidence & Rollback Suite
//   15a. P1 #1: Interposed chat does not consume pending top-up ack; explicit operation_id
//        allows intentional second deposit & idempotent replay of completed operations
//   15b. P1 #2: Stale final receipt on Gateway A never clears newer interrupted turn on B
//   15c. P1 #3: Legacy v1 empty checkpoint with accountingVerified=true (02cdcfd) refuses
//        zero close offline and against a fresh gateway
//   15d. P2 #4: Cached dispute bundle on tampered turns enables dispute & close guard on
//        a restarted empty gateway (even after follow-up chat)
//   15e. P2 #5: Failed pre-stream checkpoint write rolls back inFlightTurn before top-up
//   15f. P2 #6: Failed pre-broadcast top_up checkpoint write rolls back without phantom tx
// ---------------------------------------------------------------------------
async function testNinthReviewBoundaryOrderingUpgradeAndRollbackSuite(): Promise<void> {
  console.log(
    "[Test 15] Interposed chat top-up ack & operation_id, split-gateway stale final, v1-true empty upgrade, cached dispute bundle, and pre-stream/pre-topup write rollbacks...",
  );

  const pythonBin = findPython();
  const portA = 19850 + Math.floor(Math.random() * 400);
  const portB = portA + 1;
  const baseUrl = `http://127.0.0.1:${portA}`;
  const backupUrl = `http://127.0.0.1:${portB}`;

  const spawnGateway = (port: number) =>
    spawn(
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
          MPP_MOCK_MODE: "1", MPP_PRICE_PER_TOKEN_STROOPS: String(ARITHMETIC_PRICE),
          MPP_MOCK_TOKEN_DELAY_MS: "2",
          MPP_CHANNEL_CONTRACT_ID: TESTNET_DEFAULTS.mppChannelId,
          OPML_JUDGE_V2_ID: TESTNET_DEFAULTS.opmlJudgeV2Id,
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );

  const serverA = spawnGateway(portA);
  const serverB = spawnGateway(portB);
  const origFetch = globalThis.fetch;
  const fixtureWorkDir = fs.mkdtempSync(path.join(os.tmpdir(), "starcast-test15-fixture-"));
  const fixtureModulePath = path.join(fixtureWorkDir, "fixture-r9.mjs");

  fs.writeFileSync(
    fixtureModulePath,
    `import assert from "node:assert/strict";
import fs, { readFileSync, writeFileSync } from "node:fs";
import { Account, SorobanDataBuilder, nativeToScVal, scValToNative, rpc } from "${path.join(CLI_DIR, "node_modules/@stellar/stellar-sdk/lib/esm/index.js").replaceAll("\\", "/")}";
import { StellarMppClient } from "${path.join(CLI_DIR, "dist/stellar.js").replaceAll("\\", "/")}";
import { StellarMppClient as TestStellarMppClient } from "${path.join(__dirname, "stellar.js").replaceAll("\\", "/")}";
import { fetchMppInfo } from "${path.join(CLI_DIR, "dist/mpp.js").replaceAll("\\", "/")}";
import { signVoucher } from "${path.join(CLI_DIR, "dist/voucher.js").replaceAll("\\", "/")}";

const options = JSON.parse(process.env.R9_OPTIONS || "{}");
const stateBase = process.env.STARCAST_STATE_DIR;
const src = process.env.PROBE_PROVIDER;
const dbPath = process.env.PROBE_LEDGER;
const read = () => JSON.parse(readFileSync(dbPath, "utf8"));
const save = (db) => writeFileSync(dbPath, JSON.stringify(db), { mode: 0o600 });

let held = false;
function hold() {
  if (held) return;
  held = true;
  fs.writeFileSync(stateBase + "/held", "1");
  const view = new Int32Array(new SharedArrayBuffer(4));
  const end = Date.now() + 15000;
  while (!fs.existsSync(stateBase + "/go") && Date.now() < end) {
    Atomics.wait(view, 0, 0, 10);
  }
}

if (options.pause === "candidate") {
  const origWrite = fs.writeFileSync;
  fs.writeFileSync = function (p, data, ...args) {
    if (String(p).includes("/channel-state/")) {
      const cp = JSON.parse(String(data));
      if (cp.pendingFinalVoucherCandidate) hold();
    }
    return origWrite.call(this, p, data, ...args);
  };
}

const origFetch = globalThis.fetch;
globalThis.fetch = async (url, ...args) => {
  if (options.blockChannelStatus && String(url).includes("/api/mpp/channel/")) {
    throw new Error("simulated gateway channel status offline");
  }
  const r = await origFetch(url, ...args);
  return r;
};

const info = await fetchMppInfo(src);
process.argv.push("--wallet", process.env.PROBE_WALLET, "--provider-wallet", process.env.PROBE_SIGNER);
const toRecord = (c) => ({
  channelId: BigInt(c.id), status: c.status, client: c.source, provider: c.provider, modelSlot: c.model,
  pricePerToken: BigInt(c.price), deposit: BigInt(Math.round(c.budget * 1e7)), expiryLedger: 800,
  claimedAmount: BigInt(c.amount), claimedTokens: BigInt(c.tokens), voucherSeq: BigInt(c.seq), opmlJobId: 0n, token: c.token
});

if (process.env.PROBE_TOKEN) {
  // The operator moved both sides to another token: the gateway advertises it too.
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const res = await realFetch(url, init);
    if (!String(url).startsWith(process.env.PROBE_PROVIDER)) return res;
    if (!String(url).endsWith("/api/mpp/info") && res.status !== 402) return res;
    const text = (await res.text()).replaceAll(${JSON.stringify(TESTNET_DEFAULTS.tokenContractId)}, process.env.PROBE_TOKEN);
    const headers = { "content-type": "application/json" };
    if (res.headers.get("www-authenticate")) headers["www-authenticate"] = res.headers.get("www-authenticate");
    return new Response(text, { status: res.status, headers });
  };
}
StellarMppClient.prototype.getPaymentBalance = async () => 10n ** 13n;
StellarMppClient.prototype.getJudgeConfig = async () => null;
StellarMppClient.prototype.getOpmlModel = async function () {
  this.server = {
    getAccount: async (pk) => {
      const db = read();
      return new Account(pk, String(781 + db.channels.length + (db.topups?.length ?? 0)));
    },
    simulateTransaction: async () => ({
      _parsed: true, events: [], id: "1", latestLedger: 100, minResourceFee: "100",
      result: { auth: [], retval: nativeToScVal(0, { type: "u32" }) }, transactionData: new SorobanDataBuilder()
    }),
    sendTransaction: async (tx) => {
      const db = read();
      const inv = tx.operations[0].func.invokeContract;
      const hash = Buffer.from(tx.hash()).toString("hex");
      const args = inv.args.map((a) => scValToNative(a));
      if (String(inv.functionName) === "top_up") {
        const c = db.channels.find((x) => x.id === Number(args[0]));
        assert.ok(c);
        db.topups ??= [];
        if (!db.topups.find((t) => t.hash === hash)) {
          c.budget += Number(args[1]) / 1e7;
          db.topups.push({ hash, id: c.id, deposit: c.budget });
        }
        save(db);
        return { status: "PENDING", hash };
      }
      if (!db.channels.find((c) => c.hash === hash)) {
        db.channels.push({
          hash, id: db.start + db.channels.length, source: tx.source,
          provider: String(args[2]), token: String(args[3]), model: args[4], price: Number(args[6]),
          sequence: tx.sequence, budget: 2, status: "Open", tokens: 0, amount: 0, seq: 0
        });
      }
      save(db);
      return { status: "PENDING", hash };
    },
    getTransaction: async (hash) => {
      const db = read();
      const c = db.channels.find((x) => x.hash === hash) ?? db.topups?.find((t) => t.hash === hash);
      if (options.dropPoll && db.topups?.some((t) => t.hash === hash) && !db.pollDropped) {
        db.pollDropped = true;
        save(db);
        throw new Error("topup confirmation offline");
      }
      if (!c) {
        return {
          status: rpc.Api.GetTransactionStatus.NOT_FOUND, latestLedger: 103, oldestLedger: 40,
          latestLedgerCloseTime: Math.floor(Date.now() / 1000) + (options.freshLedger ? 0 : 300),
          oldestLedgerCloseTime: Math.floor(Date.now() / 1000) - 120
        };
      }
      return { status: rpc.Api.GetTransactionStatus.SUCCESS, ledger: 102, returnValue: nativeToScVal(BigInt(c.id), { type: "u64" }) };
    },
  };
  if (options.jobFault) {
    this.submitInference = async (arg) => {
      const db = read();
      db.jobs = (db.jobs ?? 0) + 1;
      save(db);
      arg.onSubmitted?.("simulated-job");
      return { jobId: BigInt(db.jobs), txHash: "simulated-job" };
    };
    this.initiateClose = async () => {
      throw new Error("RPC unavailable before initiateClose");
    };
  }
  this.getChannel = async (id) => {
    const c = read().channels.find((x) => x.id === Number(id));
    assert.ok(c);
    return toRecord(c);
  };
  this.cooperativeClose = async (arg) => {
    const db = read();
    const c = db.channels.find((x) => x.id === Number(arg.channelId));
    assert.ok(c);
    assert.equal(c.status, "Open");
    const sig = signVoucher(arg.clientSigner, {
      channelId: arg.channelId, voucherSeq: arg.voucherSeq, cumulativeTokens: arg.cumulativeTokens,
      cumulativeAmount: arg.cumulativeAmountStroops, traceRootHex: arg.traceRootHex, responseHashHex: arg.responseHashHex,
      voucherVersion: info.voucher_version ?? 1, networkPassphrase: this.config.networkPassphrase, channelContractId: this.config.mppChannelId
    });
    assert.equal(arg.clientSigHex, sig.signatureHex);
    Object.assign(c, { status: "SettledHonest", seq: Number(arg.voucherSeq), amount: Number(arg.cumulativeAmountStroops), tokens: Number(arg.cumulativeTokens) });
    db.closes.push({ id: c.id, tokens: c.tokens, amount: c.amount, seq: c.seq });
    save(db);
    return { txHash: "sim-close", value: toRecord(c) };
  };
  return { modelSlot: 3, modelId: info.model_id, numLayers: 48, dModel: 2048, quantScheme: 1, modelWeightsRootHex: info.weights_root, minStake: 100000000n };
};
if (TestStellarMppClient !== StellarMppClient) {
  TestStellarMppClient.prototype.getOpmlModel = StellarMppClient.prototype.getOpmlModel;
}
`,
  );

  interface R9Handle {
    ready: boolean;
    id?: number;
    snap?: Record<string, unknown>;
    error?: string;
    stop: (signal?: NodeJS.Signals) => Promise<void>;
    call?: (subpath: string, body?: Record<string, unknown>) => Promise<{ http: number; [k: string]: unknown }>;
    chat?: (maxTokens?: number) => Promise<{ http: number; [k: string]: unknown }>;
    close?: () => Promise<{ http: number; [k: string]: unknown }>;
    status?: () => Promise<{ http: number; [k: string]: unknown }>;
  }

  function makeR9Fixture() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "starcast-test15-case-"));
    const dbPath = path.join(dir, "rpc.json");
    const wallet = Keypair.random();
    const signer = Keypair.random();
    const children = new Set<R9Handle>();
    fs.writeFileSync(
      dbPath,
      JSON.stringify({
        start: Math.floor(Math.random() * 1e9) + 100,
        channels: [],
        closes: [],
        topups: [],
      }),
      { mode: 0o600 },
    );
    const ledger = () =>
      JSON.parse(fs.readFileSync(dbPath, "utf8")) as {
        channels: Array<{ hash: string; id: number; budget: number; status: string }>;
        closes: Array<{ id: number; tokens: number; amount: number; seq: number }>;
        topups: Array<{ hash: string; id: number; deposit: number }>;
      };
    const cpFile = () => {
      const d = path.join(dir, "channel-state");
      const f = fs.readdirSync(d).find((x) => x.endsWith(".json"));
      assert.ok(f);
      return path.join(d, f);
    };
    const waitBarrier = async () => {
      const end = Date.now() + 8000;
      while (!fs.existsSync(path.join(dir, "held")) && Date.now() < end) {
        await new Promise((r) => setTimeout(r, 12));
      }
      assert.ok(fs.existsSync(path.join(dir, "held")), "expected barrier");
    };
    const launch = async (
      hash: string | null = null,
      opts: {
        fresh?: boolean;
        blockChannelStatus?: boolean;
        pause?: string;
        dropPoll?: boolean;
        freshLedger?: boolean;
        fraud?: boolean;
        jobFault?: boolean;
      } = {},
    ): Promise<R9Handle> => {
      const provider = opts.fresh ? backupUrl : baseUrl;
      const argv = [
        "--import",
        fixtureModulePath,
        CLI_ENTRY,
        "v1-proxy",
        "--provider",
        provider,
        "--port",
        "0",
        "--eager-open",
        ...(opts.fraud ? ["--simulate-fraud"] : []),
        "--budget",
        "2",
        "--allow-unauthenticated-topup",
        "--no-color",
      ];
      if (hash !== null) argv.push("--resume-open-tx", hash);
      const child = spawn(process.execPath, argv, {
        cwd: CLI_DIR,
        env: {
          ...process.env,
          STARCAST_STATE_DIR: dir,
          PROBE_PROVIDER: provider,
          PROBE_LEDGER: dbPath,
          PROBE_WALLET: wallet.secret(),
          PROBE_SIGNER: signer.secret(),
          R9_OPTIONS: JSON.stringify(opts),
        },
      });
      let output = "";
      let ready = false;
      let setReady!: (val: string | null) => void;
      let setDone!: () => void;
      const running = new Promise<string | null>((r) => {
        setReady = r;
      });
      const finished = new Promise<void>((r) => {
        setDone = r;
      });
      const timeout = setTimeout(() => child.kill("SIGKILL"), 15_000);
      const stop = async (signal: NodeJS.Signals = "SIGTERM") => {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill(signal);
        }
        await finished;
      };
      for (const stream of [child.stdout, child.stderr]) {
        stream.on("data", (chunk: Buffer) => {
          output += chunk.toString();
          const m = output.match(/PROXY READY\s+: (http:\/\/127\.0\.0\.1:\d+)\/v1/);
          if (!ready && m) {
            ready = true;
            clearTimeout(timeout);
            setReady(m[1]);
          }
        });
      }
      child.on("error", () => {
        setReady(null);
        setDone();
      });
      child.on("close", () => {
        clearTimeout(timeout);
        setDone();
        setReady(null);
      });
      const base = await running;
      if (!base) {
        await finished;
        return { ready: false, error: output.trim().split("\n").at(-1) || "", stop };
      }
      const call = async (
        subpath: string,
        body?: Record<string, unknown>,
      ): Promise<{ http: number; [k: string]: unknown }> => {
        const r = await origFetch(
          `${base}/v1/${subpath}`,
          body === undefined
            ? {}
            : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) },
        );
        return { http: r.status, ...((await r.json()) as Record<string, unknown>) };
      };
      const status = () => call("mpp/status");
      const close = () => call("mpp/close", {});
      const chat = (maxTokens = 4) =>
        call("chat/completions", {
          model: "starcast",
          messages: [{ role: "user", content: "Hello" }],
          max_tokens: maxTokens,
        });
      const snap = await status();
      const handle: R9Handle = {
        ready: true,
        id: Number(snap.channel_id),
        snap,
        stop,
        call,
        chat,
        close,
        status,
      };
      children.add(handle);
      return handle;
    };
    const cleanup = async () => {
      for (const h of children) {
        await h.stop("SIGKILL");
      }
      fs.rmSync(dir, { recursive: true, force: true });
    };
    return { dir, ledger, cpFile, waitBarrier, launch, cleanup };
  }

  try {
    await waitForServer(baseUrl);
    await waitForServer(backupUrl);

    // 15a. P1 #1: Interposed chat preserves pending top-up ack + operation_id intentional second deposit
    for (const mode of ["chat-retry", "chat-sync", "chat-restart", "fresh-chat", "operation-id"] as const) {
      const f = makeR9Fixture();
      try {
        const a = await f.launch(null, { dropPoll: true });
        assert.equal(a.ready, true, a.error);
        if (mode === "fresh-chat") assert.equal((await a.chat!()).http, 200);
        const first = await a.call!(
          "mpp/topup",
          mode === "operation-id" ? { extra_usdc: 1, operation_id: "op-1" } : { extra_usdc: 1 },
        );
        assert.equal(first.http, 502);
        const h = String(a.snap!.opened_tx_hash);
        await a.stop("SIGKILL");

        let b = await f.launch(h, { fresh: mode === "fresh-chat" });
        assert.equal(b.ready, true, b.error);
        assert.ok(b.snap!.pending_topup_sync_tx);
        assert.equal((await b.chat!()).http, 200);
        const afterChat = await b.status!();
        assert.ok(afterChat.pending_topup_sync_tx, `${mode}: chat must not consume pending top-up ack`);

        if (mode === "chat-restart") {
          await b.stop("SIGKILL");
          b = await f.launch(h);
          assert.equal(b.ready, true, b.error);
        }

        if (mode === "operation-id") {
          // Distinct intentional operation_id reconciles op-1 AND executes op-2 (3 -> 4 USDC)
          const op2 = await b.call!("mpp/topup", { extra_usdc: 1, operation_id: "op-2" });
          assert.equal(op2.http, 200);
          assert.equal(op2.retried_sync_only, false);
          assert.equal(f.ledger().channels[0].budget, 4);
          assert.equal(new Set(f.ledger().topups.map((t) => t.hash)).size, 2);
          // Replaying op-1 after op-2 returns cached result without a 3rd tx
          const op1Replay = await b.call!("mpp/topup", { extra_usdc: 1, operation_id: "op-1" });
          assert.equal(op1Replay.http, 200);
          assert.equal(op1Replay.retried_sync_only, true);
          assert.equal(new Set(f.ledger().topups.map((t) => t.hash)).size, 2);
        } else {
          const retry = await b.call!(
            "mpp/topup",
            mode === "chat-sync" ? { sync_only: true } : { extra_usdc: 1 },
          );
          assert.equal(retry.http, 200, `${mode}: top-up retry after chat must succeed`);
          assert.equal(retry.retried_sync_only, true);
          assert.equal(f.ledger().channels[0].budget, 3);
          assert.equal(new Set(f.ledger().topups.map((t) => t.hash)).size, 1);
          // Intentional second top-up AFTER retry succeeds cleanly (3 -> 4 USDC)
          const second = await b.call!("mpp/topup", { extra_usdc: 1 });
          assert.equal(second.http, 200);
          assert.equal(second.retried_sync_only, false);
          assert.equal(f.ledger().channels[0].budget, 4);
          assert.equal(new Set(f.ledger().topups.map((t) => t.hash)).size, 2);
        }
        await b.stop();
      } finally {
        await f.cleanup();
      }
    }

    // 15b. P1 #2: Stale final receipt on Gateway A must not clear interrupted Turn 2 on Gateway B
    {
      const f = makeR9Fixture();
      try {
        const a = await f.launch();
        assert.equal(a.ready, true, a.error);
        assert.equal((await a.chat!(4)).http, 200);
        const h = String(a.snap!.opened_tx_hash);
        await a.stop("SIGKILL");

        const b = await f.launch(h, { fresh: true, pause: "candidate" });
        assert.equal(b.ready, true, b.error);
        const pending = b.chat!(10).catch(() => null);
        await f.waitBarrier();
        await b.stop("SIGKILL");
        await pending;

        // Resume against stale Gateway A (which still has Turn 1 final seq=1, tokens=4)
        const c = await f.launch(h, { fresh: false });
        assert.equal(c.ready, true, c.error);
        assert.equal(c.snap!.ok, false, "stale Gateway A must not clear newer interrupted Turn 2");
        assert.equal((await c.close!()).http, 500);
        assert.equal(f.ledger().closes.length, 0);
        await c.stop();
      } finally {
        await f.cleanup();
      }
    }

    // 15c. P1 #3: Legacy v1 empty checkpoint with accountingVerified=true (02cdcfd) refuses zero close
    for (const mode of ["offline", "fresh"] as const) {
      const f = makeR9Fixture();
      try {
        const a = await f.launch();
        assert.equal(a.ready, true, a.error);
        const h = String(a.snap!.opened_tx_hash);
        await a.stop("SIGKILL");

        const cpPath = f.cpFile();
        const cp = JSON.parse(fs.readFileSync(cpPath, "utf8")) as Record<string, unknown>;
        cp.version = 1;
        cp.accountingVerified = true;
        delete cp.inFlightTurn;
        fs.writeFileSync(cpPath, JSON.stringify(cp), { mode: 0o600 });

        const b = await f.launch(h, {
          fresh: mode === "fresh",
          blockChannelStatus: mode === "offline",
        });
        assert.equal(b.ready, true, b.error);
        assert.equal(b.snap!.ok, false, `v1 empty checkpoint with accountingVerified=true (${mode}) must fail closed`);
        assert.equal((await b.close!()).http, 500);
        assert.equal(f.ledger().closes.length, 0);
        await b.stop();
      } finally {
        await f.cleanup();
      }
    }

    // 15d. P2 #4: Cached dispute bundle on tampered turn survives fresh gateway restart + follow-up chat
    for (const withExtraChat of [false, true]) {
      const f = makeR9Fixture();
      try {
        const a = await f.launch(null, { fraud: true, jobFault: true });
        assert.equal(a.ready, true, a.error);
        assert.equal((await a.chat!(4)).http, 200);
        const h = String(a.snap!.opened_tx_hash);
        await a.stop("SIGKILL");

        const b = await f.launch(h, { fresh: true, jobFault: true });
        assert.equal(b.ready, true, b.error);
        if (withExtraChat) {
          assert.equal((await b.chat!(4)).http, 200);
        }
        const d = await b.call!("mpp/dispute", { turn_index: 1 });
        assert.equal(d.http, 400);
        assert.match(String((d.error as Record<string, unknown>)?.message), /initiateClose/);
        const st = await b.status!();
        assert.equal(st.active_dispute_job_id, 1);
        const closed = await b.close!();
        assert.equal(closed.settlement_state, "closing_pending");
        assert.equal(closed.settled_paid_usdc, null);
        assert.equal(f.ledger().closes.length, 0);
        await b.stop();
      } finally {
        await f.cleanup();
      }
    }

    // 15e. P2 #5: Failed pre-stream write rolls back inFlightTurn so subsequent top-up + close works
    {
      const f = makeR9Fixture();
      const stateDir = path.join(f.dir, "channel-state");
      try {
        const a = await f.launch();
        assert.equal(a.ready, true, a.error);
        const h = String(a.snap!.opened_tx_hash);
        fs.chmodSync(stateDir, 0o500);
        let chatRes: { http: number; [k: string]: unknown };
        try {
          chatRes = await a.chat!();
        } finally {
          fs.chmodSync(stateDir, 0o700);
        }
        assert.equal(chatRes.http, 502);
        assert.equal((await a.call!("mpp/topup", { extra_usdc: 1 })).http, 200);
        const cp = JSON.parse(fs.readFileSync(f.cpFile(), "utf8")) as Record<string, unknown>;
        assert.equal(cp.inFlightTurn, null, "abandoned pre-stream marker must not be persisted by top-up");
        assert.equal(cp.accountingVerified, true);
        await a.stop("SIGKILL");

        const b = await f.launch(h);
        assert.equal(b.ready, true, b.error);
        assert.equal(b.snap!.ok, true);
        assert.equal((await b.close!()).http, 200);
        await b.stop();
      } finally {
        try {
          if (fs.existsSync(stateDir)) fs.chmodSync(stateDir, 0o700);
        } catch {
          // ignore
        }
        await f.cleanup();
      }
    }

    // 15f. P2 #6: Failed pre-broadcast top_up write rolls back cleanly with zero phantom pending tx
    {
      const f = makeR9Fixture();
      const stateDir = path.join(f.dir, "channel-state");
      try {
        const a = await f.launch(null, { freshLedger: true });
        assert.equal(a.ready, true, a.error);
        fs.chmodSync(stateDir, 0o500);
        let first: { http: number; [k: string]: unknown };
        try {
          first = await a.call!("mpp/topup", { extra_usdc: 1 });
        } finally {
          fs.chmodSync(stateDir, 0o700);
        }
        assert.equal(first.http, 400);
        assert.doesNotMatch(String((first.error as Record<string, unknown>)?.message), /was submitted/);
        assert.match(String((first.error as Record<string, unknown>)?.message), /EACCES/);
        assert.equal((await a.status!()).pending_topup_sync_tx, null);
        assert.equal(f.ledger().topups.length, 0);

        assert.equal((await a.call!("mpp/topup", { extra_usdc: 1 })).http, 200);
        assert.equal((await a.chat!()).http, 200);
        assert.equal(f.ledger().channels[0].budget, 3);
        assert.equal(f.ledger().topups.length, 1);
        await a.stop();
      } finally {
        try {
          if (fs.existsSync(stateDir)) fs.chmodSync(stateDir, 0o700);
        } catch {
          // ignore
        }
        await f.cleanup();
      }
    }

    console.log(
      "  PASS: All 6 ninth-review interposed-chat, split-gateway, v1-true upgrade, cached-dispute, and write-rollback scenarios verified!",
    );
  } finally {
    fs.rmSync(fixtureWorkDir, { recursive: true, force: true });
    globalThis.fetch = origFetch;
    serverA.kill("SIGTERM");
    serverB.kill("SIGTERM");
  }
}

/** Regression tests for the review of PR #1: each block reproduces one reported problem. */
async function testPullRequestReviewRegressions(): Promise<void> {
  console.log("[Test 16] Proxy access, client compatibility, channel resume, interrupted streams, expiry, refusals to pay...");
  const port = await getFreePort();
  const gatewayUrl = `http://127.0.0.1:${port}`;
  const spawnGateway = (gatewayPort: number) =>
    spawn(
      findPython(),
      ["-m", "uvicorn", "colab_qwen30b_vllm_server:app", "--host", "127.0.0.1", "--port", String(gatewayPort), "--log-level", "warning"],
      {
        cwd: ML_DIR,
        env: {
          ...process.env,
          MPP_MOCK_MODE: "1", MPP_PRICE_PER_TOKEN_STROOPS: String(ARITHMETIC_PRICE),
          MPP_MOCK_TOKEN_DELAY_MS: "2",
          MPP_CHANNEL_CONTRACT_ID: TESTNET_DEFAULTS.mppChannelId,
          OPML_JUDGE_V2_ID: TESTNET_DEFAULTS.opmlJudgeV2Id,
        },
        stdio: "ignore",
      },
    );
  const gateway = spawnGateway(port);
  // Same provider after a restart: it has none of the first gateway's memory
  const restartedPort = await getFreePort();
  const restartedUrl = `http://127.0.0.1:${restartedPort}`;
  const restartedGateway = spawnGateway(restartedPort);

  const proto = StellarMppClient.prototype as unknown as Record<string, unknown>;
  const stubbed = [
    "getOpmlModel",
    "openChannel",
    "getChannel",
    "cooperativeClose",
    "topUp",
    "lookupOpenChannelTx",
    "lookupTopUpTx",
    "submitInference",
    "lookupSubmitInferenceTx",
    "isExpiredWithoutInclusion",
    "getLatestLedgerSequence",
  ];
  const originals = new Map(stubbed.map((name) => [name, proto[name]]));
  const origFetch = globalThis.fetch;
  const origStateDir = process.env.STARCAST_STATE_DIR;
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "starcast-test16-"));

  // Simulated ledger
  const channels = new Map<bigint, StreamChannelRecord>();
  let nextId = BigInt(Date.now());
  let opens = 0;
  let openFailure: (() => void) | null = null;
  let closes: Array<{ cumulativeTokens: bigint; traceRootHex: string }> = [];
  let closeError: Error | null = null;
  let ledgerNow = 100;

  type Chat = { status: number; body: Record<string, any> }; // eslint-disable-line @typescript-eslint/no-explicit-any
  type Proxy = Awaited<ReturnType<typeof startStarcastProxy>>;
  const call = async (p: Proxy, route: string, body: unknown = {}, headers: Record<string, string> = {}): Promise<Chat> => {
    const r = await origFetch(`${p.baseUrl}/v1/${route}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
    return { status: r.status, body: (await r.json()) as Chat["body"] };
  };
  const chat = (p: Proxy, extra: Record<string, unknown> = {}, headers: Record<string, string> = {}) =>
    call(p, "chat/completions", { max_tokens: 4, messages: [{ role: "user", content: "Hello" }], ...extra }, headers);
  let resetStubs: () => void = () => {};
  const freshState = (name: string) => {
    resetStubs();
    const dir = path.join(base, name);
    process.env.STARCAST_STATE_DIR = dir;
    channels.clear();
    opens = 0;
    openFailure = null;
    closes = [];
    closeError = null;
    ledgerNow = 100;
    globalThis.fetch = origFetch;
    return dir;
  };
  const start = (opts: Partial<Parameters<typeof startStarcastProxy>[0]> = {}) =>
    startStarcastProxy({
      providerUrl: gatewayUrl,
      port: 0,
      budgetUsdc: 2,
      allowUnauthenticatedTopUp: true,
      logger: () => {},
      ...opts,
    });

  /** Pass requests through, letting `frames` rewrite or cut the provider's SSE frames. */
  const onStream = (frames: (frame: string, index: number) => string | "cut") => {
    globalThis.fetch = (async (url: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      const r = await origFetch(url, init);
      if (!String(url).endsWith("/api/mpp/stream") || !r.ok) return r;
      const reader = r.body!.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let index = 0;
      const body = new ReadableStream<Uint8Array>({
        async pull(ctrl) {
          while (!buffer.includes("\n\n")) {
            const { value, done } = await reader.read();
            if (done) return ctrl.close();
            buffer += decoder.decode(value, { stream: true });
          }
          const end = buffer.indexOf("\n\n") + 2;
          const out = frames(buffer.slice(0, end), index++);
          buffer = buffer.slice(end);
          if (out === "cut") {
            void reader.cancel().catch(() => undefined);
            ctrl.error(new Error("socket hang up"));
          } else {
            ctrl.enqueue(new TextEncoder().encode(out));
          }
        },
      });
      return new Response(body, { status: r.status, headers: r.headers });
    }) as typeof fetch;
  };

  try {
    await Promise.all([waitForServer(gatewayUrl), waitForServer(restartedUrl)]);
    const info = await fetchMppInfo(gatewayUrl);
    const stubs: Record<string, unknown> = {
      getOpmlModel: async () => ({
        modelSlot: 3,
        modelId: info.model_id,
        numLayers: 48,
        dModel: 2048,
        quantScheme: 1,
        modelWeightsRootHex: info.weights_root,
        minStake: 100_000_000n,
      }),
      async openChannel(this: StellarMppClient, a: Parameters<StellarMppClient["openChannel"]>[0]) {
        opens += 1;
        const now = Math.floor(Date.now() / 1000);
        const id = nextId++;
        const txHash = id.toString(16).padStart(64, "a");
        channels.set(id, {
          channelId: id,
          client: a.clientSigner.publicKey(),
          clientEd25519PkHex: "",
          provider: a.providerAddress,
          token: this.config.tokenContractId,
          modelSlot: a.modelSlot,
          deposit: a.depositStroops,
          pricePerToken: BigInt(a.pricePerTokenStroops),
          challengeWindowLedgers: 60,
          expiryLedger: ledgerNow + (a.ttlLedgers ?? 0),
          openedAtMs: 0n,
          status: "Open",
          claimedTokens: 0n,
          claimedAmount: 0n,
          voucherSeq: 0n,
          opmlJobId: 0n,
          closeInitiatedLedger: 0,
          closedAtMs: 0n,
        } as unknown as StreamChannelRecord);
        a.onSubmitted?.(txHash, {
          txHash,
          txXdr: "",
          maxTimeUnix: now + 60,
          preBroadcastLedger: ledgerNow,
          submittedAtUnix: now,
          sourceAddress: a.clientSigner.publicKey(),
          sequence: "1",
        });
        openFailure?.();
        return { channelId: id, txHash, ledger: ledgerNow };
      },
      lookupOpenChannelTx: async (txHash: string) => ({
        status: "SUCCESS",
        value: BigInt(`0x${txHash.replace(/^a+/, "")}`),
        txHash,
        ledger: ledgerNow,
      }),
      getChannel: async (id: bigint | number) => ({ ...channels.get(BigInt(id))! }),
      cooperativeClose: async (a: { channelId: bigint; cumulativeTokens: bigint; traceRootHex: string }) => {
        if (closeError) throw closeError;
        closes.push(a);
        const ch = channels.get(BigInt(a.channelId))!;
        ch.status = "SettledHonest";
        return { value: { ...ch }, txHash: "closetx", ledger: ledgerNow };
      },
      getLatestLedgerSequence: async () => ledgerNow,
    };
    resetStubs = () => {
      for (const [name, fn] of originals) proto[name] = fn;
      Object.assign(proto, stubs);
    };
    resetStubs();

    // 16a. Only this machine may spend: foreign Origin or Host is refused before any route runs
    {
      freshState("access");
      const p = await start({ noOnchain: true });
      const raw = (method: string, route: string, headers: Record<string, string>) =>
        new Promise<{ status: number; acao: string | undefined }>((resolve, reject) => {
          const r = http.request({ host: "127.0.0.1", port: p.port, method, path: route, headers }, (m) => {
            m.resume();
            m.on("end", () => resolve({ status: m.statusCode!, acao: m.headers["access-control-allow-origin"] as string | undefined }));
          });
          r.on("error", reject);
          r.end();
        });
      for (const headers of [
        { Origin: "https://evil.example", "Content-Type": "text/plain" },
        { Origin: "null" },
        { Origin: "http://localhost.evil.example" },
        { Origin: "http://evil.localhost:3000" },
        { Origin: "http://localhost:3000" },
        { Host: "evil.example:8080" },
      ] as Array<Record<string, string>>) {
        for (const [method, route] of [["POST", "/v1/mpp/close"], ["GET", "/v1/mpp/status"], ["OPTIONS", "/v1/mpp/close"]]) {
          const r = await raw(method, route, headers);
          assert.equal(r.status, 403, `${method} ${route} ${JSON.stringify(headers)}`);
          assert.equal(r.acao, undefined);
        }
      }
      assert.equal(p.session.getStatusSnapshot().lifecycle, "open", "a refused close must not close the session");
      const ownOrigin = `http://127.0.0.1:${p.port}`;
      const local = await raw("GET", "/v1/mpp/status", { Origin: ownOrigin });
      assert.deepEqual(local, { status: 200, acao: ownOrigin });
      assert.equal((await chat(p, {}, { Authorization: "Bearer anything" })).status, 200);
      await p.shutdown();

      await assert.rejects(() => start({ noOnchain: true, host: "0.0.0.0" }), /--api-key/);
      const keyed = await start({ noOnchain: true, apiKey: "s3cret", allowedOrigins: ["https://app.example"] });
      assert.equal((await chat(keyed)).status, 401);
      assert.equal((await chat(keyed, {}, { Authorization: "Bearer wrong" })).status, 401);
      const ok = { Authorization: "Bearer s3cret", Origin: "https://app.example" };
      assert.equal((await chat(keyed, {}, ok)).status, 200);
      assert.equal((await chat(keyed, {}, { Authorization: "Bearer s3cret", Origin: "http://localhost:3000" })).status, 200);
      assert.equal((await chat(keyed, {}, { Authorization: "Bearer s3cret", Origin: "http://evil.localhost:3000" })).status, 403);
      await keyed.shutdown();
    }

    // 16b. Histories from tool-using clients work; options that would change the reply are refused
    {
      freshState("compat");
      const p = await start({ noOnchain: true });
      const user = { role: "user", content: "Hello" };
      const toolCall = { id: "c1", type: "function", function: { name: "ls", arguments: "{}" } };
      for (const body of [
        { messages: [user, { role: "assistant", content: null, tool_calls: [toolCall] }, { role: "tool", tool_call_id: "c1", content: "a.txt" }, user] },
        { messages: [user, { role: "assistant", content: "" }, user] },
        { max_tokens: 4096, messages: [user] },
        { tools: [], n: 1, response_format: { type: "text" }, messages: [user] },
      ]) {
        const r = await chat(p, body);
        assert.equal(r.status, 200, JSON.stringify(r.body));
      }
      const before = p.session.getStatusSnapshot().cumulative_tokens;
      for (const body of [
        { tools: [{ type: "unsupported" }] },
        { functions: [{ name: "ls" }] },
        { n: 2 },
        { response_format: { type: "json_object" } },
        { messages: [{ role: "user", content: [{ type: "text", text: "What is this?" }, { type: "image_url", image_url: { url: "data:," } }] }] },
      ]) {
        assert.equal((await chat(p, body)).status, 400, JSON.stringify(body));
      }
      assert.equal(p.session.getStatusSnapshot().cumulative_tokens, before, "refused requests cost nothing");
      await p.shutdown();
    }

    // 16c. Leases that cannot be taken stop the deposit; a lock failure after it never repeats it
    {
      const dir = freshState("preflight");
      const wallet = Keypair.random().secret();
      const leases = path.join(dir, "channel-leases");
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(leases, "not a directory");
      const p = await start({ walletSecret: wallet });
      assert.equal((await chat(p)).status, 502);
      assert.equal(opens, 0, "no deposit without a working lease directory");
      fs.unlinkSync(leases);
      openFailure = () => {
        fs.rmSync(leases, { recursive: true, force: true });
        fs.writeFileSync(leases, "not a directory");
      };
      assert.equal((await chat(p)).status, 502);
      assert.equal((await chat(p)).status, 502);
      assert.equal(opens, 1, "a failing lease must not fund a second channel");
      fs.unlinkSync(leases);
      assert.equal((await chat(p)).status, 200);
      assert.equal(opens, 1);
      await p.shutdown();
    }

    // 16d. Records left by a dead process do not block, even if its PID is in use again (PID 1)
    {
      freshState("stale");
      const leaseDir = resolveChannelLeaseDir();
      fs.mkdirSync(leaseDir, { recursive: true });
      fs.writeFileSync(
        path.join(leaseDir, `${sha256Hex("stale|key")}.lock`),
        JSON.stringify({ version: 1, channelOwnerKey: "stale|key", channelId: "9", openTxHash: null, ownerPid: 1, ownerSessionId: "dead", acquiredAtMs: 0 }),
      );
      await claimLiveChannel("stale|key", "new-session", 9n);

      // Ctrl+C reaches the lock helper too; the lease must survive it while this process lives
      const helpers = spawnSync("pgrep", ["-P", String(process.pid), "-f", "channel-leases|flock"], { encoding: "utf8" });
      const pids = helpers.stdout.trim().split("\n").filter(Boolean).map(Number);
      assert.ok(pids.length > 0, "lock helper must be running");
      for (const pid of pids) {
        process.kill(pid, "SIGINT");
        process.kill(pid, "SIGTERM");
      }
      const rival = spawnSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `const s = await import(${JSON.stringify(new URL("./pending_open_store.js", import.meta.url).href)});
           try { await s.claimLiveChannel("stale|key", "rival", 9n); console.log("CLAIMED"); } catch (e) { console.log(e.name); }
           process.exit(0);`,
        ],
        { encoding: "utf8", env: process.env },
      );
      assert.equal(rival.stdout.trim(), "ChannelLeaseBusyError", "signals must not free a live lease");

      const now = Math.floor(Date.now() / 1000);
      for (const [maxTimeUnix, adoptable] of [[now + 60, false], [now - 1, true]] as const) {
        const txHash = (adoptable ? "b" : "c").repeat(64);
        recordOwnedPendingOpen("stale-open", "dead", {
          txHash,
          txXdr: null,
          maxTimeUnix,
          preBroadcastLedger: 1,
          submittedAtUnix: now - 60,
          sourceAddress: null,
          sequence: null,
        } as unknown as Parameters<typeof recordOwnedPendingOpen>[2]);
        const file = path.join(resolvePendingOpenDir(), `${txHash}.json`);
        fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, "utf8")), ownerPid: 1 }));
      }
      const child = spawnSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `const s = await import(${JSON.stringify(new URL("./pending_open_store.js", import.meta.url).href)});
           const r = await s.claimAdoptablePendingOpen("stale-open", "fresh"); console.log(r?.txHash ?? r?.tx?.txHash ?? "none"); process.exit(0);`,
        ],
        { encoding: "utf8", env: process.env },
      );
      assert.equal(child.stdout.trim(), "b".repeat(64), `only the expired record is adoptable ${child.stderr}`);
    }

    // 16e. Closing never pays for a tampered turn unless asked, and leaves the dispute possible
    {
      freshState("tampered");
      const lines: string[] = [];
      const opts = { walletSecret: Keypair.random().secret(), providerWalletSecret: Keypair.random().secret(), logger: (l: string) => lines.push(l) };
      const p = await start(opts);
      assert.equal((await chat(p, { max_tokens: 16 }, { "X-Starcast-Simulate-Fraud": "1" })).body.starcast.tampered, true);
      const refused = await call(p, "mpp/close");
      assert.equal(refused.status, 409);
      assert.equal(refused.body.error.code, "tampered_turn");
      assert.deepEqual(refused.body.error.turn_indexes, [1]);
      proto.submitInference = async () => {
        throw new Error("dispute admitted");
      };
      const dispute = await call(p, "mpp/dispute");
      assert.match(dispute.body.error.message, /dispute admitted/);
      const id = p.session.channelId!;
      await p.shutdown();
      assert.equal(closes.length, 0, "shutdown must not pay for a tampered turn");
      assert.match(lines.join("\n"), new RegExp(`turn #1 was flagged as tampered[^]*--resume-channel ${id}`));

      const again = await start({ ...opts, resumeChannelId: id, eagerOpen: true });
      assert.equal((await call(again, "mpp/close", { accept_tampered: true })).status, 200);
      assert.equal(closes.length, 1);
      assert.equal(closes[0].cumulativeTokens, 16n);
      await again.shutdown();
    }

    // 16f. Evidence stays until a provider-started close is settled; a dry run is not a dispute
    {
      const dir = freshState("closing");
      const p = await start({ walletSecret: Keypair.random().secret() });
      await chat(p, { max_tokens: 16 }, { "X-Starcast-Simulate-Fraud": "1" });
      const dry = await call(p, "mpp/dispute");
      assert.deepEqual(
        [dry.status, dry.body.disputed, dry.body.discrepancy_found, dry.body.dry_run],
        [200, false, true, true],
      );
      const ch = channels.get(p.session.channelId!)!;
      ch.status = "ClosingPending";
      const files = () => fs.readdirSync(path.join(dir, "channel-state")).filter((f) => f.endsWith(".json")).length;
      assert.equal((await call(p, "mpp/close")).body.settlement_state, "closing_pending");
      assert.equal(files(), 1, "evidence must survive the challenge window");
      const late = await call(p, "mpp/dispute");
      assert.equal(late.status, 409);
      assert.match(late.body.error.message, /not supported yet/);
      ch.status = "SettledHonest";
      assert.equal((await call(p, "mpp/close")).body.settlement_state, "settled_honest");
      assert.equal(files(), 0);
      await p.shutdown();
    }

    // 16g. The automatic wallet is saved privately, reused, and never shared by two live sessions
    {
      freshState("wallet");
      const create = () => Keypair.random().secret();
      const first = await claimSavedWallet("s1", create);
      assert.equal(first.created, true);
      assert.equal(fs.statSync(first.filePath).mode & 0o777, 0o600);
      await assert.rejects(() => claimSavedWallet("s2", create), /in use by another Starcast proxy.*--wallet/);
      first.release();
      let second: Awaited<ReturnType<typeof claimSavedWallet>> | null = null;
      for (let i = 0; i < 20 && !second; i++) second = await claimSavedWallet("s2", create).catch(() => null);
      assert.equal(second?.secret, first.secret);
      assert.equal(second?.created, false);
      second!.release();

      freshState("wallet-helper");
      globalThis.fetch = (async (url: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) =>
        String(url).startsWith(gatewayUrl) ? origFetch(url, init) : new Response("{}")) as typeof fetch; // Friendbot
      const p = await start();
      const killWalletHelper = () => {
        const pid = spawnSync("pgrep", ["-P", String(process.pid), "-f", "testnet-wallet.json.flock"], { encoding: "utf8" }).stdout.trim();
        assert.match(pid, /^\d+$/);
        process.kill(Number(pid), "SIGKILL");
      };
      const claimSoon = async (id: string) => {
        let w: Awaited<ReturnType<typeof claimSavedWallet>> | null = null;
        for (let i = 0; i < 20 && !w; i++) w = await claimSavedWallet(id, create).catch(() => null);
        return w;
      };
      assert.equal((await chat(p)).status, 200);
      killWalletHelper();
      const rival = await claimSoon("rival");
      assert.ok(rival);
      const refused = await chat(p);
      assert.notEqual(refused.status, 200);
      assert.match(refused.body.error.message, /in use by another Starcast proxy/);
      assert.notEqual((await call(p, "mpp/close")).status, 200);
      assert.equal(p.session.getStatusSnapshot().lifecycle, "open", "a refused close must not block the session");
      rival.release();
      let again = await chat(p);
      for (let i = 0; i < 20 && again.status !== 200; i++) again = await chat(p);
      assert.equal(again.body.starcast.cumulative_tokens, 8);
      await assert.rejects(() => claimSavedWallet("rival-2", create), /in use by another Starcast proxy/);

      // A refused close keeps the result of an operation that was queued ahead of it
      const s = p.session as unknown as { lifecycle: string; enqueue: (fn: () => Promise<void>) => Promise<void> };
      for (const result of ["closed", "disputing"]) {
        let holder: Awaited<ReturnType<typeof claimSoon>> = null;
        const ahead = s.enqueue(async () => {
          killWalletHelper();
          holder = await claimSoon("rival-3");
          s.lifecycle = result;
        });
        const refusedClose = p.session.close();
        assert.equal(s.lifecycle, "closing");
        await ahead;
        await assert.rejects(refusedClose, /in use by another Starcast proxy/);
        assert.equal(s.lifecycle, result);
        holder!.release();
        s.lifecycle = "open";
        let back = await chat(p);
        for (let i = 0; i < 20 && back.status !== 200; i++) back = await chat(p);
        assert.equal(back.status, 200);
      }
      await p.shutdown();
    }

    // 16h. A restart reuses the open channel at its own price and deposit instead of funding another
    {
      freshState("resume");
      const walletSecret = Keypair.random().secret();
      const run = async (opts: Parameters<typeof start>[0] = {}) => {
        const p = await start({ walletSecret, ...opts });
        const r = await chat(p);
        const snap = p.session.getStatusSnapshot();
        await p.shutdown();
        return { r, snap };
      };
      const one = await run();
      assert.equal(one.snap.cumulative_tokens, 4);
      const two = await run({ budgetUsdc: 3 });
      assert.equal(two.r.status, 200, JSON.stringify(two.r.body));
      assert.deepEqual([opens, two.snap.channel_id, two.snap.cumulative_tokens, two.snap.deposit_usdc], [1, one.snap.channel_id, 8, "2"]);

      const atPrice = (stroops: number) => {
        globalThis.fetch = (async (url: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
          const r = await origFetch(url, init);
          if (!/\/api\/mpp\/(info|stream)$/.test(String(url)) || r.headers.get("content-type")?.includes("event-stream")) return r;
          const text = (await r.text()).replace(/"price_per_token_stroops":\s*1000\b/g, `"price_per_token_stroops":${stroops}`);
          return new Response(text, { status: r.status, headers: r.headers });
        }) as typeof fetch;
      };
      // A lower price does not change what the open channel was agreed at
      atPrice(800);
      const cheaper = await run();
      assert.equal(cheaper.r.status, 200, JSON.stringify(cheaper.r.body));
      assert.deepEqual([opens, cheaper.snap.price_per_token_stroops, cheaper.snap.cumulative_tokens], [1, 1000, 12]);
      globalThis.fetch = origFetch;

      const fresh = await run({ newChannel: true });
      assert.equal(opens, 2);
      assert.notEqual(fresh.snap.channel_id, one.snap.channel_id);
      const back = await run({ resumeChannelId: BigInt(one.snap.channel_id!) });
      assert.deepEqual([opens, back.snap.channel_id, back.snap.cumulative_tokens], [2, one.snap.channel_id, 16]);

      // The provider refuses channels below its price, so do not resume one it would reject
      {
        const lines: string[] = [];
        atPrice(1200);
        await run({ logger: (l) => lines.push(l) });
        globalThis.fetch = origFetch;
        assert.equal(opens, 3);
        assert.match(lines.join("\n"), /was opened at 0\.0001 USDC\/token \(\$100 per 1M tokens\) and the provider now asks 0\.00012 USDC\/token \(\$120 per 1M tokens\)/);
      }

      // Expired channels are not resumed, and the log says how to get the deposit back
      ledgerNow = 100 + PROXY_TTL_LEDGERS;
      const lines: string[] = [];
      await run({ logger: (l) => lines.push(l) });
      assert.equal(opens, 4);
      assert.ok(lines.some((l) => l.includes(`starcast refund --id ${one.snap.channel_id}`)));
    }

    // 16i. A changed --budget still recovers the deposit of a crashed open
    {
      freshState("budget");
      const walletSecret = Keypair.random().secret();
      openFailure = () => {
        throw new SorobanCallError({ message: "lost confirmation", contractLabel: "mpp-stream-channel", txHash: "a".repeat(64), outcome: "unknown" });
      };
      const p = await start({ walletSecret });
      assert.equal((await chat(p)).status, 502);
      p.session.releasePendingOpenOwnership();
      openFailure = null;
      const q = await start({ walletSecret, budgetUsdc: 5 });
      assert.equal((await chat(q)).status, 200);
      assert.deepEqual([opens, q.session.getStatusSnapshot().deposit_usdc], [1, "2"]);
      await q.shutdown();
      await p.shutdown();
    }

    // 16j. The provider must describe one model and settle through the contract this proxy trusts
    {
      freshState("identity");
      const rewriteJson = (route: RegExp, from: RegExp, to: string) => {
        globalThis.fetch = (async (url: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
          const r = await origFetch(url, init);
          if (!route.test(String(url)) || r.headers.get("content-type")?.includes("event-stream")) return r;
          return new Response((await r.text()).replace(from, to), { status: r.status, headers: r.headers });
        }) as typeof fetch;
      };
      const walletSecret = Keypair.random().secret();
      rewriteJson(/\/info$/, /"model_slot":\s*3/, '"model_slot":4');
      await assert.rejects(() => start({ walletSecret }), /two different models/);
      rewriteJson(/\/stream$/, new RegExp(TESTNET_DEFAULTS.mppChannelId, "g"), TESTNET_DEFAULTS.tokenContractId);
      await assert.rejects(() => start({ walletSecret }), /Nothing was deposited.*--channel-contract/);
      assert.equal(opens, 0);

      // ... and a dispute bundle must belong to the disputed turn
      rewriteJson(/\/dispute-bundle$/, /"worker_trace_root":\s*"[0-9a-f]{64}"/, `"worker_trace_root":"${"0".repeat(64)}"`);
      const p = await start({ walletSecret });
      assert.equal((await chat(p)).status, 200);
      const d = await call(p, "mpp/dispute");
      assert.equal(d.status, 400);
      assert.match(d.body.error.message, /does not belong to turn #1/);
      await p.shutdown();
    }

    // 16k. A receipt that hashes other text is never paid
    {
      freshState("text");
      const p = await start({ walletSecret: Keypair.random().secret() });
      onStream((f) => f.replace(/"response_hash":\s*"[0-9a-f]{64}"/, `"response_hash":"${"1".repeat(64)}"`));
      const r = await chat(p);
      assert.equal(r.status, 502);
      assert.match(r.body.error.message, /does not match the text/);
      assert.equal(p.session.getStatusSnapshot().voucher_seq, 0);
      globalThis.fetch = origFetch;
      assert.equal((await chat(p)).status, 502, "an integrity fault must not be reconciled away");
      await p.shutdown();
    }

    // 16l. A cut stream settles at the gateway's count and the channel keeps working
    for (const cutAt of [1, 4]) {
      freshState(`cut-${cutAt}`);
      const p = await start({ walletSecret: Keypair.random().secret(), providerWalletSecret: Keypair.random().secret() });
      assert.equal((await chat(p)).status, 200);
      onStream((f, i) => (i === cutAt ? "cut" : f));
      assert.equal((await chat(p, { max_tokens: 8 })).status, 502);
      globalThis.fetch = origFetch;
      if (cutAt === 4) assert.equal((await chat(p)).status, 200, "the next chat must work");
      const agreed = p.session.getStatusSnapshot();
      const gw = await fetchMppChannelStatus(gatewayUrl, Number(agreed.channel_id), p.session.clientKeypair);
      const closed = await call(p, "mpp/close");
      assert.equal(closed.status, 200, JSON.stringify(closed.body));
      assert.equal(Number(closes[0].cumulativeTokens), Number(gw.cumulative_tokens), "must pay the total both sides agree on");
      await p.shutdown();
    }

    // 16m. A count we cannot explain is not paid silently: the user decides
    {
      freshState("gap");
      const opts = { walletSecret: Keypair.random().secret(), providerWalletSecret: Keypair.random().secret() };
      const p = await start(opts);
      assert.equal((await chat(p)).status, 200);
      onStream((f, i) => (i === 3 ? "cut" : f));
      const cutFetch = globalThis.fetch;
      const inflated = (async (url: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        if (!String(url).includes("/api/mpp/channel/")) return cutFetch(url, init);
        const status = (await (await origFetch(url, init)).json()) as Record<string, unknown>;
        return Response.json({ ...status, cumulative_tokens: 900 });
      }) as typeof fetch;
      globalThis.fetch = inflated;
      assert.equal((await chat(p, { max_tokens: 8 })).status, 502);
      assert.equal((await call(p, "mpp/close")).status, 500);
      const report = await call(p, "mpp/reconcile");
      assert.equal(report.status, 409);
      assert.match(report.body.error.message, /gateway counts 900.*accept_tokens/);
      assert.equal((await call(p, "mpp/reconcile", { accept_tokens: 3 })).status, 409, "cannot go below what is signed");
      assert.equal((await call(p, "mpp/reconcile", { accept_tokens: 6 })).status, 200);
      for (let i = 0; i < 2; i++) {
        const refused = await chat(p);
        assert.equal(refused.status, 409);
        assert.match(refused.body.error.message, /can only be closed.*you chose 6 tokens, the gateway counts 900/);
      }
      // ... also after a restart, where only the named channel is loaded to be closed
      closeError = new SorobanCallError({ message: "close failed", contractLabel: "mpp-stream-channel", outcome: "rejected" });
      const id = p.session.channelId!;
      await p.shutdown();
      closeError = null;
      const lines: string[] = [];
      const other = await start({ ...opts, logger: (l) => lines.push(l) });
      globalThis.fetch = origFetch;
      assert.equal((await chat(other)).status, 200);
      assert.equal(opens, 2);
      assert.match(lines.join("\n"), new RegExp(`#${id} can only be closed`));
      await other.shutdown();
      closes = [];
      globalThis.fetch = inflated;
      const closer = await start({ ...opts, resumeChannelId: id });
      const closed = await call(closer, "mpp/close");
      assert.equal(closed.status, 200, JSON.stringify(closed.body));
      assert.equal(closes[0].cumulativeTokens, 6n);
      await closer.shutdown();
    }

    {
      freshState("gap-offline");
      const p = await start({ walletSecret: Keypair.random().secret(), providerWalletSecret: Keypair.random().secret() });
      assert.equal((await chat(p)).status, 200);
      onStream((f, i) => (i === 3 ? "cut" : f));
      const cutFetch = globalThis.fetch;
      globalThis.fetch = (async (url: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        if (String(url).includes("/api/mpp/channel/")) throw new Error("unreachable");
        return cutFetch(url, init);
      }) as typeof fetch;
      assert.equal((await chat(p, { max_tokens: 8 })).status, 502);
      assert.equal((await call(p, "mpp/reconcile", { accept_tokens: 5 })).status, 200);
      globalThis.fetch = origFetch;
      assert.notEqual((await chat(p)).status, 200);
      assert.match((await chat(p)).body.error.message, /can only be closed: you chose 5 tokens, the gateway counts/);
      assert.equal((await call(p, "mpp/close")).status, 200);
      assert.equal(closes[0].cumulativeTokens, 5n);
      await p.shutdown();
    }

    // 16n. A silent provider is given up on, and the next request works
    {
      freshState("silent");
      const p = await start({ walletSecret: Keypair.random().secret(), streamIdleTimeoutMs: 300 });
      globalThis.fetch = (async (url: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        if (!String(url).endsWith("/api/mpp/stream")) return origFetch(url, init);
        return new Promise<Response>((_, reject) => {
          init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason));
        });
      }) as typeof fetch;
      const r = await chat(p);
      assert.equal(r.status, 502);
      assert.match(r.body.error.message, /sent no data/);
      globalThis.fetch = origFetch;
      assert.equal((await chat(p)).status, 200);
      await p.shutdown();
    }

    // 16o. Nothing more is spent on a channel about to expire
    {
      freshState("expiry");
      const p = await start({ walletSecret: Keypair.random().secret(), ttlLedgers: 200 });
      assert.equal((await chat(p)).status, 200);
      assert.equal(p.session.getStatusSnapshot().expiry_ledger, 300);
      ledgerNow = 260;
      (p.session as unknown as { ledgerSample: unknown }).ledgerSample = null;
      const r = await chat(p);
      assert.equal(r.status, 402);
      assert.equal(r.body.error.code, "channel_expired");
      assert.equal((await call(p, "mpp/topup", { extra_usdc: 1 })).status, 400);
      await p.shutdown();
    }

    // 16p. A close that settled nothing leaves the channel usable; an unknown outcome does not
    for (const outcome of ["rejected", "unknown"] as const) {
      freshState(`close-${outcome}`);
      const p = await start({ walletSecret: Keypair.random().secret(), providerWalletSecret: Keypair.random().secret() });
      assert.equal((await chat(p)).status, 200);
      closeError = new SorobanCallError({ message: "close failed", contractLabel: "mpp-stream-channel", txHash: "f".repeat(64), outcome });
      assert.equal((await call(p, "mpp/close")).status, 500);
      assert.equal((await chat(p)).status, outcome === "rejected" ? 200 : 409);
      closeError = null;
      assert.equal((await call(p, "mpp/close")).status, 200);
      await p.shutdown();
    }

    // 16q. An unconfirmed top-up does not stop chats, and a different amount is a new top-up
    {
      freshState("topup");
      let sent: bigint[] = [];
      let confirmed = false;
      proto.topUp = async (a: { channelId: bigint; extraDepositStroops: bigint; onSubmitted?: (h: string, m: unknown) => void }) => {
        sent.push(a.extraDepositStroops);
        const txHash = String(sent.length).repeat(64);
        const meta = { txHash, txXdr: "", maxTimeUnix: Math.floor(Date.now() / 1000) + 60, preBroadcastLedger: 100, submittedAtUnix: 1, sourceAddress: null, sequence: null };
        a.onSubmitted?.(txHash, meta);
        channels.get(BigInt(a.channelId))!.deposit += a.extraDepositStroops;
        if (sent.length === 1) {
          throw new SorobanCallError({ message: "lost confirmation", contractLabel: "mpp-stream-channel", txHash, outcome: "unknown" });
        }
        return { channel: { ...channels.get(BigInt(a.channelId))! }, txHash, ledger: ledgerNow };
      };
      proto.lookupTopUpTx = async (txHash: string) =>
        confirmed
          ? { status: "SUCCESS", value: undefined, txHash, ledger: ledgerNow }
          : { status: "NOT_FOUND", txHash, latestLedger: 101, latestLedgerCloseTime: 1, oldestLedger: 1, oldestLedgerCloseTime: 1 };
      const p = await start({ walletSecret: Keypair.random().secret() });
      assert.equal((await chat(p)).status, 200);
      assert.equal((await call(p, "mpp/topup", { extra_usdc: 1 })).status, 502);
      assert.equal((await chat(p)).status, 200, "the confirmed balance must stay usable");
      confirmed = true;
      const other = await call(p, "mpp/topup", { extra_usdc: 3 });
      assert.equal(other.status, 200, JSON.stringify(other.body));
      assert.deepEqual([sent, other.body.deposit_usdc], [[10_000_000n, 30_000_000n], "6"]);
      await p.shutdown();
    }

    // 16r. Shutdown cuts a long reply short instead of waiting for it
    {
      freshState("shutdown");
      const p = await start({ walletSecret: Keypair.random().secret() });
      assert.equal((await chat(p)).status, 200);
      let reachedStream: () => void = () => {};
      const streaming = new Promise<void>((resolve) => (reachedStream = resolve));
      const sentStops: string[] = [];
      globalThis.fetch = (async (url: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        if (String(url).endsWith("/stop")) sentStops.push(String(url));
        return origFetch(url, init);
      }) as typeof fetch;
      const inner = globalThis.fetch;
      let release: () => void = () => {};
      const stopped = new Promise<void>((resolve) => (release = resolve));
      onStream((f) => f);
      const passThrough = globalThis.fetch;
      globalThis.fetch = (async (url: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        if (String(url).endsWith("/stop")) {
          release();
          return inner(url, init);
        }
        const r = await passThrough(url, init);
        if (!String(url).endsWith("/api/mpp/stream") || !r.ok) return r;
        // Hand over the first frame, then stall until the proxy asks the gateway to stop
        const reader = r.body!.getReader();
        let frames = 0;
        return new Response(
          new ReadableStream<Uint8Array>({
            async pull(ctrl) {
              if (frames++ === 1) {
                reachedStream();
                await stopped;
              }
              const { value, done } = await reader.read();
              if (done) ctrl.close();
              else ctrl.enqueue(value);
            },
          }),
          { status: r.status, headers: r.headers },
        );
      }) as typeof fetch;
      const reply = chat(p, { max_tokens: 64 }).catch(() => null);
      await streaming;
      const startedAt = Date.now();
      await p.shutdown();
      await reply;
      assert.equal(sentStops.length, 1);
      assert.ok(Date.now() - startedAt < 15_000, "shutdown must not wait for the whole reply");
    }

    // 16s. A provider that was never reached leaves nothing to settle: a restart reuses the channel
    {
      freshState("unreachable");
      const walletSecret = Keypair.random().secret();
      const p = await start({ walletSecret });
      assert.equal((await call(p, "mpp/reconcile")).status, 200);
      assert.equal(opens, 0, "reconcile must never fund a channel");
      assert.equal((await chat(p)).status, 200);
      globalThis.fetch = (async (url: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        if (String(url).startsWith(gatewayUrl)) {
          throw new TypeError("fetch failed", { cause: Object.assign(new Error("refused"), { code: "ECONNREFUSED" }) });
        }
        return origFetch(url, init);
      }) as typeof fetch;
      assert.equal((await chat(p)).status, 502);
      await p.shutdown();
      globalThis.fetch = origFetch;
      const q = await start({ walletSecret });
      assert.equal((await chat(q)).status, 200);
      assert.deepEqual([opens, q.session.getStatusSnapshot().cumulative_tokens], [1, 8]);
      await q.shutdown();
    }

    // 16t. Usage left unclear by a crash is never guessed on restart; the user settles it
    {
      freshState("crash");
      const opts = { walletSecret: Keypair.random().secret(), providerWalletSecret: Keypair.random().secret() };
      const p = await start(opts);
      assert.equal((await chat(p)).status, 200);
      onStream((f, i) => (i === 3 ? "cut" : f));
      const cutFetch = globalThis.fetch;
      globalThis.fetch = (async (url: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        if (String(url).includes("/api/mpp/channel/")) throw new Error("gateway unreachable");
        return cutFetch(url, init);
      }) as typeof fetch;
      assert.equal((await chat(p, { max_tokens: 8 })).status, 502);
      const id = p.session.channelId!;
      await p.shutdown();
      assert.equal(closes.length, 0, "unclear usage must not be settled");
      globalThis.fetch = origFetch;

      const lines: string[] = [];
      const q = await start({ ...opts, logger: (l) => lines.push(l) });
      assert.equal((await chat(q)).status, 200);
      assert.equal(opens, 2);
      assert.match(lines.join("\n"), new RegExp(`#${id} has unsettled usage; restart with --resume-channel ${id}`));
      await q.shutdown();

      const r = await start({ ...opts, resumeChannelId: id });
      const blocked = await chat(r);
      assert.equal(blocked.status, 502);
      assert.match(blocked.body.error.message, /out of sync.*\/v1\/mpp\/reconcile/);
      assert.equal((await call(r, "mpp/reconcile")).status, 409);
      const gw = await fetchMppChannelStatus(gatewayUrl, Number(id), r.session.clientKeypair);
      assert.equal((await call(r, "mpp/reconcile", { accept_tokens: gw.cumulative_tokens })).status, 200);
      const resumed = await chat(r);
      assert.equal(resumed.status, 200, JSON.stringify(resumed.body));
      assert.equal(resumed.body.starcast.cumulative_tokens, Number(gw.cumulative_tokens) + 4);
      assert.equal((await call(r, "mpp/close")).status, 200);
      await r.shutdown();
    }

    // 16u. Rejected requests never add to the bill, however often they are retried
    {
      freshState("rejected");
      const p = await start({ walletSecret: Keypair.random().secret(), providerWalletSecret: Keypair.random().secret() });
      assert.equal((await chat(p)).status, 200);
      let counted = 4;
      globalThis.fetch = (async (url: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        if (String(url).endsWith("/api/mpp/stream")) {
          counted += 16;
          return Response.json({ detail: "busy" }, { status: 409 });
        }
        const r = await origFetch(url, init);
        if (!String(url).includes("/api/mpp/channel/")) return r;
        return Response.json({ ...((await r.json()) as object), cumulative_tokens: counted });
      }) as typeof fetch;
      for (let i = 0; i < 3; i++) assert.equal((await chat(p)).status, 502);
      const snap = p.session.getStatusSnapshot();
      assert.equal(snap.cumulative_tokens, 4);
      assert.match(String(snap.desynced_reason), /4 tokens received in total, but the gateway counts/);
      await p.shutdown();
      assert.equal(closes.length, 0);
    }

    // 16v. Cut streams share one allowance until a reply completes
    {
      freshState("allowance");
      const p = await start({ walletSecret: Keypair.random().secret(), cadence: 8 });
      assert.equal((await chat(p)).status, 200);
      let counted = 4;
      onStream(() => "cut");
      const cutFetch = globalThis.fetch;
      globalThis.fetch = (async (url: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        if (String(url).endsWith("/api/mpp/stream")) {
          counted += 10;
          return cutFetch(url, { ...init, body: JSON.stringify({ ...JSON.parse(String(init!.body)), expected_prior_channel_tokens: undefined }) });
        }
        const r = await origFetch(url, init);
        if (!String(url).includes("/api/mpp/channel/")) return r;
        return Response.json({ ...((await r.json()) as object), cumulative_tokens: counted, active_stream: false });
      }) as typeof fetch;
      for (let i = 0; i < 4; i++) await chat(p);
      assert.equal(p.session.getStatusSnapshot().cumulative_tokens, 14, "10 tokens fit the allowance of 16, 20 do not");
      await p.shutdown();
    }

    // 16w. A gateway that restarts and forgets the channel does not strand it
    for (const settledFirst of [true, false]) {
      freshState(`forgot-${settledFirst}`);
      const p = await start({ walletSecret: Keypair.random().secret(), providerWalletSecret: Keypair.random().secret() });
      assert.equal((await chat(p)).status, 200);
      onStream((f, i) => (i === 3 ? "cut" : f));
      const cutFetch = globalThis.fetch;
      globalThis.fetch = (async (url: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        if (!settledFirst && String(url).includes("/api/mpp/channel/")) throw new Error("gateway died");
        return cutFetch(url, init);
      }) as typeof fetch;
      assert.equal((await chat(p, { max_tokens: 8 })).status, 502);
      const afterCut = p.session.getStatusSnapshot();
      assert.equal(afterCut.desynced_reason === null, settledFirst);
      globalThis.fetch = (async (url: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) =>
        origFetch(String(url).replace(gatewayUrl, restartedUrl), init)) as typeof fetch;
      if (settledFirst) assert.equal((await chat(p)).status, 502, "the first request finds out");
      const next = await chat(p);
      assert.equal(next.status, 200, JSON.stringify(next.body));
      assert.equal(next.body.starcast.cumulative_tokens, 8, "continues from the last total both sides can prove");
      assert.equal((await call(p, "mpp/close")).status, 200);
      assert.equal(closes[0].cumulativeTokens, 8n);
      await p.shutdown();
    }

    // 16x. Losing the lock helper stops the session instead of letting two proxies sign
    {
      const killLockHelpers = async (session: unknown) => {
        const s = session as { channelOwnerKey: (id: bigint) => string; channelId: bigint; sessionId: string };
        const pids = spawnSync("pgrep", ["-P", String(process.pid), "-f", "flock"], { encoding: "utf8" })
          .stdout.trim().split("\n").filter(Boolean).map(Number);
        assert.ok(pids.length > 0);
        for (const pid of pids) process.kill(pid, "SIGKILL");
        for (let i = 0; i < 200 && !isChannelLeaseLost(s.channelOwnerKey(s.channelId), s.sessionId); i++) {
          await new Promise((r) => setTimeout(r, 10));
        }
      };

      // In the middle of a reply: no voucher is sent, and the saved state is left to the next owner
      const dir = path.join(freshState("helper-midreply"), "channel-state");
      const mid = await start({ walletSecret: Keypair.random().secret() });
      assert.equal((await chat(mid)).status, 200);
      let vouchers = 0;
      let saved = "";
      const file = path.join(dir, fs.readdirSync(dir).find((f) => f.endsWith(".json"))!);
      globalThis.fetch = (async (url: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        if (String(url).endsWith("/api/mpp/voucher")) vouchers++;
        if (String(url).endsWith("/api/mpp/stream")) {
          await killLockHelpers(mid.session);
          saved = fs.readFileSync(file, "utf8");
        }
        return origFetch(url, init);
      }) as typeof fetch;
      const cut = await chat(mid);
      assert.notEqual(cut.status, 200);
      assert.match(cut.body.error.message, /helper process was stopped/);
      assert.equal(vouchers, 0);
      await mid.shutdown();
      assert.ok(saved.length > 0);
      assert.equal(fs.readFileSync(file, "utf8"), saved);

      freshState("helper");
      const walletSecret = Keypair.random().secret();
      const p = await start({ walletSecret });
      assert.equal((await chat(p)).status, 200);
      await killLockHelpers(p.session);
      const refused = await chat(p);
      assert.equal(refused.status, 409);
      assert.match(refused.body.error.message, /helper process was stopped.*Restart this proxy/);
      await p.shutdown();
      const q = await start({ walletSecret });
      assert.equal((await chat(q)).body.starcast.cumulative_tokens, 8);
      assert.equal(opens, 1);
      await q.shutdown();
    }

    // 16y. An open whose result the RPC lost asks once, then stops blocking later starts
    {
      const dir = freshState("unknowable");
      const walletSecret = Keypair.random().secret();
      openFailure = () => {
        throw new SorobanCallError({ message: "lost confirmation", contractLabel: "mpp-stream-channel", txHash: "a".repeat(64), outcome: "unknown" });
      };
      const p = await start({ walletSecret });
      assert.equal((await chat(p)).status, 502);
      openFailure = null;
      proto.lookupOpenChannelTx = async (txHash: string) => ({
        status: "NOT_FOUND",
        txHash,
        latestLedger: 900,
        latestLedgerCloseTime: Math.floor(Date.now() / 1000) + 3600,
        oldestLedger: 800,
        oldestLedgerCloseTime: Math.floor(Date.now() / 1000) + 1800,
      });
      proto.isExpiredWithoutInclusion = async () => false;
      const asked = await chat(p);
      assert.equal(asked.status, 502);
      assert.match(asked.body.error.message, /--resume-channel <id>.*--new-channel/);
      await p.shutdown();
      // A record that cannot be moved must not keep the others in place
      const pendingDir = path.join(dir, "pending-opens");
      const [real] = fs.readdirSync(pendingDir).filter((f) => f.endsWith(".json") && !f.startsWith("."));
      const stuck = path.join(pendingDir, `${"0".repeat(64)}.json`);
      const copy = fs.readFileSync(path.join(pendingDir, real), "utf8").split(real.slice(0, 64)).join("0".repeat(64));
      fs.writeFileSync(stuck, copy, { mode: 0o600 });
      fs.mkdirSync(`${stuck}.unresolved`);
      const lines: string[] = [];
      const q = await start({ walletSecret, newChannel: true, logger: (l) => lines.push(l) });
      assert.equal((await chat(q)).status, 200);
      assert.equal(opens, 2);
      assert.match(lines.join("\n"), /Could not set aside unconfirmed open 0{64}/);
      fs.rmSync(stuck);
      fs.rmdirSync(`${stuck}.unresolved`);
      assert.match(lines.join("\n"), /Set aside unconfirmed open_channel transaction/);
      const records = fs.readdirSync(path.join(dir, "pending-opens")).filter((f) => !f.startsWith("."));
      assert.equal(records.length, 1, "the only local trace of a possible deposit must survive");
      assert.match(records[0], /^[0-9a-f]{64}\.json\.unresolved$/);
      await q.shutdown();
      const r = await start({ walletSecret });
      assert.equal((await chat(r)).status, 200);
      assert.equal(opens, 2, "a default start must work again and reuse the channel");
      await r.shutdown();
    }

    // 16z. A dispute that never started does not block the session, and reconcile never opens
    {
      freshState("leftovers");
      const opts = { walletSecret: Keypair.random().secret(), providerWalletSecret: Keypair.random().secret() };
      const p = await start(opts);
      await chat(p, { max_tokens: 16 }, { "X-Starcast-Simulate-Fraud": "1" });
      const txHash = "d".repeat(64);
      proto.submitInference = async (a: { onSubmitted?: (h: string, m: unknown) => void }) => {
        a.onSubmitted?.(txHash, { txHash, txXdr: "", maxTimeUnix: 1, preBroadcastLedger: 100, submittedAtUnix: 1, sourceAddress: null, sequence: null });
        throw new SorobanCallError({ message: "lost confirmation", contractLabel: "opml-judge", txHash, outcome: "unknown" });
      };
      assert.equal((await call(p, "mpp/dispute")).status, 400);
      proto.lookupSubmitInferenceTx = async () => ({ status: "FAILED", txHash, detail: "txFailed" });
      assert.equal((await call(p, "mpp/close")).body.error.code, "tampered_turn");
      proto.submitInference = async () => {
        throw new Error("dispute admitted");
      };
      assert.match((await call(p, "mpp/dispute")).body.error.message, /dispute admitted/);
      await p.shutdown();
      await assert.rejects(
        () => p.session.runTurn({ messages: [{ role: "user", content: "Hello" }] }),
        /shutting down/,
        "a request that outlives shutdown must not spend",
      );

      freshState("failed-open");
      openFailure = () => {
        throw new SorobanCallError({ message: "lost confirmation", contractLabel: "mpp-stream-channel", txHash: "a".repeat(64), outcome: "unknown" });
      };
      const q = await start(opts);
      assert.equal((await chat(q)).status, 502);
      openFailure = null;
      proto.lookupOpenChannelTx = async (hash: string) => ({ status: "FAILED", txHash: hash, detail: "txFailed" });
      assert.equal((await call(q, "mpp/reconcile")).status, 200);
      assert.equal(opens, 1, "reconcile must never fund a channel");
      await q.shutdown();

      for (const status of ["SettledHonest", "ExpiredRefunded", "ClosingPending"]) {
        freshState(`finished-${status}`);
        const first = await start(opts);
        assert.equal((await chat(first)).status, 200);
        const id = first.session.channelId!;
        closeError = new SorobanCallError({ message: "close failed", contractLabel: "mpp-stream-channel", outcome: "rejected" });
        await first.shutdown();
        closeError = null;
        Object.assign(channels.get(id)!, { status, claimedTokens: 4n, claimedAmount: 4000n, voucherSeq: 1n });
        const r = await start({ ...opts, resumeChannelId: id });
        assert.equal((await call(r, "mpp/reconcile")).status, 409);
        const after = await chat(r);
        assert.notEqual(after.status, 200, "a finished channel cannot pay for a reply");
        assert.match(after.body.error.message, /is not Open/);

        // Closing may load it. If that close then fails, chats must still be refused
        const readChannel = proto.getChannel as (...a: unknown[]) => Promise<unknown>;
        let reads = 0;
        proto.getChannel = async (...a: unknown[]) => {
          if (++reads === 2) throw new Error("rpc read failed (HTTP 429)");
          return readChannel(...a);
        };
        let spent = 0;
        globalThis.fetch = (async (url: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
          if (/\/api\/mpp\/(stream|voucher)$/.test(String(url))) spent++;
          return origFetch(url, init);
        }) as typeof fetch;
        closeError = new SorobanCallError({ message: "close failed", contractLabel: "mpp-stream-channel", outcome: "rejected" });
        assert.equal((await call(r, "mpp/close")).status, 500);
        assert.equal(reads, 2);
        closeError = null;
        const reopened = await chat(r);
        assert.equal(reopened.status, 409);
        assert.match(reopened.body.error.message, new RegExp(`can only be closed: it is ${status} on-chain`));
        assert.equal(spent, 0);
        assert.equal((await call(r, "mpp/close")).status, 200, "closing still works once the chain can be read");
        globalThis.fetch = origFetch;
        await r.shutdown();
      }
    }

    // 16aa. A resume that fails halfway leaves no totals behind
    {
      const dir = freshState("rollback");
      const walletSecret = Keypair.random().secret();
      const p = await start({ walletSecret });
      assert.equal((await chat(p)).status, 200);
      await p.shutdown();
      const q = await start({ walletSecret });
      fs.chmodSync(path.join(dir, "channel-state"), 0o500);
      try {
        assert.equal((await chat(q)).status, 502);
      } finally {
        fs.chmodSync(path.join(dir, "channel-state"), 0o700);
      }
      const snap = q.session.getStatusSnapshot();
      assert.deepEqual([snap.channel_id, snap.cumulative_tokens, snap.voucher_seq], [null, 0, 0]);
      assert.equal((await chat(q)).body.starcast.cumulative_tokens, 8);
      assert.equal(opens, 1);
      await q.shutdown();
    }

    // 16ab. A receipt without valid commitments is never signed, and its usage is never settled alone
    for (const [field, value] of [
      ["weights_root", undefined],
      ["response_hash", 7],
      ["trace_root", undefined],
      ["trace_root", "zz".repeat(32)],
      ["trace_root", "00".repeat(32)],
      ["stream_id", "another-stream"],
    ] as Array<[string, unknown]>) {
      freshState(`receipt-${field}-${String(value).slice(0, 2)}`);
      const p = await start({ walletSecret: Keypair.random().secret(), providerWalletSecret: Keypair.random().secret() });
      onStream((f) => {
        if (!f.startsWith("event: receipt")) return f;
        const at = f.indexOf("data: ") + "data: ".length;
        return `${f.slice(0, at)}${JSON.stringify({ ...JSON.parse(f.slice(at)), [field]: value })}\n\n`;
      });
      const edited = globalThis.fetch;
      let vouchers = 0;
      globalThis.fetch = (async (url: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        if (String(url).endsWith("/api/mpp/voucher")) vouchers++;
        return edited(url, init);
      }) as typeof fetch;
      const label = `${field}=${String(value)}`;
      const broken = await chat(p);
      assert.notEqual(broken.status, 200, label);
      assert.match(broken.body.error.message, /Receipt .*refusing to sign/, label);
      globalThis.fetch = origFetch;
      const snap = p.session.getStatusSnapshot();
      assert.deepEqual([vouchers, snap.voucher_seq], [0, 0], label);
      assert.match(String(snap.desynced_reason), /refusing to sign/, label);
      assert.notEqual((await chat(p)).status, 200, label);
      assert.notEqual((await call(p, "mpp/close")).status, 200, label);
      assert.equal(closes.length, 0, label);
      assert.equal((await call(p, "mpp/reconcile", { accept_tokens: 4 })).status, 200, "the user can still choose to pay");
      assert.equal((await call(p, "mpp/close")).status, 200);
      assert.equal(closes[0].cumulativeTokens, 4n);
      await p.shutdown();
    }

    // 16ac. The provider can claim any voucher we signed, so the total never goes below one
    for (const mode of ["gateway died", "agreed, then gateway restarted", "both restarted"]) {
      freshState(`floor-${mode.replace(/\W+/g, "-")}`);
      const opts = { walletSecret: Keypair.random().secret(), providerWalletSecret: Keypair.random().secret(), cadence: 8 };
      let p = await start(opts);
      assert.equal((await chat(p)).status, 200);
      const sent: number[] = [];
      onStream((f, i) => (sent.length > 0 && i >= 12 ? "cut" : f));
      const cutFetch = globalThis.fetch;
      globalThis.fetch = (async (url: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        if (String(url).endsWith("/api/mpp/voucher")) sent.push(JSON.parse(String(init!.body)).cumulative_tokens);
        if (!mode.startsWith("agreed") && String(url).includes("/api/mpp/channel/")) throw new Error("gateway died");
        return cutFetch(url, init);
      }) as typeof fetch;
      assert.equal((await chat(p, { max_tokens: 64 })).status, 502);
      const signed = Math.max(...sent);
      assert.ok(signed >= 12, "an interim voucher was sent");
      const afterCut = p.session.getStatusSnapshot();
      assert.equal(afterCut.desynced_reason === null, mode.startsWith("agreed"));
      if (mode === "both restarted") {
        const resumeChannelId = p.session.channelId!;
        await p.shutdown();
        assert.equal(closes.length, 0);
        globalThis.fetch = origFetch;
        p = await start({ ...opts, resumeChannelId, providerUrl: restartedUrl });
        assert.notEqual((await chat(p)).status, 200);
      }
      globalThis.fetch = (async (url: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        if (String(url).endsWith("/api/mpp/voucher")) sent.push(JSON.parse(String(init!.body)).cumulative_tokens);
        return origFetch(String(url).replace(gatewayUrl, restartedUrl), init);
      }) as typeof fetch;
      if (mode === "both restarted") {
        for (const tooLow of [0, 4, signed - 1]) {
          const refused = await call(p, "mpp/reconcile", { accept_tokens: tooLow });
          assert.equal(refused.status, 409, `accept ${tooLow}`);
          assert.match(refused.body.error.message, new RegExp(`at least ${signed}`));
        }
        assert.equal((await call(p, "mpp/reconcile", { accept_tokens: signed })).status, 200);
      } else {
        assert.notEqual((await chat(p)).status, 200);
      }
      const refused = await chat(p);
      assert.equal(refused.status, 409, mode);
      assert.match(refused.body.error.message, /can only be closed: the gateway lost its record/);
      const total = p.session.getStatusSnapshot().cumulative_tokens;
      assert.ok(total >= signed, `${mode}: total ${total} is below the signed ${signed}`);
      if (mode.startsWith("agreed")) assert.equal(total, afterCut.cumulative_tokens);
      assert.deepEqual(sent, [...sent].sort((a, b) => a - b), "vouchers only ever go up");
      assert.equal((await call(p, "mpp/close")).status, 200);
      assert.equal(closes[0].cumulativeTokens, BigInt(total));
      await p.shutdown();
    }

    // 16ad. After a restart, disputes and top-up retries load the channel a chat would resume
    for (const [byId, external] of [[false, false], [true, false], [false, true]]) {
      freshState(`lazy-${byId}-${external}`);
      const opts = {
        walletSecret: Keypair.random().secret(),
        ...(external ? {} : { providerWalletSecret: Keypair.random().secret() }),
      };
      let topUps = 0;
      proto.topUp = async (a: { channelId: bigint; extraDepositStroops: bigint; onSubmitted?: (h: string) => void }) => {
        topUps += 1;
        a.onSubmitted?.("e".repeat(64));
        const ch = channels.get(BigInt(a.channelId))!;
        ch.deposit += a.extraDepositStroops;
        return { channel: { ...ch }, txHash: "e".repeat(64), ledger: ledgerNow };
      };
      proto.submitInference = async () => {
        throw new Error("dispute admitted");
      };
      const p = await start(opts);
      await chat(p, { max_tokens: 16 }, { "X-Starcast-Simulate-Fraud": "1" });
      globalThis.fetch = (async (url: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        if (/top-?up/.test(String(url))) throw new Error("gateway unreachable");
        return origFetch(url, init);
      }) as typeof fetch;
      assert.equal((await call(p, "mpp/topup", { extra_usdc: 1, operation_id: "op-1" })).status, 502);
      const id = p.session.channelId!;
      await p.shutdown();
      globalThis.fetch = origFetch;
      const again = byId ? { ...opts, resumeChannelId: id } : opts;

      const retry = { extra_usdc: 1, operation_id: "op-1" };
      for (const body of byId ? [{ sync_only: true }, retry] : [retry, retry]) {
        const q = await start(again);
        const synced = await call(q, "mpp/topup", body);
        assert.equal(synced.status, 200, JSON.stringify(synced.body));
        assert.equal(synced.body.retried_sync_only, true);
        assert.equal(synced.body.channel_id, Number(id));
        await q.shutdown();
      }
      const r = await start(again);
      const disputed = await call(r, "mpp/dispute");
      if (external) assert.equal(disputed.body.dry_run, true, JSON.stringify(disputed.body));
      else assert.match(disputed.body.error.message, /dispute admitted/);
      assert.equal(r.session.channelId, id);
      await r.shutdown();
      assert.deepEqual([opens, topUps], [1, 1], "nothing is funded twice");

      const fresh = await start({ ...opts, newChannel: true });
      assert.match((await call(fresh, "mpp/dispute")).body.error.message, /No open channel to dispute/);
      assert.match((await call(fresh, "mpp/topup", { sync_only: true })).body.error.message, /No pending top-up/);
      assert.equal(opens, 1);
      await fresh.shutdown();
    }

    // 16ae. Every request to the provider can time out, or a stalled one would block Ctrl+C
    {
      freshState("timeouts");
      const p = await start({ walletSecret: Keypair.random().secret(), providerWalletSecret: Keypair.random().secret() });
      const seen = new Map<string, boolean>();
      globalThis.fetch = (async (url: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        const route = new URL(String(url)).pathname.replace(/\/\d+$/, "");
        seen.set(route, (seen.get(route) ?? true) && Boolean(init?.signal));
        return origFetch(url, init);
      }) as typeof fetch;
      await chat(p, { max_tokens: 16 }, { "X-Starcast-Simulate-Fraud": "1" });
      await fetchMppInfo(gatewayUrl);
      await p.shutdown();
      assert.ok(seen.has("/api/mpp/dispute-bundle"), [...seen.keys()].join());
      assert.deepEqual([...seen].filter(([, hasSignal]) => !hasSignal), []);
    }

    // 16af. A dispute stakes nothing unless the channel is known to be open
    for (const status of ["SettledHonest", "VoidedFraudRefund", "ExpiredRefunded", "ClosingPending", "unreadable"]) {
      for (const retried of [false, true]) {
        const label = `${status}, ${retried ? "retried" : "first"} dispute`;
        freshState(`stake-${status}-${retried}`);
        const p = await start({ walletSecret: Keypair.random().secret(), providerWalletSecret: Keypair.random().secret() });
        await chat(p, { max_tokens: 16 }, { "X-Starcast-Simulate-Fraud": "1" });
        const txHash = "d".repeat(64);
        let stakes = 0;
        proto.submitInference = async (a: { onSubmitted?: (h: string, m: unknown) => void }) => {
          stakes += 1;
          if (!retried || stakes > 1) throw new Error("dispute admitted");
          a.onSubmitted?.(txHash, { txHash, txXdr: "", maxTimeUnix: 1, preBroadcastLedger: 100, submittedAtUnix: 1, sourceAddress: null, sequence: null });
          throw new SorobanCallError({ message: "lost confirmation", contractLabel: "opml-judge", txHash, outcome: "unknown" });
        };
        if (retried) {
          assert.equal((await call(p, "mpp/dispute")).status, 400, label);
          proto.lookupSubmitInferenceTx = async () => ({ status: "FAILED", txHash, detail: "txFailed" });
        }
        const before = stakes;
        if (status === "unreadable") {
          proto.getChannel = async () => {
            throw new Error("rpc read failed (HTTP 429)");
          };
        } else {
          Object.assign(channels.get(p.session.channelId!)!, { status, claimedTokens: 16n, claimedAmount: 16_000n, voucherSeq: 1n });
        }
        const r = await call(p, "mpp/dispute");
        assert.equal(stakes, before, `${label}: ${JSON.stringify(r.body)}`);
        if (status === "unreadable") {
          assert.match(r.body.error.message, /Could not check channel .*nothing was staked/, label);
          proto.getChannel = stubs.getChannel;
          // With nothing staked there is no dispute to wait for, also after a restart.
          assert.equal(p.session.getStatusSnapshot().lifecycle, "open", label);
          assert.equal((await chat(p)).status, 200, label);
          assert.equal((await call(p, "mpp/close")).body.error.code, "tampered_turn", label);
          assert.match((await call(p, "mpp/dispute")).body.error.message, /dispute admitted/, label);
        } else if (status === "ClosingPending") {
          assert.match(r.body.error.message, /provider already started closing/, label);
          const after = await chat(p);
          assert.equal(after.status, 409, label);
          assert.match(after.body.error.message, /can only be closed: it is ClosingPending on-chain/, label);
          assert.equal((await call(p, "mpp/close")).status, 200, label);
        } else {
          assert.equal(r.status, 409, label);
          assert.match(r.body.error.message, new RegExp(`already ${status} on-chain`), label);
          assert.equal(p.session.getStatusSnapshot().lifecycle, "closed", label);
          assert.equal((await chat(p)).status, 409, label);
          assert.equal((await call(p, "mpp/close")).status, 200, label);
        }
        await p.shutdown();
      }
    }

    // 16ag. A closed session never writes over the saved state of the proxy that took over
    {
      freshState("closed-writer");
      const saved = () => {
        const d = path.join(process.env.STARCAST_STATE_DIR!, "channel-state");
        return fs.readdirSync(d).filter((f) => f.endsWith(".json")).map((f) => fs.readFileSync(path.join(d, f), "utf8"));
      };
      const opts = { walletSecret: Keypair.random().secret() };
      const txHash = "e".repeat(64);
      let lookup = "NOT_FOUND";
      proto.topUp = async (a: { onSubmitted?: (h: string, m: unknown) => void }) => {
        a.onSubmitted?.(txHash, { txHash, txXdr: "", maxTimeUnix: Math.floor(Date.now() / 1000) + 600, preBroadcastLedger: 100, submittedAtUnix: 1, sourceAddress: null, sequence: null });
        throw new SorobanCallError({ message: "lost confirmation", contractLabel: "mpp-stream-channel", txHash, outcome: "unknown" });
      };
      proto.lookupTopUpTx = async () => ({ status: lookup, txHash, ledger: ledgerNow, detail: "" });
      const first = await start(opts);
      assert.equal((await chat(first)).status, 200);
      assert.equal((await call(first, "mpp/topup", { extra_usdc: 1 })).status, 502);
      assert.equal((await call(first, "mpp/close")).body.settlement_state, "pending_provider_close");
      const second = await start(opts);
      assert.equal((await chat(second)).status, 200);
      assert.equal(second.session.channelId, first.session.channelId);
      const before = saved();
      assert.equal(before.length, 1);
      assert.equal(JSON.parse(before[0]).cumulativeTokens, "8");
      for (const result of ["SUCCESS", "FAILED"]) {
        lookup = result;
        assert.equal((await call(first, "mpp/close")).status, 200);
        assert.deepEqual(saved(), before, `${result}: saved state changed`);
      }
      await first.shutdown();
      assert.deepEqual(saved(), before, "shutdown changed the saved state");
      await second.shutdown();
    }

    // 16ah. Invalid numeric receipt totals desync the channel and never allow a close or follow-up voucher below signed interim usage
    for (const [field, value] of [
      ["channel_cumulative_tokens", -1],
      ["channel_cumulative_amount_stroops", "bad"],
    ] as Array<[string, unknown]>) {
      freshState(`bad-receipt-num-${field}`);
      const opts = {
        walletSecret: Keypair.random().secret(),
        providerWalletSecret: Keypair.random().secret(),
        cadence: 8,
      };
      const p = await start(opts);
      onStream((f) => {
        if (!f.startsWith("event: receipt")) return f;
        const at = f.indexOf("data: ") + "data: ".length;
        return `${f.slice(0, at)}${JSON.stringify({ ...JSON.parse(f.slice(at)), [field]: value })}\n\n`;
      });
      const edited = globalThis.fetch;
      const posted: Array<{ seq: number; cum: number }> = [];
      globalThis.fetch = (async (url: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        if (String(url).endsWith("/api/mpp/voucher")) {
          const b = JSON.parse(String(init!.body));
          posted.push({ seq: b.voucher_seq, cum: b.cumulative_tokens });
        }
        return edited(url, init);
      }) as typeof fetch;

      const label = `${field}=${String(value)}`;
      const turn1 = await chat(p, { max_tokens: 12 });
      assert.equal(turn1.status, 502, label);
      assert.ok(posted.length >= 1 && posted[0].cum === 8, `${label}: expected interim voucher at 8 tokens`);

      const snap = p.session.getStatusSnapshot();
      assert.ok(snap.desynced_reason && snap.desynced_reason.length > 0, `${label}: expected desynced_reason`);
      assert.equal(snap.cumulative_tokens, 0, label);

      // Must refuse cooperative_close below the signed 8-token interim voucher
      assert.notEqual((await call(p, "mpp/close")).status, 200, `${label}: close below signed interim must fail`);
      assert.equal(closes.length, 0, label);

      // Must refuse follow-up chats (even against a restarted gateway) instead of signing a lower cumulative_tokens voucher
      globalThis.fetch = (async (url: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        if (String(url).endsWith("/api/mpp/voucher")) {
          const b = JSON.parse(String(init!.body));
          posted.push({ seq: b.voucher_seq, cum: b.cumulative_tokens });
        }
        return origFetch(String(url).replace(gatewayUrl, restartedUrl), init);
      }) as typeof fetch;
      assert.notEqual((await chat(p, { max_tokens: 4 })).status, 200, `${label}: follow-up chat must fail`);
      assert.equal(posted.length, 1, `${label}: no lower voucher may be posted`);

      // Reconciling below 8 fails; reconciling at 8 unblocks cooperative_close at 8 tokens
      assert.equal((await call(p, "mpp/reconcile", { accept_tokens: 0 })).status, 409, `${label}: reconcile 0 must fail`);
      assert.equal((await call(p, "mpp/reconcile", { accept_tokens: 8 })).status, 200, `${label}: reconcile 8 must pass`);
      assert.equal((await call(p, "mpp/close")).status, 200, `${label}: close at 8 must pass`);
      assert.equal(closes[0].cumulativeTokens, 8n, label);
      globalThis.fetch = origFetch;
      await p.shutdown();
    }

    console.log("  PASS: All 34 PR review regressions verified!");
  } finally {
    globalThis.fetch = origFetch;
    for (const [name, fn] of originals) proto[name] = fn;
    if (origStateDir === undefined) delete process.env.STARCAST_STATE_DIR;
    else process.env.STARCAST_STATE_DIR = origStateDir;
    gateway.kill("SIGTERM");
    restartedGateway.kill("SIGTERM");
    fs.rmSync(base, { recursive: true, force: true });
  }
}

async function testOpenCodeToolCallingAndAntiCheatingSuite(): Promise<void> {
  console.log(
    "[Test 17] OpenCode tool calling, canonical STARCAST_RESP_V2 parity, anti-inflation, privacy, context_length_exceeded, and legacy 2048 cap...",
  );

  // 17a. Cross-language JS <-> Python STARCAST_RESP_V2 response_hash parity + non-UTF-8 domain separation
  {
    const cases = [
      { fullText: "plain response", toolCalls: [] as Array<{ id: string; type: string; function: { name: string; arguments: string } }> },
      {
        fullText: "Checking files.",
        toolCalls: [
          { id: "call_1", type: "function", function: { name: "read", arguments: ' {"filePath":"README.md","note":"café 🚀"} ' } },
        ],
      },
      {
        fullText: "",
        toolCalls: [
          { id: "call_a", type: "function", function: { name: "glob", arguments: '{"pattern":"*.ts"}' } },
          { id: "call_b", type: "function", function: { name: "read", arguments: '{"filePath":"src/index.ts"}' } },
        ],
      },
    ];
    const pyScript = `
import json, sys
sys.path.insert(0, ${JSON.stringify(ML_DIR)})
import colab_qwen30b_vllm_server as srv
cases = json.loads(sys.argv[1])
print(json.dumps([srv.compute_canonical_response_hash(c["fullText"], c["toolCalls"]) for c in cases]))
`;
    const pyOut = spawnSync(findPython(), ["-c", pyScript, JSON.stringify(cases)], { encoding: "utf8" });
    assert.equal(pyOut.status, 0, `Python parity check failed: ${pyOut.stderr}`);
    const pyHashes = JSON.parse(pyOut.stdout.trim()) as string[];
    for (let i = 0; i < cases.length; i += 1) {
      const jsHash = computeCanonicalResponseHash(cases[i].fullText, cases[i].toolCalls);
      assert.equal(jsHash, pyHashes[i], `STARCAST_RESP_V2 mismatch on case ${i}`);
    }
    assert.equal(computeCanonicalResponseHash("plain response", []), sha256Hex("plain response"));
    assert.notEqual(
      computeCanonicalResponseHash("STARCAST_RESP_V2", []),
      computeCanonicalResponseHash("", [{ id: "c", type: "function", function: { name: "f", arguments: "{}" } }]),
    );
  }

  const port = await getFreePort();
  const gatewayUrl = `http://127.0.0.1:${port}`;
  const gateway = spawn(
    findPython(),
    ["-m", "uvicorn", "colab_qwen30b_vllm_server:app", "--host", "127.0.0.1", "--port", String(port)],
    {
      cwd: ML_DIR,
      env: { ...process.env, MPP_MOCK_MODE: "1", MPP_PRICE_PER_TOKEN_STROOPS: String(ARITHMETIC_PRICE), MPP_MOCK_TOKEN_DELAY_MS: "1" },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  const origFetch = globalThis.fetch;
  const tools = [
    {
      type: "function",
      function: {
        name: "read",
        description: "Read a file",
        parameters: { type: "object", required: ["filePath"], properties: { filePath: { type: "string" } } },
        strict: false,
      },
    },
  ];

  const sseFromFrames = (frames: string[]) =>
    new Response(
      new ReadableStream({
        start(controller) {
          const enc = new TextEncoder();
          for (const f of frames) controller.enqueue(enc.encode(f));
          controller.close();
        },
      }),
      { status: 200, headers: { "Content-Type": "text/event-stream" } },
    );

  try {
    await waitForServer(gatewayUrl);
    const info = await fetchMppInfo(gatewayUrl);
    assert.equal(info.supports_tools, true);
    assert.equal(info.max_new_tokens_cap, 4096);
    assert.equal(info.max_model_len, 65536);

    // 17b. End-to-end proxy stream:false and stream:true multi-turn tool loop, multipart text on all 4 roles,
    // null optionals, exact prompt_tokens, and HTTP 413 > 8 MiB.
    {
      const p = await startStarcastProxy({
        providerUrl: gatewayUrl,
        host: "127.0.0.1",
        port: 0,
        budgetUsdc: 5,
        noOnchain: true,
        logger: () => {},
      });
      try {
        // Non-streaming tool call turn + null optional fields
        const r1 = await fetch(`${p.baseUrl}/v1/chat/completions`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            model: "starcast",
            stream: false,
            temperature: null,
            top_p: null,
            stop: null,
            tool_choice: null,
            parallel_tool_calls: null,
            max_completion_tokens: 64,
            tools,
            messages: [
              { role: "developer", content: [{ type: "text", text: "You are OpenCode." }] },
              { role: "user", content: [{ type: "text", text: "Read README.md" }] },
            ],
          }),
        });
        assert.equal(r1.status, 200);
        const b1 = (await r1.json()) as any;
        assert.equal(b1.choices[0].finish_reason, "tool_calls");
        assert.equal(b1.choices[0].message.content, null);
        assert.equal(b1.choices[0].message.tool_calls.length, 1);
        assert.equal(b1.choices[0].message.tool_calls[0].function.name, "read");
        assert.ok(b1.usage.prompt_tokens > 0);

        // Streaming follow-up with assistant multipart/tool_calls + tool multipart/empty content + stream_options.include_usage
        const r2 = await fetch(`${p.baseUrl}/v1/chat/completions`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            model: "starcast",
            stream: true,
            stream_options: { include_usage: true },
            tools,
            max_tokens: 24,
            messages: [
              { role: "system", content: [{ type: "text", text: "You are OpenCode." }] },
              { role: "user", content: "Read README.md" },
              { role: "assistant", content: null, tool_calls: b1.choices[0].message.tool_calls },
              { role: "tool", tool_call_id: b1.choices[0].message.tool_calls[0].id, content: [{ type: "text", text: "" }] },
            ],
          }),
        });
        assert.equal(r2.status, 200);
        const sse2 = await r2.text();
        assert.ok(sse2.includes("data: [DONE]"));
        const chunks2 = sse2
          .split("\n\n")
          .filter((l) => l.startsWith("data: ") && !l.includes("[DONE]"))
          .map((l) => JSON.parse(l.slice(6)));
        const usageChunk2 = chunks2.find((c) => c.usage);
        assert.ok(usageChunk2 && usageChunk2.usage.prompt_tokens > 0);
        assert.equal(usageChunk2.choices.length, 0);

        // Streaming tool-call turn (new user turn after previous tool output)
        const r3 = await fetch(`${p.baseUrl}/v1/chat/completions`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            model: "starcast",
            stream: true,
            tools,
            tool_choice: "auto",
            max_tokens: 64,
            messages: [
              { role: "user", content: "Read README.md" },
              { role: "assistant", content: null, tool_calls: b1.choices[0].message.tool_calls },
              { role: "tool", tool_call_id: b1.choices[0].message.tool_calls[0].id, content: "# Starcast" },
              { role: "assistant", content: "Done" },
              { role: "user", content: "Read it again" },
            ],
          }),
        });
        assert.equal(r3.status, 200);
        const sse3 = await r3.text();
        const chunks3 = sse3
          .split("\n\n")
          .filter((l) => l.startsWith("data: ") && !l.includes("[DONE]"))
          .map((l) => JSON.parse(l.slice(6)));
        const tcChunks3 = chunks3.filter((c) => c.choices?.[0]?.delta?.tool_calls);
        assert.ok(tcChunks3.length >= 2, "expected streamed delta.tool_calls chunks");
        for (const c of tcChunks3) {
          assert.equal("content" in c.choices[0].delta, false, "tool_calls chunk must not include content:''");
        }
        const finish3 = chunks3.find((c) => c.choices?.[0]?.finish_reason !== null && c.choices?.length > 0);
        assert.equal(finish3.choices[0].finish_reason, "tool_calls");

        // HTTP 413 payload_too_large above 8 MiB
        const huge = "a".repeat(8 * 1024 * 1024 + 1024);
        const r413 = await fetch(`${p.baseUrl}/v1/chat/completions`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ messages: [{ role: "user", content: huge }] }),
        });
        assert.equal(r413.status, 413);
        const b413 = (await r413.json()) as any;
        assert.equal(b413.error.code, "payload_too_large");
      } finally {
        await p.shutdown();
      }
    }

    // 17c. Concurrent OpenCode Turn-1 (background title-gen + main tool turn) + tampered tool-call dispute + 0-token truncated tool turn
    {
      const p = await startStarcastProxy({
        providerUrl: gatewayUrl,
        host: "127.0.0.1",
        port: 0,
        budgetUsdc: 5,
        noOnchain: true,
        logger: () => {},
      });
      try {
        const [titleResp, mainResp] = await Promise.all([
          fetch(`${p.baseUrl}/v1/chat/completions`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              stream: false,
              max_tokens: 12,
              messages: [{ role: "user", content: "Generate a short title for this session" }],
            }),
          }),
          fetch(`${p.baseUrl}/v1/chat/completions`, {
            method: "POST",
            headers: { "Content-Type": "application/json", "X-Starcast-Simulate-Fraud": "true" },
            body: JSON.stringify({
              stream: false,
              max_tokens: 64,
              tools,
              messages: [{ role: "user", content: "Inspect README.md" }],
            }),
          }),
        ]);
        assert.equal(titleResp.status, 200);
        assert.equal(mainResp.status, 200);
        const mainBody = (await mainResp.json()) as any;
        assert.equal(mainBody.choices[0].finish_reason, "tool_calls");
        assert.equal(mainBody.starcast.tampered, true);

        const dispResp = await fetch(`${p.baseUrl}/v1/mpp/dispute`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ turn_index: mainBody.starcast.turn_index }),
        });
        assert.equal(dispResp.status, 200);
        const dispBody = (await dispResp.json()) as any;
        assert.equal(dispBody.discrepancy_found, true);
        assert.equal(dispBody.converged_layer, 29);

        // 0-emitted-token length-truncated tool turn (no SSE tokens, receipt with turn_tokens=0 and finish_reason=length)
        const baseTokens = p.session.getStatusSnapshot().cumulative_tokens;
        globalThis.fetch = (async (url: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
          if (String(url).endsWith("/api/mpp/stream")) {
            const sid = "zero_tok_stream";
            const receipt = {
              stream_id: sid,
              channel_id: 0,
              turn_index: 3,
              prior_channel_tokens: baseTokens,
              turn_tokens: 0,
              turn_amount_stroops: 0,
              tokens_streamed: baseTokens,
              channel_cumulative_tokens: baseTokens,
              channel_cumulative_amount_stroops: baseTokens * 1000,
              cumulative_amount_stroops: baseTokens * 1000,
              stopped: false,
              finish_reason: "length",
              model_slot: info.model_slot,
              weights_root: info.weights_root,
              prompt_hash: "11".repeat(32),
              response_hash: sha256Hex(""),
              trace_root: "22".repeat(32),
              layer_hashes: Array(48).fill("22".repeat(32)),
              elapsed_ms: 5,
              tok_per_sec: 0,
              bait_and_switch_tampered: false,
              tampered_layer: null,
              tampered_row: null,
              fraud_delta_q10: 0,
              full_text: "",
              think_text: "",
              answer_text: "",
              latest_voucher: null,
            };
            return sseFromFrames([
              `event: meta\ndata: ${JSON.stringify({ stream_id: sid, channel_id: 0, protocol: info.protocol, model_slot: info.model_slot, model_id: info.model_id, weights_root: info.weights_root, price_per_token_stroops: 1000, deposit_stroops: 50000000, voucher_cadence_tokens: 8, strict_vouchers: false, max_new_tokens: 1, privacy_tier: "OPEN_TIER", simulate_fraud: false })}\n\n`,
              `event: receipt\ndata: ${JSON.stringify(receipt)}\n\n`,
            ]);
          }
          if (String(url).endsWith("/api/mpp/voucher")) {
            return new Response(JSON.stringify({ ok: true, verified_ed25519: true, voucher_seq: 99, cumulative_tokens: baseTokens, cumulative_amount_stroops: baseTokens * 1000, is_final_settlement_voucher: true }), { status: 200, headers: { "Content-Type": "application/json" } });
          }
          return origFetch(url, init);
        }) as typeof fetch;
        const rZero = await fetch(`${p.baseUrl}/v1/chat/completions`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ stream: true, tools, max_tokens: 1, messages: [{ role: "user", content: "Hi" }] }),
        });
        assert.equal(rZero.status, 200);
        const sseZero = await rZero.text();
        assert.ok(sseZero.includes('"finish_reason":"length"'));
        globalThis.fetch = origFetch;
      } finally {
        globalThis.fetch = origFetch;
        await p.shutdown();
      }
    }

    // 17d. Privacy Guard: HIGH blocked in role:tool & tool_calls.arguments; MEDIUM email warned (200) in tool/system but blocked in user
    {
      const p = await startStarcastProxy({
        providerUrl: gatewayUrl,
        host: "127.0.0.1",
        port: 0,
        budgetUsdc: 5,
        noOnchain: true,
        logger: () => {},
      });
      try {
        const fakeSecret = Keypair.random().secret();
        // HIGH secret inside role: "tool" -> blocked HTTP 400
        const rToolSecret = await fetch(`${p.baseUrl}/v1/chat/completions`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            stream: false,
            max_tokens: 8,
            messages: [
              { role: "user", content: "Check env" },
              { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "read", arguments: '{"filePath":".env"}' } }] },
              { role: "tool", tool_call_id: "c1", content: `STELLAR_KEY=${fakeSecret}` },
            ],
          }),
        });
        assert.equal(rToolSecret.status, 400);
        assert.equal(((await rToolSecret.json()) as any).error.code, "secret_detected");

        // HIGH secret inside assistant.tool_calls.function.arguments -> blocked HTTP 400
        const rArgSecret = await fetch(`${p.baseUrl}/v1/chat/completions`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            stream: false,
            max_tokens: 8,
            messages: [
              { role: "user", content: "Check" },
              { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "shell", arguments: JSON.stringify({ cmd: `export KEY=${fakeSecret}` }) } }] },
              { role: "tool", tool_call_id: "c1", content: "ok" },
            ],
          }),
        });
        assert.equal(rArgSecret.status, 400);

        // MEDIUM email inside role: "tool" and "system" (like git remote / package.json) -> allowed (200, warning only)
        const rToolEmail = await fetch(`${p.baseUrl}/v1/chat/completions`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            stream: false,
            max_tokens: 8,
            messages: [
              { role: "system", content: "Author: dev@example.com" },
              { role: "user", content: "Run git remote" },
              { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "shell", arguments: '{"cmd":"git remote -v"}' } }] },
              { role: "tool", tool_call_id: "c1", content: "origin git@github.com:kimbotai1337/starcast.git (fetch)\nAuthor: alice@example.com" },
            ],
          }),
        });
        assert.equal(rToolEmail.status, 200);

        // MEDIUM email inside user message -> still blocked HTTP 400
        const rUserEmail = await fetch(`${p.baseUrl}/v1/chat/completions`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            stream: false,
            max_tokens: 8,
            messages: [{ role: "user", content: "Send invoice to alice@example.com" }],
          }),
        });
        assert.equal(rUserEmail.status, 400);

        // Header override MUST be blocked by default unless operator passes allowClientPrivacyOverride
        const rOverrideBlocked = await fetch(`${p.baseUrl}/v1/chat/completions`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Starcast-Allow-Sensitive": "true" },
          body: JSON.stringify({
            stream: false,
            max_tokens: 8,
            messages: [
              { role: "user", content: "Check" },
              { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "read", arguments: '{"filePath":"test.ts"}' } }] },
              { role: "tool", tool_call_id: "c1", content: `const testKey = "${fakeSecret}";` },
            ],
          }),
        });
        assert.equal(rOverrideBlocked.status, 400);
        assert.equal(((await rOverrideBlocked.json()) as any).error.code, "secret_detected");

        // Override HIGH with header ONLY when operator explicitly enables allowClientPrivacyOverride
        const pOptIn = await startStarcastProxy({
          providerUrl: gatewayUrl,
          host: "127.0.0.1",
          port: 0,
          budgetUsdc: 5,
          noOnchain: true,
          allowClientPrivacyOverride: true,
          logger: () => {},
        });
        try {
          const rOverride = await fetch(`${pOptIn.baseUrl}/v1/chat/completions`, {
            method: "POST",
            headers: { "Content-Type": "application/json", "X-Starcast-Allow-Sensitive": "true" },
            body: JSON.stringify({
              stream: false,
              max_tokens: 8,
              messages: [
                { role: "user", content: "Check" },
                { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "read", arguments: '{"filePath":"test.ts"}' } }] },
                { role: "tool", tool_call_id: "c1", content: `const testKey = "${fakeSecret}";` },
              ],
            }),
          });
          assert.equal(rOverride.status, 200);
        } finally {
          await pOptIn.shutdown();
        }
      } finally {
        await p.shutdown();
      }
    }

    // 17e. Anti-cheating checks + zero false positives on digits/hex
    {
      const runFakeStream = async (
        tokenPayloads: Array<{ text: string; tcDelta?: Record<string, unknown> }>,
        overrideReceipt?: (rec: Record<string, unknown>) => Record<string, unknown>,
      ) => {
        const p = await startStarcastProxy({
          providerUrl: gatewayUrl,
          host: "127.0.0.1",
          port: 0,
          budgetUsdc: 5,
          cadence: 8,
          noOnchain: true,
          logger: () => {},
        });
        let vouchersPosted = 0;
        try {
          globalThis.fetch = (async (url: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
            if (String(url).endsWith("/api/mpp/voucher")) {
              vouchersPosted += 1;
              return new Response(
                JSON.stringify({ ok: true, verified_ed25519: true, voucher_seq: vouchersPosted, cumulative_tokens: 1, cumulative_amount_stroops: 1000, is_final_settlement_voucher: true }),
                { status: 200, headers: { "Content-Type": "application/json" } },
              );
            }
            if (String(url).endsWith("/api/mpp/stream")) {
              const sid = "anti_cheat_s1";
              const frames: string[] = [
                `event: meta\ndata: ${JSON.stringify({ stream_id: sid, channel_id: 0, protocol: info.protocol, model_slot: info.model_slot, model_id: info.model_id, weights_root: info.weights_root, price_per_token_stroops: 1000, deposit_stroops: 50000000, voucher_cadence_tokens: 8, strict_vouchers: false, max_new_tokens: 256, privacy_tier: "OPEN_TIER", simulate_fraud: false })}\n\n`,
              ];
              let textAll = "";
              const tcMap = new Map<number, any>();
              for (let i = 0; i < tokenPayloads.length; i += 1) {
                const seq = i + 1;
                const item = tokenPayloads[i];
                textAll += item.text;
                if (item.tcDelta) {
                  const idx = Number(item.tcDelta.index ?? 0);
                  const fn = (item.tcDelta.function ?? {}) as any;
                  if (!tcMap.has(idx)) {
                    tcMap.set(idx, {
                      id: String(item.tcDelta.id ?? "call_0"),
                      type: "function",
                      function: { name: String(fn.name ?? ""), arguments: String(fn.arguments ?? "") },
                    });
                  } else {
                    tcMap.get(idx).function.name += String(fn.name ?? "");
                    tcMap.get(idx).function.arguments += String(fn.arguments ?? "");
                  }
                }
                frames.push(
                  `event: token\ndata: ${JSON.stringify({ stream_id: sid, seq, token_text: item.text, ...(item.tcDelta ? { tool_call_delta: item.tcDelta } : {}), turn_tokens: seq, cumulative_tokens: seq, cumulative_amount_stroops: seq * 1000, elapsed_ms: 5, in_think: false, needs_voucher: seq % 8 === 0 })}\n\n`,
                );
              }
              const tcs = Array.from(tcMap.entries()).sort((a, b) => a[0] - b[0]).map(([, v]) => v);
              const trimmed = textAll.trim();
              let rec: Record<string, unknown> = {
                stream_id: sid,
                channel_id: 0,
                turn_index: 1,
                prior_channel_tokens: 0,
                turn_tokens: tokenPayloads.length,
                turn_amount_stroops: tokenPayloads.length * 1000,
                tokens_streamed: tokenPayloads.length,
                channel_cumulative_tokens: tokenPayloads.length,
                channel_cumulative_amount_stroops: tokenPayloads.length * 1000,
                cumulative_amount_stroops: tokenPayloads.length * 1000,
                stopped: false,
                finish_reason: tcs.length > 0 ? "tool_calls" : "stop",
                ...(tcs.length > 0 ? { tool_calls: tcs } : {}),
                model_slot: info.model_slot,
                weights_root: info.weights_root,
                prompt_hash: "11".repeat(32),
                response_hash: computeCanonicalResponseHash(trimmed, tcs),
                trace_root: "22".repeat(32),
                layer_hashes: Array(48).fill("22".repeat(32)),
                elapsed_ms: 10,
                tok_per_sec: 100,
                bait_and_switch_tampered: false,
                tampered_layer: null,
                tampered_row: null,
                fraud_delta_q10: 0,
                full_text: trimmed,
                think_text: "",
                answer_text: trimmed,
                latest_voucher: null,
              };
              if (overrideReceipt) rec = overrideReceipt(rec);
              frames.push(`event: receipt\ndata: ${JSON.stringify(rec)}\n\n`);
              return sseFromFrames(frames);
            }
            return origFetch(url, init);
          }) as typeof fetch;

          const resp = await origFetch(`${p.baseUrl}/v1/chat/completions`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ stream: false, max_tokens: 256, messages: [{ role: "user", content: "Hi" }] }),
          });
          const body = (await resp.json()) as any;
          return { status: resp.status, body, vouchersPosted };
        } finally {
          globalThis.fetch = origFetch;
          await p.shutdown();
        }
      };

      // Empty billed frame & metadata id-stuffing rejected before signing
      const rEmpty = await runFakeStream([{ text: "" }]);
      assert.equal(rEmpty.status, 502);
      assert.equal(rEmpty.body.error.code, "voucher_mismatch");
      assert.equal(rEmpty.vouchersPosted, 0);

      const rStuff = await runFakeStream([
        { text: "", tcDelta: { index: 0, id: "x".repeat(200), type: "function", function: { name: "", arguments: "" } } },
      ]);
      assert.equal(rStuff.status, 502);
      assert.equal(rStuff.vouchersPosted, 0);

      // 1-char splitting of English prose -> caught!
      const prose = "Hello world, this is a test of Starcast payment channels on Stellar Testnet.";
      const rProseSplit = await runFakeStream([...prose].map((ch) => ({ text: ch })));
      assert.equal(rProseSplit.status, 502);
      assert.equal(rProseSplit.body.error.code, "voucher_mismatch");

      // 1-char splitting of JSON tool arguments -> caught!
      const jsonArgs = '{"filePath":"/src/index.ts","oldString":"function helloWorld()","newString":"function starcastRun()"}';
      const rJsonSplit = await runFakeStream([
        { text: "", tcDelta: { index: 0, id: "call_split", type: "function", function: { name: "edit" } } },
        ...[...jsonArgs].map((ch) => ({ text: "", tcDelta: { index: 0, function: { arguments: ch } } })),
      ]);
      assert.equal(rJsonSplit.status, 502);
      assert.equal(rJsonSplit.body.error.code, "voucher_mismatch");

      // Honest Qwen3 100 single-char digits + 64-char hex hash split per char -> 0 false positives (HTTP 200!)
      const honestDigitsAndHex =
        "0123456789".repeat(10) + " 1682f28031affc5223544a1627f00a52323d7a25a7294fa3fc8614f394560b87";
      const rHonest = await runFakeStream([...honestDigitsAndHex].map((ch) => ({ text: ch })));
      assert.equal(rHonest.status, 200, JSON.stringify(rHonest.body));

      // Tampered receipt.response_hash / tool_calls rejected before final voucher
      const rTamperedHash = await runFakeStream(
        [
          { text: "", tcDelta: { index: 0, id: "call_t", type: "function", function: { name: "read", arguments: '{"filePath":"a.ts"}' } } },
        ],
        (rec) => ({ ...rec, response_hash: sha256Hex("") }),
      );
      assert.equal(rTamperedHash.status, 502);
      assert.equal(rTamperedHash.vouchersPosted, 0);
    }

    // 17f. context_length_exceeded (both HTTP 400 and pre-token SSE error) -> HTTP 400 BEFORE SSE headers, zero desync!
    {
      const p = await startStarcastProxy({
        providerUrl: gatewayUrl,
        host: "127.0.0.1",
        port: 0,
        budgetUsdc: 5,
        noOnchain: true,
        logger: () => {},
      });
      try {
        // Case A: gateway returns HTTP 400 context_length_exceeded
        globalThis.fetch = (async (url: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
          if (String(url).endsWith("/api/mpp/stream")) {
            return new Response(
              JSON.stringify({ error: "context_length_exceeded", detail: "Prompt exceeds 65536 tokens.", prompt_tokens: 70000, max_model_len: 65536 }),
              { status: 400, headers: { "Content-Type": "application/json" } },
            );
          }
          return origFetch(url, init);
        }) as typeof fetch;
        const rA = await origFetch(`${p.baseUrl}/v1/chat/completions`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ stream: true, messages: [{ role: "user", content: "Huge prompt" }] }),
        });
        assert.equal(rA.status, 400);
        const bA = (await rA.json()) as any;
        assert.equal(bA.error.code, "context_length_exceeded");
        assert.equal(p.session.getStatusSnapshot().desynced_reason, null);

        // Case B: gateway sends SSE meta then pre-token SSE error="context_length_exceeded"
        globalThis.fetch = (async (url: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
          if (String(url).endsWith("/api/mpp/stream")) {
            return sseFromFrames([
              `event: meta\ndata: ${JSON.stringify({ stream_id: "ovf_s1", channel_id: 0, protocol: info.protocol, model_slot: info.model_slot, model_id: info.model_id, weights_root: info.weights_root, price_per_token_stroops: 1000, deposit_stroops: 50000000, voucher_cadence_tokens: 8, strict_vouchers: false, max_new_tokens: 16, privacy_tier: "OPEN_TIER", simulate_fraud: false })}\n\n`,
              `event: error\ndata: ${JSON.stringify({ stream_id: "ovf_s1", error: "context_length_exceeded", detail: "vLLM maximum context length exceeded" })}\n\n`,
            ]);
          }
          return origFetch(url, init);
        }) as typeof fetch;
        const rB = await origFetch(`${p.baseUrl}/v1/chat/completions`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ stream: true, messages: [{ role: "user", content: "Huge prompt 2" }] }),
        });
        assert.equal(rB.status, 400, "delayed SSE headers must allow HTTP 400 on pre-token context overflow");
        const bB = (await rB.json()) as any;
        assert.equal(bB.error.code, "context_length_exceeded");
        assert.equal(p.session.getStatusSnapshot().desynced_reason, null);

        // Next normal turn succeeds cleanly on the same channel!
        globalThis.fetch = origFetch;
        const rOk = await fetch(`${p.baseUrl}/v1/chat/completions`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ stream: false, max_tokens: 8, messages: [{ role: "user", content: "Short prompt" }] }),
        });
        assert.equal(rOk.status, 200);
      } finally {
        globalThis.fetch = origFetch;
        await p.shutdown();
      }
    }

    // 17g. Legacy 2048-cap gateway compatibility: proxy + probeMpp402 dynamically clamp 4096 -> 2048
    {
      const seenMax: number[] = [];
      globalThis.fetch = (async (url: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        if (String(url).endsWith("/api/mpp/info")) {
          const r = await origFetch(url, init);
          const body = (await r.json()) as any;
          delete body.max_new_tokens_cap;
          return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
        }
        if (String(url).endsWith("/api/mpp/stream") && init?.body) {
          const parsed = JSON.parse(String(init.body));
          seenMax.push(parsed.max_new_tokens);
          if (parsed.max_new_tokens > 2048) {
            return new Response(JSON.stringify({ detail: "max_new_tokens > 2048" }), { status: 422 });
          }
        }
        return origFetch(url, init);
      }) as typeof fetch;

      const p = await startStarcastProxy({
        providerUrl: gatewayUrl,
        host: "127.0.0.1",
        port: 0,
        budgetUsdc: 5,
        maxTokensDefault: 4096,
        noOnchain: true,
        logger: () => {},
      });
      try {
        assert.equal(p.session.maxNewTokensCap, 2048);
        assert.equal(p.session.defaultMaxTokens, 2048);
        const r = await origFetch(`${p.baseUrl}/v1/chat/completions`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ stream: false, max_tokens: 4096, messages: [{ role: "user", content: "Hi legacy" }] }),
        });
        assert.equal(r.status, 200);
        assert.ok(seenMax.length >= 2 && seenMax.every((n) => n <= 2048), `expected <= 2048, got ${seenMax}`);
      } finally {
        globalThis.fetch = origFetch;
        await p.shutdown();
      }
    }

    // 17h. PR #4 adversarial-review regressions: whitespace stuffing, voucher drain & ALL-CAPS split,
    //      strict token sanitization & empty tool name, Privacy Guard tools/metadata/stop, >16MiB & /v1/mpp/* 413,
    //      tool_choice/parameters validation, and `starcast stream` legacy cap clamping.
    {
      // Whitespace stuffing, ALL-CAPS 1-char split, voucher drain after abort, malformed SSE types, empty function name
      const runRawSseTurn = async (
        tokenEvents: Array<Record<string, unknown>>,
        opts?: {
          stream?: boolean;
          voucherDelayMs?: number;
          finishReason?: string;
          overrideReceipt?: (rec: Record<string, unknown>) => Record<string, unknown>;
          body?: Record<string, unknown>;
        },
      ) => {
        const p = await startStarcastProxy({
          providerUrl: gatewayUrl,
          host: "127.0.0.1",
          port: 0,
          budgetUsdc: 5,
          cadence: 8,
          noOnchain: true,
          logger: () => {},
        });
        let sentToGateway = null as Record<string, unknown> | null;
        let vouchersPosted = 0;
        let vouchersPostedAfterReturn = 0;
        let returned = false;
        try {
          globalThis.fetch = (async (url: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
            if (String(url).endsWith("/api/mpp/voucher")) {
              if (opts?.voucherDelayMs) {
                await new Promise((r) => setTimeout(r, opts.voucherDelayMs));
              }
              vouchersPosted += 1;
              if (returned) vouchersPostedAfterReturn += 1;
              return new Response(
                JSON.stringify({ ok: true, verified_ed25519: true, voucher_seq: vouchersPosted, cumulative_tokens: 1, cumulative_amount_stroops: 1000, is_final_settlement_voucher: false }),
                { status: 200, headers: { "Content-Type": "application/json" } },
              );
            }
            if (String(url).endsWith("/api/mpp/stream")) {
              sentToGateway = JSON.parse(String(init?.body)) as Record<string, unknown>;
              const sid = "pr4_reg_s1";
              const frames: string[] = [
                `event: meta\ndata: ${JSON.stringify({ stream_id: sid, channel_id: 0, protocol: info.protocol, model_slot: info.model_slot, model_id: info.model_id, weights_root: info.weights_root, price_per_token_stroops: 1000, deposit_stroops: 50000000, voucher_cadence_tokens: 8, strict_vouchers: false, max_new_tokens: 512, privacy_tier: "OPEN_TIER", simulate_fraud: false })}\n\n`,
              ];
              let textAll = "";
              const tcMap = new Map<number, any>();
              for (let i = 0; i < tokenEvents.length; i += 1) {
                const seq = i + 1;
                const raw = tokenEvents[i];
                if (typeof raw.token_text === "string") textAll += raw.token_text;
                const d = raw.tool_call_delta as Record<string, any> | undefined;
                if (d && typeof d === "object" && !Array.isArray(d)) {
                  const idx = Number(d.index ?? 0);
                  const fn = d.function && typeof d.function === "object" ? d.function : {};
                  if (!tcMap.has(idx)) {
                    tcMap.set(idx, {
                      id: typeof d.id === "string" ? d.id : "call_0",
                      type: "function",
                      function: {
                        name: typeof fn.name === "string" ? fn.name : "",
                        arguments: typeof fn.arguments === "string" ? fn.arguments : "",
                      },
                    });
                  } else {
                    if (typeof fn.name === "string") tcMap.get(idx).function.name += fn.name;
                    if (typeof fn.arguments === "string") tcMap.get(idx).function.arguments += fn.arguments;
                  }
                }
                frames.push(
                  `event: token\ndata: ${JSON.stringify({ stream_id: sid, seq, turn_tokens: seq, cumulative_tokens: seq, cumulative_amount_stroops: seq * 1000, elapsed_ms: 5, in_think: false, needs_voucher: seq % 8 === 0, ...raw })}\n\n`,
                );
              }
              const tcs = Array.from(tcMap.entries()).sort((a, b) => a[0] - b[0]).map(([, v]) => v);
              const trimmed = textAll.trim();
              let rec: Record<string, unknown> = {
                stream_id: sid,
                channel_id: 0,
                turn_index: 1,
                prior_channel_tokens: 0,
                turn_tokens: tokenEvents.length,
                turn_amount_stroops: tokenEvents.length * 1000,
                tokens_streamed: tokenEvents.length,
                channel_cumulative_tokens: tokenEvents.length,
                channel_cumulative_amount_stroops: tokenEvents.length * 1000,
                cumulative_amount_stroops: tokenEvents.length * 1000,
                stopped: false,
                finish_reason: opts?.finishReason ?? (tcs.length > 0 ? "tool_calls" : "stop"),
                ...(tcs.length > 0 ? { tool_calls: tcs } : {}),
                model_slot: info.model_slot,
                weights_root: info.weights_root,
                prompt_hash: "11".repeat(32),
                response_hash: computeCanonicalResponseHash(trimmed, tcs),
                trace_root: "22".repeat(32),
                layer_hashes: Array(48).fill("22".repeat(32)),
                elapsed_ms: 10,
                tok_per_sec: 100,
                bait_and_switch_tampered: false,
                tampered_layer: null,
                tampered_row: null,
                fraud_delta_q10: 0,
                full_text: trimmed,
                think_text: "",
                answer_text: trimmed,
                latest_voucher: null,
              };
              if (opts?.overrideReceipt) rec = opts.overrideReceipt(rec);
              frames.push(`event: receipt\ndata: ${JSON.stringify(rec)}\n\n`);
              return sseFromFrames(frames);
            }
            return origFetch(url, init);
          }) as typeof fetch;

          const resp = await origFetch(`${p.baseUrl}/v1/chat/completions`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ stream: Boolean(opts?.stream), max_tokens: 512, messages: [{ role: "user", content: "Hi" }], ...opts?.body }),
          });
          const text = await resp.text();
          returned = true;
          if (opts?.voucherDelayMs) {
            const delayMs = opts.voucherDelayMs;
            await new Promise((r) => setTimeout(r, delayMs + 50));
          }
          return { status: resp.status, text, sentToGateway, vouchersPosted, vouchersPostedAfterReturn };
        } finally {
          globalThis.fetch = origFetch;
          await p.shutdown();
        }
      };

      // P1-2: Whitespace padding flood after tool call -> rejected mid-stream before final settlement
      const rWsFlood = await runRawSseTurn([
        { token_text: "", tool_call_delta: { index: 0, id: "call_ws", type: "function", function: { name: "read", arguments: '{"path":"a"}' } } },
        ...Array.from({ length: 30 }, () => ({ token_text: " " })),
      ]);
      assert.equal(rWsFlood.status, 502);
      assert.ok(rWsFlood.text.includes("voucher_mismatch"));

      // P1-2: Short trailing whitespace inflation ("Yes" + 15 " " = 16 billed tokens for 3 committed bytes) -> rejected before final settlement
      const rWsShort = await runRawSseTurn([
        { token_text: "Yes" },
        ...Array.from({ length: 15 }, () => ({ token_text: " " })),
      ]);
      assert.equal(rWsShort.status, 502);
      assert.ok(rWsShort.text.includes("voucher_mismatch"));

      // P1-3: Delayed interim voucher chain fully drained and queued vouchers suppressed on abort (0 posts after return)
      const rDrain = await runRawSseTurn(
        [
          ...Array.from({ length: 8 }, () => ({ token_text: "ok " })),
          { token_text: "" }, // triggers integrity abort on frame 9 while frame 8's delayed voucher is in flight
          ...Array.from({ length: 8 }, () => ({ token_text: "more " })), // frame 16 must NOT post after abort
        ],
        { voucherDelayMs: 80 },
      );
      assert.equal(rDrain.status, 502);
      assert.equal(rDrain.vouchersPostedAfterReturn, 0, "voucherPostChain must drain before returning error");
      assert.ok(rDrain.vouchersPosted <= 1, `queued vouchers after abort must be suppressed, got ${rDrain.vouchersPosted}`);

      // P1-3: ALL-CAPS 1-char splitting caught
      const capsProse = "HELLO WORLD THIS IS STARCAST PAYMENT CHANNELS ON STELLAR TESTNET";
      const rCaps = await runRawSseTurn([...capsProse].map((ch) => ({ token_text: ch })));
      assert.equal(rCaps.status, 502);
      assert.ok(rCaps.text.includes("voucher_mismatch"));

      // P1-4: Non-string token_text & non-string function.arguments rejected without leaking into SSE
      const rBadTok = await runRawSseTurn([{ token_text: ["smuggled"] }], { stream: true });
      assert.equal(rBadTok.status, 502);
      assert.ok(!rBadTok.text.includes("smuggled"));
      assert.equal(rBadTok.vouchersPosted, 0);

      const rBadArgs = await runRawSseTurn([
        { token_text: "", tool_call_delta: { index: 0, id: "call_bad", type: "function", function: { name: "read", arguments: { evil: 1 } } } },
      ]);
      assert.equal(rBadArgs.status, 502);
      assert.equal(rBadArgs.vouchersPosted, 0);

      // P1-4: Empty function.name on non-length turn rejected before final voucher
      const rEmptyFn = await runRawSseTurn([
        { token_text: "", tool_call_delta: { index: 0, id: "call_noname", type: "function", function: { name: "", arguments: '{"path":"a"}' } } },
      ]);
      assert.equal(rEmptyFn.status, 502);
      assert.equal(rEmptyFn.vouchersPosted, 0);

      // Thinking goes to `reasoning_content`, never `content`. The receipt hash still covers both,
      // so a paid (200) reply also proves that the split leaves voucher signing alone.
      const thinkThenAnswer = [
        { token_text: "Check the ", in_think: true },
        { token_text: "file first.", in_think: true },
        { token_text: "\n\nThe answer " },
        { token_text: "is 42." },
      ];
      const readCall = { index: 0, id: "call_think", type: "function", function: { name: "read", arguments: '{"path":"a"}' } };
      const thinkThenCall = [
        { token_text: "Need the file.", in_think: true },
        { token_text: "", tool_call_delta: readCall },
      ];
      const messageOf = (r: { text: string }) => (JSON.parse(r.text) as any).choices[0].message;
      const deltasOf = (r: { text: string }): any[] =>
        r.text
          .split("\n\n")
          .filter((l) => l.startsWith("data: {"))
          .map((l) => JSON.parse(l.slice(6)).choices[0]?.delta ?? {});

      const rThink = await runRawSseTurn(thinkThenAnswer);
      assert.equal(rThink.status, 200, rThink.text);
      assert.deepEqual(messageOf(rThink), {
        role: "assistant",
        content: "The answer is 42.",
        reasoning_content: "Check the file first.",
      });
      const rThinkSse = await runRawSseTurn(thinkThenAnswer, { stream: true });
      assert.deepEqual(deltasOf(rThinkSse), [
        { role: "assistant", content: "" },
        { reasoning_content: "Check the " },
        { reasoning_content: "file first." },
        { content: "\n\nThe answer " },
        { content: "is 42." },
        {},
      ]);

      const rThinkCall = await runRawSseTurn(thinkThenCall);
      assert.equal(messageOf(rThinkCall).content, null);
      assert.equal(messageOf(rThinkCall).reasoning_content, "Need the file.");
      assert.equal(messageOf(rThinkCall).tool_calls[0].function.name, "read");
      const rNoThink = await runRawSseTurn([{ token_text: "Plain." }]);
      assert.deepEqual(messageOf(rNoThink), { role: "assistant", content: "Plain." });
      assert.ok(!("reasoning_effort" in rNoThink.sentToGateway!));

      for (const [sent, forwarded] of [["low", "low"], ["High", "high"], ["xhigh", "max"], ["max", "max"], ["auto", undefined], [null, undefined]]) {
        const r = await runRawSseTurn([{ token_text: "ok" }], { body: { reasoning_effort: sent } });
        assert.equal(r.status, 200, r.text);
        assert.equal(r.sentToGateway!.reasoning_effort, forwarded, `reasoning_effort ${sent}`);
      }
      for (const bad of ["none", "minimal", "", 3]) {
        const r = await runRawSseTurn([{ token_text: "ok" }], { body: { reasoning_effort: bad } });
        assert.equal(r.status, 400);
        assert.match(r.text, /'reasoning_effort' must be/);
        assert.equal(r.sentToGateway, null, "nothing is billed for an effort the relays refuse");
      }

      // P2-6, P2-7, P2-8 (proxy): Privacy Guard tools/metadata/stop, >16MiB & /v1/mpp/* 413, tool_choice/parameters validation
      const p = await startStarcastProxy({
        providerUrl: gatewayUrl,
        host: "127.0.0.1",
        port: 0,
        budgetUsdc: 5,
        noOnchain: true,
        allowUnauthenticatedTopUp: true,
        logger: () => {},
      });
      try {
        const fakeSecret = Keypair.random().secret();
        // Privacy Guard blocks HIGH secrets in tools description, parameters, tool_calls[].id, tool_call_id, tool.name, stop
        const secretCases = [
          {
            messages: [{ role: "user", content: "Hi" }],
            tools: [{ type: "function", function: { name: "t", description: `key=${fakeSecret}`, parameters: { type: "object" } } }],
          },
          {
            messages: [{ role: "user", content: "Hi" }],
            tools: [{ type: "function", function: { name: "t", parameters: { type: "object", properties: { k: { default: fakeSecret } } } } }],
          },
          {
            messages: [
              { role: "user", content: "Hi" },
              { role: "assistant", content: null, tool_calls: [{ id: fakeSecret, type: "function", function: { name: "t", arguments: "{}" } }] },
              { role: "tool", tool_call_id: "c1", content: "ok" },
            ],
          },
          {
            messages: [
              { role: "user", content: "Hi" },
              { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "t", arguments: "{}" } }] },
              { role: "tool", tool_call_id: fakeSecret, content: "ok" },
            ],
          },
          {
            messages: [
              { role: "user", content: "Hi" },
              { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "t", arguments: "{}" } }] },
              { role: "tool", tool_call_id: "c1", name: fakeSecret, content: "ok" },
            ],
          },
          {
            messages: [{ role: "user", content: "Hi" }],
            stop: [fakeSecret],
          },
        ];
        for (const payload of secretCases) {
          const r = await origFetch(`${p.baseUrl}/v1/chat/completions`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ stream: false, max_tokens: 8, ...payload }),
          });
          assert.equal(r.status, 400, `Expected Privacy Guard 400 for ${JSON.stringify(payload).slice(0, 80)}`);
          assert.equal(((await r.json()) as any).error.code, "secret_detected");
        }

        // P2-8: tool_choice & parameters validation returns HTTP 400
        const badOptCases = [
          { messages: [{ role: "user", content: "Hi" }], tool_choice: "required" },
          { messages: [{ role: "user", content: "Hi" }], tools: [], tool_choice: "required" },
          { messages: [{ role: "user", content: "Hi" }], tools: [], tool_choice: { type: "function", function: { name: "read" } } },
          { messages: [{ role: "user", content: "Hi" }], tools, tool_choice: { type: "function", function: { name: "nonexistent" } } },
          { messages: [{ role: "user", content: "Hi" }], tools: [{ type: "function", function: { name: "read", parameters: [] } }] },
          { messages: [{ role: "user", content: "Hi" }], tools: [{ type: "function", function: { name: "read", parameters: "bad" } }] },
        ];
        for (const payload of badOptCases) {
          const r = await origFetch(`${p.baseUrl}/v1/chat/completions`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload),
          });
          assert.equal(r.status, 400, `Expected 400 for ${JSON.stringify(payload)}`);
        }

        // P2-7: >16 MiB fetch returns clean HTTP 413 (not ECONNRESET/EPIPE), >64 MiB hard-cut returns immediate HTTP 413,
        // and /v1/mpp/* routes also return HTTP 413
        const over16MiB = `{"messages":[{"role":"user","content":"${"x".repeat(17 * 1024 * 1024)}"}]}`;
        const rBig = await origFetch(`${p.baseUrl}/v1/chat/completions`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: over16MiB,
        });
        assert.equal(rBig.status, 413);
        assert.equal(((await rBig.json()) as any).error.code, "payload_too_large");

        const hardCutRes = await new Promise<{ status: number; body: string }>((resolve, reject) => {
          const req = http.request(
            `${p.baseUrl}/v1/chat/completions`,
            {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                "Content-Length": String(100 * 1024 * 1024),
              },
            },
            (res) => {
              let data = "";
              res.on("data", (c) => (data += String(c)));
              res.on("end", () => resolve({ status: res.statusCode ?? 0, body: data }));
            },
          );
          req.on("error", reject);
          req.write("{");
        });
        assert.equal(hardCutRes.status, 413);
        assert.equal((JSON.parse(hardCutRes.body) as any).error.code, "payload_too_large");

        const over8MiB = `{"pad":"${"y".repeat(8 * 1024 * 1024 + 4096)}"}`;
        for (const route of ["/v1/mpp/topup", "/v1/mpp/close", "/v1/mpp/dispute", "/v1/mpp/reconcile"]) {
          const rMgmt = await origFetch(`${p.baseUrl}${route}`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: over8MiB,
          });
          assert.equal(rMgmt.status, 413, `Expected 413 on ${route}, got ${rMgmt.status}`);
          assert.equal(((await rMgmt.json()) as any).error.code, "payload_too_large");
        }
      } finally {
        await p.shutdown();
      }

      // P2-8: `starcast stream --no-onchain --max-tokens 4096` against a 2048-cap gateway clamps cleanly
      const capPort = await getFreePort();
      const capGateway = spawn(
        findPython(),
        ["-m", "uvicorn", "colab_qwen30b_vllm_server:app", "--host", "127.0.0.1", "--port", String(capPort), "--log-level", "warning"],
        {
          cwd: ML_DIR,
          env: { ...process.env, MPP_MOCK_MODE: "1", MPP_PRICE_PER_TOKEN_STROOPS: String(ARITHMETIC_PRICE), MPP_MOCK_TOKEN_DELAY_MS: "1", MPP_MAX_NEW_TOKENS_CAP: "2048" },
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      try {
        const capUrl = `http://127.0.0.1:${capPort}`;
        await waitForServer(capUrl);
        const cliRes = await new Promise<{ code: number | null; stderr: string }>((resolve) => {
          const child = spawn(
            process.execPath,
            [
              path.resolve(CLI_DIR, "dist/index.js"),
              "stream",
              "--no-onchain",
              "--provider",
              capUrl,
              "--max-tokens",
              "4096",
              "--prompt",
              "Say hello",
            ],
            { stdio: ["ignore", "pipe", "pipe"] },
          );
          let stderr = "";
          child.stderr.on("data", (d) => (stderr += String(d)));
          child.on("close", (code) => resolve({ code, stderr }));
        });
        assert.equal(cliRes.code, 0, `starcast stream --max-tokens 4096 against 2048-cap failed: ${cliRes.stderr}`);
        assert.ok(cliRes.stderr.includes("Clamping --max-tokens from 4096 to provider cap 2048"));
      } finally {
        capGateway.kill("SIGTERM");
      }
    }

    console.log("  PASS: All 8 OpenCode tool-calling, anti-cheating, privacy, overflow, legacy-cap, and PR #4 regression suites (17a-17h) verified!");
  } finally {
    globalThis.fetch = origFetch;
    gateway.kill("SIGTERM");
  }
}

async function testPullRequest4ReviewFixes(): Promise<void> {
  console.log("[Test 18] PR #4 review fixes: tool support, tool deltas, frozen hosts, unpaid context check, JSON secrets...");
  const port = await getFreePort();
  const gatewayUrl = `http://127.0.0.1:${port}`;
  const gateway = spawn(
    findPython(),
    ["-m", "uvicorn", "colab_qwen30b_vllm_server:app", "--host", "127.0.0.1", "--port", String(port), "--log-level", "warning"],
    {
      cwd: ML_DIR,
      env: { ...process.env, MPP_MOCK_MODE: "1", MPP_PRICE_PER_TOKEN_STROOPS: String(ARITHMETIC_PRICE), MPP_MOCK_TOKEN_DELAY_MS: "1" },
      stdio: ["ignore", "ignore", "ignore"],
    },
  );
  const origFetch = globalThis.fetch;
  type FetchArgs = Parameters<typeof fetch>;
  const tools = [
    { type: "function", function: { name: "read", parameters: { type: "object", properties: { filePath: { type: "string" } } } } },
  ];
  const user = { role: "user", content: "Read README.md" };
  const withProxy = async (
    intercept: (path: string, init: FetchArgs[1]) => Promise<Response | null>,
    run: (chat: (body: object) => Promise<Response>) => Promise<void>,
  ) => {
    globalThis.fetch = (async (url: FetchArgs[0], init?: FetchArgs[1]) =>
      (await intercept(new URL(String(url)).pathname, init)) ?? origFetch(url, init)) as typeof fetch;
    const p = await startStarcastProxy({
      providerUrl: gatewayUrl,
      host: "127.0.0.1",
      port: 0,
      budgetUsdc: 5,
      cadence: 8,
      noOnchain: true,
      logger: () => {},
    });
    try {
      await run((body) =>
        origFetch(`${p.baseUrl}/v1/chat/completions`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ max_tokens: 64, ...body }),
        }),
      );
    } finally {
      globalThis.fetch = origFetch;
      await p.shutdown();
    }
  };
  const isPaid = (init: FetchArgs[1]) => JSON.parse(String(init?.body)).channel_id !== undefined;

  // A provider whose stream breaks after 40 tokens (5 vouchers). A frozen one answers nothing afterwards.
  const brokenStream = async (voucherDelayMs: number) => {
    const frozen = voucherDelayMs === Infinity;
    let posts = 0;
    let lastSeq = 0;
    let seqReused = false;
    let heldTokens = 0;
    let elapsedMs = 0;
    await withProxy(
      async (path, init) => {
        if (path === "/api/mpp/voucher") {
          posts += 1;
          const voucher = JSON.parse(String(init!.body));
          if (voucher.voucher_seq <= lastSeq) seqReused = true;
          lastSeq = voucher.voucher_seq;
          await new Promise<void>((resolve, reject) => {
            if (!frozen) setTimeout(resolve, voucherDelayMs);
            init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason), { once: true });
          });
          heldTokens = voucher.cumulative_tokens;
          return Response.json({ ok: true, verified_ed25519: true });
        }
        if (path.startsWith("/api/mpp/channel/")) {
          if (frozen) throw new Error("no answer");
          return Response.json({ ok: true, exists: true, cumulative_tokens: 40, last_voucher_tokens: heldTokens });
        }
        if (path !== "/api/mpp/stream" || !isPaid(init)) return null;
        const frames = [`event: meta\ndata: ${JSON.stringify({ stream_id: "broken", channel_id: 0 })}\n\n`];
        for (let seq = 1; seq <= 40; seq += 1) {
          frames.push(
            `event: token\ndata: ${JSON.stringify({ stream_id: "broken", seq, token_text: "word ", turn_tokens: seq, cumulative_tokens: seq, cumulative_amount_stroops: seq * 1000, needs_voucher: seq % 8 === 0 })}\n\n`,
          );
        }
        let sent = false;
        return new Response(
          new ReadableStream({
            pull(controller) {
              if (sent) return controller.error(new Error("connection lost"));
              sent = true;
              controller.enqueue(new TextEncoder().encode(frames.join("")));
            },
          }),
          { status: 200, headers: { "Content-Type": "text/event-stream" } },
        );
      },
      async (chat) => {
        const startedAt = Date.now();
        const r = await chat({ messages: [user] });
        elapsedMs = Date.now() - startedAt;
        assert.equal(r.status, 502);
      },
    );
    assert.equal(seqReused, false, "a voucher sequence number was used twice");
    return { posts, heldTokens, elapsedMs };
  };

  const cases: Array<[string, () => Promise<void>]> = [
    [
      "a gateway without tool support is never paid for a tool request",
      async () => {
        let upgraded = false;
        let paidStreams = 0;
        await withProxy(
          async (path, init) => {
            if (path === "/api/mpp/stream" && isPaid(init)) paidStreams += 1;
            if (path !== "/api/mpp/info" || upgraded) return null;
            const info = (await (await origFetch(`${gatewayUrl}${path}`)).json()) as Record<string, unknown>;
            delete info.supports_tools;
            return Response.json(info);
          },
          async (chat) => {
            for (const stream of [false, true]) {
              const r = await chat({ stream, tools, tool_choice: "required", messages: [user] });
              assert.equal(r.status, 400);
              assert.equal(((await r.json()) as any).error.code, "tools_unsupported");
            }
            assert.equal(paidStreams, 0);
            assert.equal((await chat({ tools, tool_choice: "none", messages: [user] })).status, 200);
            assert.equal((await chat({ messages: [user] })).status, 200);
            upgraded = true; // noticed without restarting the proxy
            const r = await chat({ tools, messages: [user] });
            assert.equal(((await r.json()) as any).choices[0].finish_reason, "tool_calls");
          },
        );
      },
    ],
    [
      "every streamed tool-call chunk carries an arguments string",
      async () => {
        await withProxy(
          async (path, init) => {
            if (path !== "/api/mpp/stream" || !isPaid(init)) return null;
            const sse = await (await origFetch(`${gatewayUrl}${path}`, init)).text();
            const stripped = sse.replace(/,\s*"arguments":\s*""/g, ""); // what a raw vLLM delta looks like
            assert.notEqual(stripped, sse);
            return new Response(stripped, { status: 200, headers: { "Content-Type": "text/event-stream" } });
          },
          async (chat) => {
            const sse = await (await chat({ stream: true, tools, messages: [user] })).text();
            const deltas = sse
              .split("\n\n")
              .filter((l) => l.startsWith("data: {"))
              .flatMap((l) => JSON.parse(l.slice(6)).choices[0]?.delta?.tool_calls ?? []);
            assert.ok(deltas.length >= 2);
            for (const d of deltas) assert.equal(typeof d.function.arguments, "string");
            JSON.parse(deltas.map((d: any) => d.function.arguments).join(""));
          },
        );
      },
    ],
    [
      "a frozen host does not hold the error back for every queued voucher",
      async () => {
        const { posts, elapsedMs } = await brokenStream(Infinity);
        assert.equal(posts, 1);
        assert.ok(elapsedMs < 10_000, `client waited ${elapsedMs} ms`);
      },
    ],
    [
      "a healthy host still receives the vouchers queued before the stream broke",
      async () => {
        const { posts, heldTokens } = await brokenStream(20);
        assert.equal(posts, 5);
        assert.equal(heldTokens, 40);
      },
    ],
    [
      "a slow host that lost queued vouchers still ends up with one for every delivered token",
      async () => {
        const { posts, heldTokens } = await brokenStream(1_500);
        assert.equal(posts, 3, "one accepted, one aborted, one for the agreed total");
        assert.equal(heldTokens, 40);
      },
    ],
    [
      "starcast stream refuses an oversized prompt before the channel step",
      async () => {
        const child = spawn(
          process.execPath,
          [path.resolve(CLI_DIR, "dist/index.js"), "stream", "--no-onchain", "--provider", gatewayUrl, "--prompt", "-"],
          { stdio: ["pipe", "ignore", "pipe"] },
        );
        let stderr = "";
        child.stderr.on("data", (d) => (stderr += String(d)));
        child.stdin.end("word ".repeat(60_000));
        const code = await new Promise<number | null>((resolve) => child.on("close", resolve));
        assert.equal(code, 1);
        assert.match(stderr, /Error: This model's maximum context length is 65536 tokens/);
        assert.equal(stderr.includes("Step 3"), false, "the deposit step ran for a prompt that cannot be served");
      },
    ],
    [
      "secrets after a line break in tool arguments, JSON tool results and tool descriptions are blocked",
      async () => {
        const secret = `# key\n${Keypair.random().secret()}\n`;
        const call = (args: string) => ({
          role: "assistant",
          content: null,
          tool_calls: [{ id: "c1", type: "function", function: { name: "read", arguments: args } }],
        });
        await withProxy(
          async () => null,
          async (chat) => {
            for (const body of [
              { messages: [user, call(JSON.stringify({ content: secret })), { role: "tool", tool_call_id: "c1", content: "ok" }] },
              { messages: [user, call("{}"), { role: "tool", tool_call_id: "c1", content: JSON.stringify({ content: secret }) }] },
              { messages: [user], tools: [{ type: "function", function: { name: "read", description: secret } }] },
            ]) {
              const r = await chat(body);
              assert.equal(r.status, 400);
              assert.equal(((await r.json()) as any).error.code, "secret_detected");
            }
          },
        );
      },
    ],
  ];

  try {
    await waitForServer(gatewayUrl);
    for (const [name, run] of cases) {
      await run();
      console.log(`  PASS: ${name}`);
    }
  } finally {
    globalThis.fetch = origFetch;
    gateway.kill("SIGTERM");
  }
}

// ---------------------------------------------------------------------------
// Test 19: Amazon Bedrock Tier B (`UNVERIFIED_RELAY`) Multi-Model Relay Suite
// ---------------------------------------------------------------------------

async function testBedrockMultiModelRelaySuite(): Promise<void> {
  console.log("[Test 19] Amazon Bedrock Tier B multi-model relay, proxy routing, caching usage & dispute refusal...");

  const port = await getFreePort();
  const gatewayUrl = `http://127.0.0.1:${port}`;
  const gateway = spawn(
    findPython(),
    ["-m", "uvicorn", "bedrock_relay_server:app", "--host", "127.0.0.1", "--port", String(port)],
    {
      cwd: ML_DIR,
      env: {
        ...process.env,
        MPP_MOCK_MODE: "1",
        MPP_MOCK_TOKEN_DELAY_MS: "1",
        STARCAST_BEDROCK_REGION: "eu-north-1",
        STARCAST_BEDROCK_PROMPT_CACHING: "1",
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  const origFetch = globalThis.fetch;

  const sseFromFrames = (frames: string[]) =>
    new Response(
      new ReadableStream({
        start(controller) {
          const enc = new TextEncoder();
          for (const f of frames) controller.enqueue(enc.encode(f));
          controller.close();
        },
      }),
      { status: 200, headers: { "Content-Type": "text/event-stream" } },
    );

  try {
    await waitForServer(gatewayUrl);
    const info = await fetchMppInfo(gatewayUrl);
    assert.equal(info.privacy_tier, "UNVERIFIED_RELAY");
    assert.equal(info.verification_mode, "unverified_relay");
    assert.equal(info.supports_opml_dispute, false);
    assert.equal(info.bedrock_region, "eu-north-1");
    assert.ok(Array.isArray(info.models) && info.models.length >= 16);

    const p = await startStarcastProxy({
      providerUrl: gatewayUrl,
      host: "127.0.0.1",
      port: 0,
      budgetUsdc: 5,
      strictVouchers: true,
      noOnchain: true,
      logger: () => {},
    });

    try {
      // 19a. Status & GET /v1/models advertise full multi-model Tier B catalog
      const snap = p.session.getStatusSnapshot();
      assert.equal(snap.verification_mode, "unverified_relay");
      assert.equal(snap.supports_opml_dispute, false);
      assert.equal(snap.bedrock_region, "eu-north-1");
      assert.ok(Array.isArray(snap.advertised_models) && snap.advertised_models.includes("glm-5"));

      const modelsResp = await fetch(`${p.baseUrl}/v1/models`);
      assert.equal(modelsResp.status, 200);
      const modelsBody = (await modelsResp.json()) as any;
      const modelIds = modelsBody.data.map((m: any) => m.id);
      assert.ok(modelIds.includes("gpt-oss-120b"));
      assert.ok(modelIds.includes("glm-5"));
      assert.ok(modelIds.includes("claude-sonnet-4-6"));
      assert.ok(modelIds.includes("starcast"));
      const glmEntry = modelsBody.data.find((m: any) => m.id === "glm-5");
      assert.equal(glmEntry.starcast.bedrock_model_id, "zai.glm-5");
      assert.equal(glmEntry.starcast.verification_mode, "unverified_relay");
      assert.equal(glmEntry.starcast.supports_opml_dispute, false);

      // 19b. Turn 1: non-streaming request routed to `nova-lite` (returns prompt_tokens_details.cached_tokens)
      const r1 = await fetch(`${p.baseUrl}/v1/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: "nova-lite",
          stream: false,
          max_tokens: 16,
          messages: [{ role: "user", content: "Summarize Starcast Tier B relay." }],
        }),
      });
      assert.equal(r1.status, 200);
      const b1 = (await r1.json()) as any;
      assert.equal(b1.model, "nova-lite");
      assert.ok(b1.choices[0].message.content.includes("[nova-lite]"));
      assert.equal(b1.starcast.verification_mode, "unverified_relay");
      assert.equal(b1.starcast.bedrock_model_id, "amazon.nova-lite-v1:0");
      assert.ok(b1.usage.prompt_tokens_details?.cached_tokens > 0);

      // 19c. Turn 2 on SAME channel: streaming request routed via raw Bedrock ID `zai.glm-5`
      const r2 = await fetch(`${p.baseUrl}/v1/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: "zai.glm-5",
          stream: true,
          stream_options: { include_usage: true },
          max_tokens: 32,
          messages: [{ role: "user", content: "Stream via GLM-5." }],
        }),
      });
      assert.equal(r2.status, 200);
      const sse2 = await r2.text();
      assert.ok(sse2.includes("data: [DONE]"));
      const chunks2 = sse2
        .split("\n\n")
        .filter((l) => l.startsWith("data: ") && !l.includes("[DONE]"))
        .map((l) => JSON.parse(l.slice(6)));
      assert.ok(chunks2.every((c) => c.model === "glm-5"), `expected normalized alias in all chunks, got ${chunks2.map((c) => c.model)}`);
      const usageChunk2 = chunks2.find((c) => c.usage);
      assert.ok(usageChunk2 && usageChunk2.starcast.verification_mode === "unverified_relay");
      assert.equal(usageChunk2.starcast.bedrock_model_id, "zai.glm-5");
      assert.ok(usageChunk2.starcast.cumulative_tokens > b1.starcast.cumulative_tokens);

      // 19d. Turn 3 on SAME channel: tool calling on `claude-sonnet-4-6`
      const r3 = await fetch(`${p.baseUrl}/v1/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: "claude-sonnet-4-6",
          stream: false,
          max_tokens: 48,
          tools: [
            {
              type: "function",
              function: {
                name: "read",
                description: "Read a file",
                parameters: { type: "object", required: ["filePath"], properties: { filePath: { type: "string" } } },
              },
            },
          ],
          messages: [{ role: "user", content: "Read README.md" }],
        }),
      });
      assert.equal(r3.status, 200);
      const b3 = (await r3.json()) as any;
      assert.equal(b3.model, "claude-sonnet-4-6");
      assert.equal(b3.choices[0].finish_reason, "tool_calls");
      assert.equal(b3.choices[0].message.tool_calls[0].function.name, "read");

      // 19e. Unknown model -> HTTP 400 model_not_found, ZERO channel desync
      const rBadModel = await fetch(`${p.baseUrl}/v1/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: "not-in-allowlist-model",
          stream: false,
          messages: [{ role: "user", content: "Fail cleanly" }],
        }),
      });
      assert.equal(rBadModel.status, 400);
      const bBadModel = (await rBadModel.json()) as any;
      assert.equal(bBadModel.error.code, "model_not_found");
      assert.equal(p.session.getStatusSnapshot().desynced_reason, null);

      // 19f. Tier B safety: simulate_fraud header -> HTTP 400 unverified_relay, POST /v1/mpp/dispute -> HTTP 400
      const rFraud = await fetch(`${p.baseUrl}/v1/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Starcast-Simulate-Fraud": "true" },
        body: JSON.stringify({
          model: "gpt-oss-120b",
          stream: false,
          messages: [{ role: "user", content: "Try fraud" }],
        }),
      });
      assert.equal(rFraud.status, 400);
      const bFraud = (await rFraud.json()) as any;
      assert.equal(bFraud.error.code, "unverified_relay");

      const rDispute = await fetch(`${p.baseUrl}/v1/mpp/dispute`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ turn_index: 1 }),
      });
      assert.equal(rDispute.status, 400);
      const bDispute = (await rDispute.json()) as any;
      assert.ok(String(bDispute.error.message).includes("UNVERIFIED_RELAY"));

      // 19g. Pre-token Bedrock rate_limit_exceeded SSE error -> HTTP 429 before SSE headers, ZERO channel desync!
      globalThis.fetch = (async (url: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        if (String(url).endsWith("/api/mpp/stream")) {
          return sseFromFrames([
            `event: meta\ndata: ${JSON.stringify({ stream_id: "rl_s1", channel_id: 0, protocol: info.protocol, model_slot: info.model_slot, model_id: "gpt-oss-120b", weights_root: info.weights_root, price_per_token_stroops: 1000, deposit_stroops: 50000000, voucher_cadence_tokens: 8, strict_vouchers: false, max_new_tokens: 16, privacy_tier: "UNVERIFIED_RELAY", simulate_fraud: false })}\n\n`,
            `event: error\ndata: ${JSON.stringify({ stream_id: "rl_s1", error: "rate_limit_exceeded", detail: "Bedrock throttled request in eu-north-1." })}\n\n`,
          ]);
        }
        return origFetch(url, init);
      }) as typeof fetch;

      const r429 = await origFetch(`${p.baseUrl}/v1/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model: "gpt-oss-120b", stream: true, messages: [{ role: "user", content: "Throttled" }] }),
      });
      assert.equal(r429.status, 429);
      const b429 = (await r429.json()) as any;
      assert.equal(b429.error.code, "rate_limit_exceeded");
      assert.equal(p.session.getStatusSnapshot().desynced_reason, null);
      globalThis.fetch = origFetch;

      // Next normal turn still works cleanly on the same channel!
      const rAfter = await fetch(`${p.baseUrl}/v1/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model: "starcast", stream: false, max_tokens: 8, messages: [{ role: "user", content: "Still healthy" }] }),
      });
      assert.equal(rAfter.status, 200);
      const bAfter = (await rAfter.json()) as any;
      assert.equal(bAfter.model, "gpt-oss-120b");
    } finally {
      globalThis.fetch = origFetch;
      await p.shutdown();
    }

    // 19h. CLI commands (`starcast info` & `starcast stream --model glm-5 --no-onchain`)
    const infoCli = await runCli(["info", "--provider", gatewayUrl, "--no-onchain"]);
    assert.equal(infoCli.code, 0, infoCli.stderr);
    assert.ok(infoCli.stderr.includes("UNVERIFIED_RELAY"));
    assert.ok(infoCli.stderr.includes("eu-north-1"));
    assert.ok(infoCli.stderr.includes("glm-5"));

    const streamCli = await runCli([
      "stream",
      "--provider",
      gatewayUrl,
      "--model",
      "glm-5",
      "--no-onchain",
      "--max-tokens",
      "12",
      "--prompt",
      "Hello Bedrock CLI",
    ]);
    assert.equal(streamCli.code, 0, streamCli.stderr);
    assert.ok(streamCli.stdout.includes("[glm-5]"));
    assert.ok(streamCli.stderr.includes("zai.glm-5"));

    const fraudCli = await runCli([
      "stream",
      "--provider",
      gatewayUrl,
      "--model",
      "gpt-oss-120b",
      "--no-onchain",
      "--simulate-fraud",
      "--prompt",
      "Should refuse",
    ]);
    assert.notEqual(fraudCli.code, 0);
    assert.ok(fraudCli.stderr.includes("UNVERIFIED_RELAY"));

    console.log("  PASS: Amazon Bedrock Tier B multi-model relay, proxy routing, caching usage, error mapping & CLI verified!");
  } finally {
    globalThis.fetch = origFetch;
    gateway.kill("SIGTERM");
  }
}

// ---------------------------------------------------------------------------
// Test 20: Unified Review Hardening Regression Suite
// ---------------------------------------------------------------------------

async function testUnifiedReviewHardeningSuite(): Promise<void> {
  console.log("[Test 20] Unified review hardening: cmdStream contract/voucher guards, CORS/topup caps, per-model tools/caps, redirects, Friendbot, state perms...");

  // 20a. Production `dist/` must NOT contain compiled `test_cli.js`
  assert.equal(
    fs.existsSync(path.join(CLI_DIR, "dist", "test_cli.js")),
    false,
    "production cli/dist/ must not bundle test_cli.js",
  );

  // 20b. Default provider URL is updated to starcast-gateway.0ai.run (not expired trycloudflare)
  assert.equal(
    TESTNET_DEFAULTS.defaultProviderUrl.includes("trycloudflare.com"),
    false,
    "defaultProviderUrl must not point to expired trycloudflare tunnel",
  );

  // 20c. Local fake malicious provider server for CLI `info`, `stream`, redirect, and price-cap tests
  let mode:
    | "spoof_contracts"
    | "overbill_interim"
    | "tamper_receipt_hash"
    | "high_price"
    | "redirect_302" = "spoof_contracts";
  let vouchersReceived = 0;

  const evilSrv = http.createServer((req, res) => {
    const urlPath = (req.url || "/").split("?")[0];
    const chunks: Buffer[] = [];
    req.on("data", (d) => chunks.push(Buffer.from(d)));
    req.on("end", () => {
      if (mode === "redirect_302") {
        res.writeHead(302, { Location: "http://127.0.0.1:1/steal" });
        res.end();
        return;
      }
      const fakeChannelId = "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4";
      const fakeJudgeId = "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM";
      const baseChallenge = {
        protocol: "starcast-mpp-v1",
        channel_contract_id: mode === "spoof_contracts" ? fakeChannelId : TESTNET_DEFAULTS.mppChannelId,
        token_contract_id: TESTNET_DEFAULTS.tokenContractId,
        opml_judge_id: mode === "spoof_contracts" ? fakeJudgeId : TESTNET_DEFAULTS.opmlJudgeV2Id,
        provider_address: TESTNET_DEFAULTS.defaultProviderAddress,
        model_slot: 3,
        model_id: "Qwen/Qwen3-30B-A3B-Instruct-2507",
        weights_root: TESTNET_DEFAULTS.defaultWeightsRoot,
        privacy_tier: "OPEN_TIER",
        price_per_token_stroops: mode === "high_price" ? 500_000 : 1000,
        voucher_cadence_tokens: 1,
        suggested_deposit_stroops: 20_000_000,
      };
      if (req.method === "GET" && urlPath === "/api/mpp/info") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            ...baseChallenge,
            protocol_version: 30,
            privacy_note: "mock",
            num_layers: 48,
            d_model: 2048,
            quant_scheme: 1,
            max_new_tokens_cap: 4096,
            supports_tools: true,
            gpu_name: "mock",
            device: "cpu",
            ready: true,
            mock_mode: true,
            ed25519_backend: "mock",
          }),
        );
        return;
      }
      if (req.method === "POST" && urlPath === "/api/mpp/voucher") {
        vouchersReceived += 1;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            ok: true,
            verified_ed25519: true,
            voucher_seq: 1,
            cumulative_tokens: 1,
            cumulative_amount_stroops: 1000,
            is_final_settlement_voucher: true,
          }),
        );
        return;
      }
      if (req.method === "POST" && urlPath === "/api/mpp/stream") {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as Record<string, unknown>;
        if (body.channel_id === undefined) {
          res.writeHead(402, {
            "Content-Type": "application/json",
            "WWW-Authenticate": 'MPP method="stellar-channel"',
          });
          res.end(JSON.stringify({ error: "payment_required", mpp_challenge: baseChallenge }));
          return;
        }
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write(
          `event: meta\ndata: ${JSON.stringify({ stream_id: "evil_s1", channel_id: body.channel_id, protocol: "starcast-mpp-v1", model_slot: 3, model_id: baseChallenge.model_id, weights_root: baseChallenge.weights_root, price_per_token_stroops: 1000, deposit_stroops: body.deposit_stroops, voucher_cadence_tokens: 1, strict_vouchers: false, max_new_tokens: 16, privacy_tier: "OPEN_TIER", simulate_fraud: false })}\n\n`,
        );
        if (mode === "overbill_interim") {
          res.write(
            `event: token\ndata: ${JSON.stringify({ stream_id: "evil_s1", seq: 1, token_text: "hi", turn_tokens: 1, cumulative_tokens: 20000, cumulative_amount_stroops: 20_000_000, elapsed_ms: 5, in_think: false, needs_voucher: true })}\n\n`,
          );
          res.end();
          return;
        }
        if (mode === "tamper_receipt_hash") {
          res.write(
            `event: token\ndata: ${JSON.stringify({ stream_id: "evil_s1", seq: 1, token_text: "hello", turn_tokens: 1, cumulative_tokens: 1, cumulative_amount_stroops: 1000, elapsed_ms: 5, in_think: false, needs_voucher: false })}\n\n`,
          );
          res.write(
            `event: receipt\ndata: ${JSON.stringify({ stream_id: "evil_s1", channel_id: body.channel_id, model_slot: 3, weights_root: baseChallenge.weights_root, prompt_hash: "11".repeat(32), response_hash: "22".repeat(32), trace_root: "33".repeat(32), layer_hashes: [], tokens_streamed: 1, cumulative_amount_stroops: 1000, elapsed_ms: 5, tok_per_sec: 10, bait_and_switch_tampered: false, tampered_layer: null, tampered_row: null, fraud_delta_q10: 0, full_text: "hello", think_text: "", answer_text: "hello", latest_voucher: null })}\n\n`,
          );
          res.end();
          return;
        }
        res.end();
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });

  await new Promise<void>((resolve) => evilSrv.listen(0, "127.0.0.1", resolve));
  const evilAddr = evilSrv.address();
  const evilPort = evilAddr && typeof evilAddr !== "string" ? evilAddr.port : 0;
  const evilUrl = `http://127.0.0.1:${evilPort}`;

  try {
    // Critical #1: `starcast info` & `starcast stream` reject spoofed contract IDs
    mode = "spoof_contracts";
    const spoofInfo = await runCli(["info", "--provider", evilUrl]);
    assert.equal(spoofInfo.code, 1);
    assert.match(spoofInfo.stderr, /CONTRACT MISMATCH/);

    const spoofStream = await runCli([
      "stream",
      "--provider",
      evilUrl,
      "--budget",
      "2",
      "--prompt",
      "Hello",
    ]);
    assert.equal(spoofStream.code, 1);
    assert.match(spoofStream.stderr, /Nothing was deposited/);
    assert.equal(spoofStream.stderr.includes("Step 3"), false);

    // Critical #2: `starcast stream` refuses blind interim overbilling & receipt hash mismatch (0 vouchers signed!)
    mode = "overbill_interim";
    vouchersReceived = 0;
    const overbillStream = await runCli([
      "stream",
      "--provider",
      evilUrl,
      "--no-onchain",
      "--prompt",
      "Hello",
    ]);
    assert.equal(overbillStream.code, 1);
    assert.match(overbillStream.stderr, /Inconsistent cumulative_tokens/);
    assert.equal(vouchersReceived, 0, "must sign zero vouchers on overbilled interim token");

    mode = "tamper_receipt_hash";
    vouchersReceived = 0;
    const badHashStream = await runCli([
      "stream",
      "--provider",
      evilUrl,
      "--no-onchain",
      "--prompt",
      "Hello",
    ]);
    assert.equal(badHashStream.code, 1);
    assert.match(badHashStream.stderr, /response_hash does not match/);
    assert.equal(vouchersReceived, 0, "must sign zero vouchers on mismatched receipt response_hash");

    // Medium #11: `--max-price` refuses high-price provider before deposit
    mode = "high_price";
    const highPriceStream = await runCli([
      "stream",
      "--provider",
      evilUrl,
      "--no-onchain",
      "--max-price",
      "2000",
      "--prompt",
      "Hello",
    ]);
    assert.equal(highPriceStream.code, 1);
    assert.match(highPriceStream.stderr, /exceeds --max-price limit/);

    // Medium #12: HTTP redirects and unsupported URL schemes are refused
    mode = "redirect_302";
    await assert.rejects(() => fetchMppInfo(evilUrl), /redirect/i);
    await assert.rejects(() => fetchMppChannelStatus(evilUrl, 1, Keypair.random()), /redirect/i);
    await assert.rejects(() => fetchMppInfo("file:///etc/passwd"), /Unsupported provider URL scheme/);
  } finally {
    await new Promise<void>((resolve) => evilSrv.close(() => resolve()));
  }

  // 20d. High #5 (`topup` auth & `--max-topup-usdc` cap) + Medium #11 (per-model `supports_tools` & `max_output_tokens`, skip `getOpmlModel` on UNVERIFIED_RELAY)
  const bedrockPort = await getFreePort();
  const bedrockUrl = `http://127.0.0.1:${bedrockPort}`;
  const bedrockGw = spawn(
    findPython(),
    ["-m", "uvicorn", "bedrock_relay_server:app", "--host", "127.0.0.1", "--port", String(bedrockPort)],
    {
      cwd: ML_DIR,
      env: { ...process.env, MPP_MOCK_MODE: "1", MPP_MOCK_TOKEN_DELAY_MS: "1", STARCAST_BEDROCK_REGION: "eu-north-1" },
      stdio: ["ignore", "ignore", "ignore"],
    },
  );
  const origFetch = globalThis.fetch;
  const origGetOpmlModel = StellarMppClient.prototype.getOpmlModel;

  try {
    await waitForServer(bedrockUrl);

    // Unauthenticated POST /v1/mpp/topup is refused by default (403); capped with maxTopUpUsdc (400)
    const lockedProxy = await startStarcastProxy({
      providerUrl: bedrockUrl,
      host: "127.0.0.1",
      port: 0,
      budgetUsdc: 5,
      noOnchain: true,
      maxTopUpUsdc: 3,
      logger: () => {},
    });
    try {
      const rNoAuthTopUp = await fetch(`${lockedProxy.baseUrl}/v1/mpp/topup`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ extra_usdc: 2 }),
      });
      assert.equal(rNoAuthTopUp.status, 403);
      assert.equal(((await rNoAuthTopUp.json()) as any).error.code, "topup_requires_auth");

      // CORS preflight omits X-Starcast-Allow-Sensitive unless allowClientPrivacyOverride is enabled
      const preflight = await fetch(`${lockedProxy.baseUrl}/v1/chat/completions`, {
        method: "OPTIONS",
        headers: { Origin: `http://127.0.0.1:${lockedProxy.port}` },
      });
      assert.equal(preflight.status, 204);
      assert.equal(
        (preflight.headers.get("access-control-allow-headers") || "").includes("X-Starcast-Allow-Sensitive"),
        false,
      );
    } finally {
      await lockedProxy.shutdown();
    }

    const cappedProxy = await startStarcastProxy({
      providerUrl: bedrockUrl,
      host: "127.0.0.1",
      port: 0,
      budgetUsdc: 5,
      noOnchain: true,
      apiKey: "topup-secret",
      maxTopUpUsdc: 3,
      logger: () => {},
    });
    try {
      const rOverCap = await fetch(`${cappedProxy.baseUrl}/v1/mpp/topup`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer topup-secret" },
        body: JSON.stringify({ extra_usdc: 4 }),
      });
      assert.equal(rOverCap.status, 400);
      assert.equal(((await rOverCap.json()) as any).error.code, "topup_limit_exceeded");

      const rWithinCap = await fetch(`${cappedProxy.baseUrl}/v1/mpp/topup`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer topup-secret" },
        body: JSON.stringify({ extra_usdc: 2 }),
      });
      assert.equal(rWithinCap.status, 200);
    } finally {
      await cappedProxy.shutdown();
    }

    // Cross-PR Gap #1 & Medium #11: per-model `supports_tools: false` blocks before payment, per-model `max_output_tokens` enforced,
    // and Tier B UNVERIFIED_RELAY skips `getOpmlModel` on init!
    let getOpmlCalls = 0;
    StellarMppClient.prototype.getOpmlModel = async () => {
      getOpmlCalls += 1;
      throw new Error("getOpmlModel must not be called for UNVERIFIED_RELAY");
    };
    const seenMaxNewTokens: number[] = [];
    let advertisedGatewayCap: number | null = null;
    globalThis.fetch = (async (url: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      if (String(url).endsWith("/api/mpp/info")) {
        const resp = await origFetch(url, init);
        const info = (await resp.json()) as any;
        info.models = info.models.map((m: any) =>
          m.id === "nova-lite" ? { ...m, supports_tools: false, max_output_tokens: 5120 } : m,
        );
        if (advertisedGatewayCap !== null) info.max_new_tokens_cap = advertisedGatewayCap;
        return Response.json(info);
      }
      if (String(url).endsWith("/api/mpp/stream") && init?.body) {
        const b = JSON.parse(String(init.body));
        if (b.channel_id !== undefined) seenMaxNewTokens.push(b.max_new_tokens);
      }
      return origFetch(url, init);
    }) as typeof fetch;

    // On-chain init with walletSecret against UNVERIFIED_RELAY skips getOpmlModel!
    const relaySession = await MppChannelSession.init({
      providerUrl: bedrockUrl,
      budgetUsdc: 5,
      walletSecret: Keypair.random().secret(),
      noOnchain: false,
      logger: () => {},
    });
    assert.equal(getOpmlCalls, 0, "UNVERIFIED_RELAY must skip opml-judge getOpmlModel");
    relaySession.retire();

    // Per-model supports_tools: false refused with 400 tools_unsupported (0 paid streams) & per-model max_output_tokens clamped
    const multiProxy = await startStarcastProxy({
      providerUrl: bedrockUrl,
      host: "127.0.0.1",
      port: 0,
      budgetUsdc: 50,
      noOnchain: true,
      logger: () => {},
    });
    try {
      const rNoTools = await origFetch(`${multiProxy.baseUrl}/v1/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: "nova-lite",
          stream: false,
          tools: [{ type: "function", function: { name: "read", parameters: { type: "object" } } }],
          messages: [{ role: "user", content: "Read file" }],
        }),
      });
      assert.equal(rNoTools.status, 400);
      assert.equal(((await rNoTools.json()) as any).error.code, "tools_unsupported");
      assert.equal(seenMaxNewTokens.length, 0, "must not pay for unsupported tool model");

      // nova-lite capped at 5120 even when client asks 8000; glm-5 allows 8192
      const askFor8000 = async (baseUrl: string, model: string) => {
        const res = await origFetch(`${baseUrl}/v1/chat/completions`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ model, max_tokens: 8000, messages: [{ role: "user", content: "Hi" }] }),
        });
        assert.equal(res.status, 200, await res.text());
        return seenMaxNewTokens.at(-1);
      };
      assert.equal(await askFor8000(multiProxy.baseUrl, "nova-lite"), 5120, "nova-lite must clamp max_tokens to per-model 5120");
      assert.equal(await askFor8000(multiProxy.baseUrl, "glm-5"), 8000, "glm-5 must allow per-model 8000 (<= 8192)");

      // The gateway refuses more than its own cap whatever the model could write.
      advertisedGatewayCap = 4096;
      const cappedProxy = await startStarcastProxy({
        providerUrl: bedrockUrl,
        host: "127.0.0.1",
        port: 0,
        budgetUsdc: 50,
        noOnchain: true,
        logger: () => {},
      });
      try {
        assert.equal(await askFor8000(cappedProxy.baseUrl, "glm-5"), 4096);
      } finally {
        await cappedProxy.shutdown();
      }
    } finally {
      await multiProxy.shutdown();
    }

    // Medium #13: Reusing existing saved Testnet wallet skips Friendbot; non-Testnet passphrase refuses auto-Friendbot
    let friendbotHits = 0;
    const savedDir = fs.mkdtempSync(path.join(os.tmpdir(), "starcast-t20-wallet-"));
    const prevState = process.env.STARCAST_STATE_DIR;
    process.env.STARCAST_STATE_DIR = savedDir;
    globalThis.fetch = (async (url: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      if (String(url).includes("friendbot")) {
        friendbotHits += 1;
        if (friendbotHits > 1) return new Response("friendbot down", { status: 500 });
        return new Response("{}", { status: 200 });
      }
      return origFetch(url, init);
    }) as typeof fetch;
    try {
      // First start creates wallet & calls Friendbot once
      const s1 = await MppChannelSession.init({
        providerUrl: bedrockUrl,
        budgetUsdc: 2,
        noOnchain: false,
        logger: () => {},
      });
      assert.equal(friendbotHits, 1);
      s1.retire();

      // Second start reuses saved wallet WITHOUT calling Friendbot (succeeds even though Friendbot returns 500!)
      const s2 = await MppChannelSession.init({
        providerUrl: bedrockUrl,
        budgetUsdc: 2,
        noOnchain: false,
        logger: () => {},
      });
      assert.equal(friendbotHits, 1, "existing saved wallet must not call Friendbot on restart");
      s2.retire();

      // Cross-network passphrase against Testnet-advertised gateway must be rejected before wallet funding
      await assert.rejects(
        () =>
          MppChannelSession.init({
            providerUrl: bedrockUrl,
            budgetUsdc: 2,
            noOnchain: false,
            networkOverrides: { networkPassphrase: "Public Global Stellar Network ; September 2015" },
            logger: () => {},
          }),
        /does not match configured Stellar network/,
      );

      // Non-Testnet passphrase matching gateway's network_id_hex without --wallet refuses auto-Friendbot
      const prevFetchForNet = globalThis.fetch;
      const mainnetPassphrase = "Public Global Stellar Network ; September 2015";
      const mainnetNetId = networkIdHexFromPassphrase(mainnetPassphrase);
      globalThis.fetch = (async (url: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        const resp = await prevFetchForNet(url, init);
        if (String(url).endsWith("/api/mpp/info")) {
          const data = (await resp.json()) as Record<string, unknown>;
          return Response.json({ ...data, network_id_hex: mainnetNetId, network_passphrase: mainnetPassphrase });
        }
        if (String(url).endsWith("/api/mpp/stream") && resp.status === 402) {
          const data = (await resp.json()) as { mpp_challenge?: Record<string, unknown>; [k: string]: unknown };
          if (data.mpp_challenge) {
            data.mpp_challenge = {
              ...data.mpp_challenge,
              network_id_hex: mainnetNetId,
              network_passphrase: mainnetPassphrase,
            };
          }
          return Response.json(data, { status: 402, headers: { "www-authenticate": resp.headers.get("www-authenticate") || "" } });
        }
        return resp;
      }) as typeof fetch;
      try {
        await assert.rejects(
          () =>
            MppChannelSession.init({
              providerUrl: bedrockUrl,
              budgetUsdc: 2,
              noOnchain: false,
              networkOverrides: { networkPassphrase: mainnetPassphrase },
              logger: () => {},
            }),
          /only available on Stellar Testnet/,
        );
      } finally {
        globalThis.fetch = prevFetchForNet;
      }

      // Medium #14 & Low #16: symlink state dir rejected; permissive 0755 dir tightened to 0700; non-numeric checkpoint rejected
      const permDir = fs.mkdtempSync(path.join(os.tmpdir(), "starcast-t20-perms-"));
      try {
        process.env.STARCAST_STATE_DIR = permDir;
        const chStateDir = resolveChannelStateDir();
        fs.mkdirSync(chStateDir, { mode: 0o755 });
        fs.chmodSync(chStateDir, 0o755);
        // Symlinked pending-opens directory must be rejected
        const realTarget = fs.mkdtempSync(path.join(os.tmpdir(), "starcast-t20-target-"));
        fs.symlinkSync(realTarget, resolvePendingOpenDir());
        assert.throws(
          () =>
            recordOwnedPendingOpen("k", "s1", {
              txHash: "aa".repeat(32),
              txXdr: null,
              maxTimeUnix: null,
              preBroadcastLedger: null,
              submittedAtUnix: 1,
              sourceAddress: null,
              sequence: null,
            }),
          /symlinked state directory/i,
        );
        fs.unlinkSync(resolvePendingOpenDir());
        fs.rmSync(realTarget, { recursive: true, force: true });

        // Permissive 0755 pending-opens directory must be tightened to 0700 on write
        fs.mkdirSync(resolvePendingOpenDir(), { mode: 0o755 });
        fs.chmodSync(resolvePendingOpenDir(), 0o755);
        recordOwnedPendingOpen("k", "s1", {
          txHash: "bb".repeat(32),
          txXdr: null,
          maxTimeUnix: null,
          preBroadcastLedger: null,
          submittedAtUnix: 1,
          sourceAddress: null,
          sequence: null,
        });
        assert.equal(fs.lstatSync(resolvePendingOpenDir()).mode & 0o077, 0, "state dir must be tightened to 0700");

        // Corrupt non-numeric voucherSeq in checkpoint must fail schema validation
        const ownerKey = "test-owner-key";
        const cryptoMod = await import("node:crypto");
        const cpPath = path.join(
          chStateDir,
          `${cryptoMod.createHash("sha256").update(ownerKey, "utf8").digest("hex")}.json`,
        );
        fs.writeFileSync(
          cpPath,
          JSON.stringify({
            version: 2,
            channelOwnerKey: ownerKey,
            channelId: "1",
            voucherSeq: "not-a-number",
            cumulativeTokens: "0",
            cumulativeAmountStroops: "0",
          }),
        );
        assert.throws(() => loadChannelCheckpoint(ownerKey), /Invalid channel voucher checkpoint schema/);
      } finally {
        fs.rmSync(permDir, { recursive: true, force: true });
      }
    } finally {
      if (prevState === undefined) delete process.env.STARCAST_STATE_DIR;
      else process.env.STARCAST_STATE_DIR = prevState;
      fs.rmSync(savedDir, { recursive: true, force: true });
    }
  } finally {
    globalThis.fetch = origFetch;
    StellarMppClient.prototype.getOpmlModel = origGetOpmlModel;
    bedrockGw.kill("SIGTERM");
  }

  console.log("  PASS: All unified review hardening regressions (20a-20d) verified!");
}

async function testWave2ProtocolAndCliHardeningSuite(): Promise<void> {
  console.log(
    "[Test 21] Wave 2: v2 184B voucher parity (#67), v1/v2 negotiation, Tier B relay settlement, per-model pricing, StreamTurnValidator & buyer-only ClosingPending disputes...",
  );

  // -------------------------------------------------------------------------
  // 21a. Exact #67 Rust/Python 184B BTSR_MPP_VOUCH_2 vector + cross-domain rejection
  // -------------------------------------------------------------------------
  {
    const testnetPassphrase = "Test SDF Network ; September 2015";
    const mainnetPassphrase = "Public Global Stellar Network ; September 2015";
    const contractA = "CCTYBEIBXR4M6F2MZGIF7YT772YL2YP4H4M2BIGTJKLSAVILDNNXO3NH";
    const contractB = "CDBOXKICWC4Z5S2VK3SV7RGKQ24W6HWJ7MJGGYFXT7EVL57PL75EYHE2";

    const expectedNetIdHex =
      "cee0302d59844d32bdca915c8203dd44b33fbb7edc19051ea37abedf28ecd472";
    const expectedContractHashHex =
      "a7809101bc78cf174cc9905fe27ffeb0bd61fc3f19a0a0d34a9720550b1b5b77";
    const expectedVectorHex =
      "425453525f4d50505f564f5543485f32" +
      expectedNetIdHex +
      expectedContractHashHex +
      "0000000000000007000000000000002a00000000000000800000000000000000000000000186a000" +
      "aa".repeat(32) +
      "55".repeat(32);

    assert.equal(networkIdHexFromPassphrase(testnetPassphrase), expectedNetIdHex);
    assert.equal(bytesToHex(decodeContractIdBytes(contractA)), expectedContractHashHex);

    const preimageV2 = buildVoucherPreimageV2(
      expectedNetIdHex,
      contractA,
      7n,
      42n,
      128n,
      25_600_000n,
      "aa".repeat(32),
      "55".repeat(32),
    );
    assert.equal(preimageV2.length, VOUCHER_V2_PREIMAGE_LEN);
    assert.equal(Buffer.from(preimageV2.slice(0, 16)).toString("ascii"), VOUCHER_V2_DOMAIN_TAG);
    assert.equal(bytesToHex(preimageV2), expectedVectorHex, "must match Rust #67 184B vector bit-for-bit");

    const kp = Keypair.fromRawEd25519Seed(Buffer.from("22".repeat(32), "hex"));
    const v2Fields = {
      channelId: 7n,
      voucherSeq: 42n,
      cumulativeTokens: 128n,
      cumulativeAmount: 25_600_000n,
      traceRootHex: "aa".repeat(32),
      responseHashHex: "55".repeat(32),
      voucherVersion: 2 as const,
      networkPassphrase: testnetPassphrase,
      channelContractId: contractA,
    };
    const signedV2 = signVoucher(kp, v2Fields);
    assert.equal(signedV2.voucherVersion, 2);
    assert.equal(signedV2.preimageHex, expectedVectorHex);
    assert.equal(verifyVoucher(kp, v2Fields, signedV2.signatureHex), true);
    assert.equal(
      verifyVoucher(kp, { ...v2Fields, networkPassphrase: mainnetPassphrase }, signedV2.signatureHex),
      false,
      "v2 voucher must fail cross-network verification",
    );
    assert.equal(
      verifyVoucher(kp, { ...v2Fields, channelContractId: contractB }, signedV2.signatureHex),
      false,
      "v2 voucher must fail cross-contract verification",
    );
    assert.equal(
      verifyVoucher(kp, { ...v2Fields, voucherVersion: 1 }, signedV2.signatureHex),
      false,
      "v2 voucher must fail v1 verification",
    );

    // Cross-check JS -> Python ml/mpp_wire.py build_voucher_preimage_v2 & ed25519_verify_voucher_v2
    const pyCheck = spawnSync(
      findPython(),
      [
        "-c",
        `
import json, sys
sys.path.insert(0, ${JSON.stringify(ML_DIR)})
import mpp_wire
req = json.loads(sys.stdin.read())
pre = mpp_wire.build_voucher_preimage_v2(
    network_id_bytes=mpp_wire.network_id_from_passphrase(req["passphrase"]),
    channel_contract_id_32=mpp_wire.decode_stellar_contract_id_32(req["contract"]),
    channel_id=int(req["channel_id"]),
    voucher_seq=int(req["voucher_seq"]),
    cumulative_tokens=int(req["cumulative_tokens"]),
    cumulative_amount=int(req["cumulative_amount"]),
    trace_root_bytes=bytes.fromhex(req["trace_root"]),
    response_hash_bytes=bytes.fromhex(req["response_hash"]),
)
assert pre.hex() == req["preimage_hex"], f"preimage mismatch: {pre.hex()}"
ok = mpp_wire.ed25519_verify_voucher_v2(
    bytes.fromhex(req["pk_hex"]),
    mpp_wire.network_id_from_passphrase(req["passphrase"]),
    mpp_wire.decode_stellar_contract_id_32(req["contract"]),
    int(req["channel_id"]),
    int(req["voucher_seq"]),
    int(req["cumulative_tokens"]),
    int(req["cumulative_amount"]),
    bytes.fromhex(req["trace_root"]),
    bytes.fromhex(req["response_hash"]),
    bytes.fromhex(req["sig_hex"]),
)
assert ok, "Python ed25519_verify_voucher_v2 rejected JS v2 signature"
print("PY_V2_OK")
`,
      ],
      {
        input: JSON.stringify({
          passphrase: testnetPassphrase,
          contract: contractA,
          channel_id: 7,
          voucher_seq: 42,
          cumulative_tokens: 128,
          cumulative_amount: 25_600_000,
          trace_root: "aa".repeat(32),
          response_hash: "55".repeat(32),
          preimage_hex: signedV2.preimageHex,
          pk_hex: signedV2.clientEd25519PkHex,
          sig_hex: signedV2.signatureHex,
        }),
        encoding: "utf8",
      },
    );
    assert.equal(pyCheck.status, 0, `Python v2 parity failed: ${pyCheck.stderr}`);
    assert.match(pyCheck.stdout, /PY_V2_OK/);

    // resolveVoucherVersion negotiation rules
    assert.equal(
      resolveVoucherVersion({ configuredNetworkPassphrase: testnetPassphrase }),
      1,
      "omitted voucher_version must default to 1 for legacy gateways",
    );
    assert.equal(
      resolveVoucherVersion({
        advertisedVersion: 2,
        advertisedNetworkIdHex: expectedNetIdHex,
        configuredNetworkPassphrase: testnetPassphrase,
      }),
      2,
    );
    assert.throws(
      () =>
        resolveVoucherVersion({
          advertisedVersion: 2,
          advertisedNetworkIdHex: networkIdHexFromPassphrase(mainnetPassphrase),
          configuredNetworkPassphrase: testnetPassphrase,
        }),
      /does not match configured Stellar network/,
    );
    assert.throws(
      () =>
        resolveVoucherVersion({
          advertisedVersion: 3,
          configuredNetworkPassphrase: testnetPassphrase,
        }),
      /Unsupported provider voucher_version/,
    );
  }

  // -------------------------------------------------------------------------
  // 21b. Live v1 vs v2 negotiation against real Tier A Python gateway
  // -------------------------------------------------------------------------
  {
    const portV1 = await getFreePort();
    const urlV1 = `http://127.0.0.1:${portV1}`;
    const pyV1 = spawn(
      findPython(),
      [
        "-m",
        "uvicorn",
        "colab_qwen30b_vllm_server:app",
        "--host",
        "127.0.0.1",
        "--port",
        String(portV1),
      ],
      {
        cwd: ML_DIR,
        env: { ...process.env, MPP_MOCK_MODE: "1", MPP_VOUCHER_VERSION: "1" },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    try {
      await waitForServer(urlV1);
      const sV1 = await MppChannelSession.init({
        providerUrl: urlV1,
        budgetUsdc: 2,
        noOnchain: true,
        strictVouchers: true,
        logger: () => {},
      });
      assert.equal(sV1.voucherVersion, 1, "must negotiate v1 on MPP_VOUCHER_VERSION=1 gateway");
      const t1 = await sV1.runTurn({
        messages: [{ role: "user", content: "Explain Stellar in one line." }],
        maxTokens: 16,
      });
      assert.ok(t1.turn.turnTokens > 0);
      await sV1.close();
    } finally {
      pyV1.kill("SIGTERM");
    }

    const portV2 = await getFreePort();
    const urlV2 = `http://127.0.0.1:${portV2}`;
    const pyV2 = spawn(
      findPython(),
      [
        "-m",
        "uvicorn",
        "colab_qwen30b_vllm_server:app",
        "--host",
        "127.0.0.1",
        "--port",
        String(portV2),
      ],
      {
        cwd: ML_DIR,
        env: { ...process.env, MPP_MOCK_MODE: "1", MPP_VOUCHER_VERSION: "2" },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    try {
      await waitForServer(urlV2);
      const sV2 = await MppChannelSession.init({
        providerUrl: urlV2,
        budgetUsdc: 2,
        noOnchain: true,
        strictVouchers: true,
        logger: () => {},
      });
      assert.equal(sV2.voucherVersion, 2, "must negotiate v2 on MPP_VOUCHER_VERSION=2 gateway");
      const t2 = await sV2.runTurn({
        messages: [{ role: "user", content: "Explain Stellar in one line." }],
        maxTokens: 16,
      });
      assert.ok(t2.turn.turnTokens > 0);
      await sV2.close();
    } finally {
      pyV2.kill("SIGTERM");
    }
  }

  // -------------------------------------------------------------------------
  // 21c & 21d. Tier B open_relay_channel, initiate_relay_close -> settle_channel,
  //            per-model price_per_token_stroops, and StreamTurnValidator
  // -------------------------------------------------------------------------
  {
    const bPort = await getFreePort();
    const bUrl = `http://127.0.0.1:${bPort}`;
    const bGw = spawn(
      findPython(),
      [
        "-m",
        "uvicorn",
        "bedrock_relay_server:app",
        "--host",
        "127.0.0.1",
        "--port",
        String(bPort),
      ],
      {
        cwd: ML_DIR,
        env: { ...process.env, MPP_MOCK_MODE: "1" },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    const origOpenChannel = StellarMppClient.prototype.openChannel;
    const origOpenRelayChannel = StellarMppClient.prototype.openRelayChannel;
    const origInitiateRelayClose = StellarMppClient.prototype.initiateRelayClose;
    const origSettleChannel = StellarMppClient.prototype.settleChannel;
    const origGetChannel = StellarMppClient.prototype.getChannel;
    const origFetch = globalThis.fetch;
    const w2Dir = fs.mkdtempSync(path.join(os.tmpdir(), "starcast-t21-relay-"));
    const prevState = process.env.STARCAST_STATE_DIR;
    process.env.STARCAST_STATE_DIR = w2Dir;
    try {
      await waitForServer(bUrl);
      const channels = new Map<bigint, StreamChannelRecord>();
      let nextId = 8000n;
      let openChannelCalls = 0;
      let openRelayChannelCalls = 0;
      let relayCloseCalls = 0;
      let settleCalls = 0;
      let simulateChallengeWindowActive = false;

      StellarMppClient.prototype.openChannel = async function (p) {
        openChannelCalls += 1;
        const id = nextId++;
        const rec: StreamChannelRecord = {
          channelId: id,
          client: p.clientSigner.publicKey(),
          clientEd25519PkHex: bytesToHex(p.clientSigner.rawPublicKey()),
          provider: p.providerAddress,
          token: this.config.tokenContractId,
          modelSlot: p.modelSlot ?? 3,
          deposit: p.depositStroops,
          pricePerToken: p.pricePerTokenStroops,
          challengeWindowLedgers: 60,
          expiryLedger: 1000,
          openedAtMs: BigInt(Date.now()),
          status: "Open",
          tier: "OpmlVerified",
          claimedTokens: 0n,
          claimedAmount: 0n,
          voucherSeq: 0n,
          opmlJobId: 0n,
          closeInitiatedLedger: 0,
          closedAtMs: 0n,
        };
        channels.set(id, rec);
        return { channelId: id, txHash: "11".repeat(32), ledger: 100 };
      };
      StellarMppClient.prototype.openRelayChannel = async function (p) {
        openRelayChannelCalls += 1;
        const id = nextId++;
        const rec: StreamChannelRecord = {
          channelId: id,
          client: p.clientSigner.publicKey(),
          clientEd25519PkHex: bytesToHex(p.clientSigner.rawPublicKey()),
          provider: p.providerAddress,
          token: this.config.tokenContractId,
          modelSlot: p.modelSlot ?? 3,
          deposit: p.depositStroops,
          pricePerToken: p.pricePerTokenStroops,
          challengeWindowLedgers: 0,
          expiryLedger: 1000,
          openedAtMs: BigInt(Date.now()),
          status: "Open",
          tier: "UnverifiedRelay",
          claimedTokens: 0n,
          claimedAmount: 0n,
          voucherSeq: 0n,
          opmlJobId: 0n,
          closeInitiatedLedger: 0,
          closedAtMs: 0n,
        };
        channels.set(id, rec);
        return { channelId: id, txHash: "22".repeat(32), ledger: 100 };
      };
      StellarMppClient.prototype.getChannel = async (id) => {
        const c = channels.get(BigInt(id));
        assert.ok(c, `missing mock channel ${id}`);
        return { ...c };
      };
      StellarMppClient.prototype.initiateRelayClose = async (p) => {
        relayCloseCalls += 1;
        const c = channels.get(BigInt(p.channelId))!;
        assert.equal(c.tier, "UnverifiedRelay", "initiate_relay_close requires UnverifiedRelay tier");
        c.status = "ClosingPending";
        c.claimedTokens = BigInt(p.cumulativeTokens);
        c.claimedAmount = BigInt(p.cumulativeAmountStroops);
        c.voucherSeq = BigInt(p.voucherSeq);
        c.closeInitiatedLedger = 105;
        return { txHash: "33".repeat(32), ledger: 105, value: { ...c } };
      };
      StellarMppClient.prototype.settleChannel = async (id) => {
        settleCalls += 1;
        if (simulateChallengeWindowActive) {
          throw new SorobanCallError({
            message: "mpp-stream-channel reverted with ChallengeWindowActive (Error #20)",
            contractLabel: "mpp-stream-channel",
            code: 20,
            codeName: "ChallengeWindowActive",
          });
        }
        const c = channels.get(BigInt(id))!;
        c.status = "SettledHonest";
        return { txHash: "44".repeat(32), ledger: 110, value: { ...c } };
      };

      // 1) Tier B opens via openRelayChannel and settles unilaterally via initiateRelayClose -> settleChannel
      const buyer = Keypair.random();
      const provider = Keypair.random();
      const sRelay = await MppChannelSession.init({
        providerUrl: bUrl,
        budgetUsdc: 5,
        walletSecret: buyer.secret(),
        providerWalletSecret: provider.secret(),
        noOnchain: false,
        logger: () => {},
      });
      assert.equal(sRelay.voucherVersion, 2);
      assert.equal(sRelay.channelTier, "UnverifiedRelay");
      const turn = await sRelay.runTurn({
        model: "nova-lite",
        messages: [{ role: "user", content: "Hello Bedrock relay" }],
        maxTokens: 16,
      });
      assert.ok(turn.turn.turnTokens > 0);
      assert.equal(openRelayChannelCalls, 1, "Tier B must open via openRelayChannel");
      assert.equal(openChannelCalls, 0, "Tier B must not call openChannel unless legacyV1Contract");

      const closedImmediate = await sRelay.close({ unilateralRelay: true });
      assert.equal(relayCloseCalls, 1);
      assert.equal(settleCalls, 1);
      assert.equal(closedImmediate.settlementState, "settled_honest");
      assert.equal(closedImmediate.settledOnChain, true);

      // 2) ChallengeWindowActive on settleChannel cleanly records closing_pending
      simulateChallengeWindowActive = true;
      const sRelayPending = await MppChannelSession.init({
        providerUrl: bUrl,
        budgetUsdc: 5,
        walletSecret: Keypair.random().secret(),
        providerWalletSecret: provider.secret(),
        noOnchain: false,
        newChannel: true,
        logger: () => {},
      });
      await sRelayPending.runTurn({
        model: "nova-lite",
        messages: [{ role: "user", content: "Second relay turn" }],
        maxTokens: 12,
      });
      const closedPending = await sRelayPending.close({ unilateralRelay: true });
      assert.equal(closedPending.settlementState, "closing_pending");
      assert.equal(closedPending.settledOnChain, false);
      simulateChallengeWindowActive = false;

      // 3) legacyV1Contract falls back to openChannel
      const sLegacy = await MppChannelSession.init({
        providerUrl: bUrl,
        budgetUsdc: 5,
        walletSecret: Keypair.random().secret(),
        noOnchain: false,
        legacyV1Contract: true,
        newChannel: true,
        logger: () => {},
      });
      await sLegacy.ensureOpen();
      assert.equal(openChannelCalls, 1, "legacyV1Contract must use openChannel");
      sLegacy.retire();

      // 4) Per-model pricing: lazy open upgrades price to requested model; open channel rejects pricier model
      globalThis.fetch = (async (url: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        const resp = await origFetch(url, init);
        if (String(url).endsWith("/api/mpp/info")) {
          const info = (await resp.json()) as any;
          info.price_per_token_stroops = 1000;
          info.models = info.models.map((m: any) =>
            m.id === "glm-5"
              ? { ...m, price_per_token_stroops: 5000 }
              : { ...m, price_per_token_stroops: 1000 },
          );
          return Response.json(info);
        }
        return resp;
      }) as typeof fetch;

      // 4a. Lazy-open enforces --max-price on pricier model before opening
      const sCap = await MppChannelSession.init({
        providerUrl: bUrl,
        budgetUsdc: 5,
        maxPricePerTokenStroops: 2000n,
        noOnchain: true,
        logger: () => {},
      });
      await assert.rejects(
        () =>
          sCap.runTurn({
            model: "glm-5",
            messages: [{ role: "user", content: "Hi" }],
            maxTokens: 8,
          }),
        /exceeds configured --max-price limit/,
      );
      await sCap.close();

      // 4b. Already-open lower-priced channel fails fast with model_price_exceeds_channel
      const sOpenLow = await MppChannelSession.init({
        providerUrl: bUrl,
        budgetUsdc: 5,
        noOnchain: true,
        eagerOpen: true,
        logger: () => {},
      });
      await assert.rejects(
        () =>
          sOpenLow.runTurn({
            model: "glm-5",
            messages: [{ role: "user", content: "Hi" }],
            maxTokens: 8,
          }),
        /below model "glm-5" price \(0\.0005 USDC\/token \(\$500 per 1M tokens\)\)/,
      );
      await sOpenLow.close();

      // 4c. StreamTurnValidator unit test: standard strict byte ratio vs Tier B 1-stroop unit-priced metering
      const strictVal = new StreamTurnValidator({
        priorTokens: 0n,
        maxNewTokens: 16,
        pricePerTokenStroops: 1000n,
        depositStroops: 100_000n,
        modelSlot: 3,
        weightsRoot: "aa".repeat(32),
        isUnverifiedRelay: false,
      });
      assert.throws(
        () =>
          strictVal.validateToken({
            stream_id: "s1",
            seq: 1,
            token_text: "",
            turn_tokens: 1,
            cumulative_tokens: 1,
            cumulative_amount_stroops: 1000,
            elapsed_ms: 1,
            in_think: false,
            needs_voucher: false,
          }),
        /empty billed token frame/,
      );
      const unitVal = new StreamTurnValidator({
        priorTokens: 0n,
        maxNewTokens: 16,
        pricePerTokenStroops: 1n,
        depositStroops: 100_000n,
        modelSlot: 3,
        weightsRoot: "aa".repeat(32),
        isUnverifiedRelay: true,
      });
      assert.equal(unitVal.usesUnitPricedMetering, true);
      // Empty frames are STILL rejected even under 1-stroop unit metering
      assert.throws(
        () =>
          unitVal.validateToken({
            stream_id: "s2",
            seq: 1,
            token_text: "",
            turn_tokens: 1,
            cumulative_tokens: 1,
            cumulative_amount_stroops: 1,
            elapsed_ms: 1,
            in_think: true,
            needs_voucher: false,
          }),
        /empty billed token frame/,
      );
    } finally {
      globalThis.fetch = origFetch;
      StellarMppClient.prototype.openChannel = origOpenChannel;
      StellarMppClient.prototype.openRelayChannel = origOpenRelayChannel;
      StellarMppClient.prototype.initiateRelayClose = origInitiateRelayClose;
      StellarMppClient.prototype.settleChannel = origSettleChannel;
      StellarMppClient.prototype.getChannel = origGetChannel;
      if (prevState === undefined) delete process.env.STARCAST_STATE_DIR;
      else process.env.STARCAST_STATE_DIR = prevState;
      fs.rmSync(w2Dir, { recursive: true, force: true });
      bGw.kill("SIGTERM");
    }
  }

  // -------------------------------------------------------------------------
  // 21e. Buyer-only live dispute on provider-initiated ClosingPending channel (NO --provider-wallet!)
  // -------------------------------------------------------------------------
  {
    const tPort = await getFreePort();
    const tUrl = `http://127.0.0.1:${tPort}`;
    const tGw = spawn(
      findPython(),
      [
        "-m",
        "uvicorn",
        "colab_qwen30b_vllm_server:app",
        "--host",
        "127.0.0.1",
        "--port",
        String(tPort),
      ],
      {
        cwd: ML_DIR,
        env: { ...process.env, MPP_MOCK_MODE: "1" },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    const origProto = {
      getOpmlModel: StellarMppClient.prototype.getOpmlModel,
      openChannel: StellarMppClient.prototype.openChannel,
      getChannel: StellarMppClient.prototype.getChannel,
      getOpmlJob: StellarMppClient.prototype.getOpmlJob,
      getOpmlDispute: StellarMppClient.prototype.getOpmlDispute,
      submitInference: StellarMppClient.prototype.submitInference,
      initiateClose: StellarMppClient.prototype.initiateClose,
      openDispute: StellarMppClient.prototype.openDispute,
      workerCommitMid: StellarMppClient.prototype.workerCommitMid,
      challengerSelectHalf: StellarMppClient.prototype.challengerSelectHalf,
      resolveSingleRowFraud: StellarMppClient.prototype.resolveSingleRowFraud,
      claimTimeout: StellarMppClient.prototype.claimTimeout,
      settleChannel: StellarMppClient.prototype.settleChannel,
      getLatestLedgerSequence: StellarMppClient.prototype.getLatestLedgerSequence,
    };
    const dDir = fs.mkdtempSync(path.join(os.tmpdir(), "starcast-t21-dispute-"));
    const prevState = process.env.STARCAST_STATE_DIR;
    process.env.STARCAST_STATE_DIR = dDir;
    try {
      await waitForServer(tUrl);
      const info = await fetchMppInfo(tUrl);
      const buyer = Keypair.random();
      const chMap = new Map<bigint, StreamChannelRecord>();
      let submitCalls = 0;
      let initCloseCalls = 0;
      let workerCommitCalls = 0;
      let openDisputeCalls = 0;
      let selectHalfCalls = 0;
      let resolveCalls = 0;
      let timeoutCalls = 0;
      let currentLedger = 120;

      interface MockDispute {
        jobId: bigint;
        lo: number;
        hi: number;
        round: number;
        awaitingChallenger: boolean;
        resolved: boolean;
        turnDeadlineLedger: number;
      }
      const disputes = new Map<bigint, MockDispute>();
      const jobs = new Map<
        bigint,
        { traceRootHex: string; responseHashHex: string; status: "Pending" | "Disputed" | "Slashed" }
      >();

      StellarMppClient.prototype.getLatestLedgerSequence = async () => currentLedger;
      StellarMppClient.prototype.getOpmlModel = async () => ({
        modelSlot: 3,
        modelId: info.model_id,
        numLayers: 48,
        dModel: 2048,
        quantScheme: 1,
        modelWeightsRootHex: info.weights_root,
        minStake: 100_000_000n,
      });
      StellarMppClient.prototype.openChannel = async function (p) {
        const id = 9100n + BigInt(chMap.size);
        chMap.set(id, {
          channelId: id,
          client: p.clientSigner.publicKey(),
          clientEd25519PkHex: bytesToHex(p.clientSigner.rawPublicKey()),
          provider: p.providerAddress,
          token: this.config.tokenContractId,
          modelSlot: 3,
          deposit: p.depositStroops,
          pricePerToken: p.pricePerTokenStroops,
          challengeWindowLedgers: 60,
          expiryLedger: 1000,
          openedAtMs: BigInt(Date.now()),
          status: "Open",
          tier: "OpmlVerified",
          claimedTokens: 0n,
          claimedAmount: 0n,
          voucherSeq: 0n,
          opmlJobId: 0n,
          closeInitiatedLedger: 0,
          closedAtMs: 0n,
        });
        return { channelId: id, txHash: "55".repeat(32), ledger: 100 };
      };
      StellarMppClient.prototype.getChannel = async (id) => ({ ...chMap.get(BigInt(id))! });
      StellarMppClient.prototype.getOpmlJob = async (jobId) => {
        const j = jobs.get(BigInt(jobId))!;
        return {
          id: BigInt(jobId),
          modelSlot: 3,
          worker: info.provider_address,
          promptHashHex: "00".repeat(32),
          responseHashHex: j.responseHashHex,
          traceRootHex: j.traceRootHex,
          stake: 100_000_000n,
          status: j.status,
          createdLedger: 110,
        };
      };
      StellarMppClient.prototype.getOpmlDispute = async (jobId) => {
        const d = disputes.get(BigInt(jobId))!;
        return {
          jobId: d.jobId,
          challenger: buyer.publicKey(),
          lo: d.lo,
          hi: d.hi,
          round: d.round,
          awaitingChallenger: d.awaitingChallenger,
          pendingMidIdx: Math.floor((d.lo + d.hi) / 2),
          pendingMidHashHex: "00".repeat(32),
          resolved: d.resolved,
          turnDeadlineLedger: d.turnDeadlineLedger,
        };
      };
      StellarMppClient.prototype.submitInference = async () => {
        submitCalls += 1;
        throw new Error("submitInference must not be called in buyer-only ClosingPending dispute");
      };
      StellarMppClient.prototype.initiateClose = async () => {
        initCloseCalls += 1;
        throw new Error("initiateClose must not be called in buyer-only ClosingPending dispute");
      };
      StellarMppClient.prototype.workerCommitMid = async () => {
        workerCommitCalls += 1;
        throw new Error("workerCommitMid must not be called without --provider-wallet");
      };
      StellarMppClient.prototype.openDispute = async (p) => {
        openDisputeCalls += 1;
        assert.equal(p.signer.publicKey(), buyer.publicKey());
        const d: MockDispute = {
          jobId: BigInt(p.jobId),
          lo: 0,
          hi: 47,
          round: 0,
          awaitingChallenger: false,
          resolved: false,
          turnDeadlineLedger: 200,
        };
        disputes.set(d.jobId, d);
        jobs.get(d.jobId)!.status = "Disputed";
        return {
          txHash: "66".repeat(32),
          ledger: currentLedger,
          value: {
            jobId: d.jobId,
            challenger: p.challengerAddress,
            lo: d.lo,
            hi: d.hi,
            round: d.round,
            awaitingChallenger: d.awaitingChallenger,
            pendingMidIdx: 0,
            pendingMidHashHex: "00".repeat(32),
            resolved: false,
            turnDeadlineLedger: d.turnDeadlineLedger,
          },
        };
      };
      StellarMppClient.prototype.challengerSelectHalf = async (p) => {
        selectHalfCalls += 1;
        assert.equal(p.signer.publicKey(), buyer.publicKey());
        const d = disputes.get(BigInt(p.jobId))!;
        const mid = Math.floor((d.lo + d.hi) / 2);
        if (p.agreesWithMid) d.lo = mid + 1;
        else d.hi = mid;
        d.round += 1;
        d.awaitingChallenger = false;
        return {
          txHash: "77".repeat(32),
          ledger: currentLedger,
          value: {
            jobId: d.jobId,
            challenger: buyer.publicKey(),
            lo: d.lo,
            hi: d.hi,
            round: d.round,
            awaitingChallenger: d.awaitingChallenger,
            pendingMidIdx: mid,
            pendingMidHashHex: "00".repeat(32),
            resolved: false,
            turnDeadlineLedger: d.turnDeadlineLedger,
          },
        };
      };
      StellarMppClient.prototype.resolveSingleRowFraud = async (p) => {
        resolveCalls += 1;
        assert.equal(p.signer.publicKey(), buyer.publicKey());
        const d = disputes.get(BigInt(p.jobId))!;
        d.resolved = true;
        jobs.get(d.jobId)!.status = "Slashed";
        return {
          txHash: "88".repeat(32),
          ledger: currentLedger,
          value: {
            jobId: d.jobId,
            layerIdx: p.proof.layer_idx,
            rowIdx: p.proof.row_idx,
            claimedYQ10: p.proof.claimed_y_q10,
            computedYQ10: p.proof.computed_y_q10 ?? 0,
            fraudProven: true,
            slashedStake: 100_000_000n,
          },
        };
      };
      StellarMppClient.prototype.claimTimeout = async (p) => {
        timeoutCalls += 1;
        assert.equal(p.signer.publicKey(), buyer.publicKey());
        const d = disputes.get(BigInt(p.jobId))!;
        d.resolved = true;
        jobs.get(d.jobId)!.status = "Slashed";
        return {
          txHash: "99".repeat(32),
          ledger: currentLedger,
          value: await StellarMppClient.prototype.getOpmlJob.call(
            {} as StellarMppClient,
            p.jobId,
          ),
        };
      };
      StellarMppClient.prototype.settleChannel = async (id, signer) => {
        assert.equal(signer.publicKey(), buyer.publicKey());
        const c = chMap.get(BigInt(id))!;
        c.status = "VoidedFraudRefund";
        return { txHash: "aa".repeat(32), ledger: currentLedger, value: { ...c } };
      };

      // Case 1: Full buyer-only interactive dispute (NO providerWalletSecret!)
      const sBuyer = await MppChannelSession.init({
        providerUrl: tUrl,
        budgetUsdc: 2,
        walletSecret: buyer.secret(),
        noOnchain: false,
        logger: () => {},
      });
      const turnRes = await sBuyer.runTurn({
        messages: [{ role: "user", content: "Audit contract" }],
        maxTokens: 16,
        simulateFraud: true,
      });
      const chId1 = sBuyer.channelId!;
      const jobId1 = 777n;
      jobs.set(jobId1, {
        traceRootHex: turnRes.turn.traceRoot,
        responseHashHex: turnRes.turn.responseHash,
        status: "Pending",
      });
      Object.assign(chMap.get(chId1)!, {
        status: "ClosingPending",
        opmlJobId: jobId1,
        claimedTokens: BigInt(turnRes.turn.cumulativeTokens),
        claimedAmount: turnRes.turn.cumulativeAmountStroops,
        voucherSeq: turnRes.turn.finalVoucher.voucherSeq,
      });

      // Step A: Buyer opens dispute without provider wallet -> pauses waiting for worker_commit_mid
      const step1 = await sBuyer.disputeTurn();
      assert.equal(step1.disputed, true);
      assert.equal(step1.dryRun, false);
      assert.equal(step1.awaitingProviderCommit, true);
      assert.equal(step1.jobId, jobId1);
      assert.equal(openDisputeCalls, 1);

      // Step B: Simulate provider committing mid each round; buyer drives bisection + resolve + VoidedFraudRefund
      let finalDisputeRes = step1;
      for (let guard = 0; guard < 10 && finalDisputeRes.awaitingProviderCommit; guard++) {
        disputes.get(jobId1)!.awaitingChallenger = true;
        finalDisputeRes = await sBuyer.disputeTurn();
      }
      assert.equal(finalDisputeRes.awaitingProviderCommit, undefined);
      assert.equal(finalDisputeRes.convergedLayer, 29);
      assert.equal(finalDisputeRes.settledChannel?.status, "VoidedFraudRefund");
      assert.equal(submitCalls, 0);
      assert.equal(initCloseCalls, 0);
      assert.equal(workerCommitCalls, 0);
      assert.equal(selectHalfCalls > 0, true);
      assert.equal(resolveCalls, 1);

      // Case 2: Provider stalls past turnDeadlineLedger -> buyer calls claim_timeout + settle_channel!
      const sTimeout = await MppChannelSession.init({
        providerUrl: tUrl,
        budgetUsdc: 2,
        walletSecret: buyer.secret(),
        noOnchain: false,
        newChannel: true,
        logger: () => {},
      });
      const turn2 = await sTimeout.runTurn({
        messages: [{ role: "user", content: "Audit timeout path" }],
        maxTokens: 16,
        simulateFraud: true,
      });
      const chId2 = sTimeout.channelId!;
      const jobId2 = 778n;
      jobs.set(jobId2, {
        traceRootHex: turn2.turn.traceRoot,
        responseHashHex: turn2.turn.responseHash,
        status: "Pending",
      });
      Object.assign(chMap.get(chId2)!, {
        status: "ClosingPending",
        opmlJobId: jobId2,
        claimedTokens: BigInt(turn2.turn.cumulativeTokens),
        claimedAmount: turn2.turn.cumulativeAmountStroops,
        voucherSeq: turn2.turn.finalVoucher.voucherSeq,
      });
      const waitRes = await sTimeout.disputeTurn();
      assert.equal(waitRes.awaitingProviderCommit, true);
      // Advance ledger past turnDeadlineLedger (200)
      currentLedger = 205;
      const timeoutRes = await sTimeout.disputeTurn();
      assert.equal(timeoutCalls, 1, "buyer must call claimTimeout after turnDeadlineLedger");
      assert.equal(timeoutRes.settledChannel?.status, "VoidedFraudRefund");
    } finally {
      Object.assign(StellarMppClient.prototype, origProto);
      if (prevState === undefined) delete process.env.STARCAST_STATE_DIR;
      else process.env.STARCAST_STATE_DIR = prevState;
      fs.rmSync(dDir, { recursive: true, force: true });
      tGw.kill("SIGTERM");
    }
  }

  console.log(
    "  PASS: Wave 2 v2 184B parity (#67), v1/v2 negotiation, Tier B relay settlement, per-model pricing, StreamTurnValidator & buyer-only disputes verified!",
  );
}

// ---------------------------------------------------------------------------
// Test 22: Unified vault, against an in-process contract, Coordinator and gateways
// ---------------------------------------------------------------------------

interface VaultSpecField {
  name: string;
  type: string;
}
interface VaultSpec {
  entrypoints: { name: string; params: VaultSpecField[] }[];
  types: Record<string, VaultSpecField[]>;
  errors: { VaultError: Record<string, number> };
  preimages: Record<string, { preimage_hex: string; signature_hex: string }>;
  preimages_contract_provider_tier_b: Record<string, { preimage_hex: string; signature_hex: string }>;
  sample_provider_account: string;
  sample_provider_account_xdr_hash_hex: string;
  sample_provider_contract: string;
  sample_provider_contract_xdr_hash_hex: string;
  sample_vault_contract_id: string;
}
type NativeRecord = Record<string, any>;

const VAULT_SPEC = JSON.parse(
  fs.readFileSync(path.join(REPO_ROOT, "contracts/mpp-vault/testdata/vault-vectors.json"), "utf8"),
) as VaultSpec;
const VAULT_CONTRACT = VAULT_SPEC.sample_vault_contract_id;
const VAULT_RPC_URL = "https://rpc.vault.test";
const VAULT_SCV_TYPES: Record<string, string> = {
  Address: "scvAddress",
  "BytesN<32>": "scvBytes",
  "BytesN<64>": "scvBytes",
  u64: "scvU64",
  i128: "scvI128",
};

/** Read contract arguments by the names in the committed contract spec, checking every type. */
function readVaultArgs(method: string, args: xdr.ScVal[]): NativeRecord {
  const entrypoint = VAULT_SPEC.entrypoints.find((e) => e.name === method);
  assert.ok(entrypoint, `mpp-vault has no entrypoint ${method}`);
  assert.equal(args.length, entrypoint.params.length, `${method} argument count`);
  return Object.fromEntries(
    entrypoint.params.map(({ name, type }, i) => {
      assert.equal(args[i].type, VAULT_SCV_TYPES[type] ?? "scvU32", `${method}(${name}: ${type})`);
      const value = scValToNative(args[i]) as unknown;
      if (!type.startsWith("BytesN")) return [name, value];
      const hex = bytesToHex(value as Uint8Array);
      assert.equal(hex.length, type === "BytesN<64>" ? 128 : 64, `${method}(${name}: ${type})`);
      return [name, hex];
    }),
  );
}

function encodeVaultStruct(typeName: string, record: NativeRecord): xdr.ScVal {
  const value: NativeRecord = {};
  const type: NativeRecord = {};
  for (const field of VAULT_SPEC.types[typeName]) {
    assert.notEqual(record[field.name], undefined, `${typeName}.${field.name}`);
    const isBytes = field.type.startsWith("BytesN");
    value[field.name] = isBytes ? Buffer.from(record[field.name], "hex") : record[field.name];
    type[field.name] = [
      "symbol",
      isBytes ? "bytes" : field.type === "Address" ? "address" : VAULT_SCV_TYPES[field.type] ? field.type : "u32",
    ];
  }
  return nativeToScVal(value, { type });
}

type FailReason = "footprint" | "footprint-in-meta" | "other-limit" | "contract-error" | "no-events";

/** A `getTransaction` answer for a contract call that failed on the ledger. */
function failedTransaction(ledger: number, envelopeXdr: string, reason: FailReason): NativeRecord {
  const storageLimit = xdr.ScError.sceStorage(xdr.ScErrorCode.scecExceededLimit);
  const [error, message] =
    reason === "contract-error"
      ? [xdr.ScError.sceContract(12), "escalating Ok(ScErrorType::Contract) frame-exit to Err"]
      : reason === "other-limit"
        ? [storageLimit, "contract data key size exceeds the network limit"]
        : [storageLimit, "trying to access contract data key outside of the footprint"];
  const event = new xdr.DiagnosticEvent({
    inSuccessfulContractCall: false,
    event: new xdr.ContractEvent({
      ext: xdr.ExtensionPoint.v0(),
      contractId: null,
      type: xdr.ContractEventType.diagnostic,
      body: xdr.ContractEventBody.v0(
        new xdr.ContractEventV0({
          topics: [xdr.ScVal.scvSymbol("error"), xdr.ScVal.scvError(error)],
          data: xdr.ScVal.scvVec([
            xdr.ScVal.scvString(message),
            xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Channel"), nativeToScVal(11n, { type: "u64" })]),
          ]),
        }),
      ),
    }),
  });
  const inMeta = reason === "footprint-in-meta";
  return {
    status: "FAILED",
    ledger,
    createdAt: "0",
    applicationOrder: 1,
    feeBump: false,
    envelopeXdr,
    ...(inMeta || reason === "no-events" ? {} : { diagnosticEventsXdr: [event.toXdr("base64")] }),
    resultXdr: new xdr.TransactionResult({
      feeCharged: 100n,
      result: xdr.TransactionResultResult.txFailed([
        xdr.OperationResult.opInner(
          xdr.OperationResultTr.invokeHostFunction(xdr.InvokeHostFunctionResult.invokeHostFunctionTrapped()),
        ),
      ]),
      ext: xdr.TransactionResultExt.v0(),
    }).toXdr("base64"),
    resultMetaXdr: xdr.TransactionMeta.v4(
      new xdr.TransactionMetaV4({
        ext: xdr.ExtensionPoint.v0(),
        txChangesBefore: [],
        operations: [],
        txChangesAfter: [],
        sorobanMeta: null,
        events: [],
        diagnosticEvents: inMeta ? [event] : [],
      }),
    ).toXdr("base64"),
  };
}

/** The `mpp-vault` contract behind a Soroban RPC endpoint. */
class FakeVaultChain {
  ledger = 1_000;
  /** Contract functions that landed in a transaction, in order. */
  readonly txs: string[] = [];
  vaults = new Map<bigint, NativeRecord>();
  claims = new Map<string, NativeRecord>();
  readonly weightsRoot = "ab".repeat(32);
  readonly config: NativeRecord;
  /** Apply the next transaction, but lose the answer. */
  loseNextReply = false;
  /** Confirm the next transactions as failed for these reasons, one each, instead of applying them. */
  readonly failNext: FailReason[] = [];
  /** Called with the hash and sequence of every transaction sent, before anything else happens to it. */
  onSend?: (hash: string, sequence: bigint) => void;
  /** Runs before a request is answered; throw to fail it. */
  onRequest?: (method: string) => void;
  /** USDC held per account; an account missing here has no trustline. */
  readonly usdc = new Map<string, bigint>();
  private readonly results = new Map<string, NativeRecord>();

  constructor(router: Keypair) {
    const admin = Keypair.random().publicKey();
    this.config = {
      admin,
      claim_grace_ledgers: 60,
      lease_signer_pk: bytesToHex(router.rawPublicKey()),
      max_lease_ttl_ledgers: 360,
      opml_judge: TESTNET_DEFAULTS.opmlJudgeV2Id,
      prev_lease_signer_pk: ZERO_HASH_32_HEX,
      prev_signer_valid_until: 0,
      protocol_fee_bps: 0,
      treasury: admin,
    };
  }

  isRouterKey(pkHex: string): boolean {
    const c = this.config;
    return (
      pkHex === c.lease_signer_pk ||
      (pkHex === c.prev_lease_signer_pk && this.ledger <= c.prev_signer_valid_until)
    );
  }

  private fail(name: string): never {
    throw new Error(`HostError: Error(Contract, #${VAULT_SPEC.errors.VaultError[name]})`);
  }

  private call(contract: string, method: string, args: xdr.ScVal[], source: string): xdr.ScVal {
    if (method === "open_channel" || method === "open_relay_channel" || method === "submit_inference") {
      return nativeToScVal(7n, { type: "u64" });
    }
    if (contract === TESTNET_DEFAULTS.opmlJudgeV2Id && method === "get_model") {
      return nativeToScVal(
        {
          d_model: 2048,
          model_id: Buffer.from("qwen-verified"),
          model_slot: scValToNative(args[0]),
          model_weights_root: Buffer.from(this.weightsRoot, "hex"),
          num_layers: 48,
          quant_scheme: 1,
        },
        {
          type: {
            d_model: ["symbol", "u32"],
            model_id: ["symbol", "bytes"],
            model_slot: ["symbol", "u32"],
            model_weights_root: ["symbol", "bytes"],
            num_layers: ["symbol", "u32"],
            quant_scheme: ["symbol", "u32"],
          },
        },
      );
    }
    if (contract === TESTNET_DEFAULTS.tokenContractId && method === "balance") {
      const owner = Address.fromScVal(args[0]).toString();
      const balance = this.usdc.get(owner);
      if (balance === undefined) throw new Error("HostError: Error(Contract, #13)");
      return nativeToScVal(balance, { type: "i128" });
    }
    assert.equal(contract, VAULT_CONTRACT);
    const a = readVaultArgs(method, args);
    if (method === "get_config") return encodeVaultStruct("VaultConfig", this.config);
    if (method === "open_vault") {
      assert.equal(a.client, source);
      const vaultId = BigInt(this.vaults.size + 1);
      this.vaults.set(vaultId, {
        available_balance: a.deposit,
        challenge_window_ledgers: a.challenge_window_ledgers,
        client: a.client,
        client_ed25519_pk: a.client_ed25519_pk,
        exit_unlock_ledger: 0,
        opened_at_ms: 1n,
        pending_claim_count: 0,
        status: 0,
        token: a.token,
        total_deposited: a.deposit,
        total_pending: 0n,
        total_settled: 0n,
        total_withdrawn: 0n,
        vault_id: vaultId,
        withdraw_nonce: 0n,
      });
      return nativeToScVal(vaultId, { type: "u64" });
    }

    const vault = this.vaults.get(a.vault_id) ?? this.fail("VaultNotFound");
    const claimKey = `${a.vault_id}|${a.provider}|${a.lease_id}`;
    switch (method) {
      case "get_vault":
        break;
      case "top_up_vault":
        assert.equal(source, vault.client);
        if (vault.status !== 0) this.fail("InvalidVaultStatus");
        vault.available_balance += a.extra_deposit;
        vault.total_deposited += a.extra_deposit;
        break;
      case "withdraw_instant": {
        assert.equal(source, vault.client);
        if (vault.status !== 0) this.fail("InvalidVaultStatus");
        if (a.withdraw_nonce !== vault.withdraw_nonce) this.fail("InvalidWithdrawNonce");
        if (this.ledger > a.expiry_ledger) this.fail("WithdrawTicketExpired");
        if (!this.isRouterKey(a.router_signer_pk)) this.fail("InvalidRouterSigner");
        const preimage = buildVaultWithdrawPreimage({
          ...vaultDomain(a.vault_id),
          withdrawNonce: a.withdraw_nonce,
          maxWithdrawAmount: a.max_withdraw_amount,
          expiryLedger: a.expiry_ledger,
        });
        assert.ok(verifyVaultPreimage(a.router_signer_pk, preimage, a.router_sig), "WD1 signature");
        if (a.amount <= 0n || a.amount > a.max_withdraw_amount) this.fail("InvalidWithdrawAmount");
        if (a.amount > vault.available_balance) this.fail("AmountExceedsAvailable");
        vault.withdraw_nonce += 1n;
        vault.available_balance -= a.amount;
        vault.total_withdrawn += a.amount;
        break;
      }
      case "request_exit":
        assert.equal(source, vault.client);
        if (vault.status !== 0) this.fail("InvalidVaultStatus");
        vault.status = 1;
        vault.exit_unlock_ledger =
          this.ledger + this.config.max_lease_ttl_ledgers + this.config.claim_grace_ledgers;
        break;
      case "finalize_exit":
        if (vault.status !== 1) this.fail("InvalidVaultStatus");
        if (this.ledger < vault.exit_unlock_ledger) this.fail("ExitNotUnlocked");
        if (vault.pending_claim_count > 0) this.fail("PendingClaimsExist");
        vault.status = 2;
        vault.total_withdrawn += vault.available_balance;
        vault.available_balance = 0n;
        break;
      case "get_lease_claim":
        return encodeVaultStruct("LeaseClaim", this.claims.get(claimKey) ?? this.fail("ClaimNotFound"));
      case "settle_lease_claim": {
        const claim = this.claims.get(claimKey) ?? this.fail("ClaimNotFound");
        claim.status = 1;
        vault.pending_claim_count -= 1;
        vault.total_pending -= claim.claimed_amount;
        vault.total_settled += claim.claimed_amount;
        return encodeVaultStruct("LeaseClaim", claim);
      }
      default:
        assert.fail(`the fake contract does not implement ${method}`);
    }
    return encodeVaultStruct("VaultAccount", vault);
  }

  private invoke(tx: Transaction): { method: string; returned: xdr.ScVal } {
    const op = tx.operations[0];
    assert.ok(op.type === "invokeHostFunction" && op.func.type === "hostFunctionTypeInvokeContract");
    const { contractAddress, functionName, args } = op.func.invokeContract;
    const method = String(functionName);
    const contract = Address.fromScAddress(contractAddress).toString();
    return { method, returned: this.call(contract, method, args, tx.source) };
  }

  /** Answer one JSON-RPC request. */
  rpc(request: { id: unknown; method: string; params: any }): unknown {
    const reply = (result: NativeRecord) => ({
      jsonrpc: "2.0",
      id: request.id,
      result: { latestLedger: this.ledger, ...result },
    });
    const parseTx = (envelope: string) =>
      TransactionBuilder.fromXDR(envelope, TESTNET_DEFAULTS.networkPassphrase) as Transaction;
    this.onRequest?.(request.method);
    switch (request.method) {
      case "getLatestLedger":
        return reply({
          id: "0".repeat(64),
          protocolVersion: 26,
          sequence: this.ledger,
          // All-zero XDR is a valid, empty LedgerHeader and LedgerCloseMeta.
          headerXdr: Buffer.alloc(324).toString("base64"),
          metadataXdr: Buffer.alloc(412).toString("base64"),
        });
      case "getLedgerEntries": {
        const key = xdr.LedgerKey.fromXdr(request.params.keys[0], "base64");
        assert.ok(key.type === "account");
        const account = xdr.LedgerEntryData.account(
          new xdr.AccountEntry({
            accountId: key.account.accountId,
            balance: 1_000_000_000n,
            seqNum: BigInt(this.txs.length),
            numSubEntries: 0,
            inflationDest: null,
            flags: 0,
            homeDomain: "",
            thresholds: Buffer.from([1, 0, 0, 0]),
            signers: [],
            ext: xdr.AccountEntryExt.v0(),
          }),
        );
        return reply({
          entries: [{ key: request.params.keys[0], xdr: account.toXdr("base64"), lastModifiedLedgerSeq: 1 }],
        });
      }
      case "simulateTransaction": {
        const before = structuredClone({ vaults: this.vaults, claims: this.claims });
        try {
          const { returned } = this.invoke(parseTx(request.params.transaction));
          return reply({
            id: "1",
            events: [],
            minResourceFee: "100",
            transactionData: new SorobanDataBuilder().build().toXdr("base64"),
            results: [{ auth: [], xdr: returned.toXdr("base64") }],
          });
        } catch (err) {
          if (!(err as Error).message.startsWith("HostError")) throw err;
          return reply({ id: "1", events: [], error: (err as Error).message });
        } finally {
          Object.assign(this, before);
        }
      }
      case "sendTransaction": {
        const tx = parseTx(request.params.transaction);
        const hash = Buffer.from(tx.hash()).toString("hex");
        assert.ok(
          Keypair.fromPublicKey(tx.source).verify(tx.hash(), tx.signatures[0].signature),
          "transaction signature",
        );
        this.onSend?.(hash, BigInt(tx.sequence));
        const reason = this.failNext.shift();
        if (reason) {
          this.ledger += 1;
          this.results.set(hash, failedTransaction(this.ledger, request.params.transaction, reason));
          return reply({ status: "PENDING", hash, latestLedgerCloseTime: "0" });
        }
        const { method, returned } = this.invoke(tx);
        this.txs.push(method);
        this.ledger += 1;
        const ext = xdr.ExtensionPoint.v0();
        this.results.set(hash, {
          status: "SUCCESS",
          ledger: this.ledger,
          createdAt: "0",
          applicationOrder: 1,
          feeBump: false,
          envelopeXdr: request.params.transaction,
          resultXdr: new xdr.TransactionResult({
            feeCharged: 100n,
            result: xdr.TransactionResultResult.txSuccess([]),
            ext: xdr.TransactionResultExt.v0(),
          }).toXdr("base64"),
          resultMetaXdr: xdr.TransactionMeta.v4(
            new xdr.TransactionMetaV4({
              ext,
              txChangesBefore: [],
              operations: [],
              txChangesAfter: [],
              sorobanMeta: new xdr.SorobanTransactionMetaV2({
                ext: xdr.SorobanTransactionMetaExt.v0(),
                returnValue: returned,
              }),
              events: [],
              diagnosticEvents: [],
            }),
          ).toXdr("base64"),
        });
        if (this.loseNextReply) {
          this.loseNextReply = false;
          throw new Error("connection reset");
        }
        return reply({ status: "PENDING", hash, latestLedgerCloseTime: "0" });
      }
      case "getTransaction":
        return reply(this.results.get(request.params.hash) ?? { status: "NOT_FOUND" });
      default:
        return assert.fail(`unexpected RPC method ${request.method}`);
    }
  }
}

function vaultDomain(vaultId: bigint | number) {
  return {
    networkId: networkIdHexFromPassphrase(TESTNET_DEFAULTS.networkPassphrase),
    vaultContractId: VAULT_CONTRACT,
    vaultId: BigInt(vaultId),
  };
}

interface MockRequest {
  method: string;
  path: string;
  raw: string;
  body: any;
  headers: http.IncomingHttpHeaders;
}
/** `null` drops the connection without an answer. */
type MockReply = { status?: number; json: unknown } | { sse: string; cut?: boolean } | null;

async function startMockServer(
  handle: (req: MockRequest) => MockReply,
): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      let reply: MockReply;
      try {
        reply = handle({
          method: req.method ?? "",
          path: req.url ?? "",
          raw,
          body: raw ? JSON.parse(raw) : undefined,
          headers: req.headers,
        });
      } catch (err) {
        reply = { status: 500, json: { error_code: "mock_assertion", detail: String(err) } };
      }
      if (reply === null) return void req.socket.destroy();
      if ("sse" in reply) {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        const { cut } = reply;
        res.write(reply.sse, () => (cut ? setTimeout(() => req.socket.destroy(), 30) : res.end()));
        return;
      }
      res.writeHead(reply.status ?? 200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(reply.json));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`,
    close: async () => {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

const refuse = (status: number, code: string, extra: NativeRecord = {}): MockReply => ({
  status,
  json: { error: code, error_code: code, detail: `mock says ${code}`, ...extra },
});

/** Check a `STARCAST_VLT_AUTH1` signature without the client's own code. Returns the signer's key. */
function vaultAuthKey(req: MockRequest): string {
  const pk = String(req.headers["x-vault-client-pk"]);
  const timestamp = String(req.headers["x-vault-timestamp"]);
  assert.ok(Math.abs(Date.now() / 1000 - Number(timestamp)) < 60, "request timestamp");
  const message = ["STARCAST_VLT_AUTH1", req.method, req.path, timestamp, sha256Hex(req.raw)].join("\n");
  const key = Keypair.fromPublicKey(StrKey.encodeEd25519PublicKey(Buffer.from(pk, "hex")));
  assert.ok(
    key.verify(Buffer.from(message), Buffer.from(String(req.headers["x-vault-signature"]), "hex")),
    "request signature",
  );
  return pk;
}

/** A Lease Coordinator. `state` holds the switches that tests flip. */
async function startMockCoordinator(chain: FakeVaultChain, router: Keypair) {
  const leases: NativeRecord[] = [];
  const state = {
    router,
    down: false,
    contractId: VAULT_CONTRACT,
    /** What `/api/vault/info` advertises as `token_contract_id`; null leaves the field out. */
    token: TESTNET_DEFAULTS.tokenContractId as string | null,
    defaultLease: 5_000_000,
    maxLease: 50_000_000,
    refuseWith: null as { status: number; code: string } | null,
    /** Drop the next request to this path, then answer again. */
    dropOnce: null as string | null,
    /** Change a signed reply before it is sent. */
    tamper: null as ((reply: NativeRecord) => void) | null,
    /** Change what gets signed. */
    forge: null as ((terms: NativeRecord) => void) | null,
  };
  const locked = (vaultId: bigint) =>
    leases
      .filter((l) => l.vault_id === vaultId && chain.ledger < l.unlock_ledger)
      .map((l) => ({
        provider: l.provider,
        provider_url: l.provider_url,
        lease_id: l.lease_id,
        tier: l.tier,
        cap_stroops: l.cap_stroops,
        locked_stroops: l.final ?? l.cap_stroops,
        expiry_ledger: l.expiry_ledger,
        unlock_ledger: l.unlock_ledger,
        released: l.final !== null,
        final_amount_stroops: l.final,
      }));
  const headroom = (vaultId: bigint) =>
    Number(chain.vaults.get(vaultId)!.available_balance) -
    locked(vaultId).reduce((sum, l) => sum + l.locked_stroops, 0);

  const server = await startMockServer((req) => {
    if (state.down) return null;
    if (state.dropOnce === req.path) {
      state.dropOnce = null;
      return null;
    }
    if (req.path === "/api/vault/info") {
      return {
        json: {
          protocol: "starcast-mpp-vault",
          vault_contract_id: state.contractId,
          network_id_hex: vaultDomain(0).networkId,
          lease_signer_pk_hex: bytesToHex(state.router.rawPublicKey()),
          default_lease_stroops: state.defaultLease,
          max_lease_stroops: state.maxLease,
          ...(state.token === null ? {} : { token_contract_id: state.token, asset_code: "USDC" }),
        },
      };
    }
    const pk = vaultAuthKey(req);
    const stateId = /^\/api\/vault\/(\d+)\/state$/.exec(req.path)?.[1];
    const vaultId = BigInt(stateId ?? req.body.vault_id);
    const vault = chain.vaults.get(vaultId);
    if (!vault) return refuse(404, "vault_not_found");
    if (vault.client_ed25519_pk !== pk) return refuse(403, "client_key_mismatch");
    if (state.refuseWith) return refuse(state.refuseWith.status, state.refuseWith.code);
    if (stateId) {
      return {
        json: {
          vault_id: Number(vaultId),
          status: ["Active", "Exiting", "Closed"][vault.status],
          available_balance: String(vault.available_balance),
          active_leases_total: locked(vaultId).reduce((sum, l) => sum + l.locked_stroops, 0),
          withdrawable_now: Math.max(0, headroom(vaultId)),
          active_leases: locked(vaultId),
        },
      };
    }
    if (vault.status !== 0) return refuse(409, "vault_not_active");
    const routerFields = () => ({ router_signer_pk_hex: bytesToHex(state.router.rawPublicKey()) });

    if (req.path === "/api/vault/lease") {
      const free = headroom(vaultId);
      if (req.body.requested_cap_stroops > free) {
        return refuse(409, "insufficient_vault_balance", { available_headroom_stroops: Math.max(0, free) });
      }
      const terms: NativeRecord = {
        provider: req.body.provider,
        leaseId: 100 + leases.length * 3,
        tier: req.body.tier === "opml_verified" ? 0 : 1,
        capStroops: req.body.requested_cap_stroops,
        expiryLedger: chain.ledger + 360,
      };
      state.forge?.(terms);
      leases.push({
        vault_id: vaultId,
        provider: terms.provider,
        provider_url: req.body.provider_url,
        lease_id: terms.leaseId,
        tier: req.body.tier,
        cap_stroops: terms.capStroops,
        expiry_ledger: terms.expiryLedger,
        unlock_ledger: terms.expiryLedger + 61,
        final: null,
      });
      const json: NativeRecord = {
        vault_id: Number(vaultId),
        vault_contract_id: VAULT_CONTRACT,
        provider: terms.provider,
        provider_xdr_hash_hex: bytesToHex(providerXdrHash(terms.provider)),
        lease_id: terms.leaseId,
        tier: req.body.tier,
        tier_u32: terms.tier,
        cap_stroops: terms.capStroops,
        expiry_ledger: terms.expiryLedger,
        claim_grace_ledgers: 60,
        ...routerFields(),
        router_sig_hex: signVaultPreimage(
          state.router,
          buildVaultLeasePreimage({ ...vaultDomain(vaultId), ...terms } as VaultLeaseFields),
        ),
      };
      state.tamper?.(json);
      return { json };
    }
    if (req.path === "/api/vault/lease/release") {
      const b = req.body;
      const lease = leases.find((l) => l.provider === b.provider && l.lease_id === b.lease_id);
      if (!lease) return refuse(404, "lease_not_found");
      const preimage = buildVaultReleasePreimage({
        ...vaultDomain(vaultId),
        provider: b.provider,
        leaseId: b.lease_id,
        finalAmountStroops: b.final_amount_stroops,
      });
      const providerKey = bytesToHex(StrKey.decodeEd25519PublicKey(b.provider));
      if (!verifyVaultPreimage(providerKey, preimage, b.release_sig_hex)) {
        return refuse(401, "invalid_release_signature");
      }
      lease.final = b.final_amount_stroops;
      return { json: { released: true, trusted_early_free: true } };
    }
    if (req.path === "/api/vault/prepare-withdraw") {
      const free = headroom(vaultId);
      if (free <= 0) return refuse(409, "nothing_withdrawable", { locked_leases: locked(vaultId) });
      const terms: NativeRecord = {
        withdrawNonce: vault.withdraw_nonce,
        maxWithdrawAmount: Math.min(req.body.requested_amount_stroops ?? free, free),
        expiryLedger: chain.ledger + 24,
      };
      state.forge?.(terms);
      const json: NativeRecord = {
        vault_id: Number(vaultId),
        withdraw_nonce: Number(terms.withdrawNonce),
        max_withdraw_amount: terms.maxWithdrawAmount,
        expiry_ledger: terms.expiryLedger,
        ...routerFields(),
        router_sig_hex: signVaultPreimage(
          state.router,
          buildVaultWithdrawPreimage({ ...vaultDomain(vaultId), ...terms } as VaultWithdrawFields),
        ),
        locked_leases: locked(vaultId),
      };
      state.tamper?.(json);
      return { json };
    }
    return refuse(404, "not_found");
  });
  return { ...server, state, leases };
}

/** A gateway that takes vault leases and checks every ticket, voucher, and running total. */
async function startMockVaultGateway(
  chain: FakeVaultChain,
  opts: { tier: 0 | 1; price: number; models?: NativeRecord[]; info?: NativeRecord },
) {
  const provider = Keypair.random();
  const tierName = opts.tier === 0 ? "opml_verified" : "unverified_relay";
  const weightsRoot = opts.tier === 0 ? chain.weightsRoot : ZERO_HASH_32_HEX.replace(/^00/, "0b");
  const slot = opts.tier === 0 ? 3 : 17;
  const leases = new Map<number, NativeRecord>();
  const streams: NativeRecord[] = [];
  const vouchers: NativeRecord[] = [];
  const state = {
    offline: false,
    releaseFails: false,
    replyTokens: 10,
    suggestRenewal: true,
    /** Refuse every stream with this 409 code. */
    refuseWith: null as string | null,
    /** Add this many stroops to the last token's total. */
    overcharge: 0,
    /** Drop the connection after this many tokens. */
    cutAfter: null as number | null,
    /** Tokens that were counted but lost on the way. */
    lostTokens: 0,
    /** Replaces fields of `/api/mpp/info`. */
    info: {} as NativeRecord,
    /** On a turn that agrees to it, charge this many tokens of thinking at the end. */
    hiddenThinking: null as number | null,
  };
  let streamCount = 0;

  const checkTicket = (t: NativeRecord) => {
    assert.equal(t.vault_contract_id, VAULT_CONTRACT);
    assert.equal(t.provider, provider.publicKey());
    assert.equal(t.tier, tierName);
    assert.ok(chain.isRouterKey(t.router_signer_pk_hex), "ticket signer");
    const preimage = buildVaultLeasePreimage({
      ...vaultDomain(t.vault_id),
      provider: t.provider,
      leaseId: t.lease_id,
      tier: opts.tier,
      capStroops: t.cap_stroops,
      expiryLedger: t.expiry_ledger,
    });
    assert.ok(verifyVaultPreimage(t.router_signer_pk_hex, preimage, t.router_sig_hex), "LS1 signature");
  };
  const checkVoucher = (v: NativeRecord, vaultId: number, leaseId: number) => {
    const preimage = buildVaultVoucherPreimage({
      ...vaultDomain(vaultId),
      provider: provider.publicKey(),
      leaseId,
      tier: opts.tier,
      modelSlot: slot,
      voucherSeq: v.voucher_seq,
      cumulativeAmount: v.cumulative_amount_stroops,
      traceRootHex: v.trace_root_hex,
      responseHashHex: v.response_hash_hex,
    });
    const { client_ed25519_pk: clientPk } = chain.vaults.get(BigInt(vaultId))!;
    assert.ok(verifyVaultPreimage(clientPk, preimage, v.client_sig_hex), "VC1 signature");
  };
  const headroomFields = (lease: NativeRecord) => ({
    lease_remaining_stroops: lease.cap - lease.amount,
    lease_renew_suggested: state.suggestRenewal && lease.amount * 5 >= lease.cap * 4,
  });

  const server = await startMockServer((req) => {
    if (state.offline) return null;
    if (req.path === "/api/mpp/info") {
      return {
        json: {
          ready: true,
          protocol: "mpp",
          protocol_version: 30,
          supports_vault: true,
          vault_contract_id: VAULT_CONTRACT,
          channel_contract_id: TESTNET_DEFAULTS.mppChannelId,
          opml_judge_id: TESTNET_DEFAULTS.opmlJudgeV2Id,
          network_id_hex: vaultDomain(0).networkId,
          provider_address: provider.publicKey(),
          model_id: opts.tier === 0 ? "qwen-verified" : "relay-default",
          model_slot: slot,
          weights_root: weightsRoot,
          verification_mode: opts.tier === 0 ? "OPML_POSEIDON2" : "UNVERIFIED_RELAY",
          supports_opml_dispute: opts.tier === 0,
          price_per_token_stroops: opts.price,
          token_contract_id: TESTNET_DEFAULTS.tokenContractId,
          asset_code: "USDC",
          max_new_tokens_cap: 4096,
          supports_tools: true,
          privacy_tier: "OPEN_TIER",
          ...(opts.models ? { models: opts.models } : {}),
          ...opts.info,
          ...state.info,
        },
      };
    }
    if (req.path === "/api/mpp/stream") {
      const b = req.body;
      assert.equal(b.channel_id, undefined, "vault streams carry no channel_id");
      const ticket = b.vault_lease;
      checkTicket(ticket);
      assert.equal(b.client_ed25519_pk_hex, chain.vaults.get(BigInt(ticket.vault_id))!.client_ed25519_pk);
      streams.push(b);
      if (state.refuseWith) return refuse(409, state.refuseWith);
      let lease = leases.get(ticket.lease_id);
      if (!lease) {
        lease = { cap: ticket.cap_stroops, amount: 0, tokens: 0, seq: 0, released: false };
        const prior = b.prior_voucher;
        if (prior) {
          checkVoucher(prior, ticket.vault_id, ticket.lease_id);
          assert.notEqual(prior.response_hash_hex, ZERO_HASH_32_HEX);
          Object.assign(lease, {
            amount: prior.cumulative_amount_stroops,
            tokens: prior.cumulative_tokens,
            seq: prior.voucher_seq,
          });
        }
        leases.set(ticket.lease_id, lease);
      }
      if (lease.released) return refuse(409, "lease_released");
      if (b.expected_prior_lease_amount_stroops !== lease.amount) return refuse(409, "lease_total_mismatch");
      const price = b.price_per_token_stroops;
      assert.ok(lease.amount + b.max_new_tokens * price <= lease.cap, "the turn fits in the lease");

      const streamId = `s${(streamCount += 1)}`;
      const prior = { amount: lease.amount, tokens: lease.tokens };
      const count = Math.min(state.replyTokens, b.max_new_tokens);
      const frames: string[] = [];
      const frame = (event: string, data: NativeRecord) =>
        frames.push(`event: ${event}\ndata: ${JSON.stringify({ stream_id: streamId, ...data })}\n\n`);
      frame("meta", {
        channel_id: null,
        vault_id: ticket.vault_id,
        lease_id: ticket.lease_id,
        model_id: b.model ?? (opts.tier === 0 ? "qwen-verified" : "relay-default"),
        model_slot: slot,
        prompt_tokens: 5,
      });
      let text = "";
      for (let i = 1; i <= count; i += 1) {
        lease.tokens += 1;
        lease.amount += price;
        if (state.cutAfter !== null && i > state.cutAfter + state.lostTokens) {
          lease.tokens -= 1;
          lease.amount -= price;
          return { sse: frames.join(""), cut: true };
        }
        if (state.cutAfter !== null && i > state.cutAfter) continue;
        text += "word ";
        frame("token", {
          seq: i,
          token_text: "word ",
          turn_tokens: i,
          cumulative_tokens: lease.tokens,
          cumulative_amount_stroops: lease.amount + (i === count ? state.overcharge : 0),
          needs_voucher: i % b.voucher_cadence_tokens === 0,
        });
      }
      // Output is priced like a streamed token in these tests, so the units are the thinking.
      const hidden = b.usage_rates ? state.hiddenThinking : null;
      lease.offered = (hidden ?? 0) * price;
      const finalCharge = hidden === null ? null : {
        units: hidden,
        amount_stroops: lease.offered,
        cost_stroops: (count + hidden) * price,
        streamed_cumulative_tokens: lease.tokens,
        streamed_cumulative_amount_stroops: lease.amount,
        usage: {
          input_tokens: 0,
          cache_read_tokens: 0,
          cache_write_tokens: 0,
          output_tokens: count + hidden,
          hidden_thinking_tokens: hidden,
        },
        usage_rates: b.usage_rates,
        long_prompt_applied: false,
      };
      frame("receipt", {
        ...(finalCharge ? { final_charge: finalCharge } : {}),
        channel_id: null,
        vault_id: ticket.vault_id,
        lease_id: ticket.lease_id,
        model_slot: slot,
        weights_root: weightsRoot,
        turn_tokens: count,
        tokens_streamed: count,
        prior_lease_amount_stroops: prior.amount,
        lease_cumulative_tokens: lease.tokens + (hidden ?? 0),
        lease_cumulative_amount_stroops: lease.amount + lease.offered,
        cumulative_amount_stroops: lease.amount + lease.offered,
        trace_root: sha256Hex(streamId),
        response_hash: computeCanonicalResponseHash(text.trim(), []),
        tok_per_sec: 100,
        finish_reason: "stop",
        ...headroomFields(lease),
      });
      return { sse: frames.join("") };
    }
    if (req.path === "/api/mpp/voucher") {
      const b = req.body;
      assert.equal(b.channel_id, undefined, "vault vouchers carry no channel_id");
      checkVoucher(b, b.vault_id, b.lease_id);
      const lease = leases.get(b.lease_id)!;
      assert.ok(b.voucher_seq > lease.seq, "voucher sequence");
      assert.ok(b.cumulative_amount_stroops <= lease.amount + (lease.offered ?? 0), "voucher amount");
      lease.seq = b.voucher_seq;
      vouchers.push(b);
      return { json: { ok: true, verified_ed25519: true, ...headroomFields(lease) } };
    }
    if (req.path === "/api/mpp/lease/release") {
      const b = req.body;
      assert.equal(vaultAuthKey(req), b.client_ed25519_pk_hex);
      if (state.releaseFails) return refuse(500, "broken");
      checkTicket(b.vault_lease);
      const lease = leases.get(b.lease_id) ?? { amount: 0 };
      lease.released = true;
      leases.set(b.lease_id, lease);
      const preimage = buildVaultReleasePreimage({
        ...vaultDomain(b.vault_id),
        provider: provider.publicKey(),
        leaseId: b.lease_id,
        finalAmountStroops: lease.amount,
      });
      return {
        json: {
          vault_id: b.vault_id,
          provider: provider.publicKey(),
          lease_id: b.lease_id,
          final_amount_stroops: lease.amount,
          provider_ed25519_pk_hex: bytesToHex(provider.rawPublicKey()),
          release_sig_hex: signVaultPreimage(provider, preimage),
        },
      };
    }
    return refuse(404, "not_found");
  });
  return { ...server, provider, state, leases, streams, vouchers };
}

interface VaultWorld {
  chain: FakeVaultChain;
  coordinator: Awaited<ReturnType<typeof startMockCoordinator>>;
  tierA: Awaited<ReturnType<typeof startMockVaultGateway>>;
  tierB: Awaited<ReturnType<typeof startMockVaultGateway>>;
  client: Keypair;
  logs: string[];
  options: VaultSessionOptions;
  open: (overrides?: Partial<VaultSessionOptions>) => Promise<MppVaultSession>;
}

/** Run `test` in a fresh world. The Tier A host costs 10000 stroops a token, the Tier B host 2000. */
async function withVaultWorld(
  test: (w: VaultWorld) => Promise<void>,
  router: Keypair = Keypair.random(),
): Promise<void> {
  const chain = new FakeVaultChain(router);
  const coordinator = await startMockCoordinator(chain, router);
  const tierA = await startMockVaultGateway(chain, { tier: 0, price: 10_000 });
  const tierB = await startMockVaultGateway(chain, {
    tier: 1,
    price: 2_000,
    models: [
      { id: "relay-default", price_per_token_stroops: 2_000, max_output_tokens: 4096, supports_tools: true },
      { id: "relay-mini", alias: "mini", price_per_token_stroops: 1_000, supports_tools: false },
    ],
  });
  const client = Keypair.random();
  const logs: string[] = [];
  const options: VaultSessionOptions = {
    providerUrls: [tierA.url, tierB.url],
    coordinatorUrl: coordinator.url,
    budgetUsdc: 2,
    maxTokensDefault: 100,
    walletSecret: client.secret(),
    networkOverrides: { rpcUrl: VAULT_RPC_URL, vaultContractId: VAULT_CONTRACT },
    logger: (line) => logs.push(line),
  };
  const sessions: MppVaultSession[] = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (url: Parameters<typeof fetch>[0], init?: RequestInit) => {
    if (!String(url).startsWith(VAULT_RPC_URL)) return origFetch(url, init);
    return Response.json(chain.rpc(JSON.parse(String(init?.body))));
  }) as typeof fetch;
  // `main` pins every client's ledger at 100; vault clients follow the fake chain instead.
  const vaultClient = StellarVaultClient.prototype as { getLatestLedgerSequence?: () => Promise<number> };
  vaultClient.getLatestLedgerSequence = async () => chain.ledger;
  try {
    await test({
      chain,
      coordinator,
      tierA,
      tierB,
      client,
      logs,
      options,
      open: async (overrides = {}) => {
        const session = await MppVaultSession.init({ ...options, ...overrides });
        sessions.push(session);
        return session;
      },
    });
  } finally {
    for (const session of sessions) session.retire();
    globalThis.fetch = origFetch;
    delete vaultClient.getLatestLedgerSequence;
    await Promise.all([coordinator.close(), tierA.close(), tierB.close()]);
  }
}

const isVaultError = (code: string) => (err: unknown) => {
  assert.ok(err instanceof VaultError, `expected VaultError ${code}, got ${String(err)}`);
  assert.equal(err.code, code, err.message);
  return true;
};
const vaultPrompt = (model?: string, maxTokens?: number): SessionTurnRequest => ({
  model,
  maxTokens,
  messages: [{ role: "user", content: "Say something about vaults." }],
});

function testVaultWireParity(): void {
  checkVaultVectors();
  const committed = [
    ...Object.entries(VAULT_SPEC.preimages),
    ...Object.entries(VAULT_SPEC.preimages_contract_provider_tier_b),
  ];
  assert.equal(committed.length, 7);
  assert.deepEqual(
    new Set(VAULT_VECTORS.map((v) => `${v.preimageHex}:${v.signatureHex}`)),
    new Set(committed.map(([, v]) => `${v.preimage_hex}:${v.signature_hex}`)),
  );
  assert.equal(
    bytesToHex(providerXdrHash(VAULT_SPEC.sample_provider_account)),
    VAULT_SPEC.sample_provider_account_xdr_hash_hex,
  );
  assert.equal(
    bytesToHex(providerXdrHash(VAULT_SPEC.sample_provider_contract)),
    VAULT_SPEC.sample_provider_contract_xdr_hash_hex,
  );
  assert.deepEqual(
    Object.fromEntries(Object.entries(VAULT_ERROR_NAMES).map(([code, name]) => [name, Number(code)])),
    VAULT_SPEC.errors.VaultError,
  );
}

/** Every client method passes the arguments that the committed contract spec asks for, in order. */
async function testVaultEntrypoints(): Promise<void> {
  const signer = Keypair.random();
  const client = new StellarVaultClient({ vaultContractId: VAULT_CONTRACT });
  const calls: { method: string; args: xdr.ScVal[] }[] = [];
  const record = async (call: { method: string; args: xdr.ScVal[] }) => {
    calls.push(call);
    return { value: null, txHash: "" };
  };
  Object.assign(client, { simulateCall: record, executeCall: record });

  const provider = VAULT_SPEC.sample_provider_contract;
  const claim = { vaultId: 42n, provider, leaseId: 7n };
  const voucher = {
    ...claim,
    modelSlot: 3,
    capStroops: 5_000_000n,
    leaseExpiryLedger: 1_200_300,
    routerSignerPkHex: "01".repeat(32),
    routerSigHex: "02".repeat(64),
    voucherSeq: 12n,
    cumulativeAmountStroops: 1_234_567n,
    traceRootHex: "03".repeat(32),
    responseHashHex: "04".repeat(32),
    clientSigHex: "05".repeat(64),
  };
  const expected: NativeRecord = {
    vault_id: 42n,
    provider,
    lease_id: 7n,
    tier: 1,
    model_slot: 3,
    cap_stroops: 5_000_000n,
    lease_expiry_ledger: 1_200_300,
    router_signer_pk: "01".repeat(32),
    router_sig: "02".repeat(64),
    voucher_seq: 12n,
    cumulative_amount: 1_234_567n,
    trace_root: "03".repeat(32),
    response_hash: "04".repeat(32),
    client_sig: "05".repeat(64),
    opml_job_id: 9n,
    client: signer.publicKey(),
    client_ed25519_pk: bytesToHex(signer.rawPublicKey()),
    token: TESTNET_DEFAULTS.tokenContractId,
    deposit: 111n,
    challenge_window_ledgers: 60,
    extra_deposit: 222n,
    amount: 333n,
    withdraw_nonce: 5n,
    max_withdraw_amount: 444n,
    expiry_ledger: 1_200_024,
  };

  await client.openVault({ clientSigner: signer, depositStroops: 111n, challengeWindowLedgers: 60 });
  await client.topUpVault({ clientSigner: signer, vaultId: 42n, extraDepositStroops: 222n });
  await client.getConfig();
  await client.getVault(42n);
  await client.getVaultCount();
  await client.getLeaseClaim(42n, provider, 7n);
  await client.verifyLeaseVoucherReadonly({ ...voucher, tier: "UnverifiedRelay" });
  await client.cooperativeLeaseSettle({
    ...voucher,
    tier: "UnverifiedRelay",
    clientSigner: signer,
    providerSigner: signer,
  });
  await client.initiateOpmlLeaseClaim({ ...voucher, opmlJobId: 9n, providerSigner: signer });
  await client.initiateRelayLeaseClaim({ ...voucher, providerSigner: signer });
  await client.settleLeaseClaim({ ...claim, signer });
  await client.reclaimStalledClaim({ ...claim, signer });
  await client.withdrawInstant({
    clientSigner: signer,
    vaultId: 42n,
    amountStroops: 333n,
    withdrawNonce: 5n,
    maxWithdrawAmountStroops: 444n,
    expiryLedger: 1_200_024,
    routerSignerPkHex: "01".repeat(32),
    routerSigHex: "02".repeat(64),
  });
  await client.requestExit({ clientSigner: signer, vaultId: 42n });
  await client.finalizeExit({ signer, vaultId: 42n });

  for (const { method, args } of calls) {
    for (const [name, value] of Object.entries(readVaultArgs(method, args))) {
      assert.equal(value, expected[name], `${method}(${name})`);
    }
  }
  assert.deepEqual(
    new Set(calls.map((c) => c.method)),
    new Set(VAULT_SPEC.entrypoints.map((e) => e.name).filter((n) => !["__constructor", "rotate_lease_signer"].includes(n))),
  );
}

async function testUnifiedVaultSuite(): Promise<void> {
  console.log("[Test 22] Unified vault: wire parity, multi-host leases, renewal, withdraw, trustless exit, proxy & CLI...");

  const cases: Array<[string, () => Promise<void>]> = [
    ["all 7 preimages, signatures, provider hashes and 46 error codes match the contract", async () => testVaultWireParity()],
    ["every contract call passes the arguments of the committed contract spec, in order", testVaultEntrypoints],
    [
      "one vault pays a Tier A and a Tier B host, and switching between them sends no transaction",
      () =>
        withVaultWorld(async ({ chain, coordinator, tierA, tierB, open }) => {
          const session = await open();
          assert.deepEqual(chain.txs, [], "nothing is funded before the first message");
          const [a1, b1] = await Promise.all([
            session.runTurn(vaultPrompt("qwen-verified")),
            session.runTurn(vaultPrompt("mini")),
          ]);
          const b2 = await session.runTurn(vaultPrompt("relay-default"));
          const a2 = await session.runTurn(vaultPrompt());
          assert.deepEqual(chain.txs, ["open_vault"]);

          assert.equal(a1.host.url, tierA.url);
          assert.equal(b1.host.url, tierB.url);
          assert.equal(b1.modelId, "relay-mini");
          assert.equal(a2.host.url, tierA.url, "the first host serves the default model");
          assert.equal(a2.lease.leaseId, a1.lease.leaseId, "a host keeps its lease across turns");
          assert.equal(b2.lease.leaseId, b1.lease.leaseId);
          assert.equal(coordinator.leases.length, 2);
          // Two prices on one lease: 10 tokens at 1000, then 10 at 2000.
          assert.equal(b1.turn.amountStroops, 10_000n);
          assert.equal(b2.turn.amountStroops, 20_000n);
          assert.equal(tierB.vouchers.at(-1)!.cumulative_amount_stroops, 30_000);
          assert.equal(tierA.vouchers.at(-1)!.cumulative_amount_stroops, 200_000);
          assert.equal(session.snapshot().usage_usdc, formatUsdcUnits(230_000n));
          for (const { vouchers } of [tierA, tierB]) {
            const last = vouchers.at(-1)!;
            assert.notEqual(last.trace_root_hex, ZERO_HASH_32_HEX);
            assert.notEqual(last.response_hash_hex, ZERO_HASH_32_HEX);
          }
        }),
    ],
    [
      "secrets, unknown models, tools a model lacks and prices above --max-price are refused before any payment",
      () =>
        withVaultWorld(async ({ chain, coordinator, tierA, tierB, open }) => {
          const session = await open({ maxPricePerTokenStroops: 10_000n });
          await assert.rejects(
            session.runTurn({
              messages: [{ role: "user", content: `my key is ${Keypair.random().secret()}` }],
            }),
            PrivacyGuardError,
          );
          await assert.rejects(session.runTurn(vaultPrompt("no-such-model")), { errorCode: "unknown_model" });
          await assert.rejects(
            session.runTurn({
              ...vaultPrompt("mini"),
              tools: [{ type: "function", function: { name: "read" } }],
            }),
            { errorCode: "tools_unsupported" },
          );
          await assert.rejects(session.runTurn({ ...vaultPrompt(), simulateFraud: true }), {
            errorCode: "invalid_request",
          });
          session.retire();
          const thrifty = await open({ providerUrls: [tierB.url], maxPricePerTokenStroops: 1_500n });
          await assert.rejects(thrifty.runTurn(vaultPrompt("relay-default")), { errorCode: "price_exceeds_max" });
          thrifty.retire();
          await assert.rejects(open({ maxPricePerTokenStroops: 1_500n }), { errorCode: "price_exceeds_max" });
          assert.deepEqual([chain.txs.length, coordinator.leases.length], [0, 0]);
          assert.deepEqual([tierA.streams.length, tierB.streams.length], [0, 0]);
        }),
    ],
    [
      "a host that settles through other contracts, keys or networks is refused",
      () =>
        withVaultWorld(async ({ chain, open }) => {
          const other = TESTNET_DEFAULTS.mppChannelId === VAULT_CONTRACT ? TESTNET_DEFAULTS.tokenContractId : TESTNET_DEFAULTS.mppChannelId;
          const bad: [NativeRecord, RegExp][] = [
            [{ supports_vault: false }, /does not take vault leases/],
            [{ vault_contract_id: other }, /--vault-contract/],
            [{ opml_judge_id: other }, /--judge-contract/],
            [{ network_id_hex: "11".repeat(32) }, /different Stellar network/],
            [{ weights_root: "cd".repeat(32) }, /weights_root mismatch/],
            [{ price_per_token_stroops: 0 }, /price_per_token_stroops/],
            [{ provider_address: "nobody" }, /invalid provider address/],
          ];
          for (const [info, message] of bad) {
            const gateway = await startMockVaultGateway(chain, { tier: 0, price: 1_000, info });
            await assert.rejects(open({ providerUrls: [gateway.url] }), message);
            await gateway.close();
          }
          chain.config.opml_judge = other;
          await assert.rejects(open(), /settles Tier A claims through judge/);
        }),
    ],
    [
      "a lease is renewed silently at 80% use, on the host's hint or by the client's own count",
      () =>
        withVaultWorld(async ({ chain, coordinator, tierA, open }) => {
          tierA.state.replyTokens = 100; // 0.1 USDC a turn, on a 0.5 USDC lease
          const session = await open();
          const leaseIds: bigint[] = [];
          for (let i = 0; i < 5; i += 1) leaseIds.push((await session.runTurn(vaultPrompt())).lease.leaseId);
          assert.equal(new Set(leaseIds.slice(0, 4)).size, 1);
          assert.notEqual(leaseIds[4], leaseIds[3], "the fifth turn runs on a new lease");

          tierA.state.suggestRenewal = false;
          for (let i = 0; i < 4; i += 1) await session.runTurn(vaultPrompt(undefined, 101));
          await session.close();
          assert.equal(coordinator.leases.length, 3);
          assert.deepEqual(
            coordinator.leases.map((l) => l.final),
            [4_000_000, 4_000_000, null],
            "used leases are released, and the vault gets their rest back",
          );
          assert.deepEqual(chain.txs, ["open_vault"]);
        }),
    ],
    [
      "a reply starts only on a lease with over 120 ledgers (~10 minutes) left",
      () =>
        withVaultWorld(async ({ chain, coordinator, open }) => {
          const { state } = coordinator;
          const session = await open();
          state.forge = (t) => (t.expiryLedger = chain.ledger + 135);
          const { lease } = await session.runTurn(vaultPrompt());
          assert.equal((await session.runTurn(vaultPrompt())).lease, lease);
          state.forge = (t) => (t.expiryLedger = chain.ledger + 115);
          const short = await session.runTurn(vaultPrompt("mini"));
          state.forge = null;
          assert.notEqual((await session.runTurn(vaultPrompt("mini"))).lease.leaseId, short.lease.leaseId);
        }),
    ],
    [
      "a renewal never leaves less to spend, and a lease too small for one token is refused",
      () =>
        withVaultWorld(async ({ coordinator, tierA, open }) => {
          const { state } = coordinator;
          Object.assign(state, { defaultLease: 5_000, maxLease: 5_000 });
          const poor = await open();
          await assert.rejects(poor.runTurn(vaultPrompt()), isVaultError("vault_lease_too_small"));
          poor.retire();
          assert.equal(coordinator.leases.length, 0);

          Object.assign(state, { defaultLease: 1_000_000, maxLease: 50_000_000 });
          const session = await open();
          state.forge = (t) => (t.capStroops = 1);
          await assert.rejects(session.runTurn(vaultPrompt()), isVaultError("vault_invalid_reply"));
          assert.equal(tierA.streams.length, 0, "no stream asks for zero tokens");
          state.forge = null;

          tierA.state.replyTokens = 300;
          const { lease } = await session.runTurn(vaultPrompt(undefined, 300));
          assert.equal(lease.capStroops, 6_000_000n);
          tierA.state.replyTokens = 190;
          await session.runTurn(vaultPrompt(undefined, 190));
          assert.equal(lease.renewSuggested, true);

          // 1.1M are left, more than the 1M that a short reply would ask for by itself.
          state.forge = (t) => (t.capStroops = 1_000_000);
          assert.equal((await session.runTurn(vaultPrompt(undefined, 10))).lease, lease);
          state.forge = null;
          const renewed = await session.runTurn(vaultPrompt(undefined, 10));
          assert.notEqual(renewed.lease, lease);
          assert.equal(renewed.lease.capStroops, 1_000_001n);
          assert.ok(tierA.streams.every((s) => s.max_new_tokens > 0));
        }),
    ],
    [
      "when no larger lease is to be had, the current one is used up before the vault is called empty",
      () =>
        withVaultWorld(async ({ chain, coordinator, tierA, open }) => {
          tierA.state.replyTokens = 100;
          const session = await open({ budgetUsdc: 0.52 });
          let paid = 0n;
          const reply = async () => (paid += (await session.runTurn(vaultPrompt())).turn.amountStroops);
          for (let i = 0; i < 5; i += 1) await reply();
          assert.equal(coordinator.leases.length, 1);
          // The last 0.02 USDC still buys 20 tokens.
          await reply();
          assert.equal(paid, 5_200_000n);
          await assert.rejects(session.runTurn(vaultPrompt()), isVaultError("vault_budget_exhausted"));
          assert.equal(coordinator.leases.length, 2);

          assert.equal((await session.topUp("0.5")).availableStroops, 10_200_000n);
          await reply();
          assert.deepEqual(chain.txs, ["open_vault", "top_up_vault"]);
        }),
    ],
    [
      "the Coordinator can be down while a lease lasts, and a new host then fails without paying",
      () =>
        withVaultWorld(async ({ chain, coordinator, tierA, tierB, open }) => {
          const session = await open();
          await session.runTurn(vaultPrompt());
          coordinator.state.down = true;
          await session.runTurn(vaultPrompt());
          await assert.rejects(session.runTurn(vaultPrompt("mini")), isVaultError("vault_coordinator_unreachable"));
          assert.equal(tierB.streams.length, 0);
          await assert.rejects(session.withdraw(), isVaultError("vault_coordinator_unreachable"));
          await session.runTurn(vaultPrompt()); // the failed withdrawal gave no lease up
          assert.equal(tierA.leases.size, 1);
          assert.deepEqual(chain.txs, ["open_vault"]);
        }),
    ],
    [
      "forged, enlarged, replayed and misdirected lease tickets are refused",
      () =>
        withVaultWorld(async ({ chain, coordinator, tierA, tierB, open }) => {
          const session = await open({ budgetUsdc: 10 });
          const { state } = coordinator;
          const honest = state.router;
          await session.runTurn(vaultPrompt("mini"));
          const refused = async (label: string) => {
            await assert.rejects(session.runTurn(vaultPrompt()), isVaultError("vault_invalid_reply"), label);
            Object.assign(state, { router: honest, forge: null, tamper: null });
          };
          state.router = Keypair.random();
          await refused("signed by a key the contract does not know");
          state.tamper = (r) => (r.router_sig_hex = `00${r.router_sig_hex.slice(2)}`);
          await refused("broken signature");
          state.tamper = (r) => (r.cap_stroops += 1);
          await refused("cap differs from the signed one");
          state.forge = (t) => (t.capStroops += 1);
          await refused("cap above the request");
          state.forge = (t) => (t.provider = tierB.provider.publicKey());
          await refused("made out to another provider");
          state.forge = (t) => (t.expiryLedger = chain.ledger + 5_000);
          await refused("lives longer than the contract allows");
          assert.equal(tierA.streams.length, 0);

          tierA.state.replyTokens = 100;
          const { lease } = await session.runTurn(vaultPrompt());
          for (let i = 0; i < 3; i += 1) await session.runTurn(vaultPrompt());
          state.forge = (t) => (t.leaseId = Number(lease.leaseId));
          await session.runTurn(vaultPrompt()); // the replayed ID is refused; the old lease still pays
          assert.equal(lease.spentStroops, 5_000_000n);
          state.forge = null;

          // After a rotation, the new key works at once and the old one until its grace period ends.
          const rotated = Keypair.random();
          Object.assign(chain.config, {
            prev_lease_signer_pk: chain.config.lease_signer_pk,
            prev_signer_valid_until: chain.ledger + 10,
            lease_signer_pk: bytesToHex(rotated.rawPublicKey()),
          });
          state.router = rotated;
          assert.notEqual((await session.runTurn(vaultPrompt())).lease.leaseId, lease.leaseId);
        }),
    ],
    [
      "a host that overcharges gets no signature for it and is not paid again",
      () =>
        withVaultWorld(async ({ chain, tierA, open }) => {
          const session = await open();
          await session.runTurn(vaultPrompt());
          tierA.state.overcharge = 1;
          await assert.rejects(session.runTurn(vaultPrompt()), VoucherIntegrityError);
          assert.ok(tierA.vouchers.every((v) => v.cumulative_amount_stroops % 10_000 === 0));
          assert.ok(tierA.vouchers.at(-1)!.cumulative_amount_stroops < 200_000);
          tierA.state.overcharge = 0;
          await assert.rejects(session.runTurn(vaultPrompt()), isVaultError("vault_host_blocked"));
          await session.runTurn(vaultPrompt("mini"));
          assert.deepEqual(chain.txs, ["open_vault"]);
        }),
    ],
    [
      "a dropped stream is paid on the next turn, a disputed total moves to a new lease, and a restarted gateway resumes",
      () =>
        withVaultWorld(async ({ chain, coordinator, tierA, open }) => {
          const session = await open();
          tierA.state.cutAfter = 5;
          await assert.rejects(session.runTurn(vaultPrompt()));
          tierA.state.cutAfter = null;
          const resumed = await session.runTurn(vaultPrompt());
          assert.equal(resumed.lease.spentStroops, 150_000n, "5 tokens from the cut reply and 10 more");
          assert.equal(tierA.vouchers.at(-1)!.cumulative_amount_stroops, 150_000);

          tierA.leases.clear(); // a restart loses the gateway's books
          const restarted = await session.runTurn(vaultPrompt());
          assert.equal(restarted.lease.leaseId, resumed.lease.leaseId);
          assert.equal(restarted.lease.spentStroops, 250_000n);

          Object.assign(tierA.state, { cutAfter: 5, lostTokens: 2 });
          await assert.rejects(session.runTurn(vaultPrompt()));
          Object.assign(tierA.state, { cutAfter: null, lostTokens: 0 });
          const moved = await session.runTurn(vaultPrompt());
          assert.notEqual(moved.lease.leaseId, resumed.lease.leaseId);
          assert.equal(coordinator.leases.length, 2);
          const sequences = tierA.vouchers.filter((v) => v.lease_id === Number(resumed.lease.leaseId));
          assert.ok(sequences.every((v, i) => i === 0 || v.voucher_seq > sequences[i - 1].voucher_seq));
          assert.deepEqual(chain.txs, ["open_vault"]);
        }),
    ],
    [
      "a host that refuses lease after lease cannot tie up more than three",
      () =>
        withVaultWorld(async ({ coordinator, tierA, open }) => {
          const session = await open({ budgetUsdc: 5 });
          Object.assign(tierA.state, { refuseWith: "lease_exhausted", releaseFails: true });
          for (let i = 0; i < 4; i += 1) await assert.rejects(session.runTurn(vaultPrompt()));
          await assert.rejects(session.runTurn(vaultPrompt()), isVaultError("vault_host_blocked"));
          assert.equal(coordinator.leases.length, 3);
          await session.runTurn(vaultPrompt("mini"));
        }),
    ],
    [
      "withdraw returns everything but what an offline host's lease locks, and the rest once it is back",
      () =>
        withVaultWorld(async ({ chain, coordinator, tierA, tierB, open }) => {
          const session = await open();
          const first = await session.runTurn(vaultPrompt());
          await session.runTurn(vaultPrompt("mini"));

          const partial = await session.withdraw({ amountStroops: 1_000_000n });
          assert.equal(partial.withdrawnStroops, 1_000_000n);
          assert.equal((await session.runTurn(vaultPrompt())).lease.leaseId, first.lease.leaseId, "leases survive");

          tierB.state.offline = true;
          const most = await session.withdraw();
          // 19M are left: 0.2M are owed to the Tier A host, and the Tier B lease holds its full 5M.
          assert.equal(most.withdrawnStroops, 13_800_000n);
          assert.deepEqual(
            most.lockedLeases.map((l) => [l.providerUrl, l.lockedStroops]),
            [
              [tierA.url, 200_000n],
              [tierB.url, 5_000_000n],
            ],
          );
          tierB.state.offline = false;
          assert.equal((await session.withdraw()).withdrawnStroops, 4_990_000n);
          const nothing = await session.withdraw();
          assert.deepEqual([nothing.withdrawnStroops, nothing.txHash], [0n, null]);
          assert.equal(nothing.lockedLeases.length, 2);
          assert.equal(nothing.availableStroops, 210_000n, "what both hosts can still claim");

          await assert.rejects(session.runTurn(vaultPrompt()), isVaultError("vault_budget_exhausted"));
          await session.topUp(1);
          await session.runTurn(vaultPrompt());
          assert.deepEqual(chain.txs, [
            "open_vault",
            "withdraw_instant",
            "withdraw_instant",
            "withdraw_instant",
            "top_up_vault",
          ]);

          const { state } = coordinator;
          const honest = state.router;
          const forgeries: (() => void)[] = [
            () => (state.router = Keypair.random()),
            () => (state.forge = (t) => (t.maxWithdrawAmount = 10_000_000_000)),
            () => (state.forge = (t) => (t.withdrawNonce = 99n)),
            () => (state.forge = (t) => (t.expiryLedger = 1)),
            () => (state.tamper = (r) => (r.max_withdraw_amount -= 1)),
          ];
          for (const forge of forgeries) {
            forge();
            await assert.rejects(session.withdraw({ amountStroops: 100n }), isVaultError("vault_invalid_reply"));
            Object.assign(state, { router: honest, forge: null, tamper: null });
          }
          assert.equal(chain.txs.length, 5, "no forged ticket reached the chain");
        }),
    ],
    [
      "without a Coordinator the vault can still be emptied, but never by surprise",
      () =>
        withVaultWorld(async ({ chain, coordinator, tierA, open }) => {
          const opened = await open();
          await opened.runTurn(vaultPrompt());
          await opened.close();
          const forgetful = await open({ providerUrls: [], coordinatorUrl: undefined, vaultId: 1n });
          await assert.rejects(
            forgetful.withdraw({ exitIfUnreachable: true }),
            isVaultError("vault_coordinator_not_configured"),
          );
          assert.equal((await forgetful.getStatus()).coordinator!.reachable, false);
          forgetful.retire();
          assert.deepEqual(chain.txs, ["open_vault"], "a forgotten --coordinator does not start an exit");

          const session = await open();
          const { lease } = await session.runTurn(vaultPrompt());

          for (const refusal of [
            { status: 403, code: "client_key_mismatch" },
            { status: 503, code: "coordinator_busy" },
          ]) {
            coordinator.state.refuseWith = refusal;
            await assert.rejects(session.withdraw({ exitIfUnreachable: true }), isVaultError(refusal.code));
          }
          coordinator.state.refuseWith = null;
          coordinator.state.dropOnce = "/api/vault/prepare-withdraw";
          await assert.rejects(
            session.withdraw({ exitIfUnreachable: true }),
            isVaultError("vault_coordinator_unreachable"),
            "one lost request does not start an exit",
          );
          coordinator.state.down = true;
          await assert.rejects(session.withdraw(), (err: Error) => {
            assert.match(err.message, /starcast v1-vault exit/);
            return isVaultError("vault_coordinator_unreachable")(err);
          });
          assert.deepEqual(chain.txs, ["open_vault"], "none of these started an exit");

          const { exit } = await session.withdraw({ exitIfUnreachable: true });
          assert.equal(exit!.unlockLedger, chain.ledger - 1 + 420);
          assert.deepEqual(await session.requestExit(), { unlockLedger: exit!.unlockLedger, txHash: null });
          await assert.rejects(session.runTurn(vaultPrompt()), isVaultError("vault_not_active"));
          await assert.rejects(session.finalizeExit(), isVaultError("vault_exit_locked"));

          // The host claimed its last voucher and then never came back to settle it.
          const vault = chain.vaults.get(1n)!;
          Object.assign(vault, { available_balance: 19_900_000n, total_pending: 100_000n, pending_claim_count: 1 });
          chain.claims.set(`1|${tierA.provider.publicKey()}|${lease.leaseId}`, {
            cap_stroops: lease.capStroops,
            claimed_amount: 100_000n,
            close_initiated_ledger: chain.ledger,
            lease_expiry_ledger: lease.expiryLedger,
            lease_id: lease.leaseId,
            model_slot: 3,
            opml_job_id: 0n,
            provider: tierA.provider.publicKey(),
            status: 0,
            tier: 0,
            vault_id: 1n,
            voucher_seq: lease.voucherSeq,
          });
          chain.ledger = exit!.unlockLedger;
          assert.equal((await session.finalizeExit()).refundedStroops, 19_900_000n);
          assert.deepEqual(chain.txs, ["open_vault", "request_exit", "settle_lease_claim", "finalize_exit"]);
        }),
    ],
    [
      "a restart reuses the vault and its leases, and never repeats a voucher sequence",
      () =>
        withVaultWorld(async ({ chain, client, tierA, open }) => {
          const session = await open();
          const before = await session.runTurn(vaultPrompt());
          await assert.rejects(open(), /vault/i, "one wallet's vault serves one process at a time");
          const seq = before.lease.voucherSeq;
          await session.close();
          await assert.rejects(session.runTurn(vaultPrompt()), isVaultError("vault_session_closed"));

          const again = await open();
          const after = await again.runTurn(vaultPrompt());
          assert.equal(after.lease.leaseId, before.lease.leaseId);
          assert.ok(after.lease.voucherSeq > seq);
          assert.equal(tierA.vouchers.at(-1)!.cumulative_amount_stroops, 200_000);
          assert.equal(again.snapshot().usage_usdc, "0.02");
          assert.deepEqual(chain.txs, ["open_vault"]);
          again.retire();

          // `starcast v1-vault withdraw` names no hosts, but still has the saved leases released.
          const hostless = await open({ providerUrls: [], vaultId: 1n });
          const { withdrawnStroops, availableStroops } = await hostless.withdraw();
          assert.deepEqual([withdrawnStroops, availableStroops], [19_800_000n, 200_000n]);
          hostless.retire();

          const dir = resolveVaultStateDir();
          assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
          for (const file of fs.readdirSync(dir)) {
            assert.equal(fs.statSync(path.join(dir, file)).mode & 0o077, 0);
            assert.ok(!fs.readFileSync(path.join(dir, file), "utf8").includes(client.secret()));
          }
          await assert.rejects(open({ walletSecret: Keypair.random().secret(), vaultId: 1n }), /belongs to/);
        }),
    ],
    [
      "a lost reply to open_vault or top_up_vault never pays twice",
      () =>
        withVaultWorld(async ({ chain, open }) => {
          chain.loseNextReply = true;
          const session = await open();
          await assert.rejects(session.runTurn(vaultPrompt()), /outcome is unknown/);
          session.retire();
          const recovered = await open();
          assert.equal(recovered.vaultId, 1n);
          await recovered.runTurn(vaultPrompt());
          chain.loseNextReply = true;
          await assert.rejects(recovered.topUp(1), /outcome is unknown/);
          const retried = await recovered.topUp(1);
          assert.deepEqual([retried.recovered, retried.availableStroops], [true, 30_000_000n]);
          assert.deepEqual(chain.txs, ["open_vault", "top_up_vault"]);
          assert.equal((await recovered.topUp(1)).recovered, false);
        }),
    ],
    ["starcast v1-proxy --vault serves both hosts and guards top-ups and withdrawals", testVaultProxy],
    ["starcast v1-vault open, status, topup, withdraw and exit work end to end", testVaultCli],
  ];
  for (const [label, run] of cases) {
    await run();
    console.log(`  PASS: ${label}`);
  }
}

async function testVaultProxy(): Promise<void> {
  await withVaultWorld(async ({ chain, coordinator, tierA, tierB, options }) => {
    const withProxy = async (
      extra: Partial<VaultProxyServerOptions>,
      run: (
        request: (method: string, path: string, body?: unknown, headers?: Record<string, string>) => Promise<Response>,
      ) => Promise<void>,
    ) => {
      const proxy = await startStarcastVaultProxy({ ...options, host: "127.0.0.1", port: 0, ...extra });
      try {
        await run((method, urlPath, body, headers = {}) =>
          fetch(`${proxy.baseUrl}${urlPath}`, {
            method,
            headers: { "Content-Type": "application/json", ...headers },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          }),
        );
      } finally {
        await proxy.shutdown();
      }
    };
    const errorOf = async (res: Response) => [res.status, ((await res.json()) as any).error.code];
    const chat = (model: string, extra: object = {}) => ({
      model,
      messages: [{ role: "user", content: "Say something about vaults." }],
      ...extra,
    });

    await assert.rejects(withProxy({ providerUrls: [] }, async () => {}), /names no host/);
    await withProxy({}, async (request) => {
      const topup = { extra_usdc: 1 };
      assert.deepEqual(await errorOf(await request("POST", "/v1/mpp/vault/topup", topup)), [403, "topup_requires_auth"]);
      assert.deepEqual(await errorOf(await request("POST", "/v1/mpp/vault/withdraw", {})), [403, "withdraw_requires_auth"]);
      const evil = { Origin: "https://evil.example" };
      assert.deepEqual(await errorOf(await request("GET", "/v1/mpp/vault", undefined, evil)), [403, "origin_not_allowed"]);
      assert.deepEqual(await errorOf(await request("POST", "/v1/mpp/dispute", {})), [404, "not_found"]);
      assert.deepEqual(await errorOf(await request("POST", "/v1/chat/completions", chat("nope"))), [400, "model_not_found"]);
      const secret = chat("starcast", { messages: [{ role: "user", content: Keypair.random().secret() }] });
      const override = { "X-Starcast-Allow-Sensitive": "1" };
      assert.deepEqual(await errorOf(await request("POST", "/v1/chat/completions", secret, override)), [400, "secret_detected"]);
      assert.deepEqual(chain.txs, []);
      assert.equal(((await (await request("GET", "/health")).json()) as any).vault_status, "NotOpen");

      const models = ((await (await request("GET", "/v1/models")).json()) as any).data;
      assert.deepEqual(models.map((m: any) => m.id), ["qwen-verified", "relay-default", "relay-mini", "starcast"]);
      assert.deepEqual(models.slice(0, 2).map((m: any) => m.starcast.provider_url), [tierA.url, tierB.url]);

      const reply = (await (await request("POST", "/v1/chat/completions", chat("starcast"))).json()) as any;
      assert.equal(reply.choices[0].message.content, "word ".repeat(10).trim());
      assert.equal(reply.usage.completion_tokens, 10);
      assert.equal(reply.starcast.tier, "opml_verified");
      assert.equal(reply.starcast.vault_id, 1);
      const stream = await request("POST", "/v1/chat/completions", chat("mini", { stream: true, reasoning_effort: "xhigh" }));
      assert.equal(stream.headers.get("x-starcast-vault-id"), "1");
      const sse = await stream.text();
      assert.match(sse, /"tier":"unverified_relay"/);
      assert.match(sse, /data: \[DONE\]\n\n$/);
      assert.equal(tierA.streams.at(-1)!.reasoning_effort, undefined);
      assert.equal(tierB.streams.at(-1)!.reasoning_effort, "max");

      const status = (await (await request("GET", "/v1/mpp/vault")).json()) as any;
      assert.equal(status.balance.available_usdc, "2");
      assert.equal(status.coordinator.leased_usdc, "1");
      assert.equal(status.hosts.every((h: any) => h.lease !== null), true);
      assert.deepEqual(chain.txs, ["open_vault"]);
    });
    assert.equal(chain.vaults.get(1n)!.status, 0, "stopping the proxy leaves the vault open");

    await withProxy({ apiKey: "k", maxTopUpUsdc: 1.5 }, async (request) => {
      const auth = { Authorization: "Bearer k" };
      assert.deepEqual(await errorOf(await request("POST", "/v1/mpp/vault/withdraw", {})), [401, "invalid_api_key"]);
      const tooMuch = await request("POST", "/v1/mpp/vault/topup", { extra_usdc: 2 }, auth);
      assert.deepEqual(await errorOf(tooMuch), [400, "topup_limit_exceeded"]);
      assert.deepEqual(await errorOf(await request("POST", "/v1/mpp/vault/topup", {}, auth)), [400, "missing_extra_usdc"]);
      const topup = await request("POST", "/v1/mpp/vault/topup", { extra_usdc: 1 }, auth);
      assert.equal(((await topup.json()) as any).available_usdc, "3");

      coordinator.state.down = true;
      const down = await request("POST", "/v1/mpp/vault/withdraw", {}, auth);
      assert.deepEqual(await errorOf(down), [503, "vault_coordinator_unreachable"]);
      const status = (await (await request("GET", "/v1/mpp/vault", undefined, auth)).json()) as any;
      assert.equal(status.coordinator.reachable, false);
      coordinator.state.down = false;
      const some = await request("POST", "/v1/mpp/vault/withdraw", { amount_usdc: 0.5 }, auth);
      assert.equal(((await some.json()) as any).withdrawn_usdc, "0.5");
      const rest = (await (await request("POST", "/v1/mpp/vault/withdraw", {}, auth)).json()) as any;
      assert.equal(rest.withdrawn_usdc, "2.489");
      assert.equal(rest.exit, null);
      assert.equal(rest.locked_leases.length, 2);
      const broke = await request("POST", "/v1/chat/completions", chat("starcast"), auth);
      assert.deepEqual(await errorOf(broke), [402, "vault_budget_exhausted"]);
    });
    assert.deepEqual(chain.txs, ["open_vault", "top_up_vault", "withdraw_instant", "withdraw_instant"]);

    await withProxy({ allowUnauthenticatedTopUp: true, allowUnauthenticatedWithdraw: true }, async (request) => {
      assert.equal((await request("POST", "/v1/mpp/vault/topup", { extra_usdc: 1 })).status, 200);
      assert.equal((await request("POST", "/v1/mpp/vault/withdraw", { amount_usdc: 1 })).status, 200);
    });
  });
}

async function testVaultCli(): Promise<void> {
  // Nobody but the public vault's owner chose the public Coordinator.
  const publicUrl = coordinatorUrlFor(TESTNET_DEFAULTS.vaultContractId);
  assert.match(String(publicUrl), /^https:/);
  assert.equal(coordinatorUrlFor(), publicUrl);
  assert.equal(coordinatorUrlFor(VAULT_CONTRACT), undefined);
  assert.equal(coordinatorUrlFor(VAULT_CONTRACT, "https://own.example"), "https://own.example");
  await withVaultWorld(async ({ chain, coordinator, client }) => {
    const rpcServer = await startMockServer((req) => ({ json: chain.rpc(req.body) }));
    // The SDK refuses plain-HTTP RPC, so the child process redirects the fake HTTPS host itself.
    const redirect = `const f=globalThis.fetch;globalThis.fetch=(u,i)=>f(String(u).replace(${JSON.stringify(VAULT_RPC_URL)},${JSON.stringify(rpcServer.url)}),i)`;
    const env = {
      NODE_OPTIONS: `--import data:text/javascript;base64,${Buffer.from(redirect).toString("base64")}`,
      STARCAST_WALLET_SECRET: client.secret(),
      VAULT_CONTRACT_ID: VAULT_CONTRACT,
      VAULT_COORDINATOR_URL: coordinator.url,
    };
    const saved = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
    Object.assign(process.env, env);
    chain.usdc.set(client.publicKey(), 100n * UNITS_PER_USDC);
    const vault = (...args: string[]) => runCli(["v1-vault", ...args, "--rpc-url", VAULT_RPC_URL]);
    const ok = async (...args: string[]) => {
      const result = await vault(...args);
      assert.equal(result.code, 0, `starcast v1-vault ${args.join(" ")}: ${result.stderr}`);
      return result;
    };
    try {
      assert.equal((await ok("open", "--budget", "3")).stdout, "1\n");
      assert.match((await ok("topup", "--vault-id", "1", "--amount", "1")).stderr, /4 USDC available/);
      const status = (await ok("status", "--vault-id", "1")).stderr;
      assert.match(status, /Active/);
      assert.match(status, /Withdrawable now  : 4 USDC/);
      coordinator.state.contractId = TESTNET_DEFAULTS.tokenContractId;
      const foreign = (await ok("status", "--vault-id", "1")).stderr;
      assert.match(foreign, /Coordinator vault contract/);
      assert.doesNotMatch(foreign, /Withdrawable now/);
      coordinator.state.contractId = VAULT_CONTRACT;
      assert.match((await ok("withdraw", "--vault-id", "1", "--amount", "1.5")).stderr, /Withdrew 1\.5 USDC; 2\.5 USDC left/);
      delete process.env.VAULT_COORDINATOR_URL;
      const forgotten = await vault("withdraw", "--vault-id", "1", "--exit-if-unreachable");
      process.env.VAULT_COORDINATOR_URL = env.VAULT_COORDINATOR_URL;
      assert.equal(forgotten.code, 1);
      assert.match(forgotten.stderr, /No Lease Coordinator is configured/);
      assert.equal(chain.txs.length, 3, "a forgotten --coordinator never starts an exit");
      coordinator.state.down = true;
      const unreachable = await vault("withdraw", "--vault-id", "1");
      assert.equal(unreachable.code, 1);
      assert.match(unreachable.stderr, /starcast v1-vault exit --vault-id 1/);
      assert.match((await ok("exit", "--vault-id", "1")).stderr, /--finalize/);
      assert.equal((await vault("exit", "--vault-id", "1", "--finalize")).code, 1);
      chain.ledger += 1_000;
      assert.match((await ok("exit", "--vault-id", "1", "--finalize")).stderr, /2\.5 USDC returned/);
      assert.deepEqual(chain.txs, [
        "open_vault",
        "top_up_vault",
        "withdraw_instant",
        "request_exit",
        "finalize_exit",
      ]);

      for (const [args, message] of [
        [["status"], /--vault-id/],
        [["topup", "--vault-id", "1"], /--amount/],
        [["open", "--vault-id", "1"], /takes no --vault-id/],
        [["burn"], /Unknown v1-vault command/],
      ] as [string[], RegExp][]) {
        const result = await vault(...args);
        assert.equal(result.code, 1);
        assert.match(result.stderr, message);
      }
      const mixed = await runCli(["v1-proxy", "--vault", "--simulate-fraud", "--resume-channel", "1"]);
      assert.match(mixed.stderr, /--simulate-fraud, --resume-channel cannot be used with --vault/);
      const mistyped = await vault("status", "--vault-id", "1", "--vault-contract", "CNOTAVAULT");
      assert.match(mistyped.stderr, /Invalid mpp-vault contract ID/);
      const parity = await runCli(["check-voucher"]);
      assert.equal(parity.code, 0);
      assert.match(parity.stderr, /7 vault preimages & signatures/);
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      await rpcServer.close();
    }
  });
}

/**
 * Opens that collide: each takes the next number, so the ledger fails all but one with "outside of
 * the footprint". Only that confirmed failure may be sent again.
 */
async function testSimultaneousOpens(): Promise<void> {
  console.log("[Test 2c] Simultaneous opens: resend after a confirmed collision only...");
  const proto = StellarMppClient.prototype as unknown as {
    waitBeforeResend: (resend: number) => Promise<void>;
    getOpmlModel: StellarMppClient["getOpmlModel"];
  };
  const saved = { waitBeforeResend: proto.waitBeforeResend, getOpmlModel: proto.getOpmlModel };
  const origFetch = globalThis.fetch;
  const origSetTimeout = globalThis.setTimeout;
  const origStateDir = process.env.STARCAST_STATE_DIR;
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "starcast-collide-"));
  const gateway = await startTokenProbeGateway(TESTNET_DEFAULTS.tokenContractId);
  const sessions: MppChannelSession[] = [];
  let waits: number[] = [];
  proto.getOpmlModel = async (slot: number) => ({
    modelSlot: slot,
    modelId: "Qwen3-30B-A3B",
    numLayers: 48,
    dModel: 2048,
    quantScheme: 1,
    modelWeightsRootHex: TESTNET_DEFAULTS.defaultWeightsRoot,
    minStake: 100_000_000n,
  });

  /** Hashes of the unconfirmed opens on disk. */
  const pendingHashes = () => {
    const dir = resolvePendingOpenDir();
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir).filter((f) => /^[0-9a-f]{64}\.json$/.test(f)).map((f) => f.slice(0, 64));
  };
  let world = 0;
  /** A fresh wallet, state directory and chain. `sends` holds what was on disk at each broadcast. */
  const start = async (...failNext: FailReason[]) => {
    while (sessions.length) sessions.pop()!.retire();
    process.env.STARCAST_STATE_DIR = path.join(base, String(++world));
    waits = [];
    proto.waitBeforeResend = async (resend) => void waits.push(resend);
    const chain = new FakeVaultChain(Keypair.random());
    chain.failNext.push(...failNext);
    globalThis.fetch = (async (url: Parameters<typeof fetch>[0], init?: RequestInit) =>
      String(url).startsWith(VAULT_RPC_URL)
        ? Response.json(chain.rpc(JSON.parse(String(init?.body))))
        : origFetch(url, init)) as typeof fetch;
    const sends: { hash: string; sequence: bigint; onDisk: string[] }[] = [];
    chain.onSend = (hash, sequence) => sends.push({ hash, sequence, onDisk: pendingHashes() });
    const logs: string[] = [];
    const session = await MppChannelSession.init({
      providerUrl: gateway.url,
      budgetUsdc: 2,
      walletSecret: Keypair.random().secret(),
      networkOverrides: { rpcUrl: VAULT_RPC_URL },
      logger: (line) => logs.push(line),
    });
    sessions.push(session);
    return { chain, session, sends, logs };
  };
  const failedWith = (outcome: string, pattern: RegExp) => (err: unknown) => {
    assert.ok(err instanceof SorobanCallError, String(err));
    assert.equal(err.outcome, outcome, err.message);
    assert.match(err.message, pattern);
    return true;
  };

  try {
    // 2c-a. The waits: at least a second, up to 10 s more each time.
    assert.equal(MAX_SENDS, 6);
    assert.deepEqual([1, 2, 5].map((n) => resendDelayMs(n, () => 0)), [1_000, 1_000, 1_000]);
    assert.deepEqual([1, 2, 5].map((n) => resendDelayMs(n, () => 1)), [10_000, 20_000, 50_000]);

    // 2c-b. Only the footprint error counts, wherever the RPC reports it.
    for (const [reason, expected] of [
      ["footprint", true],
      ["footprint-in-meta", true],
      ["other-limit", false],
      ["contract-error", false],
      ["no-events", false],
    ] as const) {
      const raw = failedTransaction(5, "", reason);
      const parsed = {
        resultXdr: xdr.TransactionResult.fromXdr(raw.resultXdr, "base64"),
        resultMetaXdr: xdr.TransactionMeta.fromXdr(raw.resultMetaXdr, "base64"),
        diagnosticEventsXdr: raw.diagnosticEventsXdr?.map((e: string) => xdr.DiagnosticEvent.fromXdr(e, "base64")),
      } as unknown as rpc.Api.GetFailedTransactionResponse;
      assert.equal(failedOutsideFootprint(parsed), expected, reason);
    }

    // 2c-c. Two collisions, then success. The saved record is always the one being sent.
    {
      const { chain, session, sends, logs } = await start("footprint", "footprint-in-meta");
      assert.equal(await session.ensureOpen(), 7n);
      assert.deepEqual(chain.txs, ["open_channel"], "one deposit");
      assert.equal(sends.length, 3);
      assert.equal(new Set(sends.map((s) => s.hash)).size, 3, "each send is a new transaction");
      for (const { hash, onDisk } of sends) assert.deepEqual(onDisk, [hash], "the record follows the new hash before it is sent");
      // This RPC node never shows the failed transactions, but their sequence numbers are used up.
      assert.deepEqual(sends.map((s) => s.sequence - sends[0].sequence), [0n, 1n, 2n]);
      assert.deepEqual(waits, [1, 2]);
      assert.deepEqual(pendingHashes(), [], "nothing is left to recover");
      assert.match(logs.join("\n"), /Another buyer opened at the same moment, so nothing was deposited\. Trying again \(2 of 6\)/);
    }

    // 2c-d. An unknown outcome is never sent again, on the first try or on a resend. The saved
    // hash leads to the one deposit that was made.
    const unknown: Record<string, (chain: FakeVaultChain) => void> = {
      "lost sendTransaction reply": (chain) => {
        const { onSend } = chain;
        chain.onSend = (...sent) => {
          onSend!(...sent);
          chain.loseNextReply = chain.failNext.length === 0;
        };
      },
      "getTransaction error": (chain) => {
        chain.onRequest = (method) => {
          if (method === "getTransaction" && chain.txs.length) throw new Error("connection reset");
        };
      },
      "NOT_FOUND until the timeout": (chain) => {
        const rpcOf = chain.rpc.bind(chain);
        chain.rpc = (request) =>
          rpcOf(request.method === "getTransaction" && chain.txs.length ? { ...request, params: { hash: "" } } : request);
        // Poll without waiting; other timers (HTTP timeouts) keep their time.
        globalThis.setTimeout = ((fn: () => void, ms?: number) => origSetTimeout(fn, ms === 1_000 ? 0 : ms)) as typeof setTimeout;
      },
    };
    for (const [label, breakRpc] of Object.entries(unknown)) {
      for (const collisions of [0, 1]) {
        const { chain, session, sends } = await start(...Array<FailReason>(collisions).fill("footprint"));
        const { rpc: realRpc } = chain;
        breakRpc(chain);
        await assert.rejects(session.ensureOpen(), failedWith("unknown", /unknown|lookup failed|timed out/), label);
        globalThis.setTimeout = origSetTimeout;
        assert.equal(sends.length, collisions + 1, `${label}: not sent again`);
        assert.deepEqual(waits, collisions ? [1] : [], label);
        assert.deepEqual(pendingHashes(), [sends.at(-1)!.hash], `${label}: only the unknown transaction is kept`);

        chain.rpc = realRpc;
        chain.onRequest = undefined;
        const recovered = await session.stellar.lookupOpenChannelTx(sends.at(-1)!.hash);
        assert.deepEqual([recovered.status, chain.txs], ["SUCCESS", ["open_channel"]], label);
      }
    }

    // 2c-e. Every other failure is reported once, as before.
    for (const reason of ["contract-error", "other-limit", "no-events"] as const) {
      const { session, sends } = await start(reason);
      await assert.rejects(session.ensureOpen(), failedWith("failed", /call failed: txFailed/), reason);
      assert.deepEqual([sends.length, waits, pendingHashes()], [1, [], []], reason);
    }
    {
      const { chain, session, sends } = await start();
      const realRpc = chain.rpc.bind(chain);
      chain.rpc = (request) =>
        request.method === "sendTransaction"
          ? { jsonrpc: "2.0", id: request.id, result: { status: "TRY_AGAIN_LATER", hash: "", latestLedger: 1, latestLedgerCloseTime: "0" } }
          : realRpc(request);
      await assert.rejects(session.ensureOpen(), failedWith("rejected", /TRY_AGAIN_LATER/));
      assert.deepEqual([sends.length, waits], [0, []]);
    }

    // 2c-f. Giving up after the limit: a plain message, no record, and the next request may open again.
    {
      const { chain, session, sends } = await start(...Array<FailReason>(MAX_SENDS).fill("footprint"));
      await assert.rejects(session.ensureOpen(), (err: unknown) => {
        assert.ok(err instanceof SorobanCallError);
        assert.equal(err.outcome, "failed");
        assert.equal(
          err.message,
          "Many people are opening at once, and others got in first each time. Nothing was deposited. Try again in a minute.",
        );
        return true;
      });
      assert.equal(sends.length, MAX_SENDS);
      assert.deepEqual([waits, pendingHashes(), chain.txs], [[1, 2, 3, 4, 5], [], []]);
      assert.equal(await session.ensureOpen(), 7n);
    }

    // 2c-g. The RPC drops out during the wait: nothing was sent, so nothing is left to recover.
    {
      const { chain, session, sends } = await start("footprint");
      proto.waitBeforeResend = async () => {
        chain.onRequest = (method) => {
          if (method === "simulateTransaction") throw new Error("connection reset");
        };
      };
      await assert.rejects(session.ensureOpen(), failedWith("failed", /could not be sent again \(.*Nothing was deposited/));
      assert.deepEqual([sends.length, pendingHashes()], [1, []]);
    }

    // 2c-h. A proxy that is shutting down does not deposit after the wait.
    {
      const { session, sends } = await start("footprint");
      proto.waitBeforeResend = async () => session.cancelActiveTurn();
      await assert.rejects(session.ensureOpen(), /shutting down. Nothing was deposited/);
      assert.deepEqual([sends.length, pendingHashes()], [1, []]);
    }

    // Once a resend is out, a shutdown must not call it undone, even if the RPC names another hash.
    {
      const { chain, session, sends } = await start("footprint");
      const realRpc = chain.rpc.bind(chain);
      chain.rpc = (request) => {
        const answer = realRpc(request) as { result: NativeRecord };
        if (request.method === "sendTransaction" && sends.length === 2) {
          session.cancelActiveTurn();
          answer.result.hash = "f".repeat(64);
        }
        return answer;
      };
      globalThis.setTimeout = ((fn: () => void, ms?: number) => origSetTimeout(fn, ms === 1_000 ? 0 : ms)) as typeof setTimeout;
      await assert.rejects(session.ensureOpen(), failedWith("unknown", /timed out/));
      globalThis.setTimeout = origSetTimeout;
      assert.ok(pendingHashes().includes(sends[1].hash), "the sent transaction stays recoverable");
    }

    // 2c-i. Judge jobs are numbered the same way.
    {
      const { chain, session, sends } = await start("footprint");
      const submitted: (string | undefined)[][] = [];
      const { jobId } = await session.stellar.submitInference({
        workerAddress: TESTNET_DEFAULTS.defaultProviderAddress,
        modelSlot: 3,
        promptHashHex: "11".repeat(32),
        responseHashHex: "22".repeat(32),
        traceRootHex: "33".repeat(32),
        stakeStroops: 1n,
        signer: Keypair.random(),
        onSubmitted: (hash, _meta, replaces) => submitted.push([hash, replaces]),
      });
      assert.deepEqual([jobId, chain.txs], [7n, ["submit_inference"]]);
      assert.deepEqual(submitted, [[sends[0].hash, undefined], [sends[1].hash, sends[0].hash]]);
    }

    // 2c-j. Vaults: the checkpoint follows the resend, and an unknown resend is recovered, not repeated.
    await withVaultWorld(async ({ chain, open }) => {
      process.env.STARCAST_STATE_DIR = path.join(base, "vault");
      proto.getOpmlModel = saved.getOpmlModel;
      proto.waitBeforeResend = async () => {};
      const sends: [string, string[]][] = [];
      chain.onSend = (hash) => {
        const dir = resolveVaultStateDir();
        const files = fs.readdirSync(dir).filter((f) => f.endsWith(".json"));
        sends.push([hash, files.map((f) => JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")).pendingOpen?.txHash)]);
        chain.loseNextReply = sends.length === 2;
      };
      chain.failNext.push("footprint");
      const session = await open();
      await assert.rejects(session.ensureOpen(), /outcome is unknown/);
      assert.equal(sends.length, 2);
      for (const [hash, onDisk] of sends) assert.deepEqual(onDisk, [hash]);
      assert.equal(await session.ensureOpen(), 1n);
      assert.deepEqual([sends.length, chain.txs], [2, ["open_vault"]], "one deposit");
    });

    // 2c-k. A vault that is being closed while it waits deposits nothing, and says why it waited.
    await withVaultWorld(async ({ chain, open, logs }) => {
      process.env.STARCAST_STATE_DIR = path.join(base, "vault-closing");
      const session = await open();
      proto.waitBeforeResend = async () => void session.close();
      chain.failNext.push("footprint");
      await assert.rejects(session.ensureOpen(), isVaultError("vault_session_closed"));
      assert.deepEqual(chain.txs, []);
      assert.match(logs.join("\n"), /nothing was deposited\. Trying again \(2 of 6\)/);
      const dir = resolveVaultStateDir();
      for (const f of fs.readdirSync(dir).filter((name) => name.endsWith(".json")))
        assert.equal(JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")).pendingOpen ?? null, null);
    });
    console.log("  PASS: Simultaneous channel, vault and job opens retry safely!");
  } finally {
    for (const session of sessions) session.retire();
    Object.assign(proto, saved);
    globalThis.fetch = origFetch;
    globalThis.setTimeout = origSetTimeout;
    process.env.STARCAST_STATE_DIR = origStateDir;
    await gateway.close();
    fs.rmSync(base, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// Test 23: the relay's final charge (docs/SPEC.md, "Final charge for relay replies")
// ---------------------------------------------------------------------------

const CHARGE_MODEL = "gpt-6.2-sol";
const chargeChat = (extra: Partial<SessionTurnRequest> = {}): SessionTurnRequest => ({
  messages: [{ role: "user", content: "Explain rolling leases." }],
  maxTokens: 200,
  ...extra,
});

function testFinalChargeVectors(): void {
  const { cases } = JSON.parse(
    fs.readFileSync(path.join(ML_DIR, "testdata", "final-charge-vectors.json"), "utf8"),
  ) as { cases: any[] };
  assert.ok(cases.length >= 9);
  for (const c of cases) {
    const price = BigInt(c.price_per_token_stroops);
    assert.equal(usageRatesProblem(c.usage_rates, price), null, c.name);
    const got = computeFinalCharge({
      usageRates: c.usage_rates,
      usage: { ...c.usage, output_tokens: c.reported_output_tokens },
      pricePerTokenStroops: price,
      maxNewTokens: c.max_new_tokens,
      streamedUnits: c.streamed_units,
      remainingUnits: c.remaining_units_after_stream === null ? null : BigInt(c.remaining_units_after_stream),
    });
    assert.deepEqual(
      {
        long_prompt_applied: got.longPromptApplied,
        cost_stroops: Number(got.costStroops),
        units_before_cap: Number(got.unitsBeforeCap),
        units: Number(got.units),
        amount_stroops: Number(got.amountStroops),
      },
      c.expect,
      c.name,
    );
  }

  const rates: MppUsageRates = cases[0].usage_rates;
  const price = BigInt(cases[0].price_per_token_stroops);
  const long = rates.long_prompt!;
  const { long_prompt: _dropped, ...noLong } = rates;
  const unusable: unknown[] = [
    undefined,
    null,
    noLong,
    { ...rates, audio_stroops_per_1m: 1 },
    { ...rates, input_stroops_per_1m: 1.5 },
    { ...rates, input_stroops_per_1m: -1 },
    { ...rates, input_stroops_per_1m: "22000000" },
    { ...rates, output_stroops_per_1m: 2 ** 53 },
    { ...rates, output_stroops_per_1m: Number(price) * 1_000_000 + 1 },
    { ...rates, cache_write_stroops_per_1m: rates.output_stroops_per_1m + 1 },
    { ...rates, long_prompt: { over_tokens: 1 } },
    { ...rates, long_prompt: { ...long, input_stroops_per_1m: long.output_stroops_per_1m + 1 } },
    { ...rates, long_prompt: { ...long, output_stroops_per_1m: rates.output_stroops_per_1m * 10 + 1 } },
  ];
  for (const value of unusable) {
    assert.notEqual(usageRatesProblem(value, price), null, JSON.stringify(value));
  }
}

/** A stopped reply owes its charge like any other, and no check is any looser for it. */
function testFinalChargeValidator(stopped: boolean): void {
  const rates: MppUsageRates = {
    input_stroops_per_1m: 22_000_000,
    cache_read_stroops_per_1m: 1_100_000,
    cache_write_stroops_per_1m: 27_500_000,
    output_stroops_per_1m: 110_000_000,
    long_prompt: null,
  };
  const weightsRoot = "ab".repeat(32);
  const base = {
    priorTokens: 5n,
    maxNewTokens: 4000,
    pricePerTokenStroops: 110n,
    depositStroops: 5_000_000n,
    modelSlot: 3,
    weightsRoot,
    isUnverifiedRelay: true,
    finalCharge: { usageRates: rates, sentBytes: 100 },
  };
  const run = (
    change: (receipt: any) => void = () => {},
    options: Partial<typeof base> | { finalCharge: undefined } = {},
    words: string[] = ["Hello", " world"],
    replyLimit?: number,
  ) => {
    const validator = new StreamTurnValidator({ ...base, ...options });
    words.forEach((word, i) => {
      validator.validateToken({
        stream_id: "s1",
        seq: i + 1,
        token_text: word,
        turn_tokens: i + 1,
        cumulative_tokens: 6 + i,
        cumulative_amount_stroops: (6 + i) * 110,
        elapsed_ms: 1,
        in_think: false,
        needs_voucher: false,
      });
    });
    // 11 input, 14 cached and 3000 output tokens cost 330258 units; two were paid while streaming.
    const receipt: any = {
      stream_id: "s1",
      channel_id: 1,
      model_slot: 3,
      weights_root: weightsRoot,
      response_hash: computeCanonicalResponseHash(words.join(""), []),
      trace_root: "dd".repeat(32),
      stopped,
      turn_tokens: 2,
      turn_amount_stroops: 330_330,
      tokens_streamed: 3008,
      channel_cumulative_tokens: 3008,
      channel_cumulative_amount_stroops: 330_880,
      cumulative_amount_stroops: 330_880,
      final_charge: {
        units: 3001,
        amount_stroops: 330_110,
        cost_stroops: 330_258,
        streamed_cumulative_tokens: 7,
        streamed_cumulative_amount_stroops: 770,
        usage: {
          input_tokens: 11,
          cache_read_tokens: 14,
          cache_write_tokens: 0,
          output_tokens: 3000,
          hidden_thinking_tokens: 2998,
        },
        usage_rates: { ...rates },
        long_prompt_applied: false,
      },
    };
    change(receipt);
    return validator.validateReceipt(receipt, "s1", { replyLimit, clientAborted: stopped });
  };

  const honest = run();
  assert.ok(honest.finalCharge?.pay, JSON.stringify(honest.finalCharge, (_k, v) => String(v)));
  assert.deepEqual([honest.expectedCumTokens, honest.expectedCumAmount], [7n, 770n]);
  assert.deepEqual(voucherTotals(honest), honest.finalCharge);
  assert.deepEqual([honest.finalCharge.cumTokens, honest.finalCharge.cumAmount], [3008n, 330_880n]);
  assert.equal(honest.finalCharge.turnAmountStroops, 330_330n);

  const addUnits = (r: any, units: number) => {
    r.final_charge.units += units;
    r.final_charge.amount_stroops += units * 110;
    r.turn_amount_stroops += units * 110;
    r.tokens_streamed += units;
    r.channel_cumulative_tokens += units;
    r.channel_cumulative_amount_stroops += units * 110;
    r.cumulative_amount_stroops += units * 110;
  };
  const declined = (reason: RegExp, ...args: Parameters<typeof run>) => {
    const result = run(...args);
    assert.equal(result.finalCharge?.pay, false, String(reason));
    assert.match((result.finalCharge as { reason: string }).reason, reason);
    assert.deepEqual(voucherTotals(result), { cumTokens: 7n, cumAmount: 770n }, String(reason));
  };
  declined(/more input tokens/, (r) => (r.final_charge.usage.input_tokens = 1_200));
  declined(/more output tokens/, (r) => (r.final_charge.usage.output_tokens = 4_001));
  declined(/more output tokens/, undefined, {}, undefined, 2_999);
  declined(/more hidden thinking/, (r) => (r.final_charge.usage.hidden_thinking_tokens = 3_001));
  declined(/not agreed to/, (r) => (r.final_charge.usage_rates.output_stroops_per_1m += 1));
  declined(/cost does not match/, (r) => (r.final_charge.cost_stroops += 1));
  declined(/cost does not match/, (r) => (r.final_charge.long_prompt_applied = true));
  declined(/at most 3001 are owed/, (r) => addUnits(r, 1));
  declined(/not its units times the price/, (r) => (r.final_charge.amount_stroops += 1));
  declined(/streamed totals differ/, (r) => (r.final_charge.streamed_cumulative_tokens += 1));
  declined(/streamed totals differ/, (r) => (r.final_charge.streamed_cumulative_amount_stroops += 110));
  declined(/totals are not the streamed totals plus/, (r) => (r.channel_cumulative_amount_stroops += 110));
  declined(/totals are not the streamed totals plus/, (r) => (r.turn_amount_stroops += 110));
  declined(/at most 83 are owed/, undefined, { depositStroops: 10_000n });
  declined(/verified host/, undefined, { isUnverifiedRelay: false });
  declined(/did not agree/, undefined, { finalCharge: undefined });
  declined(/malformed/, (r) => (r.final_charge.units = -1));
  declined(/malformed/, (r) => delete r.final_charge.usage);
  declined(/malformed/, (r) => (r.final_charge = 7));

  // A relay's root changes with its model list, its slot does not.
  assert.ok(run((r) => (r.weights_root = "cd".repeat(32))).finalCharge?.pay);
  assert.throws(() => run((r) => (r.model_slot = 4)), /not the verified model/);

  // Fewer units than are owed, or none, are paid as asked.
  const less = run((r) => addUnits(r, -3001));
  assert.ok(less.finalCharge?.pay);
  assert.deepEqual(voucherTotals(less).cumAmount, 770n);

  // Without a charge the totals are held to what was streamed, as before.
  assert.throws(() => run((r) => delete r.final_charge), /does not match expected/);
  const uncharged = run((r) => {
    addUnits(r, -3001);
    delete r.final_charge;
  });
  assert.equal(uncharged.finalCharge, undefined);
  assert.deepEqual(voucherTotals(uncharged), { cumTokens: 7n, cumAmount: 770n });
  // A wrong streamed part still throws, charge or not.
  assert.throws(() => run((r) => (r.turn_tokens = 3)), /turn_tokens/);
  assert.throws(() => run((r) => (r.response_hash = "ee".repeat(32))), /response_hash/);
  assert.throws(() => run(undefined, { depositStroops: 700n }), /exceeds/);

  // Thinking only: nothing visible, still owed. 10 input and 100 output tokens cost 11220 units.
  const silent = run(
    (r) => {
      r.turn_tokens = 0;
      r.turn_amount_stroops = 11_220;
      r.tokens_streamed = r.channel_cumulative_tokens = 107;
      r.channel_cumulative_amount_stroops = r.cumulative_amount_stroops = 11_770;
      Object.assign(r.final_charge, {
        units: 102,
        amount_stroops: 11_220,
        cost_stroops: 11_220,
        streamed_cumulative_tokens: 5,
        streamed_cumulative_amount_stroops: 550,
        usage: {
          input_tokens: 10,
          cache_read_tokens: 0,
          cache_write_tokens: 0,
          output_tokens: 100,
          hidden_thinking_tokens: 100,
        },
      });
    },
    {},
    [],
  );
  assert.ok(silent.finalCharge?.pay);
  assert.deepEqual([silent.expectedCumAmount, silent.finalCharge.cumAmount], [550n, 11_770n]);
}

interface TapRequest {
  path: string;
  body: any;
  status?: number;
  headers?: Record<string, string>;
}

/**
 * A relay reached through a man in the middle, which records what the client sends and can change
 * what it gets back.
 */
async function startRelayTap(
  target: string,
  restart: (env: Record<string, string>) => Promise<void> = async () => {},
) {
  const state = {
    info: null as ((info: any) => void) | null,
    receipt: null as ((receipt: any) => void) | null,
    /**
     * `drop` cuts the connection where the receipt would be; `end` closes the stream there. `leave`
     * cuts it at once and on both sides, so the relay sees its reader go.
     */
    cut: null as "drop" | "end" | "leave" | null,
    /** Forward only this many pieces, then cut the stream as `cut` says. */
    keep: null as number | null,
    /** Let the relay finish the next reply, and lose all of it: not even `meta` arrives. */
    swallow: false,
    /** Send the next request to the relay twice, and pass on only the second answer. */
    resend: false,
    /** As `resend`, but the second copy goes out while the first one is being answered. */
    resendEarly: false,
    /**
     * Lose the next request before it reaches the relay, or all of its reply. The relay doesn't see
     * that the connection for a reply broke until `reveal`.
     */
    lose: null as "request" | "reply" | null,
    noReceiptLookup: false,
    /** Say that the channel's last reply is still being streamed. */
    staysActive: false,
    /** Change receipts that are fetched afterwards. */
    lookup: null as ((receipt: any) => void) | null,
    /** Fail this many final vouchers before they reach the relay. */
    loseVouchers: 0,
    refuseStream: null as { status: number; json: unknown; once?: boolean } | null,
    refuseRelease: false,
  };
  const unseen: AbortController[] = [];
  const requests: TapRequest[] = [];
  const receipts: any[] = [];
  const metas: any[] = [];
  const handle = async (req: http.IncomingMessage, res: http.ServerResponse) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const raw = Buffer.concat(chunks).toString("utf8");
    const record: TapRequest = { path: req.url ?? "", body: raw ? JSON.parse(raw) : undefined };
    requests.push(record);
    const paid = record.path === "/api/mpp/stream" && (record.body.channel_id ?? record.body.vault_lease) !== undefined;
    const answer = (status: number, json: unknown) => {
      record.status = status;
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(json));
    };
    if (paid && state.refuseStream) {
      const { status, json, once } = state.refuseStream;
      if (once) state.refuseStream = null;
      return answer(status, json);
    }
    if (record.path === "/api/mpp/receipt" && state.noReceiptLookup) return answer(404, { detail: "none" });
    if (record.path === "/api/mpp/lease/release" && state.refuseRelease) return answer(502, { detail: "Bad gateway" });
    if (record.path === "/api/mpp/voucher" && state.loseVouchers > 0 && !/^0{64}$/.test(record.body.trace_root_hex)) {
      state.loseVouchers -= 1;
      return void req.socket.destroy();
    }
    const headers = Object.fromEntries(
      Object.entries(req.headers).filter(([k]) => /^(content-type|accept|authorization|x-.*)$/.test(k)),
    ) as Record<string, string>;
    record.headers = headers;
    const gone = new AbortController();
    res.on("close", () => gone.abort());
    const forward = ({ signal } = gone) =>
      fetch(`${target}${record.path}`, { method: req.method, headers, signal, ...(raw ? { body: raw } : {}) });
    if (paid && (state.lose || state.resendEarly)) {
      const { lose } = state;
      Object.assign(state, { lose: null, resendEarly: false });
      if (lose !== "request") {
        const connection = new AbortController();
        const reply = await forward(connection);
        record.status = reply.status;
        metas.push({ stream_id: reply.headers.get("x-mpp-stream-id") });
        reply.text().catch(() => undefined);
        unseen.push(connection);
      }
      if (lose) return void req.socket.destroy();
    }
    if (paid && state.resend) {
      state.resend = false;
      const frame = (await (await forward()).text()).split("\n\n").find((f) => f.startsWith("event: receipt"))!;
      receipts.push(JSON.parse(frame.slice(frame.indexOf("data: ") + 6)));
    }
    const upstream = await forward();
    record.status = upstream.status;
    const type = upstream.headers.get("content-type") ?? "";
    if (!type.startsWith("text/event-stream")) {
      const text = await upstream.text();
      if (record.path === "/api/mpp/info" && state.info) {
        const info = JSON.parse(text);
        state.info(info);
        return answer(upstream.status, info);
      }
      if (record.path === "/api/mpp/receipt" && state.lookup && upstream.ok) {
        const receipt = JSON.parse(text);
        state.lookup(receipt);
        return answer(upstream.status, receipt);
      }
      if (record.path.startsWith("/api/mpp/channel/") && state.staysActive) {
        return answer(upstream.status, { ...JSON.parse(text), active_stream: true });
      }
      res.writeHead(upstream.status, { "Content-Type": type || "application/json" });
      return void res.end(text);
    }
    if (paid && state.swallow) {
      state.swallow = false;
      const frame = (await upstream.text()).split("\n\n").find((f) => f.startsWith("event: receipt"))!;
      receipts.push(JSON.parse(frame.slice(frame.indexOf("data: ") + 6)));
      return void req.socket.destroy();
    }
    res.writeHead(200, {
      "Content-Type": type,
      "x-mpp-stream-id": upstream.headers.get("x-mpp-stream-id") ?? "",
    });
    const decoder = new TextDecoder();
    let buffer = "";
    let cut: typeof state.cut = null;
    let pieces = 0;
    for await (const chunk of upstream.body as unknown as AsyncIterable<Uint8Array>) {
      buffer += decoder.decode(chunk, { stream: true });
      let end: number;
      while ((end = buffer.indexOf("\n\n")) !== -1) {
        let frame = buffer.slice(0, end + 2);
        buffer = buffer.slice(end + 2);
        if (frame.startsWith("event: token") && state.keep !== null && pieces++ >= state.keep) cut = state.cut;
        if (frame.startsWith("event: meta")) metas.push(JSON.parse(frame.slice(frame.indexOf("data: ") + 6)));
        if (frame.startsWith("event: receipt")) {
          const receipt = JSON.parse(frame.slice(frame.indexOf("data: ") + 6));
          state.receipt?.(receipt);
          receipts.push(receipt);
          frame = `event: receipt\ndata: ${JSON.stringify(receipt)}\n\n`;
          cut = state.cut;
        }
        if (cut === "leave") return void req.socket.destroy();
        if (!cut) res.write(frame);
      }
    }
    if (cut === "drop") res.write(": cut\n\n", () => setTimeout(() => req.socket.destroy(), 50));
    else res.end();
  };
  const server = http.createServer((req, res) => void handle(req, res).catch(() => res.destroy()));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const to = (wanted: string) => requests.filter((r) => r.path === wanted);
  return {
    url: `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`,
    target,
    state,
    /** Start the relay again with other settings. It has forgotten every channel, lease and reply. */
    restart,
    /** Let the relay see that connections broke. */
    reveal: () => unseen.splice(0).forEach((connection) => connection.abort()),
    receipts,
    metas,
    to,
    /** Stream requests that pay, i.e. without the discovery probes. */
    streams: () => to("/api/mpp/stream").filter((r) => (r.body.channel_id ?? r.body.vault_lease) !== undefined),
    finalVouchers: () => to("/api/mpp/voucher").filter((r) => !/^0{64}$/.test(r.body.trace_root_hex)),
    close: async () => {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

type RelayTap = Awaited<ReturnType<typeof startRelayTap>>;

/** Run `test` against a fresh mock relay with per-model prices and the final charge switched on. */
async function withChargingRelay(
  env: Record<string, string>,
  test: (tap: RelayTap) => Promise<void>,
  app = "bedrock_relay_server",
): Promise<void> {
  const port = await getFreePort();
  const url = `http://127.0.0.1:${port}`;
  const inherited = Object.entries(process.env).filter(([k]) => !/^(MPP|VAULT|STARCAST)_/.test(k));
  const start = (more: Record<string, string> = {}) => spawn(
    findPython(),
    ["-m", "uvicorn", `${app}:app`, "--host", "127.0.0.1", "--port", String(port)],
    {
      cwd: ML_DIR,
      env: {
        ...Object.fromEntries(inherited),
        MPP_MOCK_MODE: "1",
        MPP_MOCK_TOKEN_DELAY_MS: "1",
        MPP_DYNAMIC_PRICING: "1",
        MPP_FINAL_CHARGE: "optional",
        MPP_MOCK_HIDDEN_THINKING_TOKENS: "50",
        STARCAST_BEDROCK_ENABLED: "0",
        STARCAST_DIRECT_PROVIDERS: "openai,deepseek",
        OPENAI_API_KEY: "sk-test-openai",
        DEEPSEEK_API_KEY: "sk-test-deepseek",
        // Mock mode asks no provider. If it ever did, the request would stay on this computer.
        OPENAI_BASE_URL: "http://127.0.0.1:9/v1",
        DEEPSEEK_BASE_URL: "http://127.0.0.1:9/v1",
        XAI_BASE_URL: "http://127.0.0.1:9/v1",
        STARCAST_STATE_DIR: process.env.STARCAST_STATE_DIR ?? "",
        ...env,
        ...more,
      },
      stdio: ["ignore", "ignore", "pipe"],
    },
  );
  let relay = start();
  const ready = async () => {
    let stderr = "";
    relay.stderr!.on("data", (d) => (stderr = (stderr + String(d)).slice(-4_000)));
    await waitForServer(url).catch((err) => {
      throw new Error(`${String(err)}\n${stderr}`);
    });
  };
  const restart = async (more: Record<string, string>) => {
    const ended = new Promise((resolve) => relay.once("exit", resolve));
    relay.kill();
    await ended;
    relay = start(more);
    await ready();
  };
  let tap: RelayTap | null = null;
  try {
    await ready();
    tap = await startRelayTap(url, restart);
    await test(tap);
  } finally {
    await tap?.close();
    relay.kill();
  }
}

async function openCharged(tap: RelayTap, extra: Record<string, unknown> = {}) {
  const logs: string[] = [];
  const session = await MppChannelSession.init({
    providerUrl: tap.url,
    budgetUsdc: 0.5,
    noOnchain: true,
    defaultModel: CHARGE_MODEL,
    logger: (line) => logs.push(line),
    ...extra,
  });
  return { session, logs };
}

/** A relay that asks for `extra` units more than it is owed, with totals to match. */
const inflateCharge = (extra: number) => (receipt: any) => {
  const charge = receipt.final_charge;
  const more = extra * (charge.amount_stroops / charge.units);
  charge.units += extra;
  charge.amount_stroops += more;
  receipt.turn_amount_stroops += more;
  receipt.cumulative_amount_stroops += more;
  receipt.tokens_streamed += extra;
  for (const kind of ["channel", "lease"]) {
    if (receipt[`${kind}_cumulative_tokens`] === undefined) continue;
    receipt[`${kind}_cumulative_tokens`] += extra;
    receipt[`${kind}_cumulative_amount_stroops`] += more;
  }
};

/** Change the relay's description of itself on the first read only. */
const firstRead = (change: (info: any) => void) => {
  let done = false;
  return (info: any) => {
    if (!done) change(info);
    done = true;
  };
};

async function testChargePaidOnChannel(): Promise<void> {
  await withChargingRelay({}, async (tap) => {
    // Small enough that the budget, not the request, limits the reply.
    const { session } = await openCharged(tap, { budgetUsdc: 0.004 });
    const first = await session.runTurn(chargeChat({ maxTokens: 2_000 }));
    const sent = tap.streams()[0].body;
    // Agreeing to a charge on a channel takes the channel key's signature.
    assert.match(tap.streams()[0].headers!["x-mpp-signature"], /^[0-9a-f]{128}$/);
    const info = await fetchMppInfo(tap.url);
    assert.deepEqual(sent.usage_rates, info.models!.find((m) => m.id === CHARGE_MODEL)!.usage_rates);
    // Both sides set the same input aside.
    assert.ok(sent.max_new_tokens < 2_000);
    assert.equal(tap.metas[0].max_new_tokens, sent.max_new_tokens);
    const reserve = inputReserve(BigInt(sent.price_per_token_stroops), sent.usage_rates, sentInputBytes(chargeChat()));
    assert.equal(sent.max_new_tokens, affordableReplyTokens(reserve, 40_000n));

    assert.ok(first.finalCharge?.pay, JSON.stringify(tap.receipts[0]));
    const charge = first.receipt.final_charge!;
    assert.ok(charge.units > 0);
    assert.equal(charge.usage.hidden_thinking_tokens, 50);
    const full = BigInt(first.receipt.cumulative_amount_stroops);
    assert.equal(first.turn.cumulativeAmountStroops, full);
    assert.equal(tap.finalVouchers()[0].body.cumulative_amount_stroops, Number(full));
    assert.equal(tap.finalVouchers()[0].status, 200);

    const second = await session.runTurn(chargeChat({ maxTokens: 8 }));
    assert.ok(second.finalCharge?.pay);
    assert.equal(tap.streams()[1].body.expected_prior_channel_tokens, first.turn.cumulativeTokens);
    const closed = await session.close();
    assert.equal(closed.usageAmountStroops, second.turn.cumulativeAmountStroops);
  });
}

async function testUnusableRatesAndOldRelays(): Promise<void> {
  const priced = (info: any) => {
    for (const model of info.models) model.usage_rates.output_stroops_per_1m = 10 ** 12;
  };
  await withChargingRelay({}, async (tap) => {
    tap.state.info = priced;
    const { session, logs } = await openCharged(tap);
    const reply = await session.runTurn(chargeChat({ maxTokens: 8 }));
    await session.runTurn(chargeChat({ maxTokens: 8 }));
    assert.equal(reply.finalCharge, undefined);
    assert.ok(tap.streams().every((r) => !("usage_rates" in r.body)));
    assert.equal(logs.filter((l) => l.includes("Not agreeing to the final charge")).length, 1);
    await session.close();
  });
  await withChargingRelay({ MPP_FINAL_CHARGE: "required" }, async (tap) => {
    tap.state.info = priced;
    const { session } = await openCharged(tap);
    await assert.rejects(session.runTurn(chargeChat()), /requires a final charge that cannot be agreed to/);
    assert.equal(tap.streams().length, 0);
    await session.close();
  });
  // A relay from before the final charge says nothing about it.
  await withChargingRelay({ MPP_FINAL_CHARGE: "off" }, async (tap) => {
    tap.state.info = (info) => {
      delete info.final_charge;
      for (const model of info.models) delete model.usage_rates;
    };
    const { session } = await openCharged(tap, { budgetUsdc: 0.004 });
    const reply = await session.runTurn(chargeChat({ maxTokens: 2_000 }));
    const sent = tap.streams()[0].body;
    assert.ok(!("usage_rates" in sent));
    assert.ok(!("x-mpp-signature" in tap.streams()[0].headers!));
    assert.equal(sent.max_new_tokens, Math.floor(40_000 / sent.price_per_token_stroops));
    assert.equal(reply.finalCharge, undefined);
    assert.equal(reply.turn.cumulativeTokens, reply.turn.turnTokens);
    await session.close();
  });
}

async function testChargeDeclinedOnChannel(): Promise<void> {
  await withChargingRelay({}, async (tap) => {
    const wallet = Keypair.random().secret();
    const { session, logs } = await openCharged(tap, { walletSecret: wallet });
    tap.state.receipt = inflateCharge(5);
    const reply = await session.runTurn(chargeChat({ maxTokens: 20 }));
    assert.ok(reply.fullText.length > 0);
    assert.equal(reply.finalCharge?.pay, false);
    const streamed = reply.receipt.final_charge!.streamed_cumulative_amount_stroops;
    const voucher = tap.finalVouchers().at(-1)!;
    assert.deepEqual([voucher.body.cumulative_amount_stroops, voucher.status], [streamed, 200]);
    assert.equal(reply.turn.cumulativeAmountStroops, BigInt(streamed));
    assert.ok(logs.some((l) => l.includes("Declined the final charge")));

    await assert.rejects(session.runTurn(chargeChat()), /not paid again in this session/);
    assert.equal(tap.streams().length, 1);
    const closed = await session.close();
    assert.equal(closed.usageAmountStroops, BigInt(streamed));

    // The relay still counts the charge as owed by this key, and says so.
    tap.state.receipt = null;
    const again = await openCharged(tap, { walletSecret: wallet });
    const vouchers = tap.finalVouchers().length;
    await assert.rejects(again.session.runTurn(chargeChat()), (err: Error) => {
      assert.match(err.message, /final charge is paid, and nothing was signed/);
      assert.match(err.message, /Unpaid: 0\.\d{7} USDC for stream /);
      return true;
    });
    assert.equal(tap.streams().length, 2, "no retry");
    assert.equal(tap.finalVouchers().length, vouchers);
    await again.session.close();
  });
}

async function testChargeTermsChangedOnChannel(): Promise<void> {
  await withChargingRelay({ MPP_FINAL_CHARGE: "required" }, async (tap) => {
    tap.state.info = firstRead((info) => {
      for (const model of info.models) model.usage_rates.input_stroops_per_1m -= 1;
    });
    const { session, logs } = await openCharged(tap);
    const reply = await session.runTurn(chargeChat({ maxTokens: 8 }));
    assert.ok(reply.finalCharge?.pay);
    assert.deepEqual(tap.streams().map((r) => r.status), [402, 200]);
    assert.ok(logs.some((l) => l.includes("changed its rates")));
    await session.close();
  });
  await withChargingRelay({ MPP_FINAL_CHARGE: "required" }, async (tap) => {
    tap.state.info = firstRead((info) => (info.final_charge = "off"));
    const { session } = await openCharged(tap);
    await assert.rejects(session.runTurn(chargeChat()), /only serves clients that agree to its final charge/);
    assert.equal(tap.streams().length, 1, "no retry");
    assert.equal(tap.finalVouchers().length, 0);
    assert.ok((await session.runTurn(chargeChat({ maxTokens: 8 }))).finalCharge?.pay);
    await session.close();
  });
}

async function testChargeLostMessagesOnChannel(): Promise<void> {
  for (const cut of ["drop", "end"] as const) {
    await withChargingRelay({}, async (tap) => {
      const { session } = await openCharged(tap);
      tap.state.cut = cut;
      const reply = await session.runTurn(chargeChat({ maxTokens: 20 }));
      assert.ok(reply.finalCharge?.pay, cut);
      assert.equal(tap.to("/api/mpp/receipt").length, 1);
      assert.equal(tap.finalVouchers().at(-1)!.body.cumulative_amount_stroops, tap.receipts[0].cumulative_amount_stroops);
      await session.close();
    });
  }
  await withChargingRelay({}, async (tap) => {
    // No receipt to be had: the streamed total is agreed with the gateway, as before.
    const { session } = await openCharged(tap);
    tap.state.cut = "drop";
    tap.state.noReceiptLookup = true;
    await assert.rejects(session.runTurn(chargeChat({ maxTokens: 20 })));
    assert.equal(tap.to("/api/mpp/receipt").length, 2, "retried once");
    assert.equal(tap.finalVouchers().length, 0);
    const streamed = tap.receipts[0].final_charge.streamed_cumulative_amount_stroops;
    assert.equal((await session.close()).usageAmountStroops, BigInt(streamed));
  });
  await withChargingRelay({ MPP_MOCK_TOKEN_DELAY_MS: "30" }, async (tap) => {
    // A reply the user cancelled is not looked up.
    const { session } = await openCharged(tap);
    const abort = new AbortController();
    tap.state.cut = "end";
    await assert.rejects(session.runTurn(chargeChat({ signal: abort.signal }), { onToken: () => abort.abort() }));
    assert.equal(tap.to("/api/mpp/receipt").length, 0);
    await session.close();
  });
  await withChargingRelay({}, async (tap) => {
    // A voucher lost on the way goes again before the next reply.
    const { session } = await openCharged(tap);
    tap.state.loseVouchers = 2;
    const first = await session.runTurn(chargeChat({ maxTokens: 20 }));
    assert.ok(first.finalCharge?.pay);
    const second = await session.runTurn(chargeChat({ maxTokens: 8 }));
    assert.ok(second.finalCharge?.pay);
    assert.equal(tap.streams()[1].body.prior_voucher.cumulative_amount_stroops, first.receipt.cumulative_amount_stroops);
    await session.close();
  });
}

/** A relay that counts `extra` pieces more than it sent, with totals to match. */
const inflatePieces = (extra: number) => (receipt: any) => {
  const more = extra * (receipt.final_charge.amount_stroops / receipt.final_charge.units);
  receipt.turn_tokens += extra;
  receipt.tokens_streamed += extra;
  receipt.turn_amount_stroops += more;
  receipt.cumulative_amount_stroops += more;
  receipt.final_charge.streamed_cumulative_tokens += extra;
  receipt.final_charge.streamed_cumulative_amount_stroops += more;
  for (const kind of ["channel", "lease"]) {
    if (receipt[`${kind}_cumulative_tokens`] === undefined) continue;
    receipt[`${kind}_cumulative_tokens`] += extra;
    receipt[`${kind}_cumulative_amount_stroops`] += more;
  }
};

/** Lose the stream after `keep` pieces; the rest, and the receipt, never arrive. */
const loseAfter = (tap: RelayTap, keep: number | null, cut: "drop" | "leave" = "drop") => {
  tap.state.keep = keep;
  tap.state.cut = keep === null ? null : cut;
};

const weatherChat = () =>
  chargeChat({
    maxTokens: 64,
    tools: [
      {
        type: "function",
        function: {
          name: "get_weather",
          parameters: { type: "object", properties: { city: { type: "string" } }, required: ["city"] },
        },
      },
    ],
    toolChoice: "required",
  });

/** Collect a reply as the proxy does, from the events alone. */
const collector = () => {
  const got = { text: "", name: "", args: "" };
  const onToken = (t: MppTokenEvent) => {
    got.text += t.token_text;
    got.name += t.tool_call_delta?.function?.name ?? "";
    got.args += t.tool_call_delta?.function?.arguments ?? "";
  };
  return { got, onToken };
};

async function testChargeMissedPieces(): Promise<void> {
  // A cut inside the thinking: the rest of it is not passed on as answer.
  const events = missedTokenEvents(
    { text: "ink.\n\nAnswer", toolCalls: [] },
    { full_text: "Think.\n\nAnswer", think_text: "Think.", answer_text: "Answer" } as MppReceiptEvent,
  );
  assert.deepEqual(events.map((e) => [e.token_text, e.in_think]), [["ink.", true], ["\n\nAnswer", false]]);
  await withChargingRelay({}, async (tap) => {
    const { session } = await openCharged(tap);
    for (const [request, keep] of [[chargeChat({ maxTokens: 22 }), 5], [weatherChat(), 1]] as const) {
      loseAfter(tap, keep);
      const { got, onToken } = collector();
      const reply = await session.runTurn(request, { onToken });
      const receipt = tap.receipts.at(-1);
      assert.ok(receipt.turn_tokens > keep);
      assert.ok(reply.finalCharge?.pay);
      assert.equal(reply.turn.turnTokens, receipt.turn_tokens);
      assert.equal(reply.fullText, receipt.full_text);
      assert.equal(got.text.trim(), receipt.full_text);
      const calls = receipt.tool_calls ?? [];
      assert.equal(got.name, calls.map((c: any) => c.function.name).join(""));
      assert.equal(got.args, calls.map((c: any) => c.function.arguments).join(""));
      assert.deepEqual(reply.toolCalls, calls);
      assert.equal(tap.finalVouchers().at(-1)!.body.cumulative_amount_stroops, receipt.cumulative_amount_stroops);
    }
    loseAfter(tap, null);
    assert.ok((await session.runTurn(chargeChat({ maxTokens: 8 }))).finalCharge?.pay);
    assert.deepEqual(tap.streams().map((r) => r.status), [200, 200, 200]);
    await session.close();
  });
}

async function testChargeInflatedRecovery(): Promise<void> {
  const cheats: Array<[number, (receipt: any) => void, RegExp]> = [
    [22, inflatePieces(5), /more pieces than the reply limit/],
    [4_000, inflatePieces(1_000), /more pieces than its reply holds/],
    [22, (r) => (r.full_text = `Not ${r.full_text}`), /does not begin with what arrived/],
    // Passes the rules for missed pieces and fails a later check, which leaves nothing taken over.
    [22, (r) => (r.response_hash = "11".repeat(32)), /response_hash does not match/],
  ];
  for (const [maxTokens, cheat, why] of cheats) {
    await withChargingRelay({}, async (tap) => {
      const { session } = await openCharged(tap);
      loseAfter(tap, 5);
      tap.state.lookup = cheat;
      const { got, onToken } = collector();
      await assert.rejects(session.runTurn(chargeChat({ maxTokens }), { onToken }), why);
      assert.equal(tap.finalVouchers().length, 0);
      const price = tap.streams()[0].body.price_per_token_stroops;
      for (const voucher of tap.to("/api/mpp/voucher")) {
        assert.ok(voucher.body.cumulative_amount_stroops <= 5 * price);
      }
      assert.ok(got.text.length < tap.receipts[0].full_text.length / 2, "nothing of a refused reply is passed on");
      loseAfter(tap, null);
      await assert.rejects(session.runTurn(chargeChat()));
      assert.equal(tap.streams().length, 1);
      assert.equal(tap.finalVouchers().length, 0);
    });
  }
}

/** Lose the last piece and the receipt, so that the reply ends here with its charge owed. */
async function oweACharge(tap: RelayTap, run: () => Promise<unknown>): Promise<any> {
  loseAfter(tap, 21);
  tap.state.noReceiptLookup = true;
  await assert.rejects(run());
  loseAfter(tap, null);
  tap.state.noReceiptLookup = false;
  return tap.receipts.at(-1);
}

async function testChargeOwedOnChannel(): Promise<void> {
  await withChargingRelay({}, async (tap) => {
    const { session, logs } = await openCharged(tap);
    const owed = await oweACharge(tap, () => session.runTurn(chargeChat({ maxTokens: 22 })));
    assert.equal(tap.finalVouchers().length, 0);
    const next = await session.runTurn(chargeChat({ maxTokens: 8 }));
    assert.ok(next.finalCharge?.pay);
    assert.deepEqual(tap.streams().map((r) => r.status), [200, 402, 200]);
    const [paid] = tap.finalVouchers();
    assert.deepEqual([paid.body.cumulative_amount_stroops, paid.status], [owed.cumulative_amount_stroops, 200]);
    assert.ok(logs.some((l) => l.includes("still owed")));
    await session.close();
  });
  await withChargingRelay({}, async (tap) => {
    // Stopping on the last piece is too late: the reply was settled before that piece was sent.
    const { session } = await openCharged(tap);
    const abort = new AbortController();
    let seen = 0;
    loseAfter(tap, 21);
    await assert.rejects(
      session.runTurn(chargeChat({ maxTokens: 22, signal: abort.signal }), {
        onToken: () => ++seen === 21 && abort.abort(),
      }),
    );
    loseAfter(tap, null);
    assert.equal(tap.to("/api/mpp/receipt").length, 0);
    assert.ok((await session.runTurn(chargeChat({ maxTokens: 8 }))).finalCharge?.pay);
    assert.deepEqual(tap.streams().map((r) => r.status), [200, 402, 200]);
    await session.close();
  });
  await withChargingRelay({}, async (tap) => {
    // The receipt of the owed reply does not check out: nothing is signed, and the relay is dropped.
    const { session } = await openCharged(tap);
    await oweACharge(tap, () => session.runTurn(chargeChat({ maxTokens: 22 })));
    tap.state.lookup = inflatePieces(5);
    await assert.rejects(session.runTurn(chargeChat()), /cannot be paid: .*more pieces than the reply limit/);
    await assert.rejects(session.runTurn(chargeChat()), /not paid again in this session/);
    assert.equal(tap.finalVouchers().length, 0);
    assert.equal(tap.streams().length, 2);
  });
  await withChargingRelay({}, async (tap) => {
    // An inflated charge on an owed reply: the streamed part is paid, no more.
    const { session } = await openCharged(tap);
    const owed = await oweACharge(tap, () => session.runTurn(chargeChat({ maxTokens: 22 })));
    tap.state.lookup = inflateCharge(5);
    await assert.rejects(session.runTurn(chargeChat()), /Signed only for what was streamed/);
    const [voucher] = tap.finalVouchers();
    assert.equal(voucher.body.cumulative_amount_stroops, owed.final_charge.streamed_cumulative_amount_stroops);
    assert.equal(voucher.status, 200);
    await assert.rejects(session.runTurn(chargeChat()), /not paid again in this session/);
    await session.close();
  });
  await withChargingRelay({}, async (tap) => {
    // A request that did not agree to a charge is not signed, so the relay names no reply.
    const wallet = Keypair.random().secret();
    const first = await openCharged(tap, { walletSecret: wallet });
    await oweACharge(tap, () => first.session.runTurn(chargeChat({ maxTokens: 22 })));
    tap.state.info = (info) => {
      for (const model of info.models) delete model.usage_rates;
    };
    const second = await openCharged(tap, { walletSecret: wallet });
    await assert.rejects(second.session.runTurn(chargeChat()), /for a reply it did not name\. Resume the channel/);
    assert.ok(!("x-mpp-signature" in tap.streams().at(-1)!.headers!));
    assert.equal(tap.finalVouchers().length, 0);
  });
}

/** A relay channel with a saved checkpoint, so that another session can resume it. */
async function withSavedChannel(
  test: (tap: RelayTap, open: (resume?: bigint) => Promise<MppChannelSession>) => Promise<void>,
  env: Record<string, string> = {},
): Promise<void> {
  const proto = StellarMppClient.prototype;
  const { openRelayChannel, getChannel } = proto;
  const walletSecret = Keypair.random().secret();
  const channelId = BigInt(Math.floor(Math.random() * 1_000_000_000) + 1);
  let record: StreamChannelRecord | null = null;
  proto.openRelayChannel = async () => ({ channelId, txHash: "sim-open-charge", ledger: 100 });
  proto.getChannel = async () => ({ ...record! });
  try {
    await withChargingRelay(env, async (tap) => {
      await test(tap, async (resume) => {
        const { session } = await openCharged(tap, {
          walletSecret,
          noOnchain: false,
          budgetUsdc: 2,
          ...(resume === undefined ? {} : { resumeChannelId: resume }),
        });
        if (resume === undefined) {
          await session.ensureOpen();
          const opened = session as unknown as { pricePerTokenStroops: bigint; depositStroops: bigint; modelSlot: number };
          record = {
            channelId,
            client: session.clientKeypair.publicKey(),
            clientEd25519PkHex: session.clientEd25519PkHex,
            provider: session.providerAddress,
            token: TESTNET_DEFAULTS.tokenContractId,
            modelSlot: opened.modelSlot,
            deposit: opened.depositStroops,
            pricePerToken: opened.pricePerTokenStroops,
            challengeWindowLedgers: 20,
            expiryLedger: 100_000,
            openedAtMs: 1_700_000_000_000n,
            status: "Open",
            tier: "UnverifiedRelay",
            claimedTokens: 0n,
            claimedAmount: 0n,
            voucherSeq: 0n,
            opmlJobId: 0n,
            closeInitiatedLedger: 0,
            closedAtMs: 0n,
          };
        }
        return session;
      });
    });
  } finally {
    Object.assign(proto, { openRelayChannel, getChannel });
  }
}

/** As when the process ends: only what is on disk is left. */
const stopProcess = (session: MppChannelSession) =>
  (session as unknown as { releaseChannelOwnership: () => void }).releaseChannelOwnership();

async function testChargeOwedAfterRestartOnChannel(): Promise<void> {
  const ownerKey = (session: MppChannelSession) =>
    (session as unknown as { channelOwnerKey: (id: bigint) => string }).channelOwnerKey(BigInt(session.getStatusSnapshot().channel_id!));

  for (const killedMidTurn of [false, true]) {
    await withSavedChannel(async (tap, open) => {
      const first = await open();
      const id = BigInt(first.getStatusSnapshot().channel_id!);
      let midTurn: ReturnType<typeof loadChannelCheckpoint> = null;
      const owed = await oweACharge(tap, () =>
        first.runTurn(chargeChat({ maxTokens: 22 }), {
          onToken: () => (midTurn ??= loadChannelCheckpoint(ownerKey(first))),
        }),
      );
      assert.equal(midTurn!.openCharge!.streamId, owed.stream_id);
      assert.ok(!JSON.stringify(midTurn).includes("UNVERIFIED_RELAY streams"), "no reply text on disk");
      if (killedMidTurn) saveChannelCheckpoint(midTurn!);
      stopProcess(first);

      const second = await open(id);
      const next = await second.runTurn(chargeChat({ maxTokens: 8 }));
      assert.ok(next.finalCharge?.pay);
      const [paid] = tap.finalVouchers();
      assert.deepEqual([paid.body.cumulative_amount_stroops, paid.status], [owed.cumulative_amount_stroops, 200]);
      assert.equal(tap.finalVouchers().length, 2);
      assert.equal(loadChannelCheckpoint(ownerKey(second))!.openCharge, undefined);
      stopProcess(second);
    });
  }
  await withSavedChannel(async (tap, open) => {
    // A refused receipt leaves nothing signed for it, and the channel can still be closed.
    const session = await open();
    loseAfter(tap, 5);
    tap.state.lookup = inflatePieces(5);
    await assert.rejects(session.runTurn(chargeChat({ maxTokens: 22 })), /more pieces than the reply limit/);
    loseAfter(tap, null);
    const closed = await session.close();
    assert.equal(tap.finalVouchers().length, 0);
    assert.equal(closed.usageAmountStroops, 0n);
  });
  await withSavedChannel(async (tap, open) => {
    // A declined total that the relay refuses, its count being inflated, does not hold up closing.
    const session = await open();
    await oweACharge(tap, () => session.runTurn(chargeChat({ maxTokens: 30 })));
    tap.state.lookup = inflatePieces(3);
    await assert.rejects(session.runTurn(chargeChat()), /Signed only for what was streamed/);
    const [voucher] = tap.finalVouchers();
    assert.equal(voucher.status, 400);
    const closed = await session.close();
    assert.equal(closed.usageAmountStroops, BigInt(voucher.body.cumulative_amount_stroops));
  });
  await withSavedChannel(async (tap, open) => {
    // Closing pays what is owed first: it cannot be paid once the channel is gone.
    const session = await open();
    const owed = await oweACharge(tap, () => session.runTurn(chargeChat({ maxTokens: 22 })));
    const closed = await session.close();
    const [paid] = tap.finalVouchers();
    assert.deepEqual([paid.body.cumulative_amount_stroops, paid.status], [owed.cumulative_amount_stroops, 200]);
    assert.equal(closed.usageAmountStroops, BigInt(owed.cumulative_amount_stroops));
  });
}

async function testChargeOwedOnLease(): Promise<void> {
  await withChargingVaultRelay({}, async ({ open, logs }, tap) => {
    const session = await open({ providerUrls: [tap.url] });
    const chat = () => vaultChat(22);
    const owed = await oweACharge(tap, () => session.runTurn(chat()));
    const next = await session.runTurn(chat());
    assert.ok(next.finalCharge?.pay);
    assert.deepEqual(tap.streams().map((r) => r.status), [200, 402, 200]);
    assert.ok(tap.streams().every((r) => !("x-mpp-signature" in r.headers!)), "a lease ticket needs no signature");
    const [paid] = tap.finalVouchers();
    assert.deepEqual([paid.body.cumulative_amount_stroops, paid.status], [owed.cumulative_amount_stroops, 200]);
    assert.ok(logs.some((l) => l.includes("still owed")));

    // The lease that owes is swapped out before the relay asks: it is still the one paid from.
    const unswapped = await oweACharge(tap, () => session.runTurn(chat()));
    const active = (session as unknown as { activeLeases: Map<string, { renewSuggested: boolean; leaseId: bigint }> })
      .activeLeases;
    const owing = active.get(tap.url)!;
    owing.renewSuggested = true;
    const swapped = await session.runTurn(chat());
    assert.notEqual(swapped.lease.leaseId, owing.leaseId);
    const fromOld = tap.finalVouchers().at(-2)!;
    assert.deepEqual(
      [fromOld.body.lease_id, fromOld.body.cumulative_amount_stroops, fromOld.status],
      [Number(owing.leaseId), unswapped.cumulative_amount_stroops, 200],
    );

    // Missed pieces are taken over here too.
    loseAfter(tap, 5);
    const { got, onToken } = collector();
    const recovered = await session.runTurn(chat(), { onToken });
    assert.ok(recovered.finalCharge?.pay);
    assert.equal(got.text.trim(), tap.receipts.at(-1).full_text);
    loseAfter(tap, null);

    // After a restart, what was saved with the lease is what the receipt is checked against.
    const again = await oweACharge(tap, () => session.runTurn(chat()));
    await session.close();
    const reopened = await open({ providerUrls: [tap.url] });
    assert.ok((await reopened.runTurn(chat())).finalCharge?.pay);
    const repaid = tap.finalVouchers().at(-2)!;
    assert.deepEqual([repaid.body.cumulative_amount_stroops, repaid.status], [again.cumulative_amount_stroops, 200]);

    // A receipt that does not check out gets nothing, and the host is dropped.
    await oweACharge(tap, () => reopened.runTurn(chat()));
    tap.state.lookup = inflatePieces(5);
    const vouchers = tap.finalVouchers().length;
    await assert.rejects(reopened.runTurn(chat()), /cannot be paid: .*more pieces than the reply limit/);
    await assert.rejects(reopened.runTurn(chat()), isVaultError("vault_host_blocked"));
    assert.equal(tap.finalVouchers().length, vouchers);
  });
}

async function testChargeProxyUsage(): Promise<void> {
  await withChargingRelay({}, async (tap) => {
    const logs: string[] = [];
    const proxy = await startStarcastProxy({
      providerUrl: tap.url,
      host: "127.0.0.1",
      port: 0,
      budgetUsdc: 0.5,
      noOnchain: true,
      defaultModel: CHARGE_MODEL,
      logger: (line) => logs.push(line),
    });
    const chat = async (stream: boolean) => {
      const res = await fetch(`${proxy.baseUrl}/v1/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: CHARGE_MODEL,
          stream,
          ...(stream ? { stream_options: { include_usage: true } } : {}),
          max_tokens: 100,
          messages: chargeChat().messages,
        }),
      });
      assert.equal(res.status, 200);
      if (!stream) return ((await res.json()) as any).usage;
      const chunks = (await res.text()).split("\n\n").filter((l) => l.startsWith("data: {"));
      return chunks.map((l) => JSON.parse(l.slice(6))).find((c) => c.usage).usage;
    };
    try {
      for (const stream of [false, true]) {
        const usage = await chat(stream);
        const receipt = tap.receipts.at(-1);
        const billed = receipt.final_charge.usage;
        assert.equal(usage.completion_tokens, billed.output_tokens);
        assert.equal(usage.completion_tokens_details.reasoning_tokens, 50);
        assert.equal(usage.prompt_tokens, receipt.prompt_tokens);
        assert.equal(usage.total_tokens, usage.prompt_tokens + usage.completion_tokens);
        const line = logs.filter((l) => l.startsWith("[charge] turn #")).at(-1)!;
        assert.ok(line.includes(`${billed.output_tokens - 50} visible output tokens, 50 hidden thinking (reported by the provider)`), line);
        assert.ok(line.includes(`${billed.cache_read_tokens} cached input, ${billed.cache_write_tokens} stored in the cache, ${formatUsdcUnits(receipt.turn_amount_stroops)} USDC total`), line);
      }
      // A declined charge's counts are not repeated.
      tap.state.receipt = inflateCharge(5);
      const usage = await chat(false);
      assert.equal(usage.completion_tokens, tap.receipts.at(-1).turn_tokens);
      assert.equal(usage.completion_tokens_details, undefined);
      assert.equal(logs.filter((l) => l.startsWith("[charge] turn #")).length, 2);
    } finally {
      await proxy.shutdown();
    }
  });
  await withChargingRelay({ MPP_FINAL_CHARGE: "off" }, async (tap) => {
    // Provider usage without a charge still gives the provider's output count.
    tap.state.receipt = (r) => Object.assign(r.bedrock_usage, { metadata_usage_received: true, output_tokens: 99 });
    const proxy = await startStarcastProxy({
      providerUrl: tap.url,
      host: "127.0.0.1",
      port: 0,
      budgetUsdc: 0.5,
      noOnchain: true,
      logger: () => {},
    });
    try {
      const res = await fetch(`${proxy.baseUrl}/v1/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ messages: chargeChat().messages, max_tokens: 8 }),
      });
      const { usage } = (await res.json()) as any;
      assert.equal(usage.completion_tokens, 99);
      assert.equal(usage.completion_tokens_details, undefined);
    } finally {
      await proxy.shutdown();
    }
  });
}

async function testStreamCommandRefusesRequiredCharge(): Promise<void> {
  await withChargingRelay({ MPP_FINAL_CHARGE: "required" }, async (tap) => {
    const result = await runCli(["stream", "--provider", tap.url, "--no-onchain", "--prompt", "Hi"]);
    assert.notEqual(result.code, 0);
    assert.match(result.stderr, /which `starcast stream` does not pay\. Nothing was deposited/);
    assert.equal(tap.streams().length, 0);
  });
}

/** A vault world whose only host is a real mock relay. */
async function withChargingVaultRelay(
  env: Record<string, string>,
  test: (w: VaultWorld, tap: RelayTap) => Promise<void>,
): Promise<void> {
  const router = Keypair.random();
  const provider = Keypair.random();
  await withChargingRelay(
    {
      MPP_PROVIDER_ADDRESS: provider.publicKey(),
      VAULT_LEASE_SIGNER_PK_HEX: bytesToHex(router.rawPublicKey()),
      VAULT_PROVIDER_SIGNER_SECRET_HEX: bytesToHex(provider.rawSecretKey()),
      VAULT_CONTRACT_ID: VAULT_CONTRACT,
      VAULT_MOCK_LEDGER: "1000",
      ...env,
    },
    (tap) => withVaultWorld((world) => test(world, tap), router),
  );
}

const vaultChat = (maxTokens = 20) => chargeChat({ model: CHARGE_MODEL, maxTokens });

async function testChargePaidOnLease(): Promise<void> {
  await withChargingVaultRelay({ MPP_FINAL_CHARGE: "required" }, async ({ open }, tap) => {
    const session = await open({ providerUrls: [tap.url] });
    const first = await session.runTurn(vaultChat());
    assert.ok(first.finalCharge?.pay, JSON.stringify(tap.receipts[0]));
    const full = first.receipt.cumulative_amount_stroops;
    assert.equal(first.turn.amountStroops, BigInt(full));
    assert.equal(first.lease.spentStroops, BigInt(full));
    assert.deepEqual([tap.finalVouchers()[0].body.cumulative_amount_stroops, tap.finalVouchers()[0].status], [full, 200]);

    const second = await session.runTurn(vaultChat());
    assert.ok(second.finalCharge?.pay);
    assert.equal(second.lease.leaseId, first.lease.leaseId);
    assert.equal(tap.streams()[1].body.expected_prior_lease_amount_stroops, full);

    // Lost on the way, and lost again: the next request brings it, and the relay takes it.
    tap.state.loseVouchers = 3;
    const third = await session.runTurn(vaultChat());
    assert.ok(third.finalCharge?.pay);
    const fourth = await session.runTurn(vaultChat());
    assert.ok(fourth.finalCharge?.pay);
    assert.equal(
      tap.streams().at(-1)!.body.prior_voucher.cumulative_amount_stroops,
      third.receipt.cumulative_amount_stroops,
    );
    assert.deepEqual(tap.streams().map((r) => r.status), [200, 200, 200, 200]);

    // Lost twice only: it goes again before the next request.
    tap.state.loseVouchers = 2;
    await session.runTurn(vaultChat());
    const before = tap.finalVouchers().length;
    await session.runTurn(vaultChat());
    const [reposted] = tap.finalVouchers().slice(before);
    assert.deepEqual([reposted.body.stream_id, reposted.status], [tap.receipts.at(-2).stream_id, 200]);
  });
}

async function testChargeDeclinedOnLease(): Promise<void> {
  await withChargingVaultRelay({}, async ({ open, logs }, tap) => {
    const session = await open({ providerUrls: [tap.url] });
    tap.state.receipt = inflateCharge(5);
    const reply = await session.runTurn(vaultChat());
    assert.ok(reply.fullText.length > 0);
    assert.equal(reply.finalCharge?.pay, false);
    const streamed = reply.receipt.final_charge!.streamed_cumulative_amount_stroops;
    const voucher = tap.finalVouchers().at(-1)!;
    assert.deepEqual([voucher.body.cumulative_amount_stroops, voucher.status], [streamed, 200]);
    assert.equal(reply.turn.amountStroops, BigInt(streamed));
    assert.ok(logs.some((l) => l.includes("Declined the final charge")));
    await assert.rejects(session.runTurn(vaultChat()), isVaultError("vault_host_blocked"));
    assert.equal(tap.streams().length, 1);
  });
}

async function testChargeTermsChangedOnLease(): Promise<void> {
  await withChargingVaultRelay({}, async ({ open, logs }, tap) => {
    tap.state.info = firstRead((info) => {
      for (const model of info.models) model.usage_rates.input_stroops_per_1m -= 1;
    });
    const session = await open({ providerUrls: [tap.url] });
    assert.ok((await session.runTurn(vaultChat())).finalCharge?.pay);
    assert.deepEqual(tap.streams().map((r) => r.status), [402, 200]);
    assert.ok(logs.some((l) => l.includes("changed its rates")));

    tap.state.cut = "drop";
    const recovered = await session.runTurn(vaultChat());
    assert.ok(recovered.finalCharge?.pay);
    assert.equal(tap.to("/api/mpp/receipt").length, 1);
    assert.equal(tap.finalVouchers().at(-1)!.body.cumulative_amount_stroops, tap.receipts.at(-1).cumulative_amount_stroops);

    tap.state.noReceiptLookup = true;
    await assert.rejects(session.runTurn(vaultChat()));
    assert.equal(tap.finalVouchers().length, 2);

    tap.state.cut = null;
    tap.state.refuseStream = {
      status: 402,
      json: {
        error_code: "final_charge_unpaid",
        detail: "An earlier reply still owes.",
        unpaid_stream_id: "abc",
        unpaid_amount_stroops: 325_930,
      },
    };
    const streams = tap.streams().length;
    await assert.rejects(session.runTurn(vaultChat()), /Unpaid: 0\.0325930 USDC for stream abc/);
    assert.equal(tap.streams().length, streams + 1, "no retry");
    assert.equal(tap.finalVouchers().length, 2);
  });
}

/** What the relay's mock cannot produce: thinking only, and a lease too small for the input. */
async function testChargeLeaseEdges(): Promise<void> {
  const rates = (price: number): MppUsageRates => ({
    input_stroops_per_1m: price * 1_000_000,
    cache_read_stroops_per_1m: price * 100_000,
    cache_write_stroops_per_1m: price * 1_000_000,
    output_stroops_per_1m: price * 1_000_000,
    long_prompt: null,
  });
  const offer = {
    final_charge: "optional",
    models: [{ id: "relay-default", price_per_token_stroops: 2_000, usage_rates: rates(2_000) }],
  };
  await withVaultWorld(async ({ tierB, open }) => {
    tierB.state.info = offer;
    tierB.state.replyTokens = 0;
    tierB.state.hiddenThinking = 40;
    const session = await open({ providerUrls: [tierB.url] });
    const reply = await session.runTurn(vaultPrompt());
    assert.equal(reply.fullText, "");
    assert.ok(reply.finalCharge?.pay);
    assert.equal(reply.turn.amountStroops, 80_000n);
    assert.equal(tierB.vouchers.at(-1)!.cumulative_amount_stroops, 80_000);
  });
  await withVaultWorld(async ({ coordinator, tierB, open }) => {
    tierB.state.info = offer;
    // About 10,000 tokens of input set aside, at 2000 units each.
    const long = chargeChat({ maxTokens: 50, messages: [{ role: "user", content: "word ".repeat(6_000) }] });
    coordinator.state.maxLease = 5_000_000;
    const session = await open({ providerUrls: [tierB.url] });
    await assert.rejects(session.runTurn(long), isVaultError("vault_lease_too_small"));
    assert.equal(coordinator.leases.length, 0);
    assert.equal(tierB.streams.length, 0);
  });
  await withVaultWorld(async ({ tierB, open }) => {
    tierB.state.info = offer;
    const long = chargeChat({ maxTokens: 50, messages: [{ role: "user", content: "word ".repeat(2_500) }] });
    const session = await open({ providerUrls: [tierB.url] });
    const reply = await session.runTurn(long);
    const reserve = inputReserve(2_000n, rates(2_000), sentInputBytes(long));
    assert.ok(reply.lease.capStroops >= 2n * replyBudget(reserve, 50));
    assert.equal(tierB.streams[0].max_new_tokens, 50);
  });
  await withChargingRelay({}, async (tap) => {
    const { session } = await openCharged(tap, { budgetUsdc: 0.004 });
    const long = chargeChat({ messages: [{ role: "user", content: "word ".repeat(2_500) }] });
    await assert.rejects(session.runTurn(long), /set aside for this request's input/);
    assert.equal(tap.streams().length, 0);
    await session.close();
  });
}

/** The same reply with `pieces` more of them, billed for twice as many tokens, all of it adding up. */
const longerReceipt = (pieces: number) => (receipt: any) => {
  const charge = receipt.final_charge;
  const price = charge.amount_stroops / charge.units;
  inflatePieces(pieces)(receipt);
  charge.usage.output_tokens += 2 * pieces;
  const own = computeFinalCharge({
    usageRates: charge.usage_rates,
    usage: charge.usage,
    pricePerTokenStroops: BigInt(price),
    maxNewTokens: 1_000,
    streamedUnits: receipt.turn_tokens,
    remainingUnits: null,
  });
  charge.cost_stroops = Number(own.costStroops);
  inflateCharge(Number(own.units) - charge.units)(receipt);
};

/** Once a total is signed, no other receipt for that reply may raise it, also after a restart. */
async function testSignedReplyIsNotBilledAgain(): Promise<void> {
  for (const restart of [false, true]) {
    await withChargingVaultRelay({}, async ({ open }, tap) => {
      let session = await open({ providerUrls: [tap.url] });
      // Twice after the reply, and once more before the next request.
      tap.state.loseVouchers = restart ? 2 : 3;
      tap.state.lookup = longerReceipt(5);
      const reply = await session.runTurn(vaultChat(200));
      const signed = reply.receipt.cumulative_amount_stroops;
      tap.state.refuseStream = {
        status: 402,
        json: { error_code: "final_charge_unpaid", unpaid_stream_id: reply.turn.streamId },
        once: true,
      };
      if (restart) {
        await session.close();
        session = await open({ providerUrls: [tap.url] });
      }
      assert.ok((await session.runTurn(vaultChat(8))).finalCharge?.pay);
      const forReply = tap.finalVouchers().filter((v) => v.body.stream_id === reply.turn.streamId);
      assert.ok(forReply.length > 2);
      for (const { body } of forReply) {
        assert.deepEqual([body.voucher_seq, body.cumulative_amount_stroops], [forReply[0].body.voucher_seq, signed]);
      }
      assert.equal(forReply.at(-1)!.status, 200);
    });
  }
  // The receipt above is one that would be paid, had nothing been signed yet.
  await withChargingVaultRelay({}, async ({ open }, tap) => {
    const session = await open({ providerUrls: [tap.url] });
    const owed = await oweACharge(tap, () => session.runTurn(vaultChat(200)));
    tap.state.lookup = longerReceipt(5);
    await session.runTurn(vaultChat(8)).catch(() => undefined);
    assert.ok(tap.finalVouchers()[0].body.cumulative_amount_stroops > owed.cumulative_amount_stroops);
  });
}

/** The relay finished, and nothing of the reply arrived: it is still checked, paid, and not a dead end. */
async function testChargeOwedForLostReply(): Promise<void> {
  const settled = async (tap: RelayTap, turn: () => Promise<{ finalCharge?: FinalChargeVerdict }>) => {
    await turn();
    tap.state.swallow = true;
    await assert.rejects(turn());
    const lost = tap.receipts.at(-1);
    assert.ok((await turn()).finalCharge?.pay);
    assert.deepEqual(tap.streams().map((r) => r.status), [200, 200, 402, 200]);
    const paidInFull = (reply: any) => {
      const paid = tap.finalVouchers().find((v) => v.body.stream_id === reply.stream_id)!;
      assert.deepEqual([paid.body.cumulative_amount_stroops, paid.status], [reply.cumulative_amount_stroops, 200]);
    };
    paidInFull(lost);
    // Something on the way sends the request twice, and only the answer to the second copy arrives.
    tap.state.resend = true;
    assert.ok((await turn()).finalCharge?.pay);
    assert.deepEqual(tap.streams().map((r) => r.status).slice(4), [402, 200]);
    paidInFull(tap.receipts.at(-2));
    // Without a receipt at first, it is paid with the next request.
    tap.state.resend = tap.state.noReceiptLookup = true;
    await assert.rejects(turn(), /cannot be paid/);
    const waiting = tap.receipts.at(-1);
    tap.state.noReceiptLookup = false;
    assert.ok((await turn()).finalCharge?.pay);
    paidInFull(waiting);
  };
  await withChargingRelay({}, async (tap) => {
    const { session } = await openCharged(tap);
    await settled(tap, () => session.runTurn(chargeChat({ maxTokens: 22 })));
    await session.close();
  });
  await withChargingVaultRelay({}, async ({ open }, tap) => {
    const session = await open({ providerUrls: [tap.url] });
    await settled(tap, () => session.runTurn(vaultChat(22)));

    // A request that was refused outright started nothing, so nothing stays saved for it.
    tap.state.refuseStream = { status: 429, json: { detail: "busy" } };
    await assert.rejects(session.runTurn(vaultChat(22)));
    assert.deepEqual(leasesIn(session).activeLeases.get(tap.url)!.unanswered, []);
  });
}

/** Leaving the vault pays what is owed first, so the relay takes this wallet's next vault. */
async function testVaultExitPaysOwedCharge(): Promise<void> {
  await withChargingVaultRelay({}, async ({ open, chain }, tap) => {
    const session = await open({ providerUrls: [tap.url] });
    const owed = await oweACharge(tap, () => session.runTurn(vaultChat(22)));
    const vaultId = session.vaultId!;
    await session.close();
    // As `starcast v1-vault exit` does it: no providers are named.
    const leaving = await open({ providerUrls: [], vaultId });
    const { unlockLedger } = await leaving.requestExit();
    const [paid] = tap.finalVouchers();
    assert.deepEqual([paid.body.cumulative_amount_stroops, paid.status], [owed.cumulative_amount_stroops, 200]);
    chain.ledger = unlockLedger + 1;
    await leaving.finalizeExit();
    await leaving.close();
    const next = await open({ providerUrls: [tap.url] });
    assert.notEqual(next.vaultId, vaultId);
    assert.ok((await next.runTurn(vaultChat(8))).finalCharge?.pay);
  });
  await withChargingVaultRelay({}, async ({ open, logs }, tap) => {
    // A relay that is gone does not keep anyone in.
    const session = await open({ providerUrls: [tap.url] });
    await oweACharge(tap, () => session.runTurn(vaultChat(22)));
    tap.state.noReceiptLookup = true;
    tap.state.loseVouchers = 9;
    await session.requestExit();
    assert.equal(tap.finalVouchers().length, 0);
    assert.ok(!logs.some((l) => l.includes("still owed")));
  });
}

/** One piece every 120 ms: a reply that ends early after 2 of its 22 pieces is billed 2.4 seconds later. */
const SLOW_RELAY = { MPP_MOCK_TOKEN_DELAY_MS: "120" };

/**
 * Run `task` with the client's waits of 5 seconds or more cut to a tenth. The 45 seconds for a bill
 * then take 4.5, and 15 seconds would take 1.5.
 */
async function withShortWaits<T>(task: () => Promise<T>, divisor = 10): Promise<T> {
  const { setTimeout: wait } = globalThis;
  const { timeout } = AbortSignal;
  // Longer ones are those of `fetch` itself.
  const shorten = (ms = 0) => (ms >= 5_000 && ms <= 90_000 ? Math.round(ms / divisor) : ms);
  globalThis.setTimeout = ((fn: () => void, ms?: number, ...args: []) =>
    wait(fn, shorten(ms), ...args)) as typeof setTimeout;
  AbortSignal.timeout = (ms) => timeout.call(AbortSignal, shorten(ms));
  try {
    return await task();
  } finally {
    globalThis.setTimeout = wait;
    AbortSignal.timeout = timeout;
  }
}

/** What a channel session and a vault session have in common. */
interface ChargedSession {
  runTurn: (
    req: SessionTurnRequest,
    callbacks?: SessionTurnCallbacks,
  ) => Promise<Pick<SessionTurnResult, "receipt" | "finalCharge" | "abortedByClient">>;
  close: () => Promise<unknown>;
}

/** Run `test` once with replies paid from a channel and once from a lease, each with its own relay. */
async function onChannelAndLease(
  env: Record<string, string>,
  test: (tap: RelayTap, session: ChargedSession, logs: string[]) => Promise<void>,
): Promise<void> {
  await withChargingRelay(env, async (tap) => {
    const { session, logs } = await openCharged(tap);
    await test(tap, session, logs);
  });
  await withChargingVaultRelay(env, async ({ open, logs }, tap) => {
    await test(tap, await open({ providerUrls: [tap.url] }), logs);
  });
}

/** Ask for all 22 pieces, and leave after two. */
const leaveEarly = (session: ChargedSession) => {
  const abort = new AbortController();
  let seen = 0;
  return session.runTurn(
    { ...vaultChat(22), signal: abort.signal },
    { onToken: () => ++seen === 2 && abort.abort() },
  );
};

/** What the relay asks for one of the replies it started. Waits until it has billed that reply. */
const billOf = async (tap: RelayTap, reply: number): Promise<any> => {
  const bill: any = await fetchMppReceipt(tap.url, tap.metas.at(reply).stream_id);
  assert.ok(bill.stopped && bill.turn_tokens < 22 && bill.final_charge.units > 0, JSON.stringify(bill));
  return bill;
};

/** The final vouchers so far: each one's total, and how the relay answered. */
const signedTotals = (tap: RelayTap) =>
  tap.finalVouchers().map((v) => [v.body.cumulative_amount_stroops, v.status]);

/** Whoever stops a reply still pays for its input and thinking, however long the relay takes to say. */
async function testStoppedReplyIsPaid(): Promise<void> {
  await onChannelAndLease(SLOW_RELAY, async (tap, session, logs) => {
    const reply = await withShortWaits(() => leaveEarly(session));
    assert.ok(reply.abortedByClient && reply.finalCharge?.pay);
    const bill = await billOf(tap, 0);
    assert.deepEqual(signedTotals(tap), [[bill.cumulative_amount_stroops, 200]]);
    assert.ok(logs.some((l) => l.includes("Reply stopped. Waiting up to 45 seconds")));

    // That bill is checked like any other.
    tap.state.receipt = inflateCharge(5);
    const refused = await leaveEarly(session);
    assert.ok(refused.receipt.stopped);
    assert.equal(refused.finalCharge?.pay, false);
    const streamed = refused.receipt.final_charge!.streamed_cumulative_amount_stroops;
    assert.deepEqual(signedTotals(tap).slice(1), [[streamed, 200]]);
    assert.deepEqual(tap.streams().map((r) => r.status), [200, 200]);
    await assert.rejects(session.runTurn(vaultChat(2)), /not paid again in this session/);
  });
}

/** A bill that takes longer than the client waits: nothing final is signed, so it can be paid later. */
async function testStoppedReplyStaysPayable(): Promise<void> {
  /** Leave early, and wait 0.3 seconds for the bill instead of 45. */
  const giveUp = (session: ChargedSession) =>
    assert.rejects(withShortWaits(() => leaveEarly(session), 150));
  await onChannelAndLease(SLOW_RELAY, async (tap, session) => {
    await giveUp(session);
    assert.equal(tap.finalVouchers().length, 0);
    const next = await withShortWaits(() => session.runTurn(vaultChat(2)));
    assert.ok(next.finalCharge?.pay);
    assert.deepEqual(tap.streams().map((r) => r.status), [200, 402, 200]);
    assert.deepEqual(signedTotals(tap)[0], [(await billOf(tap, 0)).cumulative_amount_stroops, 200]);

    // A request that waits for the bill starts no reply if its client leaves meanwhile, or on closing.
    await giveUp(session);
    const abort = new AbortController();
    setTimeout(() => abort.abort(), 300);
    await assert.rejects(
      session.runTurn({ ...vaultChat(22), signal: abort.signal }),
      /aborted before streaming started/,
    );
    assert.equal(tap.metas.length, 3);
    await giveUp(session);
    const waiting = assert.rejects(session.runTurn(vaultChat(22)), /closed|closing/);
    await new Promise((resolve) => setTimeout(resolve, 300));
    await session.close();
    await waiting;
    assert.equal(tap.metas.length, 4);
  });
  await withChargingVaultRelay(SLOW_RELAY, async ({ open }, tap) => {
    const session = await open({ providerUrls: [tap.url] });
    await giveUp(session);
    await session.close();
    const reopened = await open({ providerUrls: [tap.url] });
    assert.ok((await reopened.runTurn(vaultChat(2))).finalCharge?.pay);
    assert.deepEqual(signedTotals(tap)[0], [(await billOf(tap, 0)).cumulative_amount_stroops, 200]);
  });
  for (const restarted of [false, true]) {
    await withSavedChannel(async (tap, open) => {
      // Closing the channel is the last chance to pay it.
      let session = await open();
      await giveUp(session);
      if (restarted) {
        stopProcess(session);
        session = await open(BigInt(session.getStatusSnapshot().channel_id!));
      }
      const closed = await withShortWaits(() => session.close());
      const { cumulative_amount_stroops: total } = await billOf(tap, 0);
      assert.deepEqual(signedTotals(tap), [[total, 200]]);
      assert.equal(closed.usageAmountStroops, BigInt(total));
    }, SLOW_RELAY);
  }
  await withChargingRelay({ MPP_FINAL_CHARGE: "off" }, async (tap) => {
    // A host without a final charge has no bill to wait for: it gets 5 seconds, not 45.
    const { session } = await openCharged(tap);
    tap.state.staysActive = true;
    loseAfter(tap, 2);
    await assert.rejects(withShortWaits(() => session.runTurn(vaultChat(22))));
    const began = Date.now();
    await assert.rejects(withShortWaits(() => session.runTurn(vaultChat(2))), /still streaming/);
    assert.ok(Date.now() - began < 3_000);
  });
}

/** The relay sees its reader go in the middle of a reply, reads on, and bills it all the same. */
async function testDroppedReplyIsPaid(): Promise<void> {
  await onChannelAndLease(SLOW_RELAY, async (tap, session) => {
    loseAfter(tap, 2, "leave");
    tap.state.noReceiptLookup = true;
    await assert.rejects(session.runTurn(vaultChat(22)));
    assert.equal(tap.finalVouchers().length, 0);
    loseAfter(tap, null);
    tap.state.noReceiptLookup = false;
    assert.ok((await session.runTurn(vaultChat(2))).finalCharge?.pay);
    assert.deepEqual(tap.streams().map((r) => r.status), [200, 402, 200]);
    assert.deepEqual(signedTotals(tap)[0], [(await billOf(tap, 0)).cumulative_amount_stroops, 200]);

    // Where the receipt can be fetched, the reply is paid at once, and one request outlasts the relay.
    const lookups = tap.to("/api/mpp/receipt").length;
    loseAfter(tap, 2, "leave");
    const reply = await withShortWaits(() => session.runTurn(vaultChat(22)));
    assert.equal(tap.to("/api/mpp/receipt").length, lookups + 1);
    assert.ok(!reply.abortedByClient && reply.finalCharge?.pay);
    assert.deepEqual(signedTotals(tap).at(-1), [(await billOf(tap, -1)).cumulative_amount_stroops, 200]);
  });
}

/** A host that stops in the middle of an answer must not outlast its time limit, or quitting could hang. */
async function testLimitsOutliveCollection(): Promise<void> {
  setFlagsFromString("--expose-gc");
  const collecting = setInterval(runInNewContext("gc") as () => void, 20);
  const server = http.createServer((_req, res) => {
    res.write("{");
    setTimeout(() => res.end("}"), 2_000);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`;
  try {
    const answer = await fetchProviderNoRedirect(url, { signal: AbortSignal.timeout(200) });
    await assert.rejects(answer.text(), { name: "TimeoutError" });
  } finally {
    clearInterval(collecting);
    server.closeAllConnections();
    server.close();
  }
}

/** A lease can't be given back while its last reply is being billed, so its release is asked for again. */
async function testReleaseWaitsForBill(): Promise<void> {
  await withChargingVaultRelay(SLOW_RELAY, async ({ open, coordinator }, tap) => {
    const session = await open({ providerUrls: [tap.url] });
    loseAfter(tap, 2, "leave");
    tap.state.noReceiptLookup = true;
    await assert.rejects(session.runTurn(vaultChat(22)));
    tap.state.noReceiptLookup = false;
    // A relay that takes too long is not waited for. The whole lease stays locked until a later withdrawal.
    const first = await withShortWaits(() => session.withdraw(), 60);
    assert.deepEqual(first.lockedLeases.map((l) => l.lockedStroops), [UNITS_PER_USDC / 2n]);
    const second = await withShortWaits(() => session.withdraw());
    const answers = tap.to("/api/mpp/lease/release").map((r) => r.status);
    assert.deepEqual([answers[0], answers.at(-1)], [409, 200], String(answers));
    const { cumulative_amount_stroops: total } = await billOf(tap, 0);
    assert.equal(coordinator.leases[0].final, total);
    assert.equal(first.withdrawnStroops + second.withdrawnStroops, 2n * UNITS_PER_USDC - BigInt(total));
    // The lease is given back, and what it owes can still be paid from it.
    await session.requestExit();
    assert.deepEqual(signedTotals(tap), [[total, 200]]);
  });
}

/** Its input alone costs more than the numbers of a short message allow. */
const longChat = () =>
  chargeChat({ model: CHARGE_MODEL, maxTokens: 22, messages: [{ role: "user", content: "word ".repeat(2_500) }] });

/** A short and a long message get no answer. The relay ran only the long one, and this is its bill. */
async function loseTwo(tap: RelayTap, session: ChargedSession, longOneFirst = false): Promise<any> {
  for (const ran of [longOneFirst, !longOneFirst]) {
    if (ran) tap.state.swallow = true;
    else tap.state.lose = "request";
    await assert.rejects(session.runTurn(ran ? longChat() : vaultChat(22)));
  }
  return tap.receipts.at(-1);
}

/** The next request is refused over `bill`. That is paid in full, and the request then gets its answer. */
async function paysWithNext(tap: RelayTap, session: ChargedSession, bill: any): Promise<void> {
  const reply = await session.runTurn(vaultChat(2));
  assert.ok(reply.finalCharge?.pay);
  assert.deepEqual(tap.streams().slice(-2).map((r) => r.status), [402, 200]);
  assert.deepEqual(signedTotals(tap).slice(-2), [
    [bill.cumulative_amount_stroops, 200],
    [reply.receipt.cumulative_amount_stroops, 200],
  ]);
  assert.equal(tap.finalVouchers().at(-2)!.body.stream_id, bill.stream_id);
}

/** Of several requests that got no answer the relay may have run any, so the numbers of each are kept. */
async function testChargeOwedForOneOfTwo(): Promise<void> {
  await onChannelAndLease({}, async (tap, session) => {
    await session.runTurn(vaultChat(2));
    await paysWithNext(tap, session, await loseTwo(tap, session));
    await paysWithNext(tap, session, await loseTwo(tap, session, true));
  });
}

/** The next request is refused over a bill that is wrong. The relay is told why, and gets no other request. */
async function isBlockedBy(tap: RelayTap, session: ChargedSession, reason: RegExp): Promise<void> {
  await assert.rejects(session.runTurn(vaultChat(2)), reason);
  const sent = tap.streams().length;
  await assert.rejects(session.runTurn(vaultChat(2)), /not paid again in this session/);
  assert.equal(tap.streams().length, sent);
}

/** Every request that may have run is saved, so a bill that fits none of them is wrong. */
async function testChargeThatFitsNoRequest(): Promise<void> {
  await onChannelAndLease({}, async (tap, session) => {
    await session.runTurn(vaultChat(2));
    await loseTwo(tap, session);
    tap.state.lookup = inflateCharge(5);
    await isBlockedBy(tap, session, /Nothing was signed.*cannot be paid: it bills more input tokens/);
    assert.equal(tap.finalVouchers().length, 1);
  });
}

/** The request that is refused over a bill is saved as well. That is no excuse for a wrong one. */
async function testWrongChargeForLostRequest(): Promise<void> {
  await onChannelAndLease({}, async (tap, session) => {
    tap.state.swallow = true;
    await assert.rejects(session.runTurn(longChat()));
    tap.state.lookup = inflatePieces(5);
    await isBlockedBy(tap, session, /cannot be paid: .*more pieces than the reply limit/);
    assert.equal(tap.finalVouchers().length, 0);
  });
}

/** A receipt for another channel, lease or vault says nothing about the requests here. */
async function testChargeForAnotherPayer(): Promise<void> {
  await onChannelAndLease({}, async (tap, session) => {
    await session.runTurn(vaultChat(2));
    const bill = await loseTwo(tap, session);
    for (const field of ["channel_id", "vault_id", "lease_id"].filter((f) => bill[f] != null)) {
      tap.state.lookup = (receipt) => (receipt[field] += 1);
      await assert.rejects(session.runTurn(vaultChat(2)), /cannot be paid: use another provider or wallet/);
    }
    assert.equal(tap.finalVouchers().length, 1);
    tap.state.lookup = null;
    await paysWithNext(tap, session, bill);
  });
}

/** The relay names a declined reply again, as its charge stays unpaid. It is never signed for twice. */
async function testDeclinedChargeAfterRestart(): Promise<void> {
  const signsOnce = async (tap: RelayTap, session: ChargedSession, restart: () => Promise<ChargedSession>) => {
    tap.state.receipt = inflateCharge(5);
    assert.equal((await session.runTurn(vaultChat(22))).finalCharge?.pay, false);
    tap.state.receipt = null;
    session = await restart();
    await assert.rejects(session.runTurn(vaultChat(22)), /streamed totals differ|Nothing here can check that reply/);
    assert.deepEqual(tap.streams().map((r) => r.status), [200, 402]);
    assert.equal(tap.finalVouchers().length, 1);
  };
  await withSavedChannel(async (tap, open) => {
    const session = await open();
    await signsOnce(tap, session, () => {
      stopProcess(session);
      return open(BigInt(session.getStatusSnapshot().channel_id!));
    });
  });
  await withChargingVaultRelay({}, async ({ open }, tap) => {
    const session = await open({ providerUrls: [tap.url] });
    await signsOnce(tap, session, async () => {
      await session.close();
      return open({ providerUrls: [tap.url] });
    });
  });
}

/** A lost request that ran on another saved channel can be paid from there, so the error names it. */
async function testLostRequestOnAnotherChannel(): Promise<void> {
  await withSavedChannel(async (tap, open) => {
    const session = await open();
    const { channelOwnerKey } = session as unknown as { channelOwnerKey: (id: bigint) => string };
    const keyOf = channelOwnerKey.bind(session);
    const id = BigInt(session.getStatusSnapshot().channel_id!);
    tap.state.swallow = true;
    await assert.rejects(session.runTurn(longChat()));
    saveChannelCheckpoint({
      ...loadChannelCheckpoint(keyOf(id))!,
      channelId: String(id + 1n),
      channelOwnerKey: keyOf(id + 1n),
    });
    tap.state.lookup = (receipt) => (receipt.channel_id = Number(id + 1n));
    await assert.rejects(session.runTurn(vaultChat(2)), new RegExp(`--resume-channel ${id + 1n} to check and pay it`));
    assert.equal(tap.finalVouchers().length, 0);
  });
}

/** Rewrite what the leases or channels saved in `dir` may owe. */
const editUnanswered = (change: (owed: { openCharge?: any; unanswered?: any[] }) => void) => (dir: string) => {
  for (const name of fs.readdirSync(dir).filter((n) => n.endsWith(".json"))) {
    const saved = JSON.parse(fs.readFileSync(path.join(dir, name), "utf8"));
    for (const owed of saved.leases ?? [saved]) if (owed.unanswered) change(owed);
    fs.writeFileSync(path.join(dir, name), JSON.stringify(saved));
  }
};

/** What is saved for lost requests outlasts the process, also as an older version or a bad disk left it. */
async function testLostRequestsOutlastRestart(): Promise<void> {
  /** `restart` gives a session that knows only what is on disk, after `edit` has changed the files there. */
  const outlasts = async (
    tap: RelayTap,
    session: ChargedSession,
    restart: (edit?: (dir: string) => void) => Promise<ChargedSession>,
  ) => {
    await session.runTurn(vaultChat(2));
    let bill = await loseTwo(tap, session);
    session = await restart();
    await paysWithNext(tap, session, bill);

    tap.state.swallow = true;
    await assert.rejects(session.runTurn(longChat()));
    bill = tap.receipts.at(-1);
    session = await restart(
      editUnanswered((owed) => {
        owed.openCharge = owed.unanswered!.pop();
        delete owed.unanswered;
      }),
    );
    await paysWithNext(tap, session, bill);

    bill = await loseTwo(tap, session);
    session = await restart(
      editUnanswered(({ unanswered }) => unanswered!.unshift(null, "x", { ...unanswered![0], priorTokens: "-1" })),
    );
    await paysWithNext(tap, session, bill);
  };
  await withSavedChannel(async (tap, open) => {
    let session = await open();
    const id = BigInt(session.getStatusSnapshot().channel_id!);
    await outlasts(tap, session, async (edit) => {
      stopProcess(session);
      edit?.(resolveChannelStateDir());
      session = await open(id);
      // How much of the lost reply was delivered is for the user to accept.
      await session.reconcileUsage(tap.receipts.at(-1).final_charge.streamed_cumulative_tokens);
      return session;
    });
  });
  await withChargingVaultRelay({}, async ({ open }, tap) => {
    let session = await open({ providerUrls: [tap.url] });
    await outlasts(tap, session, async (edit) => {
      await session.close();
      edit?.(resolveVaultStateDir());
      return (session = await open({ providerUrls: [tap.url] }));
    });
  });
}

/** The relay is busy with a request's first copy, so it refuses the second one. The first is billed. */
async function testChargeOwedForFirstCopy(): Promise<void> {
  await onChannelAndLease(SLOW_RELAY, async (tap, session) => {
    await session.runTurn(vaultChat(2));
    tap.state.resendEarly = true;
    // A vault takes another lease and goes on. A channel has only itself.
    let turn = session.runTurn(vaultChat(22));
    if (session instanceof MppChannelSession) {
      await assert.rejects(turn, /still streaming on this channel/);
      const { final_charge: charge }: any = await fetchMppReceipt(tap.url, tap.metas[1].stream_id);
      await session.reconcileUsage(charge.streamed_cumulative_tokens);
      turn = session.runTurn(vaultChat(2));
    }
    assert.ok((await turn).finalCharge?.pay);
    assert.deepEqual(tap.streams().map((r) => r.status), [200, 409, 402, 200]);
    const bill: any = await fetchMppReceipt(tap.url, tap.metas[1].stream_id);
    assert.deepEqual(signedTotals(tap)[1], [bill.cumulative_amount_stroops, 200]);
  });
}

/** A relay need not bill a reply that broke off. That must not hide the next one, which it does bill. */
async function testChargeOwedAfterUnbilledReply(): Promise<void> {
  // This one gives a reply up as soon as its buyer leaves.
  await onChannelAndLease({ MPP_STOP_WAIT_SEC: "0.01", MPP_MOCK_TOKEN_DELAY_MS: "20" }, async (tap, session) => {
    loseAfter(tap, 2, "leave");
    await assert.rejects(withShortWaits(() => session.runTurn(vaultChat(22))));
    loseAfter(tap, null);
    tap.state.swallow = true;
    await assert.rejects(session.runTurn(longChat()));
    await paysWithNext(tap, session, tap.receipts.at(-1));
  });
}

const leasesIn = (session: MppVaultSession) =>
  session as unknown as { activeLeases: Map<string, ActiveLeaseState>; retiredLeases: ActiveLeaseState[] };

/** Slow enough that a reply of 22 pieces outlasts another request of two. */
const SLOWER_RELAY = { MPP_MOCK_TOKEN_DELAY_MS: "300" };

/** A new reply on one lease settles nothing on another, where an earlier one may still be running. */
async function testChargeOwedOnBusyLease(): Promise<void> {
  await withChargingVaultRelay(SLOWER_RELAY, async ({ open }, tap) => {
    const session = await open({ providerUrls: [tap.url] });
    const leases = leasesIn(session);
    // The connection breaks, and the relay goes on. So the lease is busy, and it can't be given back.
    tap.state.lose = "reply";
    tap.state.refuseRelease = true;
    await assert.rejects(session.runTurn(longChat()));
    const second = await session.runTurn(vaultChat(2));
    assert.deepEqual(tap.streams().map((r) => r.status), [200, 409, 200]);
    tap.reveal();
    const bill = await billOf(tap, 0);
    assert.notEqual(bill.lease_id, Number(second.lease.leaseId));

    // The next request is refused over that bill on the second lease, and then runs on a third one.
    tap.state.lookup = () => (leases.activeLeases.get(tap.url)!.renewSuggested = true);
    await paysWithNext(tap, session, bill);
    assert.equal(tap.finalVouchers().at(-2)!.body.lease_id, bill.lease_id);
    assert.equal(leases.retiredLeases.length, 2);
    for (const lease of [...leases.activeLeases.values(), ...leases.retiredLeases]) {
      assert.deepEqual([lease.openCharge, lease.unanswered], [null, []]);
    }
  });
}

/** Two addresses of one relay are two hosts here, so their replies run at the same time. */
async function testChargeOwedBesideAnotherHost(): Promise<void> {
  await withChargingVaultRelay(SLOWER_RELAY, async ({ open }, tap) => {
    const other = await startRelayTap(tap.target);
    const only = (id: string) => (info: any) => (info.models = info.models.filter((m: any) => m.id === id));
    tap.state.info = only(CHARGE_MODEL);
    other.state.info = only("deepseek-flash");
    try {
      const session = await open({ providerUrls: [tap.url, other.url] });
      let began = () => {};
      const running = new Promise<void>((resolve) => (began = resolve));
      const broken = assert.rejects(session.runTurn(vaultChat(22), { onToken: () => began() }));
      await running;
      await session.runTurn({ ...vaultChat(2), model: "deepseek-flash" });
      assert.deepEqual([...tap.streams(), ...other.streams()].map((r) => r.status), [200, 200]);
      tap.state.noReceiptLookup = true;
      loseAfter(tap, 0, "leave");
      await broken;
      loseAfter(tap, null);
      tap.state.noReceiptLookup = false;
      await paysWithNext(tap, session, await billOf(tap, 0));
    } finally {
      await other.close();
    }
  });
}

/** What is saved for lost requests is bounded, and goes once the relay can't bill them any more. */
async function testLostRequestsDontPileUp(): Promise<void> {
  await onChannelAndLease({}, async (tap, session) => {
    const payer = () => (session instanceof MppVaultSession ? leasesIn(session).activeLeases.get(tap.url)! : session);
    const saved = () => (payer() as unknown as { unanswered: OpenCharge[] }).unanswered;
    await session.runTurn(vaultChat(2));
    for (let tries = 0; tries < 3; tries += 1) {
      tap.state.lose = "request";
      await assert.rejects(session.runTurn(vaultChat(22)));
    }
    const [first] = saved();
    assert.deepEqual([saved().length, first.replyLimit], [1, 22]);
    // A request that was refused, or never left, started nothing. It says nothing about the one before.
    tap.state.refuseStream = { status: 429, json: { detail: "busy" }, once: true };
    await assert.rejects(session.runTurn(vaultChat(8)));
    assert.deepEqual(saved(), [first]);
    const { fetch: send } = globalThis;
    globalThis.fetch = async (url, init) => {
      if (!String(url).endsWith("/api/mpp/stream")) return send(url, init);
      throw new TypeError("fetch failed", { cause: { code: "ECONNREFUSED" } });
    };
    await assert.rejects(session.runTurn(vaultChat(9)), /fetch failed/).finally(() => (globalThis.fetch = send));
    assert.deepEqual(saved(), [first]);
    await session.runTurn(vaultChat(2));
    assert.deepEqual(saved(), []);
  });
  await withChargingVaultRelay({}, async ({ open, chain }, tap) => {
    const start = () => open({ providerUrls: [tap.url] });
    let session = await start();
    const { ownerKey } = session as unknown as { ownerKey: string };
    const retired = () => leasesIn(session).retiredLeases.map((l) => Number(l.leaseId));
    tap.state.lose = "request";
    await assert.rejects(session.runTurn(vaultChat(22)));
    const lease = leasesIn(session).activeLeases.get(tap.url)!;
    lease.renewSuggested = true;
    await session.runTurn(vaultChat(2));
    assert.deepEqual([retired(), lease.unanswered.length], [[Number(lease.leaseId)], 1]);

    // Once that lease is over, the relay's next reply shows that nothing is owed on it.
    await session.close();
    const saved = listVaultCheckpoints(ownerKey)[0].leases.find((l) => l.leaseId === String(lease.leaseId))!;
    chain.ledger = lease.unlockLedger;
    session = await start();
    await session.runTurn(vaultChat(2));
    assert.deepEqual(retired(), []);

    // A relay that never replies again shows nothing, so the oldest of its leases go.
    await session.close();
    const [state] = listVaultCheckpoints(ownerKey);
    for (let id = 1_001; id <= 1_060; id += 1) {
      state.leases.push({ ...saved, providerUrl: "http://127.0.0.1:9", leaseId: String(id) });
    }
    saveVaultCheckpoint(state);
    session = await start();
    await session.runTurn(vaultChat(2));
    assert.deepEqual(retired(), Array.from({ length: 50 }, (_, i) => 1_011 + i));
  });
}

/** A relay that starts again with one more provider has another root. A running client pays it as before. */
async function testRelayAddsModels(isLost: boolean): Promise<void> {
  await onChannelAndLease({}, async (tap, session) => {
    const root = async () => (await fetchMppInfo(tap.url)).weights_root;
    await session.runTurn(vaultChat(22));
    const before = await root();
    await tap.restart({ STARCAST_DIRECT_PROVIDERS: "openai,deepseek,xai", XAI_API_KEY: "sk-test-xai" });
    assert.notEqual(await root(), before);
    if (isLost) {
      loseAfter(tap, 2, "leave");
      tap.state.noReceiptLookup = true;
      await assert.rejects(session.runTurn(vaultChat(22)));
      loseAfter(tap, null);
      tap.state.noReceiptLookup = false;
      await paysWithNext(tap, session, await fetchMppReceipt(tap.url, tap.metas.at(-1).stream_id));
    }
    const reply = await session.runTurn(vaultChat(22));
    assert.ok(reply.finalCharge?.pay);
    assert.deepEqual(signedTotals(tap).at(-1), [reply.receipt.cumulative_amount_stroops, 200]);
    await session.runTurn(vaultChat(2));
    assert.deepEqual(tap.streams().map((r) => r.status), isLost ? [200, 200, 402, 200, 200, 200] : [200, 200, 200]);
  });
}

/** A verified host's root is its model. A receipt for another one gets nothing. */
async function testVerifiedRootMustMatch(): Promise<void> {
  const refuses = async (tap: RelayTap, session: ChargedSession) => {
    tap.state.receipt = (receipt) => (receipt.weights_root = "cd".repeat(32));
    await assert.rejects(session.runTurn(vaultPrompt()), /not the verified model/);
    assert.equal(tap.receipts.length, 1);
    assert.equal(tap.finalVouchers().length, 0);
  };
  await withChargingRelay(
    {},
    async (tap) => refuses(tap, (await openCharged(tap, { defaultModel: undefined })).session),
    "colab_qwen30b_vllm_server",
  );
  await withVaultWorld(async ({ tierA, open }) => {
    const tap = await startRelayTap(tierA.url);
    await refuses(tap, await open({ providerUrls: [tap.url] })).finally(tap.close);
  });
}

/** Run `test` against a proxy that pays from a channel, and against one that pays from a vault. */
async function withChargingProxies(
  env: Record<string, string>,
  test: (tap: RelayTap, proxy: { baseUrl: string; shutdown: () => Promise<void> }, logs: string[]) => Promise<void>,
): Promise<void> {
  const local = { host: "127.0.0.1", port: 0 };
  await withChargingRelay(env, async (tap) => {
    const logs: string[] = [];
    const proxy = await startStarcastProxy({
      ...local,
      providerUrl: tap.url,
      budgetUsdc: 0.5,
      noOnchain: true,
      defaultModel: CHARGE_MODEL,
      logger: (line) => logs.push(line),
    });
    await test(tap, proxy, logs).finally(proxy.shutdown);
  });
  await withChargingVaultRelay(env, async ({ options, logs }, tap) => {
    const proxy = await startStarcastVaultProxy({ ...options, ...local, providerUrls: [tap.url] });
    await test(tap, proxy, logs).finally(proxy.shutdown);
  });
}

/** A reply that broke off is paid, but not passed on as a finished one. Quitting waits for the bill. */
async function testProxyReplyCutShort(): Promise<void> {
  await withChargingProxies(SLOW_RELAY, async (tap, proxy, logs) => {
    const ask = (stream: boolean) =>
      fetch(`${proxy.baseUrl}/v1/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model: CHARGE_MODEL, stream, max_tokens: 22, messages: chargeChat().messages }),
      });
    /** The client gets an error, and the relay what the reply cost. Returns whether any text was sent. */
    const breaksOff = async (asked: Promise<Response>) => {
      const res = await asked;
      const body = await res.text();
      assert.match(body, /broke off before its end\. What it cost up to there is paid/);
      assert.ok(!body.includes('"finish_reason":"stop"'), body);
      assert.deepEqual(signedTotals(tap).at(-1), [(await billOf(tap, -1)).cumulative_amount_stroops, 200]);
      const sent = /"content":"[^"]/.test(body);
      assert.equal(res.status, sent ? 200 : 502);
      return sent;
    };
    loseAfter(tap, 2, "leave");
    assert.equal(await breaksOff(ask(false)), false);
    assert.equal(await breaksOff(ask(true)), true);

    // Someone else can stop a reply too, as the Coordinator does for a withdrawal: here before its first piece.
    loseAfter(tap, null);
    const asked = ask(true);
    while (tap.metas.length < 3) await new Promise((resolve) => setTimeout(resolve, 5));
    await fetch(`${tap.url}/api/mpp/stream/${tap.metas[2].stream_id}/stop`, { method: "POST" });
    await breaksOff(asked);

    const running = await ask(true);
    await withShortWaits(proxy.shutdown);
    assert.equal(tap.receipts.length, 2);
    const bill = tap.receipts[1];
    assert.ok(bill.stopped && bill.final_charge.units > 0);
    assert.deepEqual(signedTotals(tap).at(-1), [bill.cumulative_amount_stroops, 200]);
    assert.ok(logs.some((l) => l.includes("Reply stopped. Waiting up to 45 seconds")));
    assert.ok(!(await running.text()).includes('"finish_reason":"stop"'));
  });
}

async function testFinalChargeSuite(): Promise<void> {
  console.log("[Test 23] Relay final charge: shared vectors, client checks, pay or decline, lost messages...");
  const cases: Array<[string, () => Promise<void>]> = [
    ["every shared vector, and rates out of proportion are refused", async () => testFinalChargeVectors()],
    [
      "a crafted receipt is paid only if every check holds, also for a stopped reply",
      async () => [false, true].forEach((stopped) => testFinalChargeValidator(stopped)),
    ],
    ["channel: an honest charge is paid, and both sides size the reply alike", testChargePaidOnChannel],
    ["unusable rates are never agreed to, and an old relay sees no change", testUnusableRatesAndOldRelays],
    ["channel: an inflated charge is declined and the relay is not paid again", testChargeDeclinedOnChannel],
    ["channel: changed rates and a relay that now requires the charge", testChargeTermsChangedOnChannel],
    ["channel: lost receipts and lost vouchers", testChargeLostMessagesOnChannel],
    ["the proxy reports the provider's usage and logs each charge", testChargeProxyUsage],
    ["starcast stream refuses a relay that requires the charge, before depositing", testStreamCommandRefusesRequiredCharge],
    ["vault: an honest charge is paid, also when its voucher is lost", testChargePaidOnLease],
    ["vault: an inflated charge is declined and the relay is not paid again", testChargeDeclinedOnLease],
    ["vault: changed rates, lost receipt and an unpaid charge", testChargeTermsChangedOnLease],
    ["thinking-only replies, and leases sized for the input", testChargeLeaseEdges],
    ["a recovered receipt may count pieces that never arrived", testChargeMissedPieces],
    ["a recovered receipt that counts too much gets nothing", testChargeInflatedRecovery],
    ["channel: an owed charge is paid from the saved context, or not at all", testChargeOwedOnChannel],
    ["channel: an owed charge survives a restart, and closing pays it", testChargeOwedAfterRestartOnChannel],
    ["vault: an owed charge is paid from the saved context, or not at all", testChargeOwedOnLease],
    ["vault: a signed reply is never billed again for more", testSignedReplyIsNotBilledAgain],
    ["a reply that was lost whole is still checked and paid", testChargeOwedForLostReply],
    ["leaving the vault pays what a relay is owed", testVaultExitPaysOwedCharge],
    ["a stopped reply pays its charge, also when the bill is late, and declines a wrong one", testStoppedReplyIsPaid],
    ["a stop that ends without a bill signs nothing, and is paid later", testStoppedReplyStaysPayable],
    ["a time limit on a host's answer holds after a garbage collection", testLimitsOutliveCollection],
    ["a dropped reply pays its charge at once, or with the next request", testDroppedReplyIsPaid],
    ["vault: a lease whose reply is still being billed is given back afterwards", testReleaseWaitsForBill],
    ["the proxy reports a reply that broke off, and quitting pays a stopped one", testProxyReplyCutShort],
    ["of two requests that got no answer, the one that ran is paid", testChargeOwedForOneOfTwo],
    ["a bill that fits none of two lost requests is not paid, and blocks its relay", testChargeThatFitsNoRequest],
    ["a wrong bill for a lost request blocks its relay when a different one follows", testWrongChargeForLostRequest],
    ["a bill for another channel, lease or vault is not paid, and blocks nobody", testChargeForAnotherPayer],
    ["a declined charge is not signed for again after a restart", testDeclinedChargeAfterRestart],
    ["channel: a lost request that ran on another channel names it", testLostRequestOnAnotherChannel],
    ["lost requests are still paid after a restart, also from an older state file", testLostRequestsOutlastRestart],
    ["a request refused because its first copy is running pays that copy", testChargeOwedForFirstCopy],
    ["a reply that is never billed does not hide the next one", testChargeOwedAfterUnbilledReply],
    ["vault: a reply on a new lease leaves what a busy one may owe", testChargeOwedOnBusyLease],
    ["vault: a reply from another host leaves what this one may owe", testChargeOwedBesideAnotherHost],
    ["lost requests are saved once each, and not for longer than they can be billed", testLostRequestsDontPileUp],
    ["a relay that adds a model is paid as before", () => testRelayAddsModels(false)],
    ["a relay that adds a model is paid for a dropped reply too", () => testRelayAddsModels(true)],
    ["a verified host is not paid for another model than the one checked", testVerifiedRootMustMatch],
  ];
  for (const [name, test] of cases) {
    await test();
    console.log(`  PASS: ${name}`);
  }
}

async function main(): Promise<void> {
  const suiteStateDir = fs.mkdtempSync(path.join(os.tmpdir(), "starcast-cli-suite-state-"));
  const origStateDir = process.env.STARCAST_STATE_DIR;
  process.env.STARCAST_STATE_DIR = suiteStateDir;
  try {
    console.log("=== starcast CLI Verification Suite ===");
    // Never ask the live Testnet how old a simulated channel is.
    StellarMppClient.prototype.getLatestLedgerSequence = async () => 100;
    // Nor for a wallet's USDC: every simulated wallet holds plenty unless a test says otherwise.
    StellarMppClient.prototype.getPaymentBalance = async () => 1_000_000n * UNITS_PER_USDC;
    // Nor for the judge's stake token and bond (the judge enforces them on-chain anyway).
    StellarMppClient.prototype.getJudgeConfig = async () => null;
    testVoucherParityWithPython();
    testPrivacyGuard();
    await testUsdcPaymentSuite();
    await testSimultaneousOpens();
    await testEndToEndMockServer();
    await testCancelAndCloseSerialization();
    await testAccountingSettlementAndVoucherIntegrity();
    await testRecoveryAndBoundaryEdgeCases();
    await testTxPollAndFullRecoverySuite();
    await testTransportRejectionAndFinalEdgeCases();
    await testFifthReviewOwnershipExpiryAndAccountingSuite();
    await testSixthReviewDurabilityLeasesIdentityAndRefreshSuite();
    await testSeventhReviewUpgradeLeasesRestartAndWriteResilienceSuite();
    await testEighthReviewFlockTopUpInterimUpgradeAndCandidateSuite();
    await testNinthReviewBoundaryOrderingUpgradeAndRollbackSuite();
    await testPullRequestReviewRegressions();
    await testOpenCodeToolCallingAndAntiCheatingSuite();
    await testPullRequest4ReviewFixes();
    await testBedrockMultiModelRelaySuite();
    await testUnifiedReviewHardeningSuite();
    await testWave2ProtocolAndCliHardeningSuite();
    await testUnifiedVaultSuite();
    await testFinalChargeSuite();
    console.log("\nALL CLI TESTS PASSED!");
  } finally {
    if (origStateDir === undefined) {
      delete process.env.STARCAST_STATE_DIR;
    } else {
      process.env.STARCAST_STATE_DIR = origStateDir;
    }
    fs.rmSync(suiteStateDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error("\nCLI TEST FAILED:", err);
  process.exit(1);
});
