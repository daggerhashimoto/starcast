import { useState, type CSSProperties } from "react";
import { tokenMoney, XLM_TOKEN_CONTRACT_ID } from "../../config/contracts";
import { describeOnChainModel } from "../../config/models";
import { channelProof, PROOF } from "../../config/labels";
import type { ChatController } from "../../lib/useChats";
import { CopyButton, Fact, TxLink } from "../Controls";
import { Icon } from "../Icon";
import { ChatError } from "./Composer";
import { DisputeStory, searchFor, type Range } from "./DisputeStory";
import { LayerTrace } from "./LayerTrace";
import { MoneyRibbon } from "./MoneyRibbon";
import type { Navigation } from "./navigation";
import { countOf, ReplyHashes } from "./ReceiptParts";

// docs/BENCHMARKS.md §10.4, Proof E. This example stays separate from
// all channel state and never creates an entry in the session activity log.
const recorded = {
  id: "13",
  layers: 48,
  deposit: 20000000n,
  paid: 0n,
  rounds: 5,
  verdict: {
    layerIdx: 29,
    rowIdx: 412,
    claimedYQ10: 461,
    computedYQ10: -39,
    slashedStakeStroops: 100000000n,
    fraudProven: true,
  },
  transactions: [
    {
      method: "open_channel",
      txHash: "fa5baf6cddd1d937cf7cf936be9e343127f7690b9fdf997d98aa4491601734d2",
    },
    {
      method: "resolve_single_row_fraud",
      txHash: "e687dcf65ae98965ff59fc6a590964cc259fdfd087b3fb55674947dcf127788c",
    },
    {
      method: "settle_channel",
      txHash: "c7f4d08a3bd83d8df8f566a3c94f042302ed33011fe99d89d749e69a8b8958c2",
    },
  ],
};
const labels: Record<string, string> = {
  open_channel: "Open channel",
  open_relay_channel: "Open relay channel",
  initiate_relay_close: "Start relay close",
  cooperative_close: "Cooperative close",
  resolve_single_row_fraud: "Prove mismatch",
  settle_channel: "Settle",
  finalize_honest: "Finalize inference",
};
/** The recording kept the layer and the number of rounds. The path between them follows from the two. */
const path = searchFor(recorded.verdict.layerIdx, recorded.layers);
const recordedRounds: Range[] = path.length === recorded.rounds + 1 ? path : [path[path.length - 1]];

const RECORD = ["Record the reply", "The provider puts the reply’s hashes and a bond on Stellar."];
const CLAIM = ["Start closing", "The provider claims the total you signed for."];
const PAY = ["Split the deposit", "The contract pays the provider and returns the rest to you."];
const FINISH = ["Finalize the record", "Nobody disputes the reply, so the provider gets its bond back."];
const JUDGE = [
  "Resolve the dispute",
  "The contract narrows the model down to one layer and re-does one row of it.",
];
const REFUND = ["Return the deposit", "If the mismatch is proven, you get everything back."];

