import { type RefObject, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ChatMessage, DirectoryHook, DirectoryOffering, FreeRelayHook, RelayModel, V2ChatHook, VaultHook, WalletHook } from "../hooks/index.js";
import { type Attachment, composeMessage } from "../lib/attachments.js";
import { utf8Length } from "../lib/bytes.js";
import { estimateInputTokens } from "../lib/metering.js";
import { AttachButton, DropZone, FileTray } from "./Attachments.js";
import { Backdrop } from "./Backdrop.js";
import type { Telemetry } from "./fleet.js";
import { amount, number, plural, rate } from "./format.js";
import { EffortPicker } from "./EffortPicker.js";
import { History } from "./History.js";
import { Messages } from "./Messages.js";
import { hasEncrypted, ModelPicker, PLAINTEXT_HANDOFF } from "./ModelPicker.js";
import { usePreference } from "./preference.js";
import { needsSetup, Start } from "./Quickstart.js";
import { billedMessages } from "./Receipts.js";
import { RELAY_LABEL } from "./relayWords.js";
import { useRestoring } from "./restoring.js";
import { sendLight } from "./ribbonLight.js";
import { Icon } from "./StarcastIcon.js";
import { Drawer, Money, Notice, Spinner } from "./ui.js";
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
  openModel: (model: DirectoryOffering) => void;
  openReceipts: (id?: string) => void;
}

/**
 * A message whose writer pressed Enter and then chose how to send it. It goes out by itself once that way
 * is open, but only as it was written and only that way: any change to either calls it off.
 */
interface Waiting {
  chatId: string | null;
  text: string;
  files: readonly Attachment[];
  /** The relay model that was chosen, or null for an encrypted seller. */
  relayModel: string | null;
  offeringId?: string;
}

