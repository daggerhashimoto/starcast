import { useRef, useState } from "react";
import type { ChatMessage, ReclaimResult, RelayNote, SettleResult, TurnReceipt, V2ChatHook, VaultHook, WalletHook } from "../hooks/index.js";
import { amount, dateTime, number, plural, shorten } from "./format.js";
import { Icon } from "./StarcastIcon.js";
import { CopyValue, Drawer, Encryption, Money, Notice, RelayBadge, Spinner } from "./ui.js";

export function billedMessages(messages: ChatMessage[]) {
  return messages.filter((message): message is ChatMessage & { receipt: TurnReceipt } =>
    message.role === "assistant" && message.receipt !== null);
}

function ReceiptDetail({ receipt, encrypted, model, createdAt }: Pick<ChatMessage, "encrypted" | "model" | "createdAt"> & { receipt: TurnReceipt }) {
  const { usage } = receipt;
  return (
    <section className="drawer-section receipt-detail">
      <div className="receipt-model">
        <h3><Icon name="voucher" size={17} />{model}</h3>
        <p>{dateTime(createdAt / 1000)}</p>
      </div>
      <div className="between">
        <p className="big-amount"><Money value={amount(receipt.turnCostUsdc)} /> <span>USDC</span></p>
        <Encryption active={encrypted} />
      </div>
      <dl className="data-list">
        <div><dt>Input tokens</dt><dd>{number(usage.input_tokens)}</dd></div>
        <div><dt>Cache read</dt><dd>{number(usage.cache_read_tokens)}</dd></div>
        <div><dt>Cache write</dt><dd>{number(usage.cache_write_tokens)}</dd></div>
        <div><dt>Output tokens</dt><dd>{number(usage.output_tokens)}</dd></div>
        <div><dt>Reasoning tokens</dt><dd>{number(usage.reasoning_tokens)}</dd></div>
      </dl>
      <p>{encrypted ? "Sealed in this browser and opened by the seller. The directory only passed on ciphertext." :
        "Sent as plaintext. The directory and the seller could read this turn."}</p>
      <dl className="data-list identifiers">
        {encrypted && <div><dt>Encryption</dt><dd title="STARCAST_E2EE_V1">X25519, AES-256-GCM</dd></div>}
        <div><dt>Receipt SHA-256</dt><dd><CopyValue value={receipt.receiptHash} label="receipt hash" /></dd></div>
        <div><dt>Channel ID</dt><dd><CopyValue value={receipt.channelId} label="channel ID" /></dd></div>
        <div><dt>Seller</dt><dd><CopyValue value={receipt.sellerAddress} label="seller address" /></dd></div>
      </dl>
    </section>
  );
}

/** For a reply of the relay. There is no receipt, and this says what that means. */
function RelayDetail({ message: { model, relay, sources } }: { message: ChatMessage & { relay: RelayNote } }) {
  return (
    <section className="drawer-section receipt-detail">
      <div className="between">
        <p className="big-amount">Free</p>
        <RelayBadge />
      </div>
      <dl className="data-list">
        <div><dt>Model</dt><dd>{model}</dd></div>
        <div><dt>Reply tokens</dt><dd>{number(relay.tokens)}</dd></div>
        {relay.tokensPerSec !== null && <div><dt>Speed</dt><dd>{number(Math.round(relay.tokensPerSec))} tok/s</dd></div>}
        {sources && <div><dt>Web sources</dt><dd>{number(sources.length)}</dd></div>}
      </dl>
      <p className="warning">Not end-to-end encrypted. Starcast’s relay reads the messages and passes them on to the model.</p>
      <dl className="data-list identifiers">
        <div><dt>Reply SHA-256</dt><dd><CopyValue value={relay.responseHash ?? ""} label="reply hash" /></dd></div>
      </dl>
      <p>Nothing was paid, so there is no signed receipt and no channel. The hash only shows that the reply arrived whole.</p>
    </section>
  );
}

type Stage = "idle" | "open" | "closing" | "waiting" | "closed";

const lifecycle = [
  ["Reserved", "Part of your balance is set aside for one seller."],
  ["Paying per reply", "Each reply updates a signed voucher. No transaction, no fee."],
  ["Settled", "The seller is paid what the last voucher says. The rest returns to your balance."],
] as const;

