import { useRef, useState } from "react";
import { Check, ChevronRight, ReceiptText } from "lucide-react";
import type { ChatMessage, ReclaimResult, SettleResult, TurnReceipt, V2ChatHook, VaultHook, WalletHook } from "../hooks/index.js";
import { amount, number, plural, shorten } from "./format.js";
import { CopyValue, Drawer, Encryption, Notice, Spinner } from "./ui.js";

export function billedMessages(messages: ChatMessage[]) {
  return messages.filter((message): message is ChatMessage & { receipt: TurnReceipt } =>
    message.role === "assistant" && message.receipt !== null);
}

function ReceiptDetail({ receipt, encrypted }: { receipt: TurnReceipt; encrypted: boolean }) {
  const { usage } = receipt;
  return (
    <section className="drawer-section">
      <div className="between">
        <h3>Turn cost</h3>
        <Encryption active={encrypted} />
      </div>
      <p className="receipt-amount">{amount(receipt.turnCostUsdc)} <span>USDC</span></p>
      <dl className="data-list">
        <div><dt>Input tokens</dt><dd>{number(usage.input_tokens)}</dd></div>
        <div><dt>Cache read</dt><dd>{number(usage.cache_read_tokens)}</dd></div>
        <div><dt>Cache write</dt><dd>{number(usage.cache_write_tokens)}</dd></div>
        <div><dt>Output tokens</dt><dd>{number(usage.output_tokens)}</dd></div>
        <div><dt>Reasoning tokens</dt><dd>{number(usage.reasoning_tokens)}</dd></div>
      </dl>
      <dl className="data-list identifiers">
        <div><dt>Receipt SHA-256</dt><dd><CopyValue value={receipt.receiptHash} label="receipt hash" /></dd></div>
        <div><dt>Channel ID</dt><dd><CopyValue value={receipt.channelId} label="channel ID" /></dd></div>
        <div><dt>Seller</dt><dd><CopyValue value={receipt.sellerAddress} label="seller address" /></dd></div>
        {encrypted && <div><dt>Encryption</dt><dd className="mono positive">STARCAST_E2EE_V1</dd></div>}
      </dl>
    </section>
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

  const receipts = billedMessages(chat.messages);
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

  return (
    <Drawer title="Receipts & Channels" onClose={onClose}>
      <div ref={detail} tabIndex={-1}>
        {selected ? (
          <ReceiptDetail receipt={selected.receipt} encrypted={selected.encrypted} />
        ) : (
          <section className="drawer-section">
            <h3 className="inline"><ReceiptText size={17} />No receipts yet</h3>
            <p>Each paid reply includes a signed receipt with its token counts, cost and channel ID.</p>
          </section>
        )}
      </div>
      <section className="drawer-section">
        <h3>Channel settlement</h3>
        {wallet.active ? (
          <>
            <dl className="data-list">
              <div><dt>Open channels</dt><dd>{vault.status ? vault.activeChannels : "—"}</dd></div>
              <div><dt>Reserved</dt><dd>{amount(vault.lockedUsdc)} USDC</dd></div>
            </dl>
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
                          <p className="positive inline"><Check size={14} />Settled · {spent(result.spentStroops)} USDC</p>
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
        ) : (
          <>
            <p>Connect the wallet you used for this thread to manage its channels.</p>
            <button className="btn secondary" onClick={openVault}>Connect wallet</button>
          </>
        )}
      </section>
      {receipts.length > 0 && (
        <section className="drawer-section">
          <h3>Thread receipts</h3>
          <ol className="receipt-list">
            {receipts.map(({ id, receipt, model }, index) => (
              <li key={id}>
                <button aria-pressed={id === selected?.id} onClick={() => {
                  inspect(id);
                  detail.current?.focus({ preventScroll: true });
                  detail.current?.scrollIntoView({ block: "start" });
                }}>
                  <span><strong>#{index + 1} · {model}</strong><small className="mono">{shorten(receipt.receiptHash)}</small></span>
                  <span>{amount(receipt.turnCostUsdc)} USDC</span>
                  <ChevronRight size={15} />
                </button>
              </li>
            ))}
          </ol>
        </section>
      )}
    </Drawer>
  );
}
