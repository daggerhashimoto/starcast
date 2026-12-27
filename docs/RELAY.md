# Relay

`ml/tier_b_relay_server.py` answers with models of hosted providers. The web app uses it for free replies and web search. How to run and configure it is in [ml/README.md](../ml/README.md).

**The relay is not end-to-end encrypted.** It reads every message and passes it on to the provider of the model. So the apps keep it apart from sellers:

- A relay model answers only where the user picked it, and the web app says next to it that it is not end-to-end encrypted.
- What was encrypted for a seller is never sent to the relay. If a chat moves from a seller to the relay, those messages are left out.
- **Web search and files do not mix.** While a file is attached to a message, or is part of the chat that goes along, the web app does not ask for a search. The relay checks this itself too, whatever client asks: if any message of the user holds an attached file, it offers the model no search.
- The desktop app has no relay. Its Rust side does not even let the page reach that host.

Two sections follow that the code refers to. The first is what the v2 apps use. The second is for paid replies in channels and leases of Starcast v1, which the relay still supports and no v2 app uses. Those channels, vaults and vouchers are documented at the git tag `v1-final`.

## Free replies

A relay may give away replies to models that it lists with `free_tier_enabled: true` in `/api/mpp/info` and `/v1/models`, next to `guest_daily_turns`, `guest_max_tokens`, `wallet_daily_turns` and `wallet_max_tokens`. `free_tier.enabled` in `/api/mpp/info` says whether it does so at all, and `free_tier.only` whether it sells no replies. No channel, lease, voucher or charge is involved, and nothing about a free reply counts toward a paid one.

- **Asking:** `POST /api/mpp/stream` with `free_tier: true` and without `channel_id` or `vault_lease`. A request that names either is a paid one. The frames are the usual ones with `free_tier: true`, `free_tier_mode` (`guest` or `wallet`), `channel_id: 0`, a price of 0 and no voucher requests. `meta`, `receipt` and `error` carry `free_quota`, what is left afterwards.
- **Wallet proof:** `free_wallet_pk_hex`, `free_wallet_day` (`YYYY-MM-DD`, UTC) and `free_wallet_sig_hex`, an Ed25519 signature over 65 bytes: `"STARCAST_FREE_QUOTA_V1" || 0x00 || public key (32) || day (10, ASCII)`. It authorizes no payment. The relay takes another day's proof only within 5 minutes of midnight.
- **What is left:** `POST /api/mpp/free/quota` with `model` and, for a wallet, the same three proof fields.
- **Refusals:** `402` with `free_tier_unavailable`, `free_guest_quota_exceeded`, `free_wallet_quota_exceeded` or `free_global_cap_reached`, each with the usual `mpp_challenge` so that the client can pay instead. `429` with `rate_limited` or `free_concurrent_limit`. All but the first carry `free_quota`. A relay with `free_tier.only` lists only models with free replies, answers `429` in place of `402` and without a challenge, and refuses every request for a paid reply with `403` `free_replies_only`.
- **Counting:** a reply that fails before its first piece is given back. One that its reader stops or leaves is not, as the provider bills for it.

## Final charge for relay replies

A relay pays its provider for input, cached input and thinking the buyer never sees, but streamed vouchers cover only the pieces of text that arrive. The final charge closes that gap: one extra amount at the end of a reply, equal to its full cost minus what was already paid while streaming. It is counted in whole output-token units, so voucher preimages, the exact `amount == tokens * price` math and the contracts are unchanged.

`P` below is the turn's `price_per_token_stroops`. All arithmetic is on integers. `ml/testdata/final-charge-vectors.json` holds the test vectors.

### Published rates

A relay publishes `usage_rates` on every model in `/api/mpp/info` and `/v1/models`, and for the requested model in the 402 `mpp_challenge`. Each rate is `ceil(usd_per_1m * margin * 10_000_000)`: units of 0.0000001 USDC per million tokens, margin included.