export function Chat({ visible, covered, chat, vault, wallet, relay, directory, telemetry, openVault, openReceipts, openModel }: ChatProps) {
  const [showHistory, setShowHistory] = useState(false);
  const [rail, setRail] = usePreference("sidebar", ["open", "folded"]);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [showLatest, setShowLatest] = useState(false);
  const [asked, setAsked] = useState(false);
  const [waiting, setWaiting] = useState<Waiting | null>(null);
  /** The demo wallet was started on this page, so its setup does not end the first visit. */
  const [startedDemo, setStartedDemo] = useState(false);
  const scroll = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const follow = useRef(true);
  const foot = useRef<HTMLDivElement>(null);
  /** Where the message box stood when the first message left it. */
  const footTop = useRef<number | null>(null);
  /** A message that had to wait is on its way, and not in the chat yet. */
  const [isLeaving, setIsLeaving] = useState(false);
  /** The wallet only says that it is connecting a moment after it was asked to. */
  const isStarting = useRef(false);
  const draftId = chat.activeChatId ?? "new";
  const text = drafts[draftId] ?? "";
  const { files, reading } = chat.tray;
  const empty = chat.messages.length === 0;
  const mustChoose = needsSetup(wallet) && !chat.usesRelay;
  // Reading a saved conversation needs no wallet. Show setup on send, or while a setup needs attention.
  const showSetup = !empty && mustChoose && (asked || wallet.isConnecting || !!wallet.error ||
    wallet.isDemoUnreadable || wallet.demoProvisionStep === "needs_manual_faucet");
  const isRestoring = useRestoring(chat.chats.length > 0, !!wallet.active || !!wallet.error || wallet.isDemoUnreadable);
  /**
   * Nobody has ever chatted here. Later visits get right to the message box. The page stays as it is while a
   * first message waits for the wallet and goes out, so that the box does not leave its place and come back.
   */
  const isFirstVisit = !isRestoring && empty && (mustChoose || !!waiting || isLeaving) && chat.chats.length === 0 && (startedDemo || !wallet.hasDemoWallet);
  // Leave the whole window to the first visit without changing a saved sidebar preference.
  const sidebar = isFirstVisit ? "intro" : rail;
  const total = billedMessages(chat.messages).reduce((sum, m) => sum + m.receipt.turnCostUsdc, 0);
  const isPlaintext = !!chat.selectedOffering && !chat.e2eeActive && !chat.requireE2ee;

  /** Before the listings are there, the setting already says whether anything could go out unencrypted. */
  const isPrivate = chat.selectedOffering ? chat.e2eeActive : chat.requireE2ee;
  const canQueue = chat.e2eeActive && !!chat.selectedOffering?.isReachable;

  const hasContent = !!text.trim() || files.length > 0;
  const isReady = chat.usesRelay || (!needsSetup(wallet) && !!chat.selectedOffering?.isReachable);
  const canSend = chat.canSend && isReady && reading.length === 0 && hasContent;

  function setText(value: string) {
    setDrafts(old => ({ ...old, [draftId]: value }));
  }
  function wait(relayModel: string | null) {
    setWaiting({ chatId: chat.activeChatId, text, files, relayModel, offeringId: chat.selectedOffering?.id });
  }
  function send() {
    if (!canSend) {
      if (!mustChoose || !hasContent || waiting) return;
      // Never in silence, and never with a choice made for them. Who watches the demo wallet being set up has made it.
      if (!wallet.isConnecting) setAsked(true);
      else if (canQueue && wallet.demoProvisionStep !== "idle") wait(null);
      return;
    }
    setAsked(false);
    setWaiting(null);
    sendLight(1);
    if (empty) footTop.current = foot.current?.getBoundingClientRect().top ?? null;
    setIsLeaving(!!waiting);
    follow.current = true;
    latest();
    void chat.sendMessage(text).finally(() => {
      // If nothing went out, nothing moves later either.
      footTop.current = null;
      setIsLeaving(false);
    });
    setText("");
    input.current?.focus();
  }
  function choose(relayModel: string | null) {
    // A seller selected in Models or the composer stays selected through wallet setup.
    if (relayModel) chat.selectModel(relayModel);
    if (asked && hasContent && (relayModel || canQueue)) wait(relayModel);
    setAsked(false);
    input.current?.focus();
  }
  function chooseFree(model: RelayModel) {
    choose(model.id);
  }
  function chooseDemo() {
    setStartedDemo(true);
    isStarting.current = true;
    choose(null);
    void wallet.startDemo().then(isReady => {
      isStarting.current = false;
      if (!isReady) setWaiting(old => old?.relayModel ? old : null);
    });
  }
  function chooseFreighter() {
    // It may still need a deposit, which can take any time. So its first message is sent by hand.
    setAsked(false);
    void wallet.connectFreighter();
  }
  useEffect(() => {
    if (!waiting) return;
    const isSame = waiting.chatId === chat.activeChatId && waiting.text === text && waiting.files === files &&
      (waiting.relayModel ? chat.relayModel?.id === waiting.relayModel :
        chat.e2eeActive && chat.selectedOffering?.id === waiting.offeringId);
    // The relay answers now or not at all. A wallet takes its time, unless its setup has stopped.
    const isStuck = waiting.relayModel ? !canSend : needsSetup(wallet) ? !wallet.isConnecting && !isStarting.current : !!vault.error;
    if (isSame && canSend) send();
    else if (!isSame || isStuck) setWaiting(null);
  });

  function draft({ text: value, attachments = [] }: ChatMessage) {
    setText(value);
    chat.setFiles(attachments);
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
    // The box goes to the foot of the page with the first message, and is seen going there.
    const [el, from] = [foot.current, footTop.current];
    footTop.current = null;
    if (!el || from === null || empty || matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const way = from - el.getBoundingClientRect().top;
    if (Math.abs(way) > 1) el.animate([{ transform: `translateY(${way}px)` }, { transform: "none" }], { duration: 320, easing: "cubic-bezier(.2, .78, .2, 1)" });
  }, [empty]);
  useLayoutEffect(() => {
    setAsked(false);
    if (!visible) setShowHistory(false);
    else if (!empty) latest();
  }, [chat.activeChatId, empty, visible]);
  useLayoutEffect(() => {
    if (visible && follow.current && !empty) latest();
  }, [chat.messages, empty, visible]);
  useLayoutEffect(() => {
    if (visible && showSetup) latest();
  }, [visible, showSetup]);
  useEffect(() => {
    const el = scroll.current;
    if (!el || !visible || empty) return;
    const resize = new ResizeObserver(() => { if (follow.current) latest(); });
    resize.observe(el);
    for (const child of el.children) resize.observe(child);
    return () => resize.disconnect();
  }, [empty, visible, showSetup]);

  function newChat() {
    setShowHistory(false);
    setAsked(false);
    if (!chat.activeChatId) {
      setText("");
      chat.setFiles([]);
    }
    chat.newChat();
    input.current?.focus();
  }
  const history = (collapse?: () => void) => (
    <History chat={chat} newChat={newChat} collapse={collapse} onSelect={id => { chat.selectChat(id); setShowHistory(false); }} />
  );
  const start = (
    <Start wallet={wallet} relay={relay} asked={asked} encrypted={isPrivate} canQueue={canQueue} free={chooseFree} demo={chooseDemo}
      freighter={chooseFreighter} edit={() => { setAsked(false); input.current?.focus(); }} />
  );

  return (
    <section className="chat" aria-label="Chat" hidden={!visible} data-sidebar={sidebar} data-restoring={isRestoring}>
      {sidebar === "open" && <aside className="desktop-rail" aria-label="Chat history">{history(() => setRail("folded"))}</aside>}
      {showHistory && (
        <Drawer title="Chats" side="left" onClose={() => setShowHistory(false)}>{history()}</Drawer>
      )}
      <div className="conversation" data-empty={empty}>
        <header className="chat-head">
          <button type="button" aria-label="Open chat history" title="Chats" className="icon-btn show-history" hidden={isFirstVisit}
            aria-haspopup="dialog" onClick={() => setShowHistory(true)}><Icon name="sidebar" size={17} /></button>
          {sidebar === "folded" && (
            <button type="button" className="icon-btn unfold" aria-label="Expand sidebar" title="Expand sidebar" onClick={() => setRail("open")}>
              <Icon name="sidebar" size={17} /></button>
          )}
          <button type="button" className="icon-btn head-new" aria-label="New chat" title="New chat" onClick={newChat}
            hidden={isFirstVisit && !text && files.length === 0}>
            <Icon name="compose" size={17} /></button>
          {!empty && <h1 className="truncate" title={chat.activeChat?.title}>{chat.activeChat?.title}</h1>}
          {/* The message box says this too, but not while a reply comes in. */}
          {!empty && (chat.usesRelay || isPlaintext) && (
            <span className="head-reader inline warning"><Icon name={chat.usesRelay ? "relay" : "exposed"} size={14} />
              {chat.usesRelay ? RELAY_LABEL : "Plaintext"}</span>
          )}
          {(wallet.active || total > 0 || vault.activeChannels > 0) && (
            <button type="button" className="cost-button" aria-haspopup="dialog"
              title={`Receipts & channels · ${plural(vault.activeChannels, "open channel")}`} onClick={() => openReceipts()}>
              <Icon name="voucher" size={15} />
              {total > 0 && <span><Money value={amount(total)} /> USDC</span>}
              <span className={total > 0 ? "sr-only" : ""}>Receipts</span>
            </button>
          )}
        </header>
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
              <div className="chat-mark" aria-hidden="true">
                {isFirstVisit && <Backdrop paused={!visible || covered || showHistory} />}
                <picture>
                  {isFirstVisit && <source media="(min-width: 791px)" srcSet="/starcast/prism.png" />}
                  <img src="/starcast/jewel.png" width={288} height={288} alt="" fetchPriority="high" />
                </picture>
              </div>
              <div className="hero" data-first={isFirstVisit}>
                {isFirstVisit && asked ? (
                  <h1 className="choose-heading">Your first <em>message</em></h1>
                ) : isFirstVisit ? (
                  <>
                    <h1>{isPrivate ? "Private intelligence," : "Open intelligence,"} <em>verified per&nbsp;token.</em></h1>
                    <p>Chat with open models on independent GPUs. Pay only for the tokens you use.</p>
                  </>
                ) : (
                  <>
                    <h1>{chat.usesRelay ? <>Ask anything, <em>for free</em></> : isPrivate ? <>Ask anything, <em>in private</em></> : "Ask anything"}</h1>
                    {chat.usesRelay ? (
                      <p>Starcast’s relay can read what you send here. <button type="button" className="text-link"
                        onClick={() => { chat.selectModel(null); input.current?.focus(); }}>Chat privately instead</button></p>
                    ) : isPlaintext && <p>This model takes plaintext, so the directory between you and the seller can read your messages.</p>}
                  </>
                )}
                {mustChoose && start}
              </div>
            </div>
          ) : (
            <Messages chat={chat} draft={draft} openReceipts={openReceipts} openVault={openVault} />
          )}
          {showSetup && start}
        </div>
        <div className="composer-area" ref={foot}>
          {!empty && showLatest && (
            <button type="button" className="jump-latest" onClick={latest} aria-label="Jump to latest"><Icon name="down" size={16} /></button>
          )}
          {!chat.isSaved && <Notice tone="warning">This browser couldn’t save the latest changes. Copy anything you need before leaving.</Notice>}
          <Composer chat={chat} wallet={wallet} vault={vault} relay={relay} directory={directory} telemetry={telemetry} visible={visible}
            input={input} text={text} setText={value => { setAsked(false); setText(value); }} attach={attach} canSend={canSend}
            mustChoose={mustChoose} asked={asked} isWaiting={waiting !== null} hasContent={hasContent} send={send}
            openReceipts={openReceipts} openVault={openVault} openModel={openModel} />
        </div>
      </div>
      {visible && !covered && !showHistory && <DropZone attach={attach} />}
    </section>
  );
}

