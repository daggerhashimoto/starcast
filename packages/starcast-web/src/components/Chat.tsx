import { type RefObject, useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  ArrowDown, ArrowUp, ArrowUpRight, Check, CodeXml, FileText, Lightbulb, LockKeyhole,
  LockKeyholeOpen, PanelLeft, ReceiptText, Square, Wallet,
} from "lucide-react";
import type { DirectoryHook, V2ChatHook, VaultHook, WalletHook } from "../hooks/index.js";
import { amount, plural } from "./format.js";
import { History } from "./History.js";
import { Messages } from "./Messages.js";
import { ModelPicker, type Telemetry } from "./ModelPicker.js";
import { needsSetup, Quickstart } from "./Quickstart.js";
import { billedMessages } from "./Receipts.js";
import { Signal } from "./Signal.js";
import { Drawer, Notice, Spinner } from "./ui.js";

interface ChatProps {
  visible: boolean;
  chat: V2ChatHook;
  wallet: WalletHook;
  vault: VaultHook;
  directory: DirectoryHook;
  telemetry: Telemetry;
  openVault: () => void;
  openReceipts: (id?: string) => void;
}

const prompts = [
  { Icon: CodeXml, label: "Write code", text: "Write a Python script that groups files by extension. Include a dry run and explain how it works." },
  { Icon: Lightbulb, label: "Brainstorm", text: "Help me brainstorm three small AI tools I can build this weekend. Ask about my interests first." },
  { Icon: FileText, label: "Explain a topic", text: "Explain end-to-end encryption with a simple example. What can each participant see?" },
];

export function Chat({ visible, chat, vault, wallet, directory, telemetry, openVault, openReceipts }: ChatProps) {
  const [showHistory, setShowHistory] = useState(false);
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
  const history = (
    <History chat={chat} vault={vault} newChat={newChat}
      onSelect={id => { chat.selectChat(id); setShowHistory(false); }}
      openVault={() => { setShowHistory(false); openVault(); }} />
  );
  const privacy = chat.e2eeActive ? "End-to-end encrypted" : chat.requireE2ee ? "End-to-end encryption required" :
    chat.selectedOffering ? "This model uses plaintext" : "Choose a model to check encryption";

  return (
    <section className="chat" aria-label="Chat" hidden={!visible}>
      <aside className="desktop-rail" aria-label="Chat history">{history}</aside>
      {showHistory && (
        <Drawer title="Chat history" side="left" onClose={() => setShowHistory(false)}>{history}</Drawer>
      )}
      <div className="conversation">
        <div className="chat-head">
          <button type="button" aria-label="Open chat history" className="icon-btn show-history"
            aria-haspopup="dialog" onClick={() => setShowHistory(true)}><PanelLeft size={18} /></button>
          <ModelPicker chat={chat} directory={directory} telemetry={telemetry} />
          <button type="button" className="cost-button" data-billed={lastCost !== undefined}
            aria-label="Receipts & Channels" aria-haspopup="dialog"
            title={`Last turn ${amount(lastCost ?? 0)} USDC · Thread ${amount(total)} USDC · ${plural(vault.activeChannels, "open channel")}`}
            onClick={() => openReceipts()}>
            <ReceiptText size={16} />
            <span className="cost-label">{lastCost === undefined ? "Receipts" : `${amount(lastCost)} USDC last`}</span>
            <span className="cost-total">{amount(total)} <span>USDC{lastCost !== undefined && " total"}</span></span>
            <span className="channel-count">{plural(vault.activeChannels, "channel")}</span>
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
        <div className="transcript" ref={scroll} onScroll={event => {
          const el = event.currentTarget;
          follow.current = el.scrollHeight - el.clientHeight - el.scrollTop < 64;
          setShowLatest(!follow.current);
        }}>
          {empty ? (
            <div className="welcome">
              <Signal />
              <h1>What’s on your mind?</h1>
              <p>{privacy}. Pay per token in Testnet USDC.</p>
              {setup && <Quickstart wallet={wallet} />}
            </div>
          ) : (
            <Messages chat={chat} draft={fill} openReceipts={openReceipts} openVault={openVault} />
          )}
        </div>
        <div className="composer-area">
          {!empty && showLatest && (
            <button type="button" className="jump-latest" onClick={latest} aria-label="Jump to latest"><ArrowDown size={16} /></button>
          )}
          {empty && !wallet.isConnecting && wallet.demoProvisionStep !== "needs_manual_faucet" && (
            <div className="starters">
              {prompts.map(({ Icon, text, label }) => (
                <button key={label} type="button" title={text} onClick={() => fill(text)}>
                  <Icon size={15} />{label}<ArrowUpRight size={13} className="starter-arrow" />
                </button>
              ))}
            </div>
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
    onSend();
    void chat.sendMessage(text);
    setText("");
    input.current?.focus();
  }
  return (
    <>
      <form className="composer" onSubmit={event => { event.preventDefault(); send(); }}>
        <textarea aria-label="Message" ref={input} rows={1} dir="auto" placeholder="Message Starcast…"
          value={text} onChange={event => setText(event.target.value)} onKeyDown={event => {
            if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing && event.keyCode !== 229) {
              event.preventDefault();
              send();
            }
          }} />
        <div className="composer-bar">
          <SendStatus chat={chat} wallet={wallet} vault={vault} openVault={openVault} />
          {chat.isStreaming ? (
            <button type="button" className="send stop" aria-label="Stop" title="Stop generation"
              onClick={chat.stopGeneration}><Square size={14} fill="currentColor" /></button>
          ) : (
            <button type="submit" aria-label="Send" title="Send message" className="send" disabled={!canSend}>
              <ArrowUp strokeWidth={2.25} size={19} />
            </button>
          )}
        </div>
      </form>
      <div className="composer-foot">
        <div className="composer-notes">
          <span>Messages stay locally in this browser (stored unencrypted).</span>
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
      {wallet.isConnecting ? <><Spinner />Setting up wallet…</> : <><Wallet size={15} />{wallet.active ? "Finish wallet setup" : "Connect a wallet to send"}</>}
    </button>
  );
  switch (chat.blockedBy) {
    case "settling": return <span className="inline"><Spinner />Settling channels…</span>;
    case "no_model": return <a className="text-link" href="#models">Choose an available model <ArrowUpRight size={14} /></a>;
    case "seller_unreachable": return <a className="text-link warning" href="#models">Seller unreachable · Choose another</a>;
    case "e2ee_unavailable": return <a className="text-link warning" href="#models">E2EE unavailable · Choose an encrypted model</a>;
    case "no_deposit": return <button type="button" className="text-link" onClick={openVault}>Deposit USDC to chat</button>;
    case "not_approved": return (
      <button type="button" className="text-link" disabled={!!vault.pending} onClick={openVault}>
        {vault.pending === "approve" ? "Approving…" : "Approve session in vault"}
      </button>
    );
  }
  if (ready) return <span className="inline positive" role="status"><Check size={15} />Demo wallet ready</span>;
  if (vault.error) return <button type="button" className="text-link warning" onClick={openVault}>Check vault status</button>;
  return chat.e2eeActive ? <span className="inline positive"><LockKeyhole size={14} />End-to-end encrypted</span> :
    <span className="inline warning"><LockKeyholeOpen size={14} />Plaintext · Messages are unencrypted</span>;
}
