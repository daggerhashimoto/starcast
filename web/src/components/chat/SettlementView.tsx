import { useState } from "react";
import { tokenMoney, XLM_TOKEN_CONTRACT_ID } from "../../config/contracts";
import { describeOnChainModel } from "../../config/models";
import type { ChatController } from "../../lib/useChats";
import { CopyButton, Fact, TxLink } from "../Controls";
import { Icon } from "../Icon";
import { ChatError } from "./Composer";
import { LayerTrace } from "./LayerTrace";
import type { Navigation } from "./navigation";

// docs/BENCHMARKS.md §10.4, Proof E. This example stays separate from
// all channel state and never creates an entry in the session activity log.
const recorded = {
  id: "13",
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
function signed(value: number) {
  return String(value).replace("-", "−");
}

export function SettlementView({
  chat,
  nav,
  example = false,
}: {
  chat: ChatController;
  nav: Navigation;
  example?: boolean;
}) {
  const [expanded, setExpanded] = useState<"rounds" | "bond" | "transactions" | null>(null);
  const toggle = (name: NonNullable<typeof expanded>) =>
    setExpanded(expanded === name ? null : name);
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
  const rounds = example
    ? recorded.rounds
    : (state?.dispute?.round ??
      state?.rounds.filter((r) => r.stepType === "challenger_select_half").length);
  const transactions = example
    ? recorded.transactions
    : chat.current.transactions.filter((tx) => !!tx.txHash);

  const paused = !done && !chat.busy;
  const isUnverifiedRelayTier =
    !example && (channel?.channelTier === "UnverifiedRelay" || result?.tier === "UnverifiedRelay");
  const steps = isUnverifiedRelayTier
    ? ["Start relay close", "Settle channel"]
    : [
        "Submit inference",
        "Start close",
        dispute ? "Resolve dispute" : "Finalize result",
        "Settle channel",
      ];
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
  const share = done && deposit > 0n ? Number(paid) / Number(deposit) : 0;
  const back = example ? nav.recordFrom : "stream";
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
          <span className="sc-stamp">{example ? "Recorded example" : "This tab"}</span>
          <span>
            <span className="sc-desktop-only">Channel </span>#
            {example ? recorded.id : String(channel?.channelId)}
          </span>
        </div>
      </div>
      <section className={done ? "sc-outcome is-confirmed" : "sc-outcome"}>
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
          <h1 key={done ? "confirmed" : "pending"}>
            {done ? (
              <>
                {money.meter(fullySpent ? paid : deposit - paid)}{" "}
                <small>{fullySpent ? `${money.unit} paid` : money.unit}</small>
              </>
            ) : paused ? (
              "Finish closing"
            ) : (
              "Settlement"
            )}
          </h1>
          <p role="status">
            {done
              ? refunded
                ? `The contract found a mismatch at layer ${layer}, row ${row}. The provider received no payment.`
                : fullySpent
                  ? `Your ${state?.voucher.cumulativeTokens} tokens used the full deposit. There’s no remaining balance to return.`
                  : `The provider was paid for ${state?.voucher.cumulativeTokens} tokens. The rest of your deposit went back to your wallet.`
              : paused
                ? "Keep this tab open. Resume from the last confirmed step when you’re ready."
                : chat.status}
          </p>
        </div>
        <div className="sc-money">
          <div className="sc-transfer" aria-hidden="true">
            {done ? (
              <>
                {share > 0 && <i className="sc-payment" style={{ flexGrow: share }} />}
                {share < 1 && <i className="sc-return" style={{ flexGrow: 1 - share }} />}
              </>
            ) : (
              steps.map((step, i) => (
                <i
                  key={step}
                  className={
                    i < confirmed ? "is-complete" : !paused && i === confirmed ? "is-current" : ""
                  }
                />
              ))
            )}
          </div>
          <dl>
            <Fact label="Deposit">{money.meter(deposit)} {money.unit}</Fact>
            <Fact label={done ? "Provider payment" : "Metered cost"}>
              {money.meter(done ? paid : chat.spent)} {money.unit}
            </Fact>
            <Fact
              label={done ? "Returned to wallet" : dispute ? "Return if proven" : "Expected return"}
            >
              <span className="sc-mint">{money.meter(deposit - paid)} {money.unit}</span>
            </Fact>
          </dl>
          <div className="sc-caption">Stellar network fees are separate.</div>
          {done && !example && (
            <div className="sc-settled-actions sc-row">
              <button className="sc-button" onClick={() => nav.show("history")}>
                <Icon name="chats" size={16} /> Find a chat
              </button>
              <button className="sc-primary" disabled={chat.busy} onClick={nav.newChat}>
                New chat <Icon name="compose" size={16} />
              </button>
            </div>
          )}
        </div>
      </section>
      {!example && <ChatError chat={chat} nav={nav} />}
      {!done && (
        <section className="sc-steps">
          <div className="sc-split">
            <h2>Settlement progress</h2>
            <span className="sc-caption">
              {confirmed} of {steps.length} steps confirmed
            </span>
          </div>
          <ol>
            {steps.map((label, i) => (
              <li key={label} className="sc-row">
                <Icon
                  name={
                    i < confirmed
                      ? "check"
                      : i === confirmed
                        ? paused
                          ? "refresh"
                          : "loading"
                        : "channel"
                  }
                  className={
                    i < confirmed
                      ? "sc-mint"
                      : i === confirmed
                        ? paused
                          ? "sc-gold"
                          : "sc-spin"
                        : ""
                  }
                  size={17}
                />
                {label}
                <span className="sc-caption">
                  {i < confirmed
                    ? "Confirmed"
                    : i === confirmed
                      ? paused
                        ? "Retry this step"
                        : "In progress"
                      : "Waiting"}
                </span>
              </li>
            ))}
          </ol>
          {dispute && state?.dispute && (
            <div className="sc-stack">
              <LayerTrace bounds={bounds} layer={layer} count={channel?.model.numLayers ?? 48} />
              <p className="sc-small">
                Round {rounds} · Active range L{bounds?.lo}–L{bounds?.hi}
              </p>
            </div>
          )}
        </section>
      )}
      {done && (
        <div className="sc-glass">
          <section className="sc-entry sc-proof">
            <div className="sc-split">
              <h2 className="sc-row">
                <Icon name={dispute ? "disputedRow" : "proof"} size={20} />
                {dispute
                  ? "Dispute result"
                  : channel?.unverifiedRelay
                    ? "Relay commitment"
                    : "Model trace"}
              </h2>
              <span className="sc-small">
                {example
                  ? "Qwen3 30B-A3B"
                  : channel
                    ? channel.unverifiedRelay
                      ? `${describeOnChainModel(channel.model, { unverifiedRelay: true, bedrockModelId: channel.bedrockModelId, region: channel.bedrockRegion }).name} · UNVERIFIED_RELAY`
                      : `${describeOnChainModel(channel.model).name} · Slot #${channel.model.modelSlot}`
                    : "Qwen3"}
              </span>
            </div>
            <div className="sc-trace-data">
              {!channel?.unverifiedRelay && (
                <LayerTrace layer={layer} count={channel?.model.numLayers || 48} />
              )}
              <dl>
                {dispute ? (
                  <>
                    <Fact label="Layer / row">
                      {layer} / {row}
                    </Fact>
                    {verdict && (
                      <>
                        <Fact label="Provider result">
                          <span className="sc-gold">{signed(verdict.claimedYQ10)}</span>
                        </Fact>
                        <Fact label="Contract result">
                          <span className="sc-mint">{signed(verdict.computedYQ10)}</span>
                        </Fact>
                      </>
                    )}
                  </>
                ) : (
                  <>
                    <Fact label="Reply">{state?.receipt.turn_index}</Fact>
                    <Fact label="Final voucher">
                      #{state?.voucher.voucherSeq}
                      {state?.voucher.voucherVersion === 2 ? " · v2 (184B)" : ""}
                    </Fact>
                    <Fact label="Channel tier">
                      {isUnverifiedRelayTier ? "UnverifiedRelay" : "OpmlVerified"}
                    </Fact>
                    <Fact label={channel?.unverifiedRelay ? "Verification" : "Layer hashes"}>
                      {channel?.unverifiedRelay
                        ? "Tier B SHA-256 (UNVERIFIED_RELAY)"
                        : state?.receipt.layer_hashes.length}
                    </Fact>
                  </>
                )}
              </dl>
            </div>
            <div className="sc-proof-actions sc-split">
              {dispute ? (
                <>
                  <button
                    className="sc-text-action"
                    aria-expanded={expanded === "rounds"}
                    onClick={() => toggle("rounds")}
                  >
                    {rounds} dispute rounds
                    <Icon name="down" className="sc-next" size={13} />
                  </button>
                  {verdict?.fraudProven && (
                    <button
                      className="sc-text-action"
                      aria-expanded={expanded === "bond"}
                      onClick={() => toggle("bond")}
                    >
                      Provider bond slashed · {money.amount(verdict.slashedStakeStroops)} {money.unit}
                      <Icon name="down" className="sc-next" size={13} />
                    </button>
                  )}
                </>
              ) : (
                state && (
                  <>
                    <button
                      className="sc-text-action"
                      onClick={() => nav.inspect(state.receipt.stream_id)}
                    >
                      Reply receipt
                      <Icon name="down" className="sc-next" size={13} />
                    </button>
                    <button className="sc-text-action" onClick={() => nav.show("vouchers")}>
                      View hashes
                      <Icon name="down" className="sc-next" size={13} />
                    </button>
                  </>
                )
              )}
            </div>
            {expanded === "rounds" && (
              <div className="sc-proof-extra">
                <p>
                  Each round compared a midpoint hash and narrowed the search until only layer{" "}
                  {layer} remained. The contract checked row {row} there.
                </p>
                {state?.rounds.map((r, i) => (
                  <div className="sc-tx-line" key={i}>
                    {r.detail}
                    <TxLink hash={r.txHash} />
                  </div>
                ))}
              </div>
            )}
            {expanded === "bond" && (
              <div className="sc-proof-extra">
                <p>
                  The provider posted a separate bond for the model result. The judge applied the
                  penalty to that bond. The {money.amount(deposit)} {money.unit} channel refund is shown above.
                </p>
              </div>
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
              aria-expanded={expanded === "transactions"}
              onClick={() => toggle("transactions")}
            >
              Transactions
              <Icon name="down" className="sc-next" size={14} />
            </button>
          </>
        ) : (
          <button
            className="sc-text-action"
            aria-expanded={expanded === "transactions"}
            onClick={() => toggle("transactions")}
          >
            <Icon name="ledger" className="sc-desktop-only" />
            <span className="sc-desktop-only">Channel details and transactions</span>
            <span className="sc-phone-only">Transactions</span>
            <Icon name="down" className="sc-next" size={14} />
          </button>
        )}
        {example ? (
          <button className="sc-primary" onClick={() => nav.go("stream")}>
            Back to chat
            <Icon name="send" size={16} />
          </button>
        ) : (
          !done && (
            <button className="sc-primary" disabled={chat.busy} onClick={nav.settle}>
              {chat.busy ? "Settling…" : "Resume settlement"}
              <Icon name="send" size={16} />
            </button>
          )
        )}
      </div>
      {expanded === "transactions" && (
        <section className="sc-breakdown">
          {state && channel && (
            <>
              <dl>
                <Fact label="Closing voucher">
                  #{state.voucher.voucherSeq} · {state.voucher.cumulativeTokens} tokens
                </Fact>
                <Fact label="Channel tier">
                  {isUnverifiedRelayTier ? "UnverifiedRelay" : "OpmlVerified"}
                </Fact>
                <Fact label="Job">
                  {isUnverifiedRelayTier
                    ? "None (UnverifiedRelay)"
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
