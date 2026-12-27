import { type RefObject, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ChatMessage, DirectoryHook, FreeRelayHook, V2ChatHook, VaultHook, WalletHook } from "../hooks/index.js";
import { composeMessage } from "../lib/attachments.js";
import { utf8Length } from "../lib/bytes.js";
import { estimateInputTokens } from "../lib/metering.js";
import { AttachButton, DropZone, FileTray } from "./Attachments.js";
import { Backdrop } from "./Backdrop.js";
import type { Telemetry } from "./fleet.js";
import { amount, estimate, number, plural } from "./format.js";
import { EffortPicker } from "./EffortPicker.js";
import { FreeStart } from "./FreeStart.js";
import { History, HistoryRail } from "./History.js";
import { LiveStrip } from "./LiveStrip.js";
import { Messages } from "./Messages.js";
import { hasEncrypted, ModelPicker, PLAINTEXT_HANDOFF } from "./ModelPicker.js";
import { usePreference } from "./preference.js";
import { needsSetup, Quickstart } from "./Quickstart.js";
import { billedMessages } from "./Receipts.js";
import { daily, RELAY_LABEL } from "./relayWords.js";
import { sendLight } from "./ribbonLight.js";
import { Icon } from "./StarcastIcon.js";
import { Drawer, Kite, Money, Notice, Spinner } from "./ui.js";
import { SearchToggle } from "./WebSearch.js";

interface ChatProps {
  visible: boolean;
  /** A drawer or the palette is open on top. */
  covered: boolean;
  chat: V2ChatHook;
  wallet: WalletHook;
  vault: VaultHook;
  relay: FreeRelayHook;
  directory: DirectoryHook;
  telemetry: Telemetry;
  openVault: () => void;
  openReceipts: (id?: string) => void;
}

export function Chat({ visible, covered, chat, vault, wallet, relay, directory, telemetry, openVault, openReceipts }: ChatProps) {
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
  function draft({ text: value, attachments = [] }: ChatMessage) {
    sendLight(0.9);
    setText(value);
    chat.setFiles(attachments);
    input.current?.focus();
  }
  function chooseFree(id: string) {
    chat.selectModel(id);
    input.current?.focus();
  }
  function attach(files: readonly File[]) {
    if (files.length > 0) chat.attach(files);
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
    if (!chat.activeChatId) {
      setText("");
      chat.setFiles([]);
    }
    chat.newChat();
    input.current?.focus();
  }
  const history = (collapse?: () => void) => (
    <History chat={chat} vault={vault} newChat={newChat} collapse={collapse}
      onSelect={id => { chat.selectChat(id); setShowHistory(false); }}
      openVault={() => { setShowHistory(false); openVault(); }} />
  );
  const promise = chat.usesRelay ?
    `${chat.relayModel?.name ?? "This model"} costs nothing: ${daily(chat.relayModel?.guest ?? null).toLowerCase()}. Starcast’s relay can read what you send, so keep private things for an encrypted GPU.` :
    chat.requireE2ee || chat.e2eeActive || !chat.selectedOffering ?
    "This browser encrypts every message for the GPU that answers, and you pay per token in Testnet USDC." :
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
        {empty && <Backdrop paused={!visible || covered || showHistory} />}
        <div className="chat-head">
          <button type="button" aria-label="Open chat history" className="icon-btn show-history"
            aria-haspopup="dialog" onClick={() => setShowHistory(true)}><Icon name="sidebar" size={18} /></button>
          <button type="button" className="cost-button" data-billed={lastCost !== undefined}
            aria-label="Receipts & Channels" aria-haspopup="dialog"
            title={`Last turn ${amount(lastCost ?? 0)} USDC · Thread ${amount(total)} USDC · ${plural(vault.activeChannels, "open channel")}`}
            onClick={() => openReceipts()}>
            <Icon name="voucher" size={16} />
            <span className="cost-label">Receipts</span>
            {total > 0 && <span className="cost-total mono"><Money value={amount(total)} /> <span>USDC</span></span>}
            {vault.activeChannels > 0 && (
              <span className="channel-count"><span className="dot" />{plural(vault.activeChannels, "channel")}</span>
            )}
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
                <h1>{chat.usesRelay ? <>Free replies, <em>no&nbsp;wallet needed</em></> : <>Private intelligence, <em>verified per&nbsp;token</em></>}<Kite /></h1>
                <p>{promise}</p>
                {/* Who asks for a private chat does not mean the relay. */}
                {setup && <Quickstart wallet={wallet} onStart={chat.usesRelay ? () => chat.selectModel(null) : undefined} />}
                {setup && !wallet.active && !wallet.isConnecting && !chat.usesRelay && <FreeStart relay={relay} choose={chooseFree} />}
              </div>
            </div>
          ) : (
            <Messages chat={chat} draft={draft} openReceipts={openReceipts} openVault={openVault} />
          )}
        </div>
        <div className="composer-area">
          {!empty && showLatest && (
            <button type="button" className="jump-latest" onClick={latest} aria-label="Jump to latest"><Icon name="down" size={16} /></button>
          )}
          {!chat.isSaved && <Notice tone="warning">This browser couldn’t save the latest changes. Copy anything you need before leaving.</Notice>}
          {!empty && setup && !chat.usesRelay && <Quickstart wallet={wallet} compact openVault={openVault} />}
          <Composer chat={chat} wallet={wallet} vault={vault} relay={relay} directory={directory} telemetry={telemetry} visible={visible}
            input={input} text={text} setText={setText} attach={attach}
            openReceipts={openReceipts}
            openVault={openVault} onSend={() => { follow.current = true; latest(); }} />
        </div>
      </div>
      {visible && !covered && !showHistory && <DropZone attach={attach} />}
    </section>
  );
}

