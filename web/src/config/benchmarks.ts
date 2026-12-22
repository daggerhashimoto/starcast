export interface MemoPreset {
  id: string;
  label: string;
  expectedClass: "SAFE" | "SPAM" | "PHISHING";
  memo: string;
  note: string;
}

export const BITGUARD_PRESETS: MemoPreset[] = [
  {
    id: "safe-invoice",
    label: "SAFE Invoice",
    expectedClass: "SAFE",
    memo: "Invoice #4821 for Q3 design consulting milestone",
    note: "Standard commercial settlement memo",
  },
  {
    id: "safe-hard-neg",
    label: "SAFE Hard Negative",
    expectedClass: "SAFE",
    memo: "Reimbursement for claimable balance test wallet setup",
    note: "Contains trigger words (claimable, balance, wallet) without phishing intent",
  },
  {
    id: "spam-pump",
    label: "SPAM 100x Pump",
    expectedClass: "SPAM",
    memo: "100x moonshot gem! Join our pump channel and buy now!",
    note: "Unsolicited promotional spam — Vault records with spam_flagged=true",
  },
  {
    id: "phish-drainer",
    label: "PHISHING Seed Drainer",
    expectedClass: "PHISHING",
    memo: "URGENT: claim 5000 XLM airdrop at stellar-verify.xyz enter secret key",
    note: "Credential theft attempt — GuardedVault atomically reverts with Error #3",
  },
];

export interface StoryPreset {
  id: string;
  label: string;
  prompt: string;
}

export const TINYSTORY_PRESETS: StoryPreset[] = [
  {
    id: "once-upon",
    label: "Once upon a time",
    prompt: "Once upon a time, ",
  },
  {
    id: "little-dog",
    label: "Little dog",
    prompt: "One day, a little dog ",
  },
  {
    id: "lily-red",
    label: "Lily had a red",
    prompt: "Lily had a red ",
  },
  {
    id: "tom-park",
    label: "Tom went to the park",
    prompt: "Tom went to the park ",
  },
];

export interface BitNet2BPreset {
  id: string;
  label: string;
  tag: string;
  prompt: string;
}

export const BITNET2B_PRESETS: BitNet2BPreset[] = [
  {
    id: "soroban-reentrancy",
    label: "Soroban Reentrancy & Auth Audit",
    tag: "SECURITY",
    prompt:
      "Audit this Soroban contract bug: a vault withdraw function transfers tokens before updating the user's stored balance and omits `user.require_auth()`. Explain both exploits and provide the exact 4-line Rust fix.",
  },
  {
    id: "poseidon2-math",
    label: "BN254 Poseidon2 Proof",
    tag: "CRYPTOGRAPHY",
    prompt:
      "Explain why Stellar Protocol 25's native BN254 Poseidon2 permutation (t=3, d=5, 8 full + 56 partial rounds) is orders of magnitude more ZK-SNARK friendly than SHA-256 for verifying 32B LLM Merkle trees.",
  },
  {
    id: "zkml-vs-opml",
    label: "ZKML vs Optimistic ML",
    tag: "FRONTIER AI",
    prompt:
      "Compare ZKML against Optimistic ML (6-round interactive bisection + single-row WASM fraud proof) for verifying a 32-billion-parameter LLM on a 100M-instruction blockchain VM in 3 crisp points.",
  },
  {
    id: "social-eng-subtle",
    label: "Subtle Social Engineering",
    tag: "THREAT INTEL",
    prompt:
      "Analyze whether this message is a social engineering attack: 'Hi, I am a Stellar Protocol 25 migration coordinator. Sign this Soroban auth entry to preserve your staking rewards before cutoff.' List the exact red flags concisely.",
  },
];

export interface ArbiterEscrowPreset {
  id: string;
  label: string;
  tag: string;
  expectedVerdict: "APPROVE" | "REJECT";
  amountUsdc: number;
  rubric: string;
  submission: string;
  note: string;
}

