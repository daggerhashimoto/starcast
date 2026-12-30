import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { amount } from "../components/format.js";
import { useDirectory } from "../hooks/useDirectory.js";
import { useV2Chat } from "../hooks/useV2Chat.js";
import { useVault } from "../hooks/useVault.js";
import { useWallet } from "../hooks/useWallet.js";
import { STARCAST_CONFIG } from "../lib/config.js";
import { errorText } from "../lib/validate.js";
import { Activity, type ActivityStart } from "./Activity.js";
import type { AppCommand, SettingValues } from "./bridge.js";
import { Composer, type ComposerHandle, useDrafts } from "./Composer.js";
import { Details } from "./Details.js";
import { billed, chatAsMarkdown, fileName, lastReply, receiptsAsJson } from "./files.js";
import { FirstStart } from "./FirstStart.js";
import { AddFunds, Purse, Withdraw, useWatch } from "./Funds.js";
import { host, isMac, shortcut } from "./host.js";
import { Ic } from "./icons.js";
import { NO_RELAY } from "./no_relay.js";
import { SORTS, menuModels, modelName, modelRows } from "./models.js";
import { exact, short } from "./money.js";
import { Question, Sheet, Tool, usePreference } from "./parts.js";
import { EFFORTS, EffortPicker, ModelPicker } from "./Pickers.js";
import { services } from "./services.js";
import { Settings, type Tab } from "./Settings.js";
import { THEMES, showTheme } from "./theme.js";
import { useSettling } from "./settling.js";
import { Sidebar } from "./Sidebar.js";
import { Talk } from "./Talk.js";
import { useMoney } from "./useMoney.js";
import { type Remedy, obstacleTo, sentence } from "./words.js";

/** What a seller opens a payment for at least. With less than this, the balance is as good as empty. */
const SMALLEST_RESERVE_STROOPS = 100_000n;

type Open =
  | { type: "settings"; tab: Tab }
  | ({ type: "activity" } & ActivityStart)
  | { type: "clear-activity" }
  | { type: "add-funds" }
  | { type: "withdraw" }
  | { type: "delete-chat"; id: string }
  | { type: "delete-chats" }
  /** Some sellers did not settle, so the wallet goes only if the user says so again. */
  | { type: "delete-wallet"; held: bigint | null }
  | { type: "notice"; title: string; text: string };