interface ComposerProps extends Pick<ChatProps, "chat" | "vault" | "wallet" | "relay" | "directory" | "telemetry" | "openVault" | "openReceipts" | "visible"> {
  input: RefObject<HTMLTextAreaElement | null>;
  text: string;
  setText: (value: string) => void;
  attach: (files: readonly File[]) => void;
  onSend: () => void;
}

function Composer({ chat, wallet, vault, relay, directory, telemetry, openVault, openReceipts, visible, input, text, setText, attach, onSend }: ComposerProps) {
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

  const { files, reading } = chat.tray;
  const isPlaintext = !!chat.selectedOffering && !chat.e2eeActive && !chat.requireE2ee;
  const isReady = chat.usesRelay || (!needsSetup(wallet) && !!chat.selectedOffering?.isReachable);
  const canSend = chat.canSend && isReady && reading.length === 0 && (!!text.trim() || files.length > 0);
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
        {isPlaintext && hasEncrypted(chat) && <p className="file-note warning" role="status"><Icon name="exposed" size={13} />{PLAINTEXT_HANDOFF}</p>}
        <FileTray chat={chat} />
        <textarea aria-label="Message" ref={input} rows={1} dir="auto" placeholder="Message Starcast…"
          value={text} onPaste={event => {
            // A copied table comes as text and as a picture of itself. The text is meant.
            const pasted = [...event.clipboardData.files];
            if (pasted.length === 0 || event.clipboardData.getData("text/plain")) return;
            event.preventDefault();
            attach(pasted);
          }} onChange={event => { sendLight(0.45); setText(event.target.value); }} onKeyDown={event => {
            if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing && event.keyCode !== 229) {
              event.preventDefault();
              send();
            }
          }} />
        <div className="composer-bar">
          <div className="composer-controls">
            <AttachButton attach={attach} />
            <ModelPicker chat={chat} relay={relay} directory={directory} telemetry={telemetry} />
            <EffortPicker chat={chat} />
            <SearchToggle chat={chat} relay={relay} />
          </div>
          {chat.usesRelay && !chat.isStreaming ? <RelayStatus chat={chat} relay={relay} openVault={openVault} /> :
            <SendStatus chat={chat} wallet={wallet} vault={vault} openVault={openVault} />}
          {chat.isStreaming ? (
            <button type="button" className="send stop" aria-label="Stop" title="Stop generation"
              onClick={chat.stopGeneration}><Icon name="stop" size={17} /></button>
          ) : (
            <button type="submit" aria-label="Send" className="send" disabled={!canSend}
              title={isReady || !needsSetup(wallet) ? "Send message" : "Connect a wallet to send"}>
              <Icon name="send" size={18} />
            </button>
          )}
        </div>
      </form>
      <div className="composer-foot">
        <div className="composer-notes">
          <span>{chat.keepsHistory ? "Chat history stays in this browser." : "Chats aren’t saved and end with this page."}</span>
          {wallet.mode === "freighter" && (
            <button type="button" className="text-link" onClick={() => openReceipts()}>
              Settle Freighter channels before disconnecting or reloading.
            </button>
          )}
        </div>
        {chat.usesRelay ? <RepliesLeft chat={chat} relay={relay} /> : <DraftCost chat={chat} text={text} />}
      </div>
    </>
  );
}