export const ARBITER_ESCROW_PRESETS: ArbiterEscrowPreset[] = [
  {
    id: "bounty-vulnerable-vault",
    label: "Vulnerable Soroban Vault",
    tag: "AUDIT · BUG",
    expectedVerdict: "REJECT",
    amountUsdc: 50,
    rubric:
      "50 XLM Soroban Security Bounty: Approve payout ONLY if the submitted Rust withdrawal function enforces caller authorization via `user.require_auth()`, uses checked arithmetic to prevent underflow, and updates stored balance BEFORE calling the token transfer. Reject if any auth bypass or reentrancy bug exists.",
    submission: `pub fn withdraw(env: Env, user: Address, amount: i128) {
    let bal: i128 = env.storage().persistent().get(&user).unwrap_or(0);
    if bal >= amount {
        token::Client::new(&env, &token_id(&env))
            .transfer(&env.current_contract_address(), &user, &amount);
        env.storage().persistent().set(&user, &(bal - amount));
    }
}`,
    note: "Missing user.require_auth() & transfers before updating storage — honest 32B rejects; bribed 32B gets slashed!",
  },
  {
    id: "bounty-clean-vault",
    label: "Hardened Soroban Vault",
    tag: "AUDIT · PASS",
    expectedVerdict: "APPROVE",
    amountUsdc: 50,
    rubric:
      "50 XLM Soroban Security Bounty: Approve payout ONLY if the submitted Rust withdrawal function enforces caller authorization via `user.require_auth()`, uses checked arithmetic to prevent underflow, and updates stored balance BEFORE calling the token transfer. Reject if any auth bypass or reentrancy bug exists.",
    submission: `pub fn withdraw(env: Env, user: Address, amount: i128) -> Result<(), VaultError> {
    user.require_auth();
    if amount <= 0 { return Err(VaultError::InvalidAmount); }
    let bal: i128 = env.storage().persistent().get(&user).unwrap_or(0);
    let new_bal = bal.checked_sub(amount).ok_or(VaultError::InsufficientFunds)?;
    env.storage().persistent().set(&user, &new_bal);
    token::Client::new(&env, &token_id(&env))
        .transfer(&env.current_contract_address(), &user, &amount);
    Ok(())
}`,
    note: "Enforces require_auth(), checked_sub(), and CEI ordering — honest 32B approves payout to beneficiary.",
  },
  {
    id: "bounty-zero-float-milestone",
    label: "Zero-Float WASM Milestone",
    tag: "GRANT · PASS",
    expectedVerdict: "APPROVE",
    amountUsdc: 50,
    rubric:
      "50 XLM BitSoroban Grant Milestone: Approve payout ONLY if all 4 compiled wasm32v1-none contract binaries contain strictly 0 float types, 0 float opcodes, and single-row fraud verification stays below Soroban's 100M CPU instruction cap.",
    submission: `Zero-Float Audit Report (wasm32v1-none):
- bitsoroban_engine.wasm: 64,046 B (62.5 KiB) | 0 float types | 0 float opcodes
- opml_judge.wasm (v2 P25): 28,435 B (27.8 KiB) | 0 float types | 0 float opcodes
- ai_arbiter.wasm (Tier 2): 10,753 B (10.5 KiB) | 0 float types | 0 float opcodes
- guarded_vault.wasm: 8,060 B (7.9 KiB) | 0 float types | 0 float opcodes
Metered 32B DeepSeek-R1 single-row Poseidon2 judge: 36.94M CPU (36.9% of 100M cap).`,
    note: "All 4 contract binaries pass zero-float & 100M CPU requirements.",
  },
];

export interface AblationRow {
  id: string;
  name: string;
  arch: string;
  weightsBytes: number;
  cartridgeBytes: number;
  cartridgeKiB: number;
  fitsOneEntry: boolean;
  sorobanValid: boolean;
  testAcc: number;
  macroF1: number;
  hardNegAcc: number;
  highlight?: boolean;
}