```json
{
  "input_stroops_per_1m": 22000000,
  "cache_read_stroops_per_1m": 1100000,
  "cache_write_stroops_per_1m": 27500000,
  "output_stroops_per_1m": 110000000,
  "long_prompt": { "over_tokens": 272000, "input_stroops_per_1m": 44000000, "cache_read_stroops_per_1m": 2200000, "cache_write_stroops_per_1m": 55000000, "output_stroops_per_1m": 165000000 }
}
```

`long_prompt` is `null` or replaces all four rates for the whole request when its total input is more than `over_tokens`. Thinking is charged at the output rate.

`/api/mpp/info` and the challenge also carry `final_charge`, set by `MPP_FINAL_CHARGE`: `off` (default), `optional`, or `required`. It is always `off` when a flat price is set or per-model pricing is off.

### Agreeing to it

The client sends `usage_rates` in `POST /api/mpp/stream`: the exact object it read before the request. That both opts in and fixes the rates.

| Request | Relay | Result |
| :--- | :--- | :--- |
| No `usage_rates` | `off` or `optional` | The buyer pays for streamed units only. |
| No `usage_rates` | `required` | `402` `app_update_required`. |
| `usage_rates` | `off` | Ignored. The receipt has no `final_charge`. |
| Differ from the current rates | `optional` or `required` | `402` `usage_rates_changed`, with the current ones in the challenge. Nothing is streamed. |
| Equal | `optional` or `required` | `meta.usage_rates` repeats them. |

**On a channel, agreeing takes a signature.** Channel ids and client keys are public on-chain, so without one anybody could run up a debt for somebody else's key. A `channel_id` request with `usage_rates` carries the same `x-mpp-client-pk`, `x-mpp-timestamp` and `x-mpp-signature` headers as `GET /api/mpp/channel/{id}`, signed for that channel. The relay answers `400` or `401` without them. A vault request needs none: only the vault's own key can get a lease ticket.

Before opting in, a client checks that the rates are in proportion to the price it accepted: the base output rate is at most `P * 1_000_000`, no input-side rate is above the output rate of its tier, and no long-prompt rate is above 10 times its base rate.

### Setting input aside

The relay keeps room for the input before it starts, so input and output both fit in what is left:

- `reserve_tokens = ceil(utf8_bytes(JSON of messages and tools) / 3)`
- `reserve = ceil(reserve_tokens * max(input rate, cache write rate) / 1_000_000)`, with the long-prompt rates when `reserve_tokens > over_tokens`
- The reply limit is at most `(remaining - reserve) * 1_000_000 // max(P * 1_000_000, output rate)`. Below 1, the relay answers `402` `lease_exhausted` (vault) or `insufficient_deposit` (channel).

`meta.max_new_tokens` is the resulting limit. Clients add the same reserve when they size a lease.

### The charge

A relay adds the charge only when the provider ended the reply by itself, with a stop event, and reported both input and output tokens. For a reply that failed at the provider or at the relay, the buyer pays for what arrived, and the relay logs its likely loss. A finish reason that says the generation was interrupted, such as DeepSeek's `aborted`, is a failure too. That holds on every relay, also without a final charge: the reply ends with an `error` event (`stream_failed`) instead of a receipt.

**Leaving early doesn't waive it.** A buyer leaves by calling `/stop`, dropping the connection, withholding a voucher that is due, asking for the release of the lease, or asking for the receipt of the running reply (`POST /api/mpp/receipt`). The relay then sends no more text, but it goes on reading from the provider for up to `MPP_STOP_WAIT_SEC` (30 by default, at most 40), because providers report their usage only at the end.

