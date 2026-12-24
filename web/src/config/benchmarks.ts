export interface MppStreamPreset {
  id: string;
  label: string;
  tag: string;
  prompt: string;
}

export const MPP_STREAM_PRESETS: MppStreamPreset[] = [
  {
    id: "mpp-soroban-audit",
    label: "Soroban Auth & Reentrancy Audit",
    tag: "SOROBAN RUST",
    prompt:
      "Audit this Soroban withdraw function for reentrancy and missing authorization: it calls token.transfer() before subtracting from persistent storage and skips user.require_auth(). Give the exact 4-line Rust fix concisely.",
  },
  {
    id: "mpp-protocol30",
    label: "Protocol 30 MPP Payment Channels",
    tag: "STELLAR P30",
    prompt:
      "Explain in 3 concise bullet points why off-chain Ed25519 cumulative vouchers over a one-way Soroban payment channel achieve zero ledger gas per streamed LLM token while allowing instant unspent refunds.",
  },
  {
    id: "mpp-poseidon2",
    label: "Protocol 25 BN254 Poseidon2 Proof",
    tag: "CRYPTOGRAPHY",
    prompt:
      "Why does binding an MPP payment channel settlement to a Protocol 25 native BN254 Poseidon2 single-row fraud proof eliminate the model bait-and-switch attack on untrusted GPU providers? Answer concisely.",
  },
  {
    id: "mpp-bait-check",
    label: "Integer Quantization Determinism",
    tag: "SYSTEMS",
    prompt:
      "Why must on-chain Soroban fraud-proof verification use strict pure-integer INT8 dot products with zero floating-point instructions for cross-GPU deterministic replay? Give 3 crisp points.",
  },
];

export const WASM_BINARY_AUDIT = [
  {
    name: "mpp_stream_channel.wasm (P30 Flagship)",
    sizeBytes: 31_908,
    sizeKiB: 31.2,
    limitKiB: 128,
    functions: 73,
    wasmOps: 8_231,
    floatTypes: 0,
    floatOpcodes: 0,
    tier: "Path A Flagship",
  },
  {
    name: "opml_judge.wasm (v2 · P25 Poseidon2)",
    sizeBytes: 37_389,
    sizeKiB: 36.5,
    limitKiB: 128,
    functions: 91,
    wasmOps: 9_905,
    floatTypes: 0,
    floatOpcodes: 0,
    tier: "Path A Flagship",
  },
  {
    name: "mpp_vault.wasm (Unified Vault)",
    sizeBytes: 35_897,
    sizeKiB: 35.1,
    limitKiB: 128,
    functions: 82,
    wasmOps: 9_412,
    floatTypes: 0,
    floatOpcodes: 0,
    tier: "Unified Vault",
  },
];

/** Measured shares of the 100M instruction cap. Keep in step with docs/BENCHMARKS.md. */
export const MPP_CHANNEL_ENTRYPOINTS = [
  {
    method: "open_channel",
    role: "Buyer locks a USDC deposit via SAC + verifies model_slot on opml-judge",
    cpuNote: "2.04%",
    gasPerToken: "1 tx / session",
  },
  {
    method: "verify_voucher_readonly",
    role: "Zero-gas 184-byte BTSR_MPP_VOUCH_2 Ed25519 + channel bounds verification",
    cpuNote: "1.32% (simulation)",
    gasPerToken: "0 gas / token",
  },
  {
    method: "top_up",
    role: "Extend budget on an open channel without interrupting token stream",
    cpuNote: "0.99%",
    gasPerToken: "Optional",
  },
  {
    method: "initiate_close",
    role: "Provider submits final Ed25519 voucher + bound opml_job_id",
    cpuNote: "3.20%",
    gasPerToken: "1 tx / close",
  },
  {
    method: "settle_channel",
    role: "Permissionless settlement: SettledHonest payout OR VoidedFraudRefund 100% refund",
    cpuNote: "2.17%",
    gasPerToken: "1 tx / settle",
  },
  {
    method: "cooperative_close",
    role: "Fast-path dual-auth instant payout + unspent deposit refund",
    cpuNote: "1.89%",
    gasPerToken: "1 tx fast-path",
  },
  {
    method: "emergency_refund",
    role: "Permissionless 100% deposit recovery if provider disappears past expiry_ledger",
    cpuNote: "0.87%",
    gasPerToken: "Timeout safety",
  },
];