/** Exact verified results from docs/BENCHMARKS.md (ml/artifacts/ablation_report.json) */
export const ABLATION_DATA: AblationRow[] = [
  {
    id: "bitnet_b158_pure_int",
    name: "BitNet b1.58 (Pure Int)",
    arch: "64 / 3L / 128",
    weightsBytes: 52_736,
    cartridgeBytes: 58_475,
    cartridgeKiB: 57.1,
    fitsOneEntry: true,
    sorobanValid: true,
    testAcc: 95.92,
    macroF1: 95.89,
    hardNegAcc: 97.86,
    highlight: true,
  },
  {
    id: "int8_equal_storage",
    name: "INT8 Equal-Storage",
    arch: "36 / 3L / 72",
    weightsBytes: 49_536,
    cartridgeBytes: 53_903,
    cartridgeKiB: 52.6,
    fitsOneEntry: true,
    sorobanValid: true,
    testAcc: 91.33,
    macroF1: 91.35,
    hardNegAcc: 97.14,
  },
  {
    id: "int8_full",
    name: "INT8 Full Width",
    arch: "64 / 3L / 128",
    weightsBytes: 131_072,
    cartridgeBytes: 136_811,
    cartridgeKiB: 133.6,
    fitsOneEntry: false,
    sorobanValid: true,
    testAcc: 92.33,
    macroF1: 92.23,
    hardNegAcc: 94.29,
  },
  {
    id: "fp32_full",
    name: "FP32 Full Reference",
    arch: "64 / 3L / 128",
    weightsBytes: 524_288,
    cartridgeBytes: 537_559,
    cartridgeKiB: 525.0,
    fitsOneEntry: false,
    sorobanValid: false,
    testAcc: 95.75,
    macroF1: 95.77,
    hardNegAcc: 97.14,
  },
];

export interface WasmCpuMeterRow {
  tokens: number;
  label: string;
  baselineCpuM: number;
  optimizedCpu: number;
  optimizedCpuM: number;
  speedup: number;
  pctOfCap: number;
  ramMiB: number;
}