- If the provider ends in that time, the receipt has `stopped: true` and carries the charge like any other. After a dropped connection or a withheld voucher the client finds out from `final_charge_unpaid`, as described under "Unpaid charges".
- The buyer doesn't pay for text that came after they left. The relay takes it out of `output_tokens`: `hidden thinking + floor(visible output * bytes sent / all bytes)`, counting the UTF-8 bytes of the visible text and tool calls, also of what the provider wrote past the reply limit. Thinking counts as visible only from a provider that streams it in full, like DeepSeek. OpenAI, Anthropic, xAI and Google stream a summary at most, so theirs is hidden and counts up to the provider's end. A client can only bound this count, not check it.
- If the provider takes longer, the relay cuts it off. There is no charge, and the buyer pays for what arrived. So leaving with more than that much of the reply still to come does avoid the charge, at the price of that part of the reply.
- To keep room for other buyers, the relay reads on for at most 4 replies per key and 16 in all at a time (half of its Bedrock workers, if that is less). It cuts off any others at once, without a charge. It also sends nothing to the provider for a buyer who left while the request was still waiting for a free connection.
- Until then the reply still occupies its lease or channel. A new request from the same key and `POST /api/mpp/receipt` wait for it, and `POST /api/mpp/lease/release` answers `409` `lease_busy`.
- Clients give up on an answer after 45 seconds, so a new request waits for at most 40 in all. After that it gets `402` `final_charge_unpaid` if a charge is open, or `409` `final_charge_pending` if an earlier reply is still being billed. On that `409` the client asks again later, and keeps its lease and what it saved.

A client that stops a reply therefore keeps the stream open and signs nothing final until the receipt arrives. A client from before this rule declines a charge on a stopped reply, so relays and clients have to be updated together.

**The last piece settles it.** In a reply with `usage_rates`, the relay holds the newest piece back until the next one arrives or the provider finishes. It therefore stores the receipt and the charge before it sends the last piece, and nothing after that changes them: not `/stop`, a missing voucher, a lost connection or a lease release. The whole answer can even be lost, `meta` included. Clients therefore save what they need to check the charge before they send the request, on a channel as well as on a lease, and take the stream id from `meta` or from the refusal that names it. Several requests in a row can go without an answer, and the relay may have run any of them. So a client keeps the numbers of each and pays a bill that fits one. An honest bill always does, which is why one that fits none counts as a failed check. A receipt that names another channel or lease says nothing about these requests: the client signs nothing for it and doesn't blame the relay. A new reply on a lease or channel settles everything asked there before it. So does a final voucher that the relay accepts, since it takes none for a reply that another one has followed. Neither says anything about the relay's other leases, where an earlier reply can still be running. A browser may even send the request twice by itself when its connection drops. The answer to the second copy is then a `final_charge_unpaid` for the first, so that refusal must not discard what was saved. If the relay hasn't seen yet that the first connection broke, it waits up to a second for that, even if both copies had to wait for an earlier reply before. Then it answers `409` (`lease_busy` on a lease), which must not discard anything either: the first copy can still be running and be billed. If the provider goes on for more than 10 seconds past the reply limit (on Bedrock: at all), the relay cuts it off and there is no charge.

- `output_tokens = min(reported output including thinking, meta.max_new_tokens)`
- `cost = ceil((input * input rate + cache_read * cache read rate + cache_write * cache write rate + output_tokens * output rate) / 1_000_000)`
- `units = max(0, ceil((cost - turn_tokens * P) / P))`, but never more than the lease or deposit still covers

Thinking that was already streamed is part of both `cost` and `turn_tokens`, so it is not charged twice.

The receipt keeps `turn_tokens` as the streamed units. `turn_amount_stroops` and every cumulative total, `tokens_streamed` among them, include the charge. It is itemised in `final_charge`, which the relay's `trace_root` covers:

```json
{
  "units": 2963,
  "amount_stroops": 325930,
  "cost_stroops": 330258,
  "streamed_cumulative_tokens": 40,
  "streamed_cumulative_amount_stroops": 4400,
  "usage": { "input_tokens": 11, "cache_read_tokens": 14, "cache_write_tokens": 0, "output_tokens": 3000, "hidden_thinking_tokens": 2960 },
  "usage_rates": { "...": "as agreed" },
  "long_prompt_applied": false
}
```

The three input counts never overlap, and `output_tokens` is the count after the `min` above. `hidden_thinking_tokens` is the part of it that was not streamed, as the provider reports it; it only explains the bill and never changes it. `final_charge` is absent when none applies, and its `units` can be 0. With units but no visible text, `turn_tokens` is 0 and the final voucher is still due.

