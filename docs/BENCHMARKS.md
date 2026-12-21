# Starcast benchmarks and Testnet proofs

Every measurement below was collected from compiled `wasm32v1-none` binaries (`soroban-sdk 30.0.0`, `stellar-cli 30.0.1`), local Soroban `wasmi` execution, an NVIDIA L4 running `vLLM 0.35.0`, and live Stellar Testnet transactions.

## 1. Zero-float WASM binary audit

Audited via `python3 scripts/audit_wasm_no_floats.py` against Stellar's 128 KiB per-contract limit and zero-float determinism rule (including fail-closed checks on Import globals, `0xFD` SIMD, `0x1C` typed select, and unhandled opcodes).

| Contract binary | Optimized size | Limit | Functions | WASM ops | Float types | Float opcodes |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: |
| `mpp_stream_channel.wasm` (v2) | 31,908 B (31.2 KiB) | 128 KiB | 73 | 8,231 | 0 | 0 |
| `opml_judge.wasm` (hardened) | 37,389 B (36.5 KiB) | 128 KiB | 91 | 9,905 | 0 | 0 |

## 2. Soroban `wasmi` CPU and RAM metering

Measured with `mpp_stream_channel.wasm` (v2 `BTSR_MPP_VOUCH_2` + `ChannelTier`), `opml_judge.wasm`, and the Stellar asset contract (SAC) of a test asset inside Soroban's real metered WASM host, by `cargo test -p mpp-stream-channel flow_e -- --nocapture`. Buyer and provider are contract addresses there, so reading and writing a classic account's USDC trustline has not been measured. Every payment-channel entrypoint takes at most 3.2% of Stellar's 100M per-transaction CPU cap.

| Entrypoint | Operations executed | WASM CPU | % of 100M cap | RAM |
| :--- | :--- | ---: | ---: | ---: |
| `open_channel` | Tier A: cross-contract `get_model` and `get_config`, SAC `transfer`, and balance-delta check | 2,036,392 | 2.04% | 2.53 MiB |
| `open_relay_channel` | Tier B: SAC `transfer` and balance-delta check (no `opml-judge` lookup) | 972,325 | 0.97% | 1.27 MiB |
| `top_up` | SAC `transfer` and balance-delta check | 994,645 | 0.99% | 1.26 MiB |
| `verify_voucher_readonly` | 184 B v2 preimage (`network_id` + contract ID) and native `ed25519_verify` | 1,322,235 | 1.32% | 1.19 MiB |
| `initiate_close` | Tier A: v2 `ed25519_verify`, `UsedJob` 1:1 guard, `get_job`, `is_trace_slashed`, and `get_config` | 3,196,728 | 3.20% | 2.67 MiB |
| `initiate_relay_close` | Tier B: v2 `ed25519_verify` and window lock (no `opml-judge` lookup) | 1,523,402 | 1.52% | 1.22 MiB |
| `settle_channel` (Tier A) | Cross-contract `get_job`, `is_trace_slashed`, window check, and two SAC transfers | 2,165,907 | 2.17% | 2.53 MiB |
| `settle_channel` (Tier B) | Challenge window check and two SAC transfers (no `opml-judge` lookup) | 1,070,477 | 1.07% | 1.27 MiB |
| `cooperative_close` | Dual auth (`Open` or `ClosingPending`), v2 `ed25519_verify`, and two SAC transfers | 1,885,113 | 1.89% | 1.28 MiB |
| `settle_channel` (Tier B, client refused) | One SAC transfer, one refused SAC transfer recorded as an unpaid payout | 1,086,613 | 1.09% | 1.28 MiB |
| `claim_unpaid_payout` | Record removal and one SAC transfer | 769,043 | 0.77% | 1.23 MiB |
| `emergency_refund` | Full SAC deposit refund after expiry | 870,167 | 0.87% | 1.24 MiB |