export function SettlementView({
  chat,
  nav,
  example = false,
}: {
  chat: ChatController;
  nav: Navigation;
  example?: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const state = example ? null : chat.current.settlement;
  const channel = example ? null : chat.current.channel;
  // The recorded dispute ran before the move to USDC.
  const money = example ? tokenMoney(XLM_TOKEN_CONTRACT_ID, chat.appConfig) : chat.money;
  const result = state?.result;
  const paid = example
    ? recorded.paid
    : result?.status === "SettledHonest"
      ? result.claimedAmountStroops
      : result || state?.bundle
        ? 0n
        : chat.spent;
  const deposit = example ? recorded.deposit : (result?.depositStroops ?? chat.deposit);
  const done = example || !!result;
  const fullySpent = done && paid === deposit;
  const dispute = example || !!state?.bundle;
  const verdict = example ? recorded.verdict : state?.verdict;
  const refunded = example || result?.status === "VoidedFraudRefund";
  const disputedReceipt = dispute ? state?.receipt : undefined;
  const layer = verdict?.layerIdx ?? disputedReceipt?.tampered_layer ?? undefined;
  const row = verdict?.rowIdx ?? disputedReceipt?.tampered_row;
  const bounds = !done ? state?.dispute : undefined;
  const rounds = example ? recordedRounds : (state?.history ?? []);
  // Only a verdict names a wrong layer. A provider that never answers loses without one.
  const proven = !!verdict?.fraudProven;
  const missedDeadline =
    refunded && !verdict && chat.current.transactions.some((t) => t.method === "claim_timeout");
  const transactions = example
    ? recorded.transactions
    : chat.current.transactions.filter((tx) => !!tx.txHash);

  const paused = !done && !chat.busy;
  const isUnverifiedRelayTier =
    !example && (channel?.channelTier === "UnverifiedRelay" || result?.tier === "UnverifiedRelay");
  const steps = isUnverifiedRelayTier
    ? [CLAIM, PAY]
    : dispute
      ? [RECORD, CLAIM, JUDGE, REFUND]
      : [RECORD, CLAIM, FINISH, PAY];
  const finalized =
    state?.verdict?.fraudProven || transactions.some((t) => t.method === "finalize_honest");
  const confirmed = isUnverifiedRelayTier
    ? done
      ? 2
      : state?.closing
        ? 1
        : 0
    : finalized
      ? 3
      : state?.closing
        ? 2
        : state?.jobId != null
          ? 1
          : 0;
  // A paid final charge is counted in token units, which are not tokens that anybody read.
  const charged = !example && chat.current.turns.some((t) => !!t.charge?.units);
  const share = deposit > 0n ? Number(paid) / Number(deposit) : 0;
  const layers = example ? recorded.layers : channel?.model.numLayers || 48;
  const relay = !!channel?.unverifiedRelay;
  const back = example ? nav.recordFrom : "stream";
  const amount = money.meter(fullySpent ? paid : deposit - paid);
  const unit = fullySpent ? `${money.unit} paid` : money.unit;
  const split = (
    <MoneyRibbon
      share={share}
      expected={!done}
      paid={[
        done ? "Provider payment" : "Metered cost",
        `${money.meter(done ? paid : chat.spent)} ${money.unit}`,
      ]}
      back={[
        done ? "Returned to wallet" : dispute ? "Return if proven" : "Expected return",
        `${money.meter(deposit - paid)} ${money.unit}`,
      ]}
      note={`${example ? "The buyer’s" : "Your"} deposit was ${money.meter(deposit)} ${money.unit}. Stellar network fees are separate.`}
    />
  );
  return (
    <main className={`sc-page sc-settlement${done ? "" : " is-pending"}`}>
      <div className="sc-split sc-crumbs">
        <button
          className="sc-text-action"
          onClick={() => (example ? nav.backFromRecord() : nav.go("stream"))}
        >
          <Icon name="send" className="sc-back" size={16} />
          {back === "benchmarks" ? "Benchmarks" : back === "activity" ? "Activity" : "Chat"}
        </button>
        <div className="sc-row">
          {example && <span className="sc-stamp">Recorded example</span>}
          <span>
            <span className="sc-desktop-only">Channel </span>#
            {example ? recorded.id : String(channel?.channelId)}
          </span>
        </div>
      </div>
      <section className={done ? "sc-outcome is-confirmed" : "sc-outcome"}>
        <div className="sc-outcome-head">
          <div>
            <div className={`sc-row sc-result-label ${paused ? "sc-gold" : "sc-mint"}`}>
              <Icon
                name={fullySpent ? "check" : done ? "returned" : paused ? "attention" : "loading"}
                className={done || paused ? "" : "sc-spin"}
              />
              {done
                ? refunded
                  ? "Full deposit returned"
                  : fullySpent
                    ? "Channel settled"
                    : "Balance returned"
                : paused
                  ? "Settlement paused"
                  : dispute
                    ? "Disputing the result"
                    : "Closing the channel"}
            </div>
            <h1
              key={done ? "confirmed" : "pending"}
              style={{ "--amount": amount.length, "--unit": unit.length } as CSSProperties}
            >
              {done ? (
                <>
                  {amount} <small>{unit}</small>
                </>
              ) : paused ? (
                "Finish closing"
              ) : dispute ? (
                "Claiming your deposit back"
              ) : (
                "Settling up"
              )}
            </h1>
            <p role="status">
              {done
                ? missedDeadline
                  ? "The provider missed its deadline to answer, so the contract ruled for you. The provider received no payment."
                  : refunded
                    ? `The contract found a mismatch${layer == null || row == null ? "" : ` at layer ${layer}, row ${row}`}. The provider received no payment.`
                    : fullySpent
                      ? `Your ${charged ? "replies" : `${state?.voucher.cumulativeTokens} tokens`} used the full deposit. There’s no remaining balance to return.`
                      : `The provider was paid ${charged ? `${money.meter(paid)} ${money.unit}, final charge included` : `for ${state?.voucher.cumulativeTokens} tokens`}. The rest of your deposit went back to your wallet.`
                : paused
                  ? "Keep this tab open. Resume from the last confirmed step when you’re ready."
                  : chat.status}
            </p>
          </div>
          {done && !example && (
            <div className="sc-settled-actions">
              <button className="sc-primary" disabled={chat.busy} onClick={nav.newChat}>
                New chat <Icon name="compose" size={16} />
              </button>
              <button className="sc-button" onClick={() => nav.show("history")}>
                <Icon name="chats" size={16} /> Find a chat
              </button>
            </div>
          )}
          {paused && (
            <div className="sc-settled-actions">
              <button className="sc-primary" onClick={nav.settle}>
                Resume settlement <Icon name="send" size={16} />
              </button>
            </div>
          )}
        </div>
        {done && split}
      </section>
      {!example && <ChatError chat={chat} nav={nav} />}
      {!done && (
        <section className="sc-steps">
          <div className="sc-split">
            <h2>{paused ? "Where it stopped" : "Keep this tab open"}</h2>
            <span className="sc-small">
              {confirmed} of {steps.length} steps confirmed
            </span>
          </div>
          <ol>
            {steps.map(([label, detail], i) => {
              const stage = i < confirmed ? "is-done" : i > confirmed ? "" : paused ? "is-paused" : "is-now";
              return (
                <li key={label} className={stage} aria-current={i === confirmed ? "step" : undefined}>
                  <Icon
                    name={i < confirmed ? "check" : i > confirmed ? "channel" : paused ? "refresh" : "loading"}
                    className={stage === "is-now" ? "sc-spin" : ""}
                    size={18}
                  />
                  <div>
                    <strong>{label}</strong>
                    <p>{detail}</p>
                  </div>
                  <span>
                    {i < confirmed
                      ? "Confirmed"
                      : i > confirmed
                        ? "Waiting"
                        : paused
                          ? "Retry this step"
                          : "In progress"}
                  </span>
                </li>
              );
            })}
          </ol>
          {dispute && bounds && (
            <div className="sc-steps-search">
              <LayerTrace
                bounds={bounds}
                layer={bounds.lo === bounds.hi ? layer : undefined}
                count={layers}
                hashes={state?.receipt.layer_hashes}
              />
              <p>
                {bounds.lo === bounds.hi
                  ? `Round ${bounds.round}. Only layer ${bounds.lo} is left.`
                  : `Round ${bounds.round}. The mismatch is somewhere in layers ${bounds.lo} to ${bounds.hi}.`}
              </p>
            </div>
          )}
        </section>
      )}
      {!done && split}
      {done && (
        <div className="sc-glass">
          <section className="sc-entry sc-proof">
            <div className="sc-split sc-proof-head">
              <h2>
                {dispute
                  ? proven
                    ? "How the mismatch was found"
                    : "How far the search got"
                  : relay
                    ? "What your last receipt holds"
                    : "The last reply’s trace"}
              </h2>
              <span className="sc-small">
                {example
                  ? "Qwen3 30B-A3B"
                  : channel
                    ? describeOnChainModel(channel.model, {
                        unverifiedRelay: relay,
                        bedrockModelId: channel.bedrockModelId,
                        region: channel.bedrockRegion,
                      }).name
                    : "Qwen3"}
              </span>
            </div>
            {dispute ? (
              <>
                {proven && layer != null && row != null && (
                  <dl className="sc-found">
                    <dt>Layer / row</dt>
                    <dd>
                      {layer} / {row}
                    </dd>
                  </dl>
                )}
                <DisputeStory
                  rounds={rounds.length ? rounds : [{ lo: 0, hi: layers - 1 }]}
                  layer={proven ? layer : undefined}
                  row={proven ? row : undefined}
                  count={layers}
                  hashes={state?.receipt.layer_hashes}
                  verdict={verdict}
                  money={money}
                  example={example}
                />
                {missedDeadline && (
                  <p className="sc-story-note">
                    The provider stopped answering, so the contract never checked a row.
                  </p>
                )}
              </>
            ) : (
              state && (
                <>
                  {relay ? (
                    <ReplyHashes receipt={state.receipt} />
                  ) : (
                    <LayerTrace count={layers} hashes={state.receipt.layer_hashes} inspect />
                  )}
                  <div className="sc-proof-standing">
                    <strong>
                      {relay ? PROOF.UnverifiedRelay.label : "Settled without a dispute"}
                    </strong>
                    <p>
                      {relay
                        ? PROOF.UnverifiedRelay.detail
                        : "This channel is closed, so its replies can no longer be challenged. The receipt still holds the hash of every layer."}
                    </p>
                  </div>
                  <div className="sc-proof-actions sc-split">
                    <button
                      className="sc-text-action"
                      onClick={() => nav.inspect(state.receipt.stream_id)}
                    >
                      Open the receipt
                      <Icon name="down" className="sc-next" size={13} />
                    </button>
                    <button className="sc-text-action" onClick={() => nav.show("vouchers")}>
                      View hashes
                      <Icon name="down" className="sc-next" size={13} />
                    </button>
                  </div>
                </>
              )
            )}
          </section>
        </div>
      )}
      <div className="sc-trail">
        {example ? (
          <>
            {recorded.transactions.map((tx) => (
              <div key={tx.txHash} className="sc-trail-link">
                {labels[tx.method]}
                <TxLink hash={tx.txHash} />
              </div>
            ))}
            <button
              className="sc-text-action sc-phone-only"
              aria-expanded={expanded}
              onClick={() => setExpanded(!expanded)}
            >
              Transactions
              <Icon name="down" className="sc-next" size={14} />
            </button>
          </>
        ) : (
          <button
            className="sc-text-action"
            aria-expanded={expanded}
            onClick={() => setExpanded(!expanded)}
          >
            <Icon name="ledger" className="sc-desktop-only" />
            <span className="sc-desktop-only">Channel details and transactions</span>
            <span className="sc-phone-only">Transactions</span>
            <Icon name="down" className="sc-next" size={14} />
          </button>
        )}
        {example && (
          <button className="sc-primary" onClick={() => nav.go("stream")}>
            Back to chat
            <Icon name="send" size={16} />
          </button>
        )}
      </div>
      {expanded && (
        <section className="sc-breakdown">
          {state && channel && (
            <>
              <dl>
                <Fact label="Closing voucher">
                  #{state.voucher.voucherSeq} ·{" "}
                  {charged
                    ? `${money.meter(state.voucher.cumulativeAmountStroops)} ${money.unit}`
                    : countOf(state.voucher.cumulativeTokens, "token")}
                </Fact>
                <Fact label="Last reply">
                  Reply {state.receipt.turn_index} · {state.receipt.layer_hashes.length} layer hashes
                </Fact>
                <Fact label="Replies">
                  {channel && PROOF[channelProof(channel)].label}
                </Fact>
                <Fact label="Job">
                  {isUnverifiedRelayTier
                    ? "None"
                    : state.jobId != null
                      ? "#" + state.jobId
                      : "Pending"}
                </Fact>
                <Fact label="Trace root">
                  {state.receipt.trace_root}
                  <CopyButton value={state.receipt.trace_root} label="Copy trace root" />
                </Fact>
                {done &&
                  (["buyer", "provider"] as const).map((role) => {
                    const before = channel.before[role],
                      after = state.after?.[role];
                    return (
                      <Fact
                        label={role === "buyer" ? "Buyer balance" : "Provider balance"}
                        key={role}
                      >
                        {before != null ? money.meter(before) : "—"} →{" "}
                        {after != null ? money.meter(after) : "—"} {money.unit}
                      </Fact>
                    );
                  })}
              </dl>
              <p>
                {money.unit === "XLM"
                  ? "Balances include Testnet transaction fees."
                  : `${money.unit} balances. Network fees are paid in XLM.`}{" "}
                Judge credits are recorded separately.
              </p>
            </>
          )}
          {transactions.map((tx) => (
            <div className="sc-tx-line" key={tx.txHash}>
              <span>
                {state?.rounds.find((r) => r.txHash === tx.txHash)?.detail ??
                  labels[tx.method] ??
                  tx.method.replaceAll("_", " ")}
              </span>
              <TxLink hash={tx.txHash} />
            </div>
          ))}
        </section>
      )}
    </main>
  );
}
