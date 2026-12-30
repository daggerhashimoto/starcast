import { type RefObject, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ChatMessage, DirectoryHook, DirectoryOffering, FreeRelayHook, RelayModel, V2ChatHook, VaultHook, WalletHook } from "../hooks/index.js";
import { type Consent, type DraftQuote, sameConsent } from "../lib/draft.js";
import { exactUsdc, offerTerms, restrictions } from "../lib/market.js";
import { rulesFor } from "../lib/navigation.js";
import { availableGuest } from "./relayWords.js";
import { Introduction, StartModes, type StartMode } from "./FirstVisit.js";
import { useOfferTime } from "./clock.js";
import { nanodollarsToStroopsCeil } from "../lib/metering.js";
import { AttachButton, DropZone, FileTray } from "./Attachments.js";
import { Backdrop } from "./Backdrop.js";
import type { Telemetry } from "./fleet.js";
import { amount, filterLabel, inputSummary, number, plural, providerSource, rate, shorten } from "./format.js";
import { EffortPicker } from "./EffortPicker.js";
import { History } from "./History.js";
import { Messages } from "./Messages.js";
import { ModelPicker } from "./ModelPicker.js";
import { usePreference } from "./preference.js";
import { needsSetup, Start } from "./Quickstart.js";
import { billedMessages } from "./Receipts.js";
import { useRestoring } from "./restoring.js";
import { sendLight } from "./ribbonLight.js";
import { Icon } from "./StarcastIcon.js";
import { Drawer, Money, Notice, Spinner } from "./ui.js";
import { SearchToggle } from "./WebSearch.js";