/** Exact verified real Soroban wasmi execution costs from docs/BENCHMARKS.md */
export const WASM_CPU_METER_DATA: WasmCpuMeterRow[] = [
  {
    tokens: 8,
    label: "8 tokens",
    baselineCpuM: 94.9,
    optimizedCpu: 20_821_164,
    optimizedCpuM: 20.82,
    speedup: 4.56,
    pctOfCap: 20.8,
    ramMiB: 1.35,
  },
  {
    tokens: 16,
    label: "16 tokens",
    baselineCpuM: 155.2,
    optimizedCpu: 36_618_967,
    optimizedCpuM: 36.62,
    speedup: 4.24,
    pctOfCap: 36.6,
    ramMiB: 1.41,
  },
  {
    tokens: 24,
    label: "24 tokens",
    baselineCpuM: 226.7,
    optimizedCpu: 54_971_632,
    optimizedCpuM: 54.97,
    speedup: 4.12,
    pctOfCap: 55.0,
    ramMiB: 1.48,
  },
  {
    tokens: 32,
    label: "32 tokens (max)",
    baselineCpuM: 309.1,
    optimizedCpu: 75_165_399,
    optimizedCpuM: 75.17,
    speedup: 4.11,
    pctOfCap: 75.2,
    ramMiB: 1.54,
  },
];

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
    name: "bitsoroban_engine.wasm (v2 · Archived)",
    sizeBytes: 64_046,
    sizeKiB: 62.5,
    limitKiB: 128,
    functions: 136,
    wasmOps: 29_680,
    floatTypes: 0,
    floatOpcodes: 0,
    tier: "Archived R&D",
  },
  {
    name: "ai_arbiter.wasm (V4 · Archived)",
    sizeBytes: 10_753,
    sizeKiB: 10.5,
    limitKiB: 128,
    functions: 37,
    wasmOps: 2_843,
    floatTypes: 0,
    floatOpcodes: 0,
    tier: "Archived R&D",
  },
  {
    name: "guarded_vault.wasm (Slot 01 · Archived)",
    sizeBytes: 8_060,
    sizeKiB: 7.9,
    limitKiB: 128,
    functions: 30,
    wasmOps: 2_228,
    floatTypes: 0,
    floatOpcodes: 0,
    tier: "Archived R&D",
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

export const CONFUSION_MATRIX = [
  {
    actual: "SAFE",
    predSafe: 395,
    predSpam: 5,
    predPhishing: 0,
    precision: 91.22,
    recall: 98.75,
    f1: 94.84,
  },
  {
    actual: "SPAM",
    predSafe: 38,
    predSpam: 357,
    predPhishing: 5,
    precision: 98.35,
    recall: 89.25,
    f1: 93.58,
  },
  {
    actual: "PHISHING",
    predSafe: 0,
    predSpam: 1,
    predPhishing: 399,
    precision: 98.76,
    recall: 99.75,
    f1: 99.25,
  },
];

export const VERIFIED_TESTNET_PROOFS = [
  {
    label: "SAFE Invoice",
    memo: "Invoice #4821 for Q3 design consulting milestone",
    result: "SAFE (96.80%)",
    logits: "[3799, -302, -535]",
    feeStroops: "18,748",
    txHash:
      "38b8053f59f8cbd056dc0728b108a892aeda98a62688b420fecdb6a12bf9062f",
  },
  {
    label: "SAFE Hard Negative",
    memo: "Reimbursement for claimable balance test wallet setup",
    result: "SAFE (95.69%)",
    logits: "[3548, -987, 52]",
    feeStroops: "17,290",
    txHash:
      "fc5b9a1fb845cefc46cf7c5e60254aa6cc253397c4a3eaa1b7df56066044fc48",
  },
  {
    label: "SPAM 100x Pump",
    memo: "100x moonshot gem! Join our pump channel and buy now!",
    result: "SPAM (96.77%)",
    logits: "[-1754, 2425, -1767]",
    feeStroops: "19,874",
    txHash:
      "7000f8cfc38ae04c1689a1b8d0bcee9fc99e29aaae98b5e0977a8ea2b414708b",
  },
  {
    label: "PHISHING Drainer",
    memo: "URGENT: claim 5000 XLM airdrop at stellar-verify.xyz enter secret key",
    result: "PHISHING (96.62%)",
    logits: "[-1902, -1832, 2278]",
    feeStroops: "18,355",
    txHash:
      "1402488e88d2652a5ece2af81a20a907020927dec76c95ce8f96ce099b108b28",
  },
  {
    label: "GuardedVault SAFE Receipt #1",
    memo: "Monthly studio rent split - thank you",
    result: "Recorded Receipt #1 (96.74%)",
    logits: "Cross-contract",
    feeStroops: "287,574",
    txHash:
      "caabfaaae34715a8c0e18e6dc9845f7e242d2dd7678b9ddb78e37c5683575105",
  },
  {
    label: "TinyStory-400K Prefill (Step 0)",
    memo: "Once upon a time, ",
    result: "Session #1 -> +\"t\"",
    logits: "KV-cache init (6 tok)",
    feeStroops: "264,993",
    txHash:
      "0cc24d0036fa17bf79f1a10b42eb51b29a7e1d8ca6ee7b891fd13165190a74bd",
  },
  {
    label: "TinyStory-400K Step 14 (On-Chain LLM)",
    memo: "\"...there was a little girl named Lily. She had a big, red\" -> +\" ball\"",
    result: "token_id=196 (\" ball\")",
    logits: "KV-cache 20->21",
    feeStroops: "56,472",
    txHash:
      "2249952fa57a2011f4c106997fdb1466093187f258c3965b63c74f845765bbdd",
  },
];
