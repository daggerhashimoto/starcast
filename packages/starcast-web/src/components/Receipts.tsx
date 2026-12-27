import { useRef, useState } from "react";
import type { ChatMessage, ReclaimResult, RelayNote, SettleResult, TurnReceipt, V2ChatHook, VaultHook, WalletHook } from "../hooks/index.js";
import { amount, number, percent, plural, shorten } from "./format.js";
import { Icon } from "./StarcastIcon.js";
import { TokenRibbon } from "./TokenRibbon.js";
import { CopyValue, Drawer, Encryption, Money, Notice, RelayBadge, Spinner } from "./ui.js";

export function billedMessages(messages: ChatMessage[]) {
  return messages.filter((message): message is ChatMessage & { receipt: TurnReceipt } =>
    message.role === "assistant" && message.receipt !== null);
}

const mix = [
  ["input", "Input", "input_tokens"],
  ["cache-read", "Cache read", "cache_read_tokens"],
  ["cache-write", "Cache write", "cache_write_tokens"],
  ["output", "Output", "output_tokens"],
  ["reasoning", "Reasoning", "reasoning_tokens"],
] as const;

function TokenMix({ usage }: { usage: TurnReceipt["usage"] }) {
  const total = Object.values(usage).reduce((sum, tokens) => sum + tokens, 0);
  const parts = mix.map(([id, label, key]) => ({ id, label, share: total ? usage[key] / total : 0 })).filter(part => part.share > 0);
  return (
    <div className="token-mix" aria-hidden="true">
      <div className="token-bar">
        {parts.map(({ id, share }) => <span key={id} className={id} style={{ flexGrow: share }} />)}
      </div>
      <ul>{parts.map(({ id, label, share }) => <li key={id} className={id}>{label} {share < 0.01 ? "<1%" : percent(Math.round(share * 100) / 100)}</li>)}</ul>
    </div>
  );
}

function CipherProof({ encrypted }: { encrypted: boolean }) {
  return (
    <div className={encrypted ? "cipher" : "cipher open"}>
      <div className="cipher-path" aria-hidden="true">
        <span>Browser</span><i /><Icon name={encrypted ? "guard" : "exposed"} size={24} /><i /><span>Seller</span>
      </div>
      {encrypted ? (
        <p><strong>X25519 ECDH · AES-256-GCM</strong>Sealed in this browser and opened by the seller. The directory only passed on ciphertext.</p>
      ) : <p><strong>Sent as plaintext</strong>The directory and the seller could read this turn.</p>}
    </div>
  );
}

function ReceiptDetail({ receipt, encrypted }: { receipt: TurnReceipt; encrypted: boolean }) {
  const { usage } = receipt;
  return (
    <section className="drawer-section receipt-detail">
      <div className="between">
        <p className="receipt-amount"><Money value={amount(receipt.turnCostUsdc)} /> <span>USDC</span></p>
        <Encryption active={encrypted} />
      </div>
      <TokenMix usage={usage} />
      <dl className="data-list">
        <div><dt>Input tokens</dt><dd>{number(usage.input_tokens)}</dd></div>
        <div><dt>Cache read</dt><dd>{number(usage.cache_read_tokens)}</dd></div>
        <div><dt>Cache write</dt><dd>{number(usage.cache_write_tokens)}</dd></div>
        <div><dt>Output tokens</dt><dd>{number(usage.output_tokens)}</dd></div>
        <div><dt>Reasoning tokens</dt><dd>{number(usage.reasoning_tokens)}</dd></div>
      </dl>
      <CipherProof encrypted={encrypted} />
      <dl className="data-list identifiers">
        {encrypted && <div><dt>Encryption</dt><dd className="mono positive">STARCAST_E2EE_V1</dd></div>}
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
        <p className="receipt-amount">Free</p>
        <RelayBadge />
      </div>
      <dl className="data-list">
        <div><dt>Model</dt><dd>{model}</dd></div>
        <div><dt>Reply tokens</dt><dd>{number(relay.tokens)}</dd></div>
        {relay.tokensPerSec !== null && <div><dt>Speed</dt><dd>{number(Math.round(relay.tokensPerSec))} tok/s</dd></div>}
        {sources && <div><dt>Web sources</dt><dd>{number(sources.length)}</dd></div>}
      </dl>
      <div className="cipher open">
        <div className="cipher-path" aria-hidden="true">
          <span>Browser</span><i /><Icon name="relay" size={24} /><i /><span>Model</span>
        </div>
        <p><strong>Not end-to-end encrypted</strong>Starcast’s relay reads the messages and passes them on to the model.</p>
      </div>
      <dl className="data-list identifiers">
        <div><dt>Reply SHA-256</dt><dd><CopyValue value={relay.responseHash ?? ""} label="reply hash" /></dd></div>
      </dl>
      <p>Nothing was paid, so there is no signed receipt and no channel. The hash only shows that the reply arrived whole.</p>
    </section>
  );
}

type Stage = "idle" | "open" | "closing" | "waiting" | "closed";

const lifecycle = [
  ["Vault Reserve Locked", "Part of your vault is set aside for one seller on Soroban."],
  ["Off-Chain Metered Vouchers", "Each reply updates a signed voucher. No transaction, no fee."],
  ["Settle / Reclaim Reserve", "The seller is paid what the last voucher says. The rest returns to your vault."],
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
    <Drawer title="Receipts & Channels" onClose={onClose}>
      <div ref={detail} tabIndex={-1}>
        {selected?.receipt ? (
          <ReceiptDetail receipt={selected.receipt} encrypted={selected.encrypted} />
        ) : selected?.relay ? (
          <RelayDetail message={{ ...selected, relay: selected.relay }} />
        ) : (
          <section className="drawer-section">
            <h3 className="inline"><Icon name="voucher" size={20} />No receipts yet</h3>
            <p>Each paid reply includes a signed receipt with its token counts, cost and channel ID.</p>
          </section>
        )}
      </div>
      <section className="drawer-section">
        <h3 className="inline"><Icon name="channel" size={18} />Channel settlement</h3>
        {wallet.active ? (
          <>
            <dl className="data-list">
              <div><dt>Open channels</dt><dd>{vault.status ? vault.activeChannels : "—"}</dd></div>
              <div><dt>Reserved</dt><dd>{amount(vault.lockedUsdc)} USDC</dd></div>
            </dl>
            <Lifecycle stage={stage} />
            <p>Settle all channels for this wallet across chats to return unused reserves to your vault.</p>
            {chat.isStreaming && <p>Wait for the reply to finish or stop generation first.</p>}
            <button type="button" className="btn primary" disabled={busy} onClick={() => void settle()}>
              {chat.isSettling ? <><Spinner />Settling…</> : "Settle Channel"}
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
                          <button className="btn secondary" disabled={busy} onClick={() => void reclaim(result.channelId)}>
                            {reclaiming === result.channelId && <Spinner />}Reclaim Channel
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
            <button className="btn secondary" onClick={openVault}>Connect wallet</button>
          </>
        )}
      </section>
      {receipts.length > 0 && (
        <section className="drawer-section">
          <h3 className="inline"><Icon name="ledger" size={18} />Thread receipts</h3>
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
                  {receipt ? <TokenRibbon done /> : <Icon name="relay" size={16} className="relay-line" />}
                </button>
              </li>
            ))}
          </ol>
        </section>
      )}
    </Drawer>
  );
}
