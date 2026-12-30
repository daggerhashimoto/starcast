import { useRef, useState } from "react";
import type { ChatMessage, RelayNote, SettleResult, TurnReceipt, V2ChatHook, VaultHook, WalletHook } from "../hooks/index.js";
import { useChannel } from "../hooks/useChannel.js";
import { ChannelInspector } from "./ChannelInspector.js";
import { amount, dateTime, number, shorten } from "./format.js";
import { Icon } from "./StarcastIcon.js";
import { CopyValue, Drawer, DrawerDetails, Encryption, Money, Notice, Spinner } from "./ui.js";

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
        {usage.cache_read_tokens > 0 && <div><dt>Cache read</dt><dd>{number(usage.cache_read_tokens)}</dd></div>}
        {usage.cache_write_tokens > 0 && <div><dt>Cache write</dt><dd>{number(usage.cache_write_tokens)}</dd></div>}
        <div><dt>Output tokens</dt><dd>{number(usage.output_tokens)}</dd></div>
        {usage.reasoning_tokens > 0 && <div><dt>Reasoning tokens</dt><dd>{number(usage.reasoning_tokens)}</dd></div>}
        <div><dt>Seller</dt><dd><CopyValue value={receipt.sellerAddress} label="seller address" /></dd></div>
      </dl>
      <DrawerDetails title="Receipt details">
        <dl className="data-list identifiers">
          {encrypted && <div><dt>Encryption</dt><dd title="STARCAST_E2EE_V1">X25519, AES-256-GCM</dd></div>}
          <div><dt>Receipt SHA-256</dt><dd><CopyValue value={receipt.receiptHash} label="receipt hash" /></dd></div>
          <div><dt>Channel ID</dt><dd><CopyValue value={receipt.channelId} label="channel ID" /></dd></div>
        </dl>
      </DrawerDetails>
    </section>
  );
}

/** For a reply of the relay. There is no receipt, and this says what that means. */
function RelayDetail({ message: { model, relay, sources } }: { message: ChatMessage & { relay: RelayNote } }) {
  return (
    <section className="drawer-section receipt-detail">
      <p className="big-amount">Free</p>
      <dl className="data-list">
        <div><dt>Model</dt><dd>{model}</dd></div>
        <div><dt>Reply tokens</dt><dd>{number(relay.tokens)}</dd></div>
        {relay.tokensPerSec !== null && <div><dt>Speed</dt><dd>{number(Math.round(relay.tokensPerSec))} tok/s</dd></div>}
        {sources && <div><dt>Web sources</dt><dd>{number(sources.length)}</dd></div>}
      </dl>
      <dl className="data-list identifiers">
        <div><dt>Reply SHA-256</dt><dd><CopyValue value={relay.responseHash ?? ""} label="reply hash" /></dd></div>
      </dl>
      <p>Free replies have no signed receipt or payment channel. The hash lets you check whether the reply changed.</p>
    </section>
  );
}

type Stage = "idle" | "open" | "closing" | "waiting" | "closed";