interface ChatProps {
  start: boolean;
  mode: StartMode;
  setMode: (mode: StartMode) => void;
  jump?: { threadId: string; messageId: string };
  jumped: () => void;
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
interface Waiting extends Consent {
  relayModel: string | null;
}

export function Chat({ visible, covered, start: fromHome, mode, setMode, chat, vault, wallet, relay, directory, telemetry, openVault, openReceipts, openModel, jump, jumped }: ChatProps) {
  const [showHistory, setShowHistory] = useState(false);
  const [rail, setRail] = usePreference("sidebar", ["open", "folded"]);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [showLatest, setShowLatest] = useState(false);
  const [asked, setAsked] = useState(false);
  const [waiting, setWaiting] = useState<Waiting | null>(null);
  const [reviewNotice, setReviewNotice] = useState("");
  /** The demo wallet was started on this page, so its setup does not end the first visit. */
  const [startedDemo, setStartedDemo] = useState(false);
  const scroll = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const follow = useRef(true);
  const readingAt = useRef(0);
  const foot = useRef<HTMLDivElement>(null);
  /** Where the message box stood when the first message left it. */
  const footStart = useRef<DOMRect | null>(null);
  /** A message that had to wait is on its way, and not in the chat yet. */
  const [isLeaving, setIsLeaving] = useState(false);
  const paidChoice = useRef<Pick<V2ChatHook, "selectedOffering" | "outputLimit" | "filters"> | null>(null);
  /** The wallet only says that it is connecting a moment after it was asked to. */
  const isStarting = useRef(false);
  const draftId = chat.activeChatId ?? "new";
  const text = drafts[draftId] ?? "";
  const { files, reading } = chat.tray;
  const empty = chat.messages.length === 0;
  const mustChoose = needsSetup(wallet) && !chat.usesRelay;
  const checkDeposit = !wallet.isConnecting && wallet.mode === "demo" && vault.unconfirmed.some(t => t.move === "deposit");
  // Reading a saved conversation needs no wallet. Show setup on send, or while a setup needs attention.
  const showSetup = !empty && mustChoose && (asked || wallet.isConnecting || !!wallet.error ||
    wallet.isDemoUnreadable || wallet.demoProvisionStep === "needs_manual_faucet");
  const isRestoring = useRestoring(chat.chats.length > 0, !!wallet.active || !!wallet.error || wallet.isDemoUnreadable);
  const needsAttention = wallet.isConnecting || !!wallet.error || wallet.isDemoUnreadable ||
    wallet.demoProvisionStep === "needs_manual_faucet" || checkDeposit || vault.unconfirmed.length > 0;
  // Fresh browsers start here. The wordmark can bring this screen back without opening a new
  // thread, changing a relay selection, interrupting wallet setup or folding a saved sidebar.
  const connectedHome = fromHome && !chat.usesRelay && !needsSetup(wallet) && !needsAttention;
  const onboarding = (mustChoose || !!waiting || isLeaving) && (chat.chats.length === 0 || fromHome) &&
    (startedDemo || !wallet.hasDemoWallet);
  const intro = !isRestoring && empty && (onboarding || connectedHome);
  const sidebar = intro ? "intro" : rail;
  const total = billedMessages(chat.messages).reduce((sum, m) => sum + m.receipt.turnCostUsdc, 0);
  const hasContent = !!text.trim() || files.length > 0;
  const item = chat.selectedOffering;
  const now = useOfferTime(item ? [item] : []);
  const available = !!item && !directory.error && !chat.filterProblem && chat.blockedBy !== "review_terms" &&
    !restrictions(item, rulesFor(chat.filters, chat.requireE2ee), now).length;
  const quote = useMemo(() => hasContent ? chat.quote(text) : null, [hasContent, chat.quote, text, available]);
  const firstScreen = intro && !asked && !waiting && !isLeaving && !needsAttention &&
    (connectedHome || (!wallet.active && !wallet.hasDemoWallet));
  const startMode = firstScreen ? mode : "chat";
  const writing = startMode === "chat";
  useLayoutEffect(() => {
    if (!firstScreen || !visible) setMode("chat");
  }, [firstScreen, visible, setMode]);
  const guest = firstScreen && mustChoose && !hasContent && !reading.length ? availableGuest(relay) : null;
  const canQueue = !checkDeposit && available && chat.e2eeActive && !!quote && !quote.error && !reading.length;
  const isReady = chat.usesRelay || (!needsSetup(wallet) && !!chat.selectedOffering?.isReachable);
  const canSend = chat.canSend && isReady && reading.length === 0 && hasContent && !quote?.error &&
    (chat.usesRelay || available);
  const canChoose = mustChoose && hasContent && !reading.length && !waiting && !wallet.isConnecting && !(quote?.error && chat.outputLimit !== undefined);

  function setText(value: string) {
    setDrafts(old => ({ ...old, [draftId]: value }));
  }
  function consent(relayModel: string | null): Waiting {
    return { chatId: chat.activeChatId, text, files, messages: chat.messages, effort: chat.effort, relayModel,
      recipient: relayModel ?? chat.selectedOffering?.id ?? "", requireE2ee: chat.requireE2ee,
      terms: !relayModel && chat.selectedOffering ? offerTerms(chat.selectedOffering) : "",
      output: !relayModel && quote && "maxOutput" in quote ? quote.maxOutput : 0, search: chat.search === "on",
      quote: relayModel ? null : quote };
  }
  function wait(relayModel: string | null) {
    setWaiting(consent(relayModel));
  }
  function send() {
    if (!writing || chat.blockedBy === "review_terms" || chat.filterProblem) return;
    if (!canSend) {
      // Only an explicit send choice can queue the draft.
      if (canChoose) setAsked(true);
      return;
    }
    setAsked(false);
    setWaiting(null);
    setReviewNotice("");
    sendLight(1);
    if (empty) footStart.current = foot.current?.getBoundingClientRect() ?? null;
    setIsLeaving(!!waiting);
    follow.current = true;
    latest();
    void chat.sendMessage(text, quote).then(submitted => {
      if (submitted) return;
      setDrafts(old => old[draftId] ? old : { ...old, [draftId]: text });
      setReviewNotice("Your message wasn’t sent. Check the seller, price and files before you send it.");
      if (!chat.usesRelay) void directory.refresh();
    }).finally(() => {
      // If nothing went out, nothing moves later either.
      footStart.current = null;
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
    paidChoice.current = { selectedOffering: chat.selectedOffering, outputLimit: chat.outputLimit, filters: chat.filters };
    choose(model.id);
  }
  function returnToPaid() {
    const saved = paidChoice.current;
    const id = saved?.selectedOffering?.id;
    if (id && directory.offerings.some(item => item.id === id)) chat.selectModel(id, saved?.outputLimit, saved?.filters);
    else chat.selectModel(null);
    paidChoice.current = null;
    input.current?.focus();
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
    setWaiting(null);
    setAsked(false);
    void wallet.connectFreighter();
  }
  useEffect(() => {
    if (!waiting) return;
    const isSame = visible && sameConsent(waiting, consent(chat.relayModel?.id ?? null)) &&
      (waiting.relayModel !== null || (canQueue && wallet.mode !== "freighter"));
    // The relay answers now or not at all. A wallet takes its time, unless its setup has stopped.
    const isStuck = waiting.relayModel ? !canSend : needsSetup(wallet) ? !wallet.isConnecting && !isStarting.current : !!vault.error;
    if (isSame && canSend && (waiting.relayModel !== null || wallet.mode === "demo")) send();
    else if (!isSame || isStuck) {
      setWaiting(null);
      if (hasContent) setReviewNotice("Your draft is still here. Check the selected model before sending.");
    }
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
    const [el, from] = [foot.current, footStart.current];
    footStart.current = null;
    if (!el || from === null || empty || matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const to = el.getBoundingClientRect();
    // The composer is centered after the history rail opens, even as its width changes.
    const x = from.left + from.width / 2 - (to.left + to.width / 2);
    const y = from.top - to.top;
    if (Math.abs(x) < 1 && Math.abs(y) < 1 && Math.abs(from.width - to.width) < 1) return;
    const timing = { duration: 320, easing: "cubic-bezier(.2, .78, .2, 1)" };
    // Let the box cross the rail without clipping it at the new edge of the conversation.
    if (from.left < to.left) el.parentElement?.animate({ overflow: ["visible", "visible"] }, timing);
    el.animate([
      { transform: `translate(${x}px, ${y}px)`, width: `${from.width}px` },
      { transform: "none", width: `${to.width}px` },
    ], timing);
  }, [empty]);
  useLayoutEffect(() => {
    follow.current = true;
    readingAt.current = 0;
    setShowLatest(false);
    setAsked(false);
  }, [chat.activeChatId, empty]);
  useLayoutEffect(() => {
    if (!visible) {
      setShowHistory(false);
      setAsked(false);
    } else if (!follow.current && scroll.current) {
      scroll.current.scrollTop = readingAt.current;
    }
  }, [visible]);
  useLayoutEffect(() => {
    if (visible && follow.current && !empty) latest();
  }, [chat.messages, empty, visible]);
  useLayoutEffect(() => {
    if (visible && showSetup) latest();
  }, [visible, showSetup]);
  useLayoutEffect(() => {
    if (!visible || !jump || jump.threadId !== chat.activeChatId) return;
    const row = Array.from(scroll.current?.querySelectorAll<HTMLElement>("[data-turn]") ?? [])
      .find(element => element.dataset.turn === jump.messageId);
    if (row) {
      follow.current = false;
      row.scrollIntoView({ block: "center" });
      row.focus({ preventScroll: true });
    }
    jumped();
  }, [jump, jumped, visible, chat.activeChatId]);
  useEffect(() => {
    const el = scroll.current;
    if (!el || !visible || empty) return;
    // Reading scrollHeight during resize can start another layout in WebKit while a
    // formula loads. Wait one frame and keep the reader's place if they scrolled up.
    let frame: number | undefined;
    const resize = new ResizeObserver(() => {
      if (!follow.current || frame !== undefined) return;
      frame = requestAnimationFrame(() => {
        frame = undefined;
        if (follow.current) latest();
      });
    });
    resize.observe(el);
    for (const child of el.children) resize.observe(child);
    return () => {
      resize.disconnect();
      if (frame !== undefined) cancelAnimationFrame(frame);
    };
  }, [empty, visible, showSetup]);

  function editDraft() {
    setAsked(false);
    input.current?.focus();
  }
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
    <Start wallet={wallet} relay={relay} asked={asked} encrypted={chat.e2eeActive} canQueue={canQueue} free={chooseFree} demo={chooseDemo}
      checkDeposit={checkDeposit ? openVault : undefined}
      freighter={chooseFreighter} edit={editDraft} />
  );

  return (
    <section className="chat" aria-label="Chat" hidden={!visible} data-sidebar={sidebar} data-restoring={isRestoring}
      onKeyDown={event => {
        if (event.key !== "Escape" || event.defaultPrevented || event.nativeEvent.isComposing ||
          covered || showHistory || (event.target instanceof Element && event.target.closest("[popover], dialog"))) return;
        if (!writing && !(event.target instanceof HTMLSelectElement)) {
          event.preventDefault();
          setMode("chat");
          foot.current?.querySelector<HTMLButtonElement>(".start-modes button")?.focus({ preventScroll: true });
        } else if (asked) {
          event.preventDefault();
          editDraft();
        }
      }}>
      {sidebar === "open" && <aside className="desktop-rail" aria-label="Chat history">{history(() => setRail("folded"))}</aside>}
      {showHistory && (
        <Drawer title="Chats" side="left" onClose={() => setShowHistory(false)}>{history()}</Drawer>
      )}
      <div className="conversation" data-empty={empty} data-home={firstScreen ? (mustChoose ? "guest" : "ready") : undefined}>
        <header className="chat-head">
          <button type="button" aria-label="Open chat history" title="Chats" className="icon-btn show-history" hidden={intro}
            aria-haspopup="dialog" onClick={() => setShowHistory(true)}><Icon name="sidebar" size={17} /></button>
          {sidebar === "folded" && (
            <button type="button" className="icon-btn unfold" aria-label="Expand sidebar" title="Expand sidebar" onClick={() => setRail("open")}>
              <Icon name="sidebar" size={17} /></button>
          )}
          <button type="button" className="icon-btn head-new" aria-label="New chat" title="New chat" onClick={newChat}
            hidden={intro && (!writing || (!text && files.length === 0))}>
            <Icon name="compose" size={17} /></button>
          {!empty && <h1 className="truncate" title={chat.activeChat?.title}>{chat.activeChat?.title}</h1>}
          {!firstScreen && (wallet.active || total > 0 || vault.activeChannels > 0) && (
            <button type="button" className="cost-button" aria-haspopup="dialog"
              title={`Receipts & channels · ${plural(vault.activeChannels, "open channel")}`} onClick={() => openReceipts()}>
              <Icon name="voucher" size={15} />
              {total > 0 && <span><Money value={amount(total)} /> USDC</span>}
              <span className={total > 0 ? "sr-only" : ""}>Receipts</span>
            </button>
          )}
        </header>
        {directory.error && !firstScreen && (
          <div className="directory-warning" role="alert">
            <span>{directory.offerings.length ? "Couldn’t refresh models. Prices may have changed." : "Couldn’t load models."}</span>
            <button type="button" className="text-link" disabled={directory.loading} onClick={() => void directory.refresh()}>
              {directory.loading ? "Checking…" : "Retry"}
            </button>
          </div>
        )}
        <div className="transcript" ref={scroll} onScroll={event => {
          if (!visible) return;
          const el = event.currentTarget;
          readingAt.current = el.scrollTop;
          follow.current = el.scrollHeight - el.clientHeight - el.scrollTop < 64;
          setShowLatest(!follow.current);
        }}>
          {empty ? (
            <div className="welcome">
              <div className="chat-mark" aria-hidden="true">
                <picture>
                  {intro && <source media="(min-width: 791px)" srcSet="/starcast/prism.png" />}
                  <img src="/starcast/jewel.png" width={288} height={288} alt="" fetchPriority="high" />
                </picture>
              </div>
              {!isRestoring && <Backdrop paused={!visible || covered || showHistory} />}
              <div className="hero" data-first={intro}>
                {intro && asked ? (
                  <h1 className="choose-heading">{chat.chats.length ? "Send your" : "Your first"} <em>message</em></h1>
                ) : firstScreen ? (
                  <Introduction filters={chat.filters} />
                ) : intro ? (
                  <h1>{waiting ? "Getting ready" : "Start a chat"}</h1>
                ) : (
                  <>
                    <h1>{chat.usesRelay ? <>Ask anything, <em>for free</em></> : <>Ask <em>anything</em></>}</h1>
                    {chat.usesRelay && (
                      <p><button type="button" className="text-link"
                        onClick={returnToPaid}>Switch to paid models</button></p>
                    )}
                  </>
                )}
                {mustChoose && (asked || needsAttention || wallet.hasDemoWallet) && start}
                {intro && waiting && !waiting.relayModel && (
                  <div role="status"><span className="inline"><Spinner />Sends once your wallet is ready</span></div>
                )}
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
          {!chat.isSaved && <Notice tone="warning">Couldn’t save your latest changes. Copy anything you need before closing this tab.</Notice>}
          {firstScreen && <StartModes mode={startMode} choose={setMode} filters={chat.filters} />}
          {writing &&
            <Composer chat={chat} wallet={wallet} vault={vault} relay={relay} directory={directory} telemetry={telemetry} visible={visible}
              input={input} text={text} setText={value => { setAsked(false); setReviewNotice(""); setText(value); }} attach={attach} canSend={canSend}
              intro={firstScreen || (intro && (asked || !!waiting || isLeaving))} available={available} tryFree={guest ? () => chooseFree(guest) : undefined}
              quote={quote} reviewNotice={reviewNotice}
              mustChoose={mustChoose} asked={asked} isWaiting={!!waiting && !waiting.relayModel && !intro} canChoose={canChoose} send={send}
              openReceipts={openReceipts} openVault={openVault} openModel={openModel} />}
        </div>
      </div>
      {visible && writing && !covered && !showHistory && <DropZone attach={attach} />}
    </section>
  );
}

interface ComposerProps extends Pick<ChatProps, "chat" | "vault" | "wallet" | "relay" | "directory" | "telemetry" | "openVault" | "openReceipts" | "openModel" | "visible"> {
  intro: boolean;
  available: boolean;
  tryFree?: () => void;
  quote: DraftQuote | null;
  reviewNotice: string;
  input: RefObject<HTMLTextAreaElement | null>;
  text: string;
  setText: (value: string) => void;
  attach: (files: readonly File[]) => void;
  send: () => void;
  canSend: boolean;
  canChoose: boolean;
  /** There is no wallet, and the free relay was not chosen either. */
  mustChoose: boolean;
  /** Somebody tried to send in spite of that. */
  asked: boolean;
  /** The message goes out by itself once the wallet is ready. */
  isWaiting: boolean;
}

function Composer(props: ComposerProps) {
  const { chat, wallet, relay, directory, telemetry, openVault, openReceipts, visible, input, text, setText, attach } = props;
  const { canSend, canChoose, mustChoose, send } = props;
  useLayoutEffect(() => {
    const el = input.current;
    if (!visible || !el) return;
    function fit() {
      if (!el) return;
      // Measure only the draft. Let the current breakpoint set the minimum, even during a resize.
      el.style.minHeight = "0";
      el.style.height = "auto";
      el.style.height = `${el.scrollHeight}px`;
      el.style.removeProperty("min-height");
    }
    fit();
    window.addEventListener("resize", fit);
    return () => window.removeEventListener("resize", fit);
  }, [visible, text, input, props.intro]);

  const provider = providerSource(chat.selectedOffering);
  return (
    <>
      <form className="composer glass" data-intro={props.intro || undefined} onSubmit={event => { event.preventDefault(); send(); }}>
        {props.reviewNotice && <p className="file-note warning" role="status">{props.reviewNotice}</p>}
        {chat.filterProblem ?
          <div role="alert" className="terms-review">
            <p>{chat.filterProblem}. This offer doesn’t match your filters ({chat.filters.map(filterLabel).join(", ")}).</p>
            <a className="text-link" href="#market">Choose another offer</a>
            <button type="button" className="text-link" onClick={() => void directory.refresh()}>Refresh offers</button>
          </div> : chat.blockedBy === "review_terms" && chat.selectedOffering ?
          <div role="alert" className="terms-review">
            <p>The offer changed. Check the new price and limits before sending.</p>
            <button type="button" className="text-link" onClick={() => props.openModel(chat.selectedOffering!)}>See new terms</button>
            <button type="button" className="btn small" onClick={chat.reviewTerms}>Accept new terms</button>
          </div> :
          (!props.intro || chat.filters.length > 0 || provider) && chat.selectedOffering && <p className="file-note recipient" role="status">
            <button type="button" className="text-link" title={chat.selectedOffering.sellerAddress} onClick={() => props.openModel(chat.selectedOffering!)}>
              Seller {shorten(chat.selectedOffering.sellerAddress)}
            </button>
            {provider && <span>{provider}</span>}
            {chat.filters.length > 0 && <span>Filters · {chat.filters.map(filterLabel).join(", ")}</span>}
          </p>}
        {props.quote?.error && !chat.filterProblem && <p className="file-note warning" role="alert">
          {chat.outputLimit === 0 ? "Set the output limit to at least 1 token." : props.quote.error}
          {chat.outputLimit === undefined && <button type="button" className="text-link" onClick={() => void directory.refresh()}>Refresh offers</button>}
        </p>}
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
            {props.intro && !props.asked && props.available && chat.e2eeActive &&
              <span className="intro-encrypted" title="Encrypted"><Icon name="guard" size={15} /><span>Encrypted</span></span>}
            {(!props.intro || chat.selectedOffering?.offering.supports_reasoning) && <EffortPicker chat={chat} />}
            {!props.intro && <SearchToggle chat={chat} relay={relay} />}
          </div>
          {props.tryFree && <button type="button" className="btn compact intro-free" onClick={props.tryFree}>Try free</button>}
          {chat.usesRelay && !chat.isStreaming ? <RelayStatus chat={chat} relay={relay} openVault={openVault} /> :
            <SendStatus {...props} />}
          {chat.isStreaming ? (
            <button type="button" className="send stop" aria-label="Stop" title="Stop generation"
              onClick={chat.stopGeneration}><Icon name="stop" size={17} /></button>
          ) : (
            <button type="submit" aria-label="Send" className="send" disabled={!!chat.filterProblem || chat.blockedBy === "review_terms" || (!canSend && !canChoose)}
              title={mustChoose && !wallet.isConnecting ? "Choose how to send it" : "Send message"}>
              <Icon name="up" size={20} />
            </button>
          )}
        </div>
      </form>
      <div className="composer-foot">
        <div className="composer-notes">
          {props.intro && !props.available && !chat.filterProblem && chat.blockedBy !== "review_terms" && !props.asked &&
            <span className="model-status" role={directory.error ? "alert" : "status"}>
              {directory.error ? <>
                <span>{directory.offerings.length ? "Couldn’t refresh models." : "Couldn’t load models."}</span>
                <button type="button" className="text-link" disabled={directory.loading} onClick={() => void directory.refresh()}>Retry</button>
              </> : !directory.loading && <><span>No matching models</span> <a className="text-link" href="#market">Browse market</a></>}
            </span>}
          {props.intro && props.available && !props.quote && chat.selectedOffering &&
            <button type="button" className="intro-recipient" aria-haspopup="dialog" title={chat.selectedOffering.sellerAddress}
              onClick={() => props.openModel(chat.selectedOffering!)}>
              Seller &amp; pricing <Icon name="launch" size={12} />
            </button>}
          {!chat.keepsHistory && <span>History is off. Closing this tab clears your chats.</span>}
          {wallet.mode === "freighter" && (
            <button type="button" className="text-link" onClick={() => openReceipts()}>
              Finish pending payments before disconnecting Freighter or reloading.
            </button>
          )}
        </div>
        {chat.usesRelay ? <RepliesLeft chat={chat} relay={relay} /> :
          props.available && (!props.intro || props.quote) && <DraftCost chat={chat} quote={props.quote} openModel={props.openModel} />}
      </div>
    </>
  );
}

function RepliesLeft({ chat: { relayModel }, relay }: Pick<ComposerProps, "chat" | "relay">) {
  const allowance = relayModel && relay.allowance(relayModel);
  const quota = relayModel && relay.quota(relayModel);
  if (!allowance || !quota || relay.globalCapReached) return null;
  return (
    <span className="draft-cost" title={`Your daily limit for ${relayModel.name} resets at midnight UTC.`}>
      {number(quota.turnsLeft)}/{number(allowance.dailyTurns)} free replies left
    </span>
  );
}

function DraftCost({ chat, quote, openModel }: Pick<ComposerProps, "chat" | "quote" | "openModel">) {
  const item = chat.selectedOffering;
  if (!item) return null;
  const pricing = item.offering.pricing_nusd;
  if (!quote || (!("maxOutput" in quote) && chat.outputLimit === undefined)) return (
    <button type="button" className="draft-cost" aria-haspopup="dialog" onClick={() => openModel(item)} title="View model details and pricing">
      <span>{pricing.long_context && "Base rates · "}{rate(pricing.input)} input · {rate(pricing.output)} output per 1M tokens</span>
      <Icon name="info" size={14} />
    </button>
  );
  // An incomplete edit must keep the input in place and prevent submission with the default cap.
  const estimate = "maxOutput" in quote ? quote : null;
  const extra = estimate?.approval.maxAdditionalLockStroops;
  return (
    <details className="draft-cost turn-cost">
      <summary title="See what you’ll send, what it costs and how much USDC may be held">
        {estimate ? <>
          <span className="turn-prices">
            <span>Est. {exactUsdc(nanodollarsToStroopsCeil(estimate.estimatedNusd))} USDC</span>
            <span className="turn-max">Max {exactUsdc(estimate.maxTurnStroops)} USDC</span>
          </span>
          <span className="turn-reserve">{extra ? `Hold up to ${exactUsdc(extra)} USDC` : "No extra hold"}</span>
        </> : <span className="warning">Check output limit</span>}
        <Icon name="down" size={14} />
      </summary>
      <div className="turn-assumptions">
        <div className="turn-limit">
          <label>Output limit
            <input type="number" inputMode="numeric" min={1} max={item.offering.max_output_tokens}
              value={chat.outputLimit === 0 ? "" : chat.outputLimit ?? estimate?.maxOutput ?? ""}
              aria-invalid={!estimate} onChange={e => chat.setOutputLimit(Number(e.target.value))} />
          </label>
          <button type="button" className="text-link" onClick={() => chat.setOutputLimit(undefined)}>Reset limit</button>
          <button type="button" className="text-link" onClick={() => openModel(item)}>View seller</button>
        </div>
        {estimate && <>
          <p>{inputSummary(estimate.estimatedInput, estimate.included, chat.tray.files.length)}{" "}
            The estimate uses the full output limit with no cache discount. Reasoning counts as output.</p>
          {(estimate.withheld + estimate.omitted) > 0 && <p className="warning">
            {estimate.withheld > 0 && <>We’ll leave out {plural(estimate.withheld, "earlier message")}. </>}
            {estimate.omitted > 0 && <>To fit this model’s limit, we’ll skip {plural(estimate.omitted, "earlier message")}.</>}
          </p>}
          <p>The maximum includes formatting and cache writes.{" "}
            {estimate.unconfirmed ? "We’ll check how much is already held before sending. " :
              estimate.lockedStroops > 0n && `Last recorded hold was ${exactUsdc(estimate.lockedStroops)} USDC. `}
            Up to {exactUsdc(estimate.reservedAfterStroops)} USDC may be held after sending.
            Unused funds return to your balance when the channel closes.</p>
        </>}
      </div>
    </details>
  );
}

function RelayStatus({ chat, relay, openVault }: Pick<ComposerProps, "chat" | "relay" | "openVault">) {
  switch (chat.blockedBy) {
    case "settling": return <span className="inline"><Spinner />Closing channels…</span>;
    case "relay_unavailable": return relay.loading ? <span className="inline"><Spinner />Loading free models…</span> :
      <a className="text-link warning" href="#models">Free chat unavailable · Choose another model</a>;
    case "relay_needs_wallet": return relay.canCountByWallet ? (
      <button type="button" className="text-link" onClick={() => relay.setCountsByWallet(true)}>Use your wallet’s free replies</button>
    ) : <button type="button" className="text-link" onClick={openVault}>Connect a wallet for free replies</button>;
    case "free_used_up": return <a className="text-link warning" href="#models">No free replies left today · Choose another model</a>;
  }
  return null;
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
  if (!wallet.isConnecting && !vault.pending && vault.unconfirmed.length) {
    return <button type="button" className="text-link warning" onClick={openVault} aria-haspopup="dialog">Check transfer</button>;
  }
  if (mustChoose) {
    if (asked) return wallet.active ? <span className="inline" role="status">Finish wallet setup to send</span> : null;
    if (chat.messages.length && !wallet.active && !wallet.isConnecting) {
      return <button type="button" className="text-link" aria-haspopup="dialog" onClick={openVault}>Connect wallet</button>;
    }
    return null;
  }
  switch (chat.blockedBy) {
    case "settling": return <span className="inline"><Spinner />Closing channels…</span>;
    case "no_model": return <a className="text-link" href="#models">Choose an available model <Icon name="launch" size={14} /></a>;
    case "market_filters": return null;
    case "seller_unreachable": return <a className="text-link warning" href="#models">Can’t reach seller · Choose another</a>;
    case "e2ee_unavailable": return <a className="text-link" href="#models">Choose an encrypted model</a>;
    case "no_deposit": return <button type="button" className="text-link" onClick={openVault}>Deposit USDC to chat</button>;
    case "not_approved": return (
      <button type="button" className="text-link" disabled={!!vault.pending} onClick={openVault}>
        {vault.pending === "approve" ? "Approving…" : "Approve this session"}
      </button>
    );
  }
  if (ready) return <span className="inline positive quiet" role="status" title="Wallet ready"><Icon name="check" size={14} /><span>Wallet ready</span></span>;
  if (vault.error) return <button type="button" className="text-link warning" onClick={openVault}>Check wallet status</button>;
  return chat.e2eeActive ? <span className="inline positive quiet"><Icon name="guard" size={15} /><span>Encrypted</span></span> : null;
}