interface ComposerProps extends Pick<ChatProps, "chat" | "vault" | "wallet" | "relay" | "directory" | "telemetry" | "openVault" | "openReceipts" | "openModel" | "visible"> {
  input: RefObject<HTMLTextAreaElement | null>;
  text: string;
  setText: (value: string) => void;
  attach: (files: readonly File[]) => void;
  send: () => void;
  canSend: boolean;
  hasContent: boolean;
  /** There is no wallet, and the free relay was not chosen either. */
  mustChoose: boolean;
  /** Somebody tried to send in spite of that. */
  asked: boolean;
  /** The message goes out by itself once the wallet is ready. */
  isWaiting: boolean;
}

function Composer(props: ComposerProps) {
  const { chat, wallet, relay, directory, telemetry, openVault, openReceipts, visible, input, text, setText, attach } = props;
  const { canSend, hasContent, mustChoose, isWaiting, send } = props;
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

  const isPlaintext = !!chat.selectedOffering && !chat.e2eeActive && !chat.requireE2ee;
  return (
    <>
      <form className="composer glass" onSubmit={event => { event.preventDefault(); send(); }}>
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
            <SendStatus {...props} />}
          {chat.isStreaming ? (
            <button type="button" className="send stop" aria-label="Stop" title="Stop generation"
              onClick={chat.stopGeneration}><Icon name="stop" size={17} /></button>
          ) : (
            <button type="submit" aria-label="Send" className="send" disabled={!canSend && !(mustChoose && hasContent && !isWaiting)}
              title={mustChoose && !wallet.isConnecting ? "Choose how to send it" : "Send message"}>
              <Icon name="up" size={20} />
            </button>
          )}
        </div>
      </form>
      <div className="composer-foot">
        <div className="composer-notes">
          {!chat.keepsHistory && <span>Chats aren’t saved and end with this page.</span>}
          {wallet.mode === "freighter" && (
            <button type="button" className="text-link" onClick={() => openReceipts()}>
              Settle Freighter channels before disconnecting or reloading.
            </button>
          )}
        </div>
        {chat.usesRelay ? <RepliesLeft chat={chat} relay={relay} /> : <DraftCost chat={chat} text={text} openModel={props.openModel} />}
      </div>
    </>
  );
}

