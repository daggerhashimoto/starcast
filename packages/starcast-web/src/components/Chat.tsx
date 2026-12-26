import { type RefObject, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { DirectoryHook, DirectoryOffering, V2ChatHook, VaultHook, WalletHook } from "../hooks/index.js";
import { utf8Length } from "../lib/bytes.js";
import { estimateInputTokens } from "../lib/metering.js";
import { Backdrop } from "./Backdrop.js";
import { isTee, type Telemetry } from "./fleet.js";
import { FleetStrip } from "./FleetStrip.js";
import { amount, compact, estimate, gpuName, number, plural } from "./format.js";
import { History, HistoryRail } from "./History.js";
import { LiveStrip } from "./LiveStrip.js";
import { Messages } from "./Messages.js";
import { ModelPicker } from "./ModelPicker.js";
import { usePreference } from "./preference.js";
import { needsSetup, Quickstart } from "./Quickstart.js";
import { billedMessages } from "./Receipts.js";
import { sendLight } from "./ribbonLight.js";
import { Signal } from "./Signal.js";
import { Icon, type IconName, Star } from "./StarcastIcon.js";
import { Drawer, Kite, Money, Notice, Spinner } from "./ui.js";

interface ChatProps {
  visible: boolean;
  /** A drawer or the palette is open on top. */
  covered: boolean;
  chat: V2ChatHook;
  wallet: WalletHook;
  vault: VaultHook;
  directory: DirectoryHook;
  telemetry: Telemetry;
  openVault: () => void;
  openReceipts: (id?: string) => void;
}

const FENCE = "```";
/** The live GPU that a starter suits, and what makes it so. All of it comes from listings and probes. */
type Match = (offerings: DirectoryOffering[]) => string | undefined;
const best = (offerings: DirectoryOffering[], measure: (item: DirectoryOffering) => number) =>
  [...offerings].sort((a, b) => measure(b) - measure(a))[0];

const starters: { label: string; icon: IconName; preview: string; text: string; suits: Match }[] = [
  {
    label: "Private code audit",
    icon: "audit",
    preview: "Find what is exploitable in code you would rather not paste elsewhere.",
    text: `Audit this code for security problems. For each one, quote the line, explain how it could be exploited, rate its severity and show the fix.\n\n${FENCE}\n\n${FENCE}`,
    suits: offerings => {
      const attested = offerings.find(isTee);
      const largest = best(offerings, item => item.offering.context_length);
      return attested ? `Publishes a TEE attestation: ${gpuName(attested)}` :
        largest && `${compact(largest.offering.context_length)} of context on ${gpuName(largest)}`;
    },
  },
  {
    label: "Deep systems reasoning",
    icon: "network",
    preview: "Walk through every way a payment service can fail between its database and its event queue.",
    text: "A payment service writes to its database and then publishes an event. Reason step by step through every way this can fail. Then design a fix that survives a crash at any point, and say what it costs.",
    suits: offerings => {
      const fastest = best(offerings.filter(item => item.offering.supports_reasoning), item => item.tokensPerSec ?? 0);
      return fastest && `Reasons at ${number(fastest.tokensPerSec)} tok/s on ${gpuName(fastest)}`;
    },
  },
  {
    label: "Protocol architecture",
    icon: "channel",
    preview: "Design signed messaging over a relay that nobody trusts: replay, key rotation, recovery.",
    text: "Design a protocol for two parties who exchange signed messages over an untrusted relay. Cover the message format, replay protection, key rotation and recovery after a lost connection. Finish with the attacks it does not stop.",
    suits: offerings => {
      const cheapest = best(offerings, item => -item.offering.pricing_nusd.output);
      return cheapest && `Lowest output price: ${gpuName(cheapest)}`;
    },
  },
];

export function Chat({ visible, covered, chat, vault, wallet, directory, telemetry, openVault, openReceipts }: ChatProps) {
  const [showHistory, setShowHistory] = useState(false);
  const [rail, setRail] = usePreference("sidebar", ["open", "folded"]);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [showLatest, setShowLatest] = useState(false);
  const scroll = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const follow = useRef(true);
  const draftId = chat.activeChatId ?? "new";
  const text = drafts[draftId] ?? "";
  const empty = chat.messages.length === 0;
  const setup = needsSetup(wallet);
  const bills = billedMessages(chat.messages);
  const lastCost = bills.at(-1)?.receipt.turnCostUsdc;
  const total = bills.reduce((sum, m) => sum + m.receipt.turnCostUsdc, 0);

  function setText(value: string) {
    setDrafts(old => ({ ...old, [draftId]: value }));
  }
  function fill(value: string) {
    sendLight(0.9);
    setText(value);
    input.current?.focus();
  }
  function latest() {
    const el = scroll.current;
    if (el) el.scrollTop = el.scrollHeight;
    follow.current = true;
    setShowLatest(false);
  }
  useLayoutEffect(() => {
    if (!visible) setShowHistory(false);
    else if (!empty) latest();
  }, [chat.activeChatId, empty, visible]);
  useLayoutEffect(() => {
    if (visible && follow.current && !empty) latest();
  }, [chat.messages, empty, visible]);
  useEffect(() => {
    const el = scroll.current;
    if (!el || !visible || empty) return;
    const resize = new ResizeObserver(() => { if (follow.current) latest(); });
    resize.observe(el);
    if (el.firstElementChild) resize.observe(el.firstElementChild);
    return () => resize.disconnect();
  }, [empty, visible]);

  function newChat() {
    setShowHistory(false);
    if (!chat.activeChatId) setText("");
    chat.newChat();
    input.current?.focus();
  }
  const history = (collapse?: () => void) => (
    <History chat={chat} vault={vault} newChat={newChat} collapse={collapse}
      onSelect={id => { chat.selectChat(id); setShowHistory(false); }}
      openVault={() => { setShowHistory(false); openVault(); }} />
  );
  const live = directory.offerings.filter(item => item.isReachable);
  const promise = chat.requireE2ee || chat.e2eeActive || !chat.selectedOffering ?
    "This browser encrypts every message for the GPU that answers. Nobody in between can read it." :
    "This model takes plaintext, so the directory between you and the seller can read your messages.";

  return (
    <section className="chat" aria-label="Chat" hidden={!visible} data-sidebar={rail}>
      <aside className="desktop-rail" aria-label="Chat history">
        {rail === "open" ? history(() => setRail("folded")) :
          <HistoryRail chat={chat} newChat={newChat} openVault={openVault} expand={() => setRail("open")} />}
      </aside>
      {showHistory && (
        <Drawer title="Chat history" side="left" onClose={() => setShowHistory(false)}>{history()}</Drawer>
      )}
      <div className="conversation">
        {empty && (
          <>
            <Backdrop paused={!visible || covered || showHistory} />
            <Signal item={chat.selectedOffering} probe={telemetry.get(chat.selectedOffering?.id ?? "")}
              streaming={chat.isStreaming} locked={chat.e2eeActive} />
          </>
        )}
        <div className="chat-head">
          <button type="button" aria-label="Open chat history" className="icon-btn show-history"
            aria-haspopup="dialog" onClick={() => setShowHistory(true)}><Icon name="sidebar" size={18} /></button>
          <ModelPicker chat={chat} directory={directory} telemetry={telemetry} />
          <button type="button" className="cost-button" data-billed={lastCost !== undefined}
            aria-label="Receipts & Channels" aria-haspopup="dialog"
            title={`Last turn ${amount(lastCost ?? 0)} USDC · Thread ${amount(total)} USDC · ${plural(vault.activeChannels, "open channel")}`}
            onClick={() => openReceipts()}>
            <Icon name="voucher" size={16} />
            <span className="cost-label">Receipts</span>
            <span className="cost-total mono"><Money value={amount(total)} /> <span>USDC</span></span>
            <span className="channel-count">
              <span className={`dot ${vault.activeChannels ? "" : "off"}`} />{plural(vault.activeChannels, "channel")}
            </span>
          </button>
        </div>
        {directory.error && (
          <div className="directory-warning" role="alert">
            <span>{directory.offerings.length ? "Showing the last verified models." : "Model directory unavailable."}</span>
            <button type="button" className="text-link" disabled={directory.loading} onClick={() => void directory.refresh()}>
              {directory.loading ? "Checking…" : "Retry"}
            </button>
          </div>
        )}
        {!empty && <LiveStrip chat={chat} />}
        <div className="transcript" ref={scroll} data-streaming={!empty && chat.isStreaming && chat.streamingChatId === chat.activeChatId} onScroll={event => {
          const el = event.currentTarget;
          follow.current = el.scrollHeight - el.clientHeight - el.scrollTop < 64;
          setShowLatest(!follow.current);
        }}>
          {empty ? (
            <div className="welcome">
              <div className="hero">
                <Star size={46} />
                <h1>Private intelligence, <em>verified per&nbsp;token</em><Kite /></h1>
                <p>{promise} You pay for the tokens you use in Testnet USDC, with a signed receipt for each reply.</p>
                {setup && <Quickstart wallet={wallet} />}
              </div>
              <FleetStrip directory={directory} chat={chat} />
              <div className="starters">
                {starters.map(({ label, icon, preview, text, suits }) => {
                  const hint = suits(live);
                  return (
                    <button key={label} type="button" className="cut" onClick={() => fill(text)}>
                      <strong><Icon name={icon} size={17} />{label}<Icon name="launch" size={14} /></strong>
                      <span>{preview}</span>
                      {hint && <small>{hint}</small>}
                    </button>
                  );
                })}
              </div>
            </div>
          ) : (
            <Messages chat={chat} draft={fill} openReceipts={openReceipts} openVault={openVault} />
          )}
        </div>
        <div className="composer-area">
          {!empty && showLatest && (
            <button type="button" className="jump-latest" onClick={latest} aria-label="Jump to latest"><Icon name="down" size={16} /></button>
          )}
          {!chat.isSaved && <Notice tone="warning">This browser couldn’t save the latest changes. Copy anything you need before leaving.</Notice>}
          {!empty && setup && <Quickstart wallet={wallet} compact openVault={openVault} />}
          <Composer chat={chat} wallet={wallet} vault={vault} visible={visible} input={input} text={text} setText={setText}
            openReceipts={openReceipts}
            openVault={openVault} onSend={() => { follow.current = true; latest(); }} />
        </div>
      </div>
    </section>
  );
}

interface ComposerProps extends Pick<ChatProps, "chat" | "vault" | "wallet" | "openVault" | "openReceipts" | "visible"> {
  input: RefObject<HTMLTextAreaElement | null>;
  text: string;
  setText: (value: string) => void;
  onSend: () => void;
}

function Composer({ chat, wallet, vault, openVault, openReceipts, visible, input, text, setText, onSend }: ComposerProps) {
  useLayoutEffect(() => {
    const el = input.current;
    if (!visible || !el) return;
    function fit() {
      if (!el) return;
      el.style.height = "auto";
      el.style.height = `${el.scrollHeight}px`;
    }
    fit();
    window.addEventListener("resize", fit);
    return () => window.removeEventListener("resize", fit);
  }, [visible, text, input]);

  const canSend = chat.canSend && !needsSetup(wallet) && !!chat.selectedOffering?.isReachable && !!text.trim();
  function send() {
    if (!canSend) return;
    sendLight(1);
    onSend();
    void chat.sendMessage(text);
    setText("");
    input.current?.focus();
  }
  return (
    <>
      <form className="composer sc-glass" onSubmit={event => { event.preventDefault(); send(); }}>
        <textarea aria-label="Message" ref={input} rows={1} dir="auto" placeholder="Message Starcast…"
          value={text} onChange={event => { sendLight(0.45); setText(event.target.value); }} onKeyDown={event => {
            if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing && event.keyCode !== 229) {
              event.preventDefault();
              send();
            }
          }} />
        <div className="composer-bar">
          <SendStatus chat={chat} wallet={wallet} vault={vault} openVault={openVault} />
          <DraftCost text={text} item={chat.selectedOffering} />
          {chat.isStreaming ? (
            <button type="button" className="send stop" aria-label="Stop" title="Stop generation"
              onClick={chat.stopGeneration}><Icon name="stop" size={17} /></button>
          ) : (
            <button type="submit" aria-label="Send" title="Send message" className="send" disabled={!canSend}>
              <Icon name="send" size={18} />
            </button>
          )}
        </div>
      </form>
      <div className="composer-foot">
        <div className="composer-notes">
          <span>Chat history stays in this browser.</span>
          {wallet.mode === "freighter" && (
            <button type="button" className="text-link" onClick={() => openReceipts()}>
              Settle Freighter channels before disconnecting or reloading.
            </button>
          )}
        </div>
        <span><kbd>Enter</kbd> to send <kbd>Shift + Enter</kbd> for a new line</span>
      </div>
    </>
  );
}