export function App() {
  const { keychain, activity } = services();
  const directory = useDirectory();
  const wallet = useWallet();
  const vault = useVault(wallet);
  const chat = useV2Chat({ wallet, vault, relay: NO_RELAY, offerings: directory.offerings });
  const money = useMoney(wallet, vault, chat.isSettling);

  const [theme, setTheme] = usePreference("theme", THEMES);
  const [sidebar, setSidebar] = usePreference("sidebar", ["open", "closed"]);
  const [details, setDetails] = usePreference("details", ["closed", "open"]);
  const [sort, setSort] = usePreference("sort", SORTS);
  const [encryptedOnly, setEncryptedOnly] = usePreference("encrypted-only", ["on", "off"]);
  const [later, setLater] = usePreference("setup-later", ["no", "yes"]);
  const [isStartOpen, setStartOpen] = useState(
    () => !keychain.exists() || wallet.isDemoUnreadable || (wallet.demoProvisionStep !== "ready" && later === "no"),
  );
  const [open, setOpen] = useState<Open | null>(null);
  const [popover, setPopover] = useState<"models" | "effort" | "purse" | null>(null);
  const [receiptId, setReceiptId] = useState<string | null>(null);
  const [values, setValues] = useState<SettingValues | null>(null);
  const [walletNote, setWalletNote] = useState<string | null>(null);
  const [checkingWallet, setCheckingWallet] = useState(false);

  const composer = useRef<ComposerHandle>(null);
  const drafts = useDrafts();
  const search = useRef<HTMLInputElement>(null);
  const [focusTarget, setFocusTarget] = useState<"search" | { chatId: string; messageId: string } | null>(null);
  const purse = useRef<HTMLButtonElement>(null);
  const modelButton = useRef<HTMLButtonElement>(null);
  const effortButton = useRef<HTMLButtonElement>(null);
  const togglePopover = useCallback((name: "models" | "effort" | "purse") => setPopover((now) => (now === name ? null : name)), []);
  const closePopover = useCallback(() => setPopover(null), []);
  const closeSheet = useCallback(() => setOpen(null), []);
  const inspectChannel = useCallback((channelId?: string) => {
    setPopover(null);
    setOpen({ type: "activity", view: "channels", ...(channelId && { channelId }) });
  }, []);
  const viewActivity = useCallback((messageId?: string) => {
    setPopover(null);
    setOpen({ type: "activity", view: "requests", ...(messageId && { messageId }) });
  }, []);
  const settling = useSettling(chat, vault, wallet.isConnecting, inspectChannel);

  // --- What the app around the page has to know ----------------------------

  const { isStreaming, isSettling, streamingChatId, activeChat, activeChatId, chats, selectedOffering } = chat;
  // Native commands can arrive before React mounts a newly opened sidebar or conversation.
  useLayoutEffect(() => {
    if (!focusTarget) return;
    setFocusTarget(null);
    if (isStartOpen || open) return;
    if (focusTarget === "search") {
      search.current?.focus();
      search.current?.select();
      return;
    }
    if (focusTarget.chatId !== activeChatId) return;
    const reply = [...document.querySelectorAll<HTMLElement>("[data-turn]")].find(el => el.dataset.turn === focusTarget.messageId);
    reply?.focus({ preventScroll: true });
    reply?.scrollIntoView({ block: "center" });
  }, [focusTarget, isStartOpen, open, activeChatId]);
  const isBusy = isStreaming || isSettling || wallet.isConnecting || vault.pending !== null;
  useEffect(() => void host.setBusy(isBusy), [isBusy]);

  useEffect(() => {
    host.settings.read().then(setValues, () => {});
  }, []);
  const changeSetting = useCallback(async (change: Partial<SettingValues>) => {
    try {
      const now = await host.settings.change(change);
      setValues(now);
      return now;
    } catch {
      return null;
    }
  }, []);

  useLayoutEffect(() => showTheme(theme), [theme]);

  const { setRequireE2ee } = chat;
  useLayoutEffect(() => setRequireE2ee(encryptedOnly === "on"), [encryptedOnly, setRequireE2ee]);

  const wasReplying = useRef<string | null>(null);
  useEffect(() => {
    const ended = wasReplying.current;
    wasReplying.current = streamingChatId;
    if (ended === null || ended === streamingChatId || !values?.notifyWhenReady) return;
    const reply = chats.find(({ id }) => id === ended)?.messages.at(-1);
    // Without its text or title: others may see the screen.
    if (reply?.status === "complete") host.notify("Your reply is ready", `${modelName(reply.model)} has answered.`);
    if (reply?.status === "error") host.notify("Couldn’t finish a reply", "Open Starcast to see why.");
  }, [streamingChatId, chats, values]);

  const rows = useMemo(
    () => modelRows(directory.offerings, directory.telemetry, sort, encryptedOnly === "on"),
    [directory.offerings, directory.telemetry, sort, encryptedOnly],
  );
  const isReady = wallet.demoProvisionStep === "ready" && wallet.active !== null;
  const balance = money.balance === null ? null : short(money.balance);
  const locked = money.held;
  const hasDetails = details === "open" && activeChat !== null;
  const menu = JSON.stringify({
    hasChat: activeChat !== null && !isStartOpen,
    isReplying: isStreaming,
    canSettle: locked > 0n && !settling.isBlocked,
    isSidebarOpen: sidebar === "open",
    areDetailsOpen: hasDetails,
    models: menuModels(rows),
    modelId: selectedOffering?.id ?? null,
    balance: balance === null ? null : `${balance} USDC`,
  });
  useEffect(() => void host.setMenu(JSON.parse(menu)), [menu]);

  // --- Setup and wallet ----------------------------------------------------

  const { startDemo, clearDemoWallet, hasDemoWallet, demoProvisionStep } = wallet;
  const setUp = useCallback(() => {
    setLater("no");
    keychain.retry();
    void startDemo();
  }, [keychain, startDemo, setLater]);

  // If setup stopped while the deposit was in flight, recover that exact
  // transaction before offering another one. The keychain resumes before mount.
  const unresolved = wallet.active ? vault.unconfirmed[0]?.move ??
    (money.depositsPaused && !isReady ? "deposit" : undefined) : undefined;
  useLayoutEffect(() => {
    if (isStartOpen && !unresolved && wallet.active && wallet.demoProvisionStep === "idle") void startDemo();
    // Only as the app starts. After that the user decides.
  }, []);

  useLayoutEffect(() => {
    if (!isStartOpen || !unresolved || isBusy) return;
    setStartOpen(false);
    setOpen({ type: unresolved === "deposit" ? "add-funds" : "withdraw" });
  }, [isStartOpen, unresolved, isBusy]);

  useEffect(() => {
    if (!isStartOpen || !isReady) return;
    // Long enough to see that the bar is full.
    const timer = setTimeout(() => setStartOpen(false), 450);
    return () => clearTimeout(timer);
  }, [isStartOpen, isReady]);

  useWatch(vault.refresh, wallet.active !== null && (open?.type === "add-funds" || (isStartOpen && !wallet.isConnecting)));

  const removeWallet = useCallback(async () => {
    setOpen((now) => (now?.type === "delete-wallet" ? { type: "settings", tab: "wallet" } : now));
    setWalletNote(null);
    try {
      if (!(await keychain.remove())) return;
      await clearDemoWallet();
      setLater("no");
      setOpen(null);
      setPopover(null);
      setStartOpen(true);
    } catch (err) {
      setWalletNote(sentence(errorText(err)));
    }
  }, [keychain, clearDemoWallet, setLater]);

  async function deleteWallet() {
    if (!wallet.active || checkingWallet || settling.isBlocked) return;
    setCheckingWallet(true);
    setWalletNote(locked > 0n ? "Finishing payments first…" : "Checking open payments…");
    try {
      if (locked > 0n) await settling.settle();
      // Removed or unreadable local records can make settleAll return an empty list
      // while the contract still holds the buyer's funds.
      const account = await services().ledger.getBuyer(wallet.active.address);
      if (account && account.lockedStroops > 0n) return setOpen({ type: "delete-wallet", held: account.lockedStroops });
    } catch {
      return setOpen({ type: "delete-wallet", held: null });
    } finally {
      setCheckingWallet(false);
      setWalletNote(null);
    }
    await removeWallet();
  }

  async function showSecret() {
    try {
      await host.wallet.showSecret();
    } catch (err) {
      setOpen({ type: "notice", title: "The secret key can’t be shown", text: sentence(errorText(err)) });
    }
  }

  // --- Chats ---------------------------------------------------------------

  const { newChat, selectChat, deleteChat, selectModel, stopGeneration } = chat;
  const focusComposer = () => composer.current?.focus();
  const startNew = useCallback(() => {
    composer.current?.carryDraft(false);
    newChat();
    focusComposer();
  }, [newChat]);
  const chooseModel = (id: string) => {
    if (id === selectedOffering?.id || !rows.some(row => row.id === id && !row.blocked)) return;
    if (activeChatId) composer.current?.carryDraft(true);
    selectModel(id, chat.outputLimit);
  };
  const openChat = useCallback((id: string) => {
    selectChat(id);
    focusComposer();
  }, [selectChat]);
  const askToDelete = useCallback((id: string) => setOpen({ type: "delete-chat", id }), []);

  const save = useCallback(async (name: string, text: string) => {
    try {
      await host.saveFile(name, text);
    } catch (err) {
      setOpen({ type: "notice", title: "The file wasn’t saved", text: sentence(errorText(err)) });
    }
  }, []);
  const saveReceipts = useCallback(() => {
    if (activeChat) void save(fileName(`Receipts for ${activeChat.title}`, ".json"), receiptsAsJson(activeChat));
  }, [activeChat, save]);

  const addFunds = useCallback(() => {
    setPopover(null);
    if (isReady || unresolved === "deposit") return setOpen({ type: "add-funds" });
    setOpen(null);
    setStartOpen(true);
    // There is a key already, so there is nothing to explain first.
    if (hasDemoWallet && demoProvisionStep === "idle") setUp();
  }, [isReady, unresolved, hasDemoWallet, demoProvisionStep, setUp]);

  const { approveModule } = vault;
  const { refresh: reloadModels } = directory;
  const remedy = useCallback((what: Remedy) => {
    if (what === "add-funds" || what === "finish-setup") addFunds();
    else if (what === "allow-payments") void approveModule();
    else if (what === "choose-model") setPopover("models");
    else if (what === "reload-models") void reloadModels();
    else if (streamingChatId) openChat(streamingChatId);
  }, [addFunds, approveModule, reloadModels, streamingChatId, openChat]);

  const showReceipt = useCallback((id: string) => {
    setReceiptId(id);
    setDetails("open");
  }, [setDetails]);
  const retry = useCallback((text: string) => composer.current?.draft(text), []);

  // --- Commands of the menus -----------------------------------------------

  const run = (command: AppCommand) => {
    if (command.type === "settings") return setOpen({ type: "settings", tab: "general" });
    if (command.type === "stop-reply") return stopGeneration();
    // Everything else is about the chats, which a sheet or the setup covers.
    if (isStartOpen || document.querySelector("dialog[open]")) return;
    setPopover(null);
    switch (command.type) {
      case "new-chat":
        return startNew();
      case "find":
        setSidebar("open");
        return setFocusTarget("search");
      case "toggle-sidebar":
        return setSidebar(sidebar === "open" ? "closed" : "open");
      case "toggle-details":
        return activeChat && setDetails(details === "open" ? "closed" : "open");
      case "settle":
        if (locked === 0n || settling.isBlocked) return;
        void settling.settle();
        if (activeChat) return setDetails("open");
        setSidebar("open");
        return setPopover("purse");
      case "export-chat":
        return activeChat && void save(fileName(activeChat.title, ".md"), chatAsMarkdown(activeChat));
      case "save-receipts":
        return saveReceipts();
      case "delete-chat":
        return activeChat && askToDelete(activeChat.id);
      case "select-model":
        return chooseModel(command.id);
    }
  };
  const latestRun = useRef(run);
  latestRun.current = run;
  useEffect(() => void host.onCommand((command) => latestRun.current(command)), []);

  // --- The window ----------------------------------------------------------

  const obstacle = useMemo(() => obstacleTo({
    blockedBy: chat.blockedBy,
    step: wallet.demoProvisionStep,
    isSettingUp: wallet.isConnecting,
    isUnreadable: wallet.isDemoUnreadable,
    isEmpty: money.balance !== null && money.balance < SMALLEST_RESERVE_STROOPS && vault.activeChannels === 0,
    isAdding: money.arriving > 0n && !money.hasStuck,
    isLoadingModels: directory.loading,
    hasDirectoryError: directory.error !== null,
    hasModels: directory.offerings.length > 0,
    isReplyElsewhere: isStreaming && streamingChatId !== activeChatId,
  }), [chat.blockedBy, wallet, money, vault.activeChannels, directory, isStreaming, streamingChatId, activeChatId]);

  const paid = activeChat ? billed(activeChat.messages).reduce((sum, { receipt }) => sum + receipt.turnCostUsdc, 0) : 0;
  const lastModel = (activeChat && lastReply(activeChat.messages)?.model) ?? selectedOffering?.offering.service_id;
  const effort = chat.takesEffort ? EFFORTS.find(({ value }) => value === chat.effort)!.label : null;
  const isCompact = sidebar === "closed";

  return (
    <>
      {isStartOpen ? (
        <FirstStart wallet={wallet} setUp={setUp} removeWallet={() => void removeWallet()}
          later={() => {
            setLater("yes");
            setStartOpen(false);
          }} />
      ) : (
        <div className="win" data-sidebar={sidebar}>
          {!isCompact && (
            <Sidebar chats={chats} activeId={activeChatId} replyingId={streamingChatId} search={search} purse={purse}
              balance={balance} hasTrouble={money.hasStuck || (money.balance === null && vault.error !== null)}
              isPurseOpen={popover === "purse"}
              onHide={() => setSidebar("closed")} onNew={startNew} onOpen={openChat} onDelete={askToDelete}
              onPurse={() => togglePopover("purse")} />
          )}
          <main className={activeChat ? "main" : "main is-new"}>
            <header className="bar head" data-tauri-drag-region>
              {isCompact && (
                <div className="tools">
                  <Tool icon="sidebar" label="Show sidebar" hint={shortcut("⌃⌘S")} onClick={() => setSidebar("open")} />
                  <Tool icon="compose" label="New chat" hint={shortcut("⌘N")} onClick={startNew} />
                </div>
              )}
              <div className="title" data-tauri-drag-region>
                <h1 dir="auto" data-tauri-drag-region>{activeChat?.title ?? "New chat"}</h1>
                {activeChat && lastModel && (
                  <p className="num" data-tauri-drag-region>{modelName(lastModel)}{paid > 0 && ` · ${amount(paid)} USDC`}</p>
                )}
              </div>
              <button type="button" className="activity-link" aria-haspopup="dialog" onClick={() => viewActivity()}>
                <Ic name="receipt" size={15} />Activity
              </button>
              {activeChat && (
                <Tool icon="details" label="Details" hint={shortcut("⌥⌘I")} pressed={details === "open"}
                  onClick={() => setDetails(details === "open" ? "closed" : "open")} />
              )}
            </header>
            {activeChat && (
              <Talk chatId={activeChat.id} messages={activeChat.messages} canRetry={!isStreaming}
                onRetry={retry} onReceipt={showReceipt} onRemedy={remedy} />
            )}
            <Composer ref={composer} chatId={activeChatId} drafts={drafts} buyer={chat} obstacle={obstacle} isSaved={chat.isSaved}
              hasPaymentPending={vault.pending !== null}
              isReplying={isStreaming && streamingChatId === activeChatId}
              modelName={selectedOffering && modelName(selectedOffering.offering.service_id)} isLoadingModels={directory.loading}
              stale={directory.error !== null}
              effort={effort} isEncrypted={selectedOffering && selectedOffering.supportsE2ee}
              modelButton={modelButton} effortButton={effortButton}
              openPicker={popover === "models" || popover === "effort" ? popover : null}
              onPicker={togglePopover} onReload={reloadModels} onStop={stopGeneration} onRemedy={remedy} />
          </main>
          {hasDetails && (
            <Details chat={activeChat} offerings={directory.offerings} telemetry={directory.telemetry} buyer={wallet.address}
              lockedStroops={locked} receiptId={receiptId} settling={settling} onSaveReceipts={saveReceipts} onActivity={viewActivity} />
          )}
          {popover === "models" && (
            <ModelPicker anchor={modelButton} rows={rows} chosenId={selectedOffering?.id ?? null} sort={sort} setSort={setSort}
              isLoading={directory.loading} hasError={directory.error !== null} hasMessages={activeChat !== null}
              complete={directory.complete} rejected={directory.rejected.length}
              onReload={() => void reloadModels()} onChoose={chooseModel} onClose={closePopover} />
          )}
          {popover === "effort" && (
            <EffortPicker anchor={effortButton} effort={chat.effort} onChoose={chat.setEffort} onClose={closePopover} />
          )}
          {popover === "purse" && !isCompact && (
            <Purse anchor={purse} money={money} settling={settling} error={vault.error} isReady={isReady}
              onRefresh={() => void vault.refresh()} onAdd={addFunds} onClose={closePopover}
              onWithdraw={() => {
                setPopover(null);
                setOpen({ type: "withdraw" });
              }} />
          )}
        </div>
      )}

      {open?.type === "activity" && (
        <Activity start={open} chats={chats} buyer={wallet.active?.address ?? null} settling={settling}
          error={vault.error} settleChannel={chat.settleChannel} onClose={closeSheet}
          onOpen={(id, messageId) => {
            closeSheet();
            openChat(id);
            if (messageId) setFocusTarget({ chatId: id, messageId });
          }} />
      )}
      {open?.type === "settings" && (
        <Settings tab={open.tab} setTab={(tab) => setOpen({ type: "settings", tab })} theme={theme} setTheme={setTheme}
          values={values} onChange={changeSetting}
          address={wallet.address} money={money} isWalletReady={isReady} walletNote={walletNote} isWalletBusy={settling.isBlocked || checkingWallet}
          onAdd={addFunds} onWithdraw={() => setOpen({ type: "withdraw" })} onShowSecret={() => void showSecret()}
          onDeleteWallet={() => void deleteWallet()}
          onClearActivity={() => setOpen({ type: "clear-activity" })}
          requireE2ee={encryptedOnly === "on"} setRequireE2ee={(on) => setEncryptedOnly(on ? "on" : "off")}
          hasChats={chats.length > 0} onDeleteChats={() => setOpen({ type: "delete-chats" })} onClose={closeSheet} />
      )}
      {open?.type === "clear-activity" && (
        <Question title="Clear request activity?" confirm="Clear" isBusy={settling.isBlocked}
          text="Deletes local request summaries and any saved signed bills. Chats and channel records stay available. You can’t undo this."
          onClose={() => setOpen({ type: "settings", tab: "privacy" })}
          onConfirm={() => { void activity.clear(); setOpen({ type: "settings", tab: "privacy" }); }} />
      )}
      {open?.type === "add-funds" && wallet.address && (
        <AddFunds address={wallet.address} money={money} faucetUrl={STARCAST_CONFIG.manualFaucetUrl} error={vault.error} onClose={closeSheet} />
      )}
      {open?.type === "withdraw" && wallet.address && (
        <Withdraw address={wallet.address} money={money} isPending={vault.pending !== null} error={vault.error}
          onShowSecret={() => void showSecret()} onClose={closeSheet} />
      )}
      {open?.type === "delete-chat" && (
        <Question title={`Delete “${chats.find(({ id }) => id === open.id)?.title ?? "this chat"}”?`} confirm="Delete"
          text={`It’s removed from this ${isMac ? "Mac" : "computer"}. Request activity stays until you clear it in Privacy. You can’t undo this.`} onClose={closeSheet}
          onConfirm={() => {
            deleteChat(open.id);
            drafts.forget(open.id);
            closeSheet();
          }} />
      )}
      {open?.type === "delete-chats" && (
        <Question title={`Delete all ${chats.length} chats?`} confirm="Delete All" onClose={closeSheet}
          text={`They’re removed from this ${isMac ? "Mac" : "computer"}. Request activity stays until you clear it in Privacy. You can’t undo this.`}
          onConfirm={() => {
            for (const { id } of chats) deleteChat(id);
            drafts.forget();
            closeSheet();
          }} />
      )}
      {open?.type === "delete-wallet" && (
        <Question title={open.held === null ? "Couldn’t check pending payments" : "Some USDC is still reserved"}
          confirm="Delete Anyway" onClose={closeSheet}
          text={`${open.held === null ? "Some payments may still be open." : exact(open.held) + " USDC is still reserved."} Check Activity before deleting the wallet. You’ll need the secret key to access the funds again.`}
          onConfirm={() => void removeWallet()} />
      )}
      {open?.type === "notice" && (
        <Sheet label={open.title} className="question" onClose={closeSheet}>
          <h2>{open.title}</h2>
          <p role="alert">{open.text}</p>
          <div className="answers"><button type="button" className="btn main-btn big" autoFocus onClick={closeSheet}>OK</button></div>
        </Sheet>
      )}
    </>
  );
}