### What the client checks

The client recomputes the charge from its own numbers and pays it only if all of these hold:

1. It sent `usage_rates` to a relay, and `final_charge.usage_rates` equals them.
2. `input_tokens + cache_read_tokens + cache_write_tokens` is at most the UTF-8 bytes of the messages and tools it sent, as compact JSON, plus 1,024.
3. `output_tokens` is at most the `max_new_tokens` it asked for, and `hidden_thinking_tokens` is at most `output_tokens`.
4. `long_prompt_applied` and `cost_stroops` match its own calculation, `units` is at most its own result, and `amount_stroops == units * P`.
5. The streamed totals match what it counted, the receipt's totals are those plus the charge, and the full total fits the lease or deposit.

The hidden thinking count cannot be verified, only bounded, so clients label it "reported by the provider". Check 2 bounds the input loosely, since a token is usually several bytes.

A relay's `weights_root` is only a hash of its model list. It changes when the operator adds a model and proves nothing, so clients don't compare it from one request to the next. `model_slot` has to match.

If a check fails, or a turn without `usage_rates` carries a `final_charge`, the client declines.

### Paying or declining

The charge is offered, not delivered. The relay's delivered total (channel status, `expected_prior_*`, interim vouchers) stays at the streamed total until a final voucher for the full total arrives, and then moves up to it.

For a receipt with a charge, the relay accepts a final voucher bound to its `trace_root` and `response_hash` for either total:

- **Full total:** the reply is paid.
- **Streamed total:** the buyer declined. The voucher settles like any other. The client still shows the reply and stops using that host. On a fresh lease with nothing streamed that total is zero, which no vault voucher can carry, so the client declines by signing nothing. It also signs nothing when it declines a bill for a request that got no answer. Even the piece count is then only the relay's word, and it may be a reply that was declined, and signed for, before.

### Unpaid charges

From the moment a receipt with `units > 0` exists until its full voucher arrives, the client key owes the charge. The relay refuses new replies to that key, on any lease or channel, with `402` `final_charge_unpaid` (`unpaid_amount_stroops`, and `unpaid_stream_id` when the request came with a lease ticket or the signed headers).

- **Parallel chats:** the relay waits up to 10 seconds for a voucher in flight before it refuses. If the connection broke before there was a receipt, it refuses at once until the client has asked for that receipt.
- **Lost voucher:** a request whose `prior_voucher` is the full final voucher of the unpaid reply pays it. The relay applies it before it compares `expected_prior_*` totals.
- **Lost receipt:** `POST /api/mpp/receipt` with `{"stream_id": "..."}` returns the receipt of a finished reply, so a client whose connection dropped can check and pay it. `404` when there is none. A reply with `usage_rates` that is still running ends first, as after `/stop`: asking for its receipt means that the client has lost it, even if the relay hasn't seen the connection break yet. The stream id works as the key to it, as it does for `/stop`, so clients keep it private. The client may have fewer pieces than `turn_tokens`. It accepts the difference if the text and tool calls it has are the beginning of the receipt's, and `turn_tokens` is at most `meta.max_new_tokens` and at most the UTF-8 bytes of the receipt's text and tool calls plus 64. It then checks the charge as usual and can show the full reply.
- **Signed once:** when a client has signed a final voucher for a reply, that total is fixed. If the relay still calls the reply unpaid, the client sends that same voucher again. It never signs another total for it, whatever receipt the relay then serves.
- **Leaving:** a client that closes a channel or exits a vault first tries to pay what it owes. A relay that cannot be reached must not hold up the exit. It leaves out replies that another open tab or process still has, because asking for the receipt of a running reply ends it.
- **Late payment:** the relay accepts the full voucher at any time, even when the lease or channel can no longer be claimed on-chain. The key works again, and the relay has lost that charge.
- **Limits:** debts are kept in memory, so a restart forgets them. Replies running at the same time on several leases can each end unpaid before the first refusal.