function DraftCost({ text, item }: { text: string; item: DirectoryOffering | null }) {
  if (!text.trim() || !item) return null;
  const tokens = estimateInputTokens(utf8Length(text.trim()));
  // One nanodollar is a thousandth of a micro-USDC.
  const micro = (tokens * item.offering.pricing_nusd.input) / 1_000;
  return (
    <span className="draft-cost mono" title="An estimate for this draft alone. Earlier messages and the reply are billed too.">
      ≈ {number(tokens)} tokens · {estimate(micro)} µUSDC
    </span>
  );
}

function SendStatus({ chat, wallet, vault, openVault }: Pick<ChatProps, "chat" | "wallet" | "vault" | "openVault">) {
  const [ready, setReady] = useState(false);
  const wasConnecting = useRef(false);
  useEffect(() => {
    if (wallet.isConnecting) wasConnecting.current = true;
    else if (wasConnecting.current && wallet.demoProvisionStep === "ready") {
      wasConnecting.current = false;
      setReady(true);
      const timer = setTimeout(() => setReady(false), 4500);
      return () => clearTimeout(timer);
    } else {
      setReady(false);
    }
    return undefined;
  }, [wallet.isConnecting, wallet.demoProvisionStep]);
  if (chat.isStreaming) return chat.streamingChatId === chat.activeChatId ?
    <span className="inline"><Spinner />Generating reply</span> :
    <button type="button" className="text-link" onClick={() => chat.streamingChatId && chat.selectChat(chat.streamingChatId)}>
      View streaming chat
    </button>;
  if (needsSetup(wallet)) return (
    <button type="button" className="text-link" onClick={openVault}>
      {wallet.isConnecting ? <><Spinner />Setting up wallet…</> : <><Icon name="wallet" size={16} />{wallet.active ? "Finish wallet setup" : "Connect a wallet to send"}</>}
    </button>
  );
  switch (chat.blockedBy) {
    case "settling": return <span className="inline"><Spinner />Settling channels…</span>;
    case "no_model": return <a className="text-link" href="#models">Choose an available model <Icon name="launch" size={14} /></a>;
    case "seller_unreachable": return <a className="text-link warning" href="#models">Seller unreachable · Choose another</a>;
    case "e2ee_unavailable": return <a className="text-link warning" href="#models">E2EE unavailable · Choose an encrypted model</a>;
    case "no_deposit": return <button type="button" className="text-link" onClick={openVault}>Deposit USDC to chat</button>;
    case "not_approved": return (
      <button type="button" className="text-link" disabled={!!vault.pending} onClick={openVault}>
        {vault.pending === "approve" ? "Approving…" : "Approve session in vault"}
      </button>
    );
  }
  if (ready) return <span className="inline positive" role="status"><Icon name="check" size={14} />Demo wallet ready</span>;
  if (vault.error) return <button type="button" className="text-link warning" onClick={openVault}>Check vault status</button>;
  return chat.e2eeActive ? <span className="inline positive"><Icon name="guard" size={15} />End-to-end encrypted</span> :
    <span className="inline warning"><Icon name="exposed" size={15} />Plaintext · Messages are unencrypted</span>;
}