function RepliesLeft({ chat: { relayModel }, relay }: Pick<ComposerProps, "chat" | "relay">) {
  const allowance = relayModel && relay.allowance(relayModel);
  const quota = relayModel && relay.quota(relayModel);
  if (!allowance || !quota) return null;
  return (
    <span className="draft-cost" title={`Free replies from ${relayModel.name} today. They start again at midnight UTC.`}>
      {number(quota.turnsLeft)}/{number(allowance.dailyTurns)} free replies left
    </span>
  );
}

function DraftCost({ chat: { selectedOffering: item, tray }, text, openModel }: Pick<ComposerProps, "chat" | "text" | "openModel">) {
  if (!item) return null;
  const draft = composeMessage(text.trim(), tray.files);
  const pricing = item.offering.pricing_nusd;
  const tokens = estimateInputTokens(utf8Length(draft));
  const usdc = (tokens * pricing.input) / 1_000_000_000;
  return (
    <button type="button" className="draft-cost" aria-haspopup="dialog" onClick={() => openModel(item)}
      title={draft ? "Estimate for this draft alone. Earlier messages and the reply are billed too. View model details." : "View model details and pricing"}>
      {draft ? <span>≈ {plural(tokens, "token")} · <Money value={usdc > 0 ? usdc.toFixed(9).replace(/0+$/, "") : "0.00"} /> USDC</span> :
        <span>{pricing.long_context && "Base rates · "}{rate(pricing.input)} input · {rate(pricing.output)} output per 1M tokens</span>}
      <Icon name="info" size={14} />
    </button>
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

function SendStatus({ chat, wallet, vault, openVault, mustChoose, asked, isWaiting }: ComposerProps) {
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
  if (isWaiting) return <span className="inline" role="status"><Spinner />Sends once your wallet is ready</span>;
  if (mustChoose) {
    if (asked) return <span className="inline warning" role="alert">{wallet.active ? "Finish the wallet setup to send" : "Choose how to send it"}</span>;
    if (chat.messages.length && !wallet.active && !wallet.isConnecting) {
      return <button type="button" className="text-link" aria-haspopup="dialog" onClick={openVault}>Connect wallet</button>;
    }
    return null;
  }
  switch (chat.blockedBy) {
    case "settling": return <span className="inline"><Spinner />Settling channels…</span>;
    case "no_model": return <a className="text-link" href="#models">Choose an available model <Icon name="launch" size={14} /></a>;
    case "seller_unreachable": return <a className="text-link warning" href="#models">Seller unreachable · Choose another</a>;
    case "e2ee_unavailable": return <a className="text-link warning" href="#models">Not encrypted · Choose an encrypted model</a>;
    case "no_deposit": return <button type="button" className="text-link" onClick={openVault}>Deposit USDC to chat</button>;
    case "not_approved": return (
      <button type="button" className="text-link" disabled={!!vault.pending} onClick={openVault}>
        {vault.pending === "approve" ? "Approving…" : "Approve this session"}
      </button>
    );
  }
  if (ready) return <span className="inline positive quiet" role="status" title="Wallet ready"><Icon name="check" size={14} /><span>Wallet ready</span></span>;
  if (vault.error) return <button type="button" className="text-link warning" onClick={openVault}>Check wallet status</button>;
  return chat.e2eeActive ? <span className="inline positive quiet" title="End-to-end encrypted"><Icon name="guard" size={15} /><span>End-to-end encrypted</span></span> :
    <span className="inline warning"><Icon name="exposed" size={15} />Plaintext · Messages are unencrypted</span>;
}