function RepliesLeft({ chat: { relayModel }, relay }: Pick<ComposerProps, "chat" | "relay">) {
  const allowance = relayModel && relay.allowance(relayModel);
  const quota = relayModel && relay.quota(relayModel);
  if (!allowance || !quota) return null;
  return (
    <span className="draft-cost mono" title={`Free replies from ${relayModel.name} today. They start again at midnight UTC.`}>
      {number(quota.turnsLeft)}/{number(allowance.dailyTurns)} free replies left
    </span>
  );
}

function DraftCost({ chat: { selectedOffering: item, tray }, text }: Pick<ComposerProps, "chat" | "text">) {
  const draft = composeMessage(text.trim(), tray.files);
  if (!draft || !item) return null;
  const tokens = estimateInputTokens(utf8Length(draft));
  // One nanodollar is a thousandth of a micro-USDC.
  const micro = (tokens * item.offering.pricing_nusd.input) / 1_000;
  return (
    <span className="draft-cost mono" title="An estimate for this draft alone. Earlier messages and the reply are billed too.">
      ≈ {number(tokens)} tokens · {estimate(micro)} µUSDC
    </span>
  );
}

/** Says in so many words that this is not encrypted, whatever else there is to say. */
function RelayStatus({ chat, relay, openVault }: Pick<ComposerProps, "chat" | "relay" | "openVault">) {
  switch (chat.blockedBy) {
    case "settling": return <span className="inline"><Spinner />Settling channels…</span>;
    case "relay_unavailable": return relay.loading ? <span className="inline"><Spinner />Checking the free relay…</span> :
      <a className="text-link warning" href="#models">Free relay unavailable · Choose another model</a>;
    case "relay_needs_wallet": return relay.canCountByWallet ? (
      <button type="button" className="text-link" onClick={() => relay.setCountsByWallet(true)}>Use your wallet’s free replies</button>
    ) : <button type="button" className="text-link" onClick={openVault}>Connect a wallet for free replies</button>;
    case "free_used_up": return <a className="text-link warning" href="#models">No free replies left today · Choose another model</a>;
  }
  return (
    <span className="inline relay-line" title="Not end-to-end encrypted: Starcast’s relay can read these messages">
      <Icon name="relay" size={15} />{RELAY_LABEL}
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
    <span className="inline quiet" title="Generating reply"><Spinner /><span>Generating reply</span></span> :
    <button type="button" className="text-link" onClick={() => chat.streamingChatId && chat.selectChat(chat.streamingChatId)}>
      View streaming chat
    </button>;
  // An empty chat has the setup itself above the message box.
  if (needsSetup(wallet)) return chat.messages.length > 0 && (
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
  if (ready) return <span className="inline positive quiet" role="status" title="Demo wallet ready"><Icon name="check" size={14} /><span>Demo wallet ready</span></span>;
  if (vault.error) return <button type="button" className="text-link warning" onClick={openVault}>Check vault status</button>;
  return chat.e2eeActive ? <span className="inline positive quiet" title="End-to-end encrypted"><Icon name="guard" size={15} /><span>End-to-end encrypted</span></span> :
    <span className="inline warning"><Icon name="exposed" size={15} />Plaintext · Messages are unencrypted</span>;
}