function Lifecycle({ stage }: { stage: Stage }) {
  const current = { idle: -1, open: 1, closing: 2, waiting: 2, closed: 3 }[stage];
  return (
    <ol className="lifecycle" aria-label="Channel lifecycle">
      {lifecycle.map(([name, detail], i) => (
        <li key={name} className={i < current ? "done" : i === current ? "current" : ""} aria-current={i === current ? "step" : undefined}>
          <span className="node" aria-hidden="true">{i < current && <Icon name="check" size={11} />}</span>
          <strong>{i === 2 && stage === "waiting" ? "Close requested" : name}</strong>
          <p>{detail}</p>
        </li>
      ))}
    </ol>
  );
}

function spent(stroops: bigint) {
  const units = stroops / 10_000_000n;
  const fraction = (stroops % 10_000_000n).toString().padStart(7, "0").replace(/0+$/, "");
  return fraction ? `${units}.${fraction}` : units.toString();
}

interface ReceiptsProps {
  open: boolean;
  receiptId?: string;
  inspect: (id: string) => void;
  onClose: () => void;
  openVault: () => void;
  wallet: WalletHook;
  vault: VaultHook;
  chat: V2ChatHook;
}

export function Receipts({ open, receiptId, inspect, onClose, openVault, wallet, vault, chat }: ReceiptsProps) {
  // The drawer may close while the wallet is signing. Keep the results until the session changes.
  const [results, setResults] = useState<SettleResult[] | null>(null);
  const [reclaims, setReclaims] = useState<Record<string, ReclaimResult>>({});
  const [reclaiming, setReclaiming] = useState<string>();
  const detail = useRef<HTMLDivElement>(null);
  if (!open) return null;

  const receipts = chat.messages.filter(message => message.receipt || message.relay?.responseHash);
  const selected = receipts.find(message => message.id === receiptId) ?? receipts.at(-1);
  const index = selected ? receipts.indexOf(selected) : -1;
  const previous = receipts[index - 1];
  const next = receipts[index + 1];
  const busy = chat.isSettling || chat.isStreaming || Boolean(vault.pending) || wallet.isConnecting;
  async function settle() {
    setResults(null);
    setResults(await chat.settleOpenChannels());
  }
  async function reclaim(channelId: string) {
    setReclaiming(channelId);
    const result = await vault.reclaimChannel(channelId);
    if (result) setReclaims(old => ({ ...old, [channelId]: result }));
    setReclaiming(undefined);
  }

  // The ledger only says how many channels are open. What happened to one of them is in the results.
  // A free reply has no channel, but the paid ones before it do.
  const billed = selected?.receipt ?? billedMessages(receipts).at(-1)?.receipt;
  const channelId = billed?.channelId;
  const result = results?.find(entry => entry.channelId === channelId);
  const reclaimed = channelId ? reclaims[channelId] : undefined;
  const stage: Stage = !wallet.active || !vault.status ? "idle" : chat.isSettling ? "closing" :
    result?.status === "settled" || reclaimed?.status === "returned" ? "closed" :
    reclaimed?.status === "waiting" ? "waiting" :
    vault.activeChannels > 0 ? "open" : billed ? "closed" : "idle";

  return (
    <Drawer title="Receipts" onClose={onClose}>
      <div ref={detail} tabIndex={-1}>
        {receipts.length > 1 && (
          <div className="receipt-nav">
            <button type="button" className="icon-btn" aria-label="Previous reply" disabled={!previous}
              onClick={() => previous && inspect(previous.id)}><Icon name="down" size={16} /></button>
            <span role="status">Reply {index + 1} of {receipts.length}</span>
            <button type="button" className="icon-btn" aria-label="Next reply" disabled={!next}
              onClick={() => next && inspect(next.id)}><Icon name="down" size={16} /></button>
          </div>
        )}
        {selected?.receipt ? (
          <ReceiptDetail receipt={selected.receipt} encrypted={selected.encrypted} model={selected.model} createdAt={selected.createdAt} />
        ) : selected?.relay ? (
          <RelayDetail message={{ ...selected, relay: selected.relay }} />
        ) : (
          <section className="drawer-section">
            <h3>No receipts yet</h3>
            <p>Each paid reply includes a signed receipt with its token counts, cost and channel ID.</p>
          </section>
        )}
      </div>
      <section className="drawer-section">
        <h3>Payment channels</h3>
        {wallet.active ? (
          <>
            <dl className="data-list">
              <div><dt>Open channels</dt><dd>{vault.status ? vault.activeChannels : "—"}</dd></div>
              <div><dt>Reserved</dt><dd>{amount(vault.lockedUsdc)} USDC</dd></div>
            </dl>
            <Lifecycle stage={stage} />
            <p>Settling closes this wallet’s channels in all chats and returns what was not spent.</p>
            {chat.isStreaming && <p>Wait for the reply to finish or stop generation first.</p>}
            <button type="button" className="btn primary" disabled={busy} onClick={() => void settle()}>
              {chat.isSettling ? <><Spinner />Settling…</> : "Settle channels"}
            </button>
            {vault.error && <Notice>{vault.error}</Notice>}
            {results?.length === 0 && (
              <p role="status">{vault.activeChannels > 0 ? "No matching channel records in this browser." : "No channels to settle."}</p>
            )}
            {!!results?.length && (
              <ul className="settlements" aria-label="Settled" aria-live="polite">
                {results.map(result => {
                  const recovery = reclaims[result.channelId];
                  return (
                    <li key={result.channelId}>
                      <div className="between">
                        <CopyValue value={result.channelId} label="channel ID" />
                        <span className="mono" title={result.sellerAddress}>{shorten(result.sellerAddress)}</span>
                      </div>
                      {result.status === "settled" && (
                        <>
                          <p className="positive inline"><Icon name="check" size={13} />Settled · {spent(result.spentStroops)} USDC</p>
                          {result.txHash && <p>Transaction <CopyValue value={result.txHash} label="transaction hash" /></p>}
                        </>
                      )}
                      {result.status === "nothing_to_do" && <p>No settlement needed</p>}
                      {result.status === "failed" && <p className="danger">Settlement failed. {result.reason}</p>}
                      {result.status === "needs_request_close" && (
                        recovery?.status === "returned" ? <p className="positive">Channel closed. Reserve released.</p> :
                        <>
                          {recovery?.status === "waiting" ? (
                            <p>Close requested. Reclaim again at ledger {number(recovery.unlockLedger)} or later
                              (about {plural(Math.ceil(recovery.secondsLeft / 60), "minute")} from the last check).</p>
                          ) : (
                            <p>{result.reason.replace(/\.$/, "")}. Request a close now, then reclaim the reserve after the waiting period.</p>
                          )}
                          <button className="btn" disabled={busy} onClick={() => void reclaim(result.channelId)}>
                            {reclaiming === result.channelId && <Spinner />}Reclaim channel
                          </button>
                        </>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </>
        ) : receipts.length > 0 && !receipts.some(message => message.receipt) ? (
          <p>Free replies open no channel, so there is nothing to settle.</p>
        ) : (
          <>
            <p>Connect the wallet you used for this thread to manage its channels.</p>
            <button className="btn" onClick={openVault}>Connect wallet</button>
          </>
        )}
      </section>
      {receipts.length > 1 && (
        <section className="drawer-section">
          <h3>All receipts of this chat</h3>
          <ol className="receipt-list">
            {receipts.map(({ id, receipt, relay, model }, index) => (
              <li key={id}>
                <button aria-pressed={id === selected?.id} onClick={() => {
                  inspect(id);
                  detail.current?.focus({ preventScroll: true });
                  detail.current?.scrollIntoView({ block: "start" });
                }}>
                  <span><strong>#{index + 1} · {model}</strong><small className="mono">{receipt ? shorten(receipt.receiptHash) : `Relay reply ${shorten(relay?.responseHash ?? "")}`}</small></span>
                  <span className="mono">{receipt ? <><Money value={amount(receipt.turnCostUsdc)} /> USDC</> : "Free"}</span>
                </button>
              </li>
            ))}
          </ol>
        </section>
      )}
    </Drawer>
  );
}