For comparison, a single-row BN254 Poseidon2 verification on `opml_judge.wasm` for a larger 5,120-dim INT8 model (Slot #2, exact depth 19 + 6 + 13 proofs + real SAC bond slashing) metered at `37,456,798` CPU (`37.46%` of cap, `1.93 MiB` RAM). Slot #3 (`Qwen3-30B-A3B`, `d=2048`, depth 17 + 6 + 11) checks 2.5x fewer weights and 4 fewer Poseidon2 permutations per dispute.

## 3. GPU serving and integer verification parity

Model: `stelterlab/Qwen3-30B-A3B-Instruct-2507-AWQ` (30.5B total parameters, 3.3B active MoE, 48 layers, `d_model = 2048`, 2,048-token cap per turn) served on one NVIDIA L4 (`15.6 GiB` VRAM) with `vLLM 0.35.0` (`FlashAttention`, `MarlinLinearKernel`, `MarlinExperts`, `FlashInfer`, `--enable-prefix-caching`).

- Live streaming speed (Channel #10, honest): `68.39 tok/s` (53 tokens in 0.77 s). Across multi-turn runs, throughput ranged from `52 tok/s` to `81.4 tok/s`.
- Synchronous strict-voucher speed (Channel #13, waiting for HTTP Ed25519 voucher round-trips every 8 tokens): `29.49 tok/s`.
- Activation extraction overhead (`ml/bs_vllm_ext.py` `/collective_rpc` post-stream causal pass): 35 ms to 674 ms, with zero impact on CUDA graph token streaming.
- Pure-integer INT8 vs live GPU Marlin `qkv_proj` parity: `0.99973` cosine similarity.

## 4. Live Stellar Testnet transactions

These transactions were recorded before the move to USDC, on contracts that used the native XLM token, so deposits, payouts, bonds and slashes below are in XLM. Network fees are paid in XLM either way. These contracts were replaced on 2026-12-22; the README lists the current USDC contracts and their live runs.

### Contract deployments and Slot #3 registration

- `mpp-stream-channel` contract: [`CCTYBEIBXR4M6F2MZGIF7YT772YL2YP4H4M2BIGTJKLSAVILDNNXO3NH`](https://lab.stellar.org/r/testnet/contract/CCTYBEIBXR4M6F2MZGIF7YT772YL2YP4H4M2BIGTJKLSAVILDNNXO3NH)
  - Upload WASM: [`4f267ca6...47f795b4`](https://stellar.expert/explorer/testnet/tx/4f267ca6447317caff20b3be017f4a83e58e3b314ff7120d0dfc1f8347f795b4)
  - Deploy: [`a7a90bc1...289cd17d1`](https://stellar.expert/explorer/testnet/tx/a7a90bc14964ee9c7a3b2ef5064a43f19368f4493b548011633afcd289cd17d1)
  - Init (bound to `opml-judge` v2): [`b2714a8c...43b94070`](https://stellar.expert/explorer/testnet/tx/b2714a8ca74efcb455d8e8bd7dc295e638b19382a41e168880f5410343b94070)
- `opml-judge` v2 contract: [`CDBOXKICWC4Z5S2VK3SV7RGKQ24W6HWJ7MJGGYFXT7EVL57PL75EYHE2`](https://lab.stellar.org/r/testnet/contract/CDBOXKICWC4Z5S2VK3SV7RGKQ24W6HWJ7MJGGYFXT7EVL57PL75EYHE2)
  - Register Model Slot #3 (`Qwen/Qwen3-30B-A3B-Instruct-2507`, root `1682f28031affc5223544a1627f00a52323d7a25a7294fa3fc8614f394560b87`): [`ac54e4e9...9c78a0b7`](https://stellar.expert/explorer/testnet/tx/ac54e4e919ac58c24648cd4cb94bccc777fb0f332750094a1969796d9c78a0b7)

### Proof A: Honest pay-per-token stream and cooperative close (Channel #10)

1. `open_channel` (Channel #10, Slot #3, 2.0 XLM deposit, 10,762 stroops non-refundable): [`d7636411...3774b38e`](https://stellar.expert/explorer/testnet/tx/d7636411f9c5314ee3c633df7ce8f29fc8389de7ba976baad1e7088b3774b38e)
2. Streamed 53 tokens at `68.39 tok/s` with 6 off-chain Ed25519 vouchers at 0 gas per token.
3. `cooperative_close` (9,333 stroops non-refundable): [`42a62bef...1bb4328b7`](https://stellar.expert/explorer/testnet/tx/42a62bef19e89ed424a4d5721b4f6cef44cbd3d3a4b1f821da2ea9f1bb4328b7). Paid `53,000` stroops (`0.0053 XLM`) to the provider and auto-refunded `19,947,000` stroops (`1.9947 XLM`) to the buyer in one transaction.

### Proof B: Two-wallet CLI bait-and-switch slashing and 100% refund (Channel #13)

1. `open_channel` (Channel #13, Slot #3, 2.0 XLM deposit): [`fa5baf6c...01734d2`](https://stellar.expert/explorer/testnet/tx/fa5baf6cddd1d937cf7cf936be9e343127f7690b9fdf997d98aa4491601734d2)
2. Rogue provider submitted tampered 48-layer trace as `Job #8` (10.0 XLM bond): [`678282f2...0f3a2dc`](https://stellar.expert/explorer/testnet/tx/678282f28ce22d926999b4fbc8b1d9ae1773d30fa1c66a791fd0f8f020f3a2dc)
3. Rogue provider attempted cash-out via `initiate_close`: [`8e72f74f...531d43b`](https://stellar.expert/explorer/testnet/tx/8e72f74f25aa84f74daa2842fd69ce50067c3a5a1fcf8052239ff4395531d43b)
4. Buyer ran 5-round interactive bisection `[00..47]` to `L29` and called `resolve_single_row_fraud` (`L29 R412`, `computed_y_q10 = -39 != claimed_y_q10 = 461`), slashing 10.0 XLM: [`e687dcf6...127788c`](https://stellar.expert/explorer/testnet/tx/e687dcf65ae98965ff59fc6a590964cc259fdfd087b3fb55674947dcf127788c)
5. Permissionless `settle_channel` read `JobStatus::Slashed`, transitioned Channel #13 to `VoidedFraudRefund`, paid 0 to the provider, and refunded 100% (`2.0 XLM`) to the buyer: [`c7f4d08a...8958c2`](https://stellar.expert/explorer/testnet/tx/c7f4d08a3bd83d8df8f566a3c94f042302ed33011fe99d89d749e69a8b8958c2)