const lifecycle = [
  ["Reserved", "Part of your balance is set aside for one seller."],
  ["Paying per reply", "Your wallet approves the running total without a network fee for each reply."],
  ["Closed", "See the final payment or refund in Activity."],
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
  const [reclaiming, setReclaiming] = useState<string>();
  const detail = useRef<HTMLDivElement>(null);
  const receipts = chat.messages.filter(message => message.receipt || message.relay?.responseHash);
  const selected = receiptId ? receipts.find(message => message.id === receiptId) : receipts.at(-1);
  const channelId = selected?.receipt?.channelId;
  const current = useChannel(open ? channelId : undefined);
  if (!open) return null;
  const index = selected ? receipts.indexOf(selected) : -1;
  const previous = receipts[index - 1];
  const next = receipts[index + 1];
  const busy = chat.isSettling || chat.isStreaming || Boolean(vault.pending) || wallet.isConnecting;
  async function settle() {
    setReclaiming(undefined);
    setResults(null);
    setResults(await chat.settleOpenChannels());
    void current.refresh();
  }

  const owned = current.channel?.buyer === wallet.address ? current.channel : undefined;
  const stage: Stage = !owned ? "idle" : owned.status === "closed" ? "closed" :
    owned.status === "close_requested" ? "waiting" : chat.isSettling ? "closing" : "open";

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
        {receiptId && !selected ? <Notice tone="warning">That receipt is unavailable in this chat.</Notice> : selected?.receipt ? (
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
            {current.failed && <Notice tone="warning">Couldn’t check this channel’s status.</Notice>}
            <p>Ask each seller to collect the amount you approved across all chats for this wallet. Unused USDC returns to your balance as each channel closes.</p>
            {chat.isStreaming && <p>Wait for the reply to finish or stop it first.</p>}
            <button type="button" className="btn primary" disabled={busy} onClick={() => void settle()}>
              {chat.isSettling ? <><Spinner />Closing channels…</> : "Pay sellers and close channels"}
            </button>
            <a className="text-link" href="#activity/channels" onClick={onClose}>View or close a single channel</a>
            {vault.error && <Notice>{vault.error}</Notice>}
            {results?.length === 0 && (
              <p role="status">{vault.activeChannels > 0 ? "This browser has no record of those channels." : "No open channels."}</p>
            )}
            {!!results?.length && (
              <ul className="settlements" aria-label="Payment results" aria-live="polite">
                {results.map(result => (
                  <li key={result.channelId}>
                    <div className="between">
                      <CopyValue value={result.channelId} label="channel ID" />
                      <span className="mono" title={result.sellerAddress}>{shorten(result.sellerAddress)}</span>
                    </div>
                    {result.status === "settled" && (
                      <>
                        <p className="positive inline"><Icon name="check" size={13} />Closed. The seller reports {spent(result.spentStroops)} USDC.</p>
                        {result.txHash && <p>Seller’s transaction <CopyValue value={result.txHash} label="transaction hash" /></p>}
                        <a className="text-link" href="#activity/channels" onClick={onClose}>Check the payment or refund in Activity</a>
                      </>
                    )}
                    {result.status === "nothing_to_do" && <p>No payment to submit from this browser. Check the channel in Activity.</p>}
                    {result.status === "failed" && <p className="danger">Couldn’t confirm payment. {result.reason}</p>}
                    {result.status === "needs_request_close" && (reclaiming === result.channelId ?
                      <ChannelInspector id={result.channelId} wallet={wallet} vault={vault} chat={chat}
                        refreshList={() => void current.refresh()} /> :
                      <>
                        <p>{result.reason.replace(/\.$/, "")}. Request closure now. You can reclaim any unpaid balance after the waiting period.</p>
                        <button className="btn" disabled={busy} onClick={() => setReclaiming(result.channelId)}>Review refund options</button>
                      </>)}
                  </li>
                ))}
              </ul>
            )}
          </>
        ) : receipts.length > 0 && !receipts.some(message => message.receipt) ? (
          <p>Free replies don’t use payment channels.</p>
        ) : (
          <>
            <p>Connect the wallet you used for this chat to manage payments.</p>
            <button className="btn" onClick={openVault}>Connect wallet</button>
          </>
        )}
      </section>
      {owned && <DrawerDetails title="How this channel works"><Lifecycle stage={stage} /></DrawerDetails>}
      {receipts.length > 1 && (
        <section className="drawer-section">
          <h3>Receipts in this chat</h3>
          <ol className="receipt-list">
            {receipts.map(({ id, receipt, relay, model }, index) => (
              <li key={id}>
                <button aria-pressed={id === selected?.id} onClick={() => {
                  inspect(id);
                  detail.current?.focus({ preventScroll: true });
                  detail.current?.scrollIntoView({ block: "start" });
                }}>
                  <span><strong>#{index + 1} · {model}</strong><small className="mono">{receipt ? shorten(receipt.receiptHash) : `Free reply ${shorten(relay?.responseHash ?? "")}`}</small></span>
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
