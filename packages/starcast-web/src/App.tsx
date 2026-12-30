import { useEffect, useMemo, useRef, useState } from "react";
import { type DirectoryOffering, useDirectory, useFreeRelay, usePoints, useV2Chat, useVault, useWallet } from "./hooks/index.js";
import { Chat } from "./components/Chat.js";
import type { StartMode } from "./components/FirstVisit.js";
import { useActivityAlerts } from "./hooks/useActivityAlerts.js";
import { CommandPalette, shortcutKeys } from "./components/CommandPalette.js";
import { Connect } from "./components/Connect.js";
import { Models } from "./components/Models.js";
import { NodeDrawer } from "./components/NodeDrawer.js";
import { Activity } from "./components/Activity.js";
import { activityNames } from "./components/ActivityNav.js";
import { GalleryNav, viewNames } from "./components/GalleryNav.js";
import { Points } from "./components/Points.js";
import { Receipts } from "./components/Receipts.js";
import { Vault } from "./components/Vault.js";
import { Sell } from "./components/Sell.js";
import { Settings } from "./components/Settings.js";
import { Icon, Star } from "./components/StarcastIcon.js";
import { amount } from "./components/format.js";
import { marketLink, type Filter, type MarketLink, readRoute } from "./lib/navigation.js";

export function App({ onToggleTheme }: { onToggleTheme: () => boolean }) {
  const directory = useDirectory();
  const wallet = useWallet();
  const vault = useVault(wallet);
  const relay = useFreeRelay(wallet);
  const chat = useV2Chat({ wallet, vault, relay, offerings: directory.offerings });
  const alerts = useActivityAlerts(wallet.address, vault.activeChannels, chat.streamingChatId);
  const [startMode, setStartMode] = useState<StartMode>("chat");
  const openComposer = () => setStartMode("chat");
  const [hash, setHash] = useState(() => location.hash);
  const route = useMemo(() => readRoute(hash, location.pathname), [hash]);
  // Reflect tab changes in the same render as the click, while keeping Back and Forward.
  function switchSection(link: string) {
    location.hash = link;
    setHash(location.hash);
  }
  const points = usePoints(route.epoch, route.role);
  const telemetry = useMemo(() => new Map(directory.telemetry.map(t => [t.id, t])), [directory.telemetry]);
  const main = useRef<HTMLElement>(null);
  const section = route.view === "activity" ? activityNames[route.activity] : route.view === "market" ? route.model : null;
  const title = section ? `${viewNames[route.view]} · ${section}` : viewNames[route.view];
  const [toolOffer, setToolOffer] = useState<DirectoryOffering | null>(null);
  const [drawer, setDrawer] = useState<"vault" | "receipts" | "palette" | { model: DirectoryOffering } | null>(null);
  const [receiptId, setReceiptId] = useState<string>();
  const [requestId, setRequestId] = useState<string>();
  const [jump, setJump] = useState<{ threadId: string; messageId: string }>();
  const [light, setLight] = useState(document.documentElement.dataset.theme === "light");
  const warnOnUnload = wallet.mode === "freighter" && (vault.activeChannels > 0 || chat.isStreaming || chat.isSettling);

  useEffect(() => {
    const navigate = () => {
      const next = readRoute(location.hash, location.pathname);
      if (next.view !== "activity" || next.activity !== "requests") setRequestId(undefined);
      setHash(location.hash);
      // The palette closes itself. This event comes late, when it can already be open again.
      setDrawer(open => open === "palette" ? open : null);
    };
    window.addEventListener("hashchange", navigate);
    return () => window.removeEventListener("hashchange", navigate);
  }, []);
  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (event.key.toLowerCase() !== "k" || !(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey) return;
      event.preventDefault();
      setDrawer(open => open === "palette" ? null : "palette");
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);
  useEffect(() => { document.title = `Starcast · ${title}`; }, [title]);
  useEffect(() => {
    if (!warnOnUnload) return;
    function warnBeforeUnload(event: BeforeUnloadEvent) {
      event.preventDefault();
      event.returnValue = "";
    }
    window.addEventListener("beforeunload", warnBeforeUnload);
    return () => window.removeEventListener("beforeunload", warnBeforeUnload);
  }, [warnOnUnload]);

  const openVault = () => setDrawer("vault");
  function openReply(threadId: string, messageId: string) {
    chat.selectChat(threadId);
    setJump({ threadId, messageId });
    location.hash = "chat";
  }
  const closeDrawer = () => setDrawer(null);
  function openReceipts(id?: string) {
    setReceiptId(id);
    setDrawer("receipts");
  }
  function showTestBill(id: string) {
    // Keep identifiers out of copied links, history and logs.
    setRequestId(id);
    location.hash = "activity/requests";
  }
  function startChat(id: string, limit?: number, filters?: Filter[]) {
    // Starting from the marketplace must not give a new seller an existing thread's history.
    chat.newChat();
    chat.selectModel(id, limit, filters);
    location.hash = "chat";
  }
  function useTools(item: DirectoryOffering, choice: MarketLink) {
    setToolOffer(item);
    location.hash = marketLink(choice, "developers");
  }

  // The directory can renew, change or withdraw the offer while its details are open.
  const inspected = drawer && typeof drawer === "object" ?
    directory.offerings.find(item => item.id === drawer.model.id) : undefined;
  const toggleTheme = () => setLight(onToggleTheme());
  return (
    <div className="app">
      <button type="button" className="btn primary skip-nav" onClick={() => main.current?.focus()}>Skip to content</button>
      <span className="sr-only" role="status" aria-atomic="true">{title}</span>
      <header className="topbar">
        <div className="identity">
          <a className="brand" href="#chat?section=start" aria-label="Starcast home" onClick={openComposer}>
            <Star size={25} /><span>Starcast</span>
          </a>
          <span className="network">Testnet</span>
        </div>
        <GalleryNav route={route} openChat={openComposer} streaming={chat.isStreaming} alert={alerts.count > 0} covered={drawer !== null} />
        <div className="top-actions">
          <button className="icon-btn palette-trigger" type="button" title={`Search and commands (${shortcutKeys})`}
            aria-haspopup="dialog" aria-keyshortcuts="Meta+K Control+K" onClick={() => setDrawer("palette")}>
            <Icon name="search" size={18} /><span className="sr-only">Open command palette</span>
          </button>
          <Settings chat={chat} light={light} toggleTheme={toggleTheme} />
          <button className="btn primary sc-wallet" type="button" onClick={openVault} aria-haspopup="dialog" title="Wallet">
            <Icon name="wallet" size={16} />
            <span>{wallet.isConnecting ? "Connecting…" : wallet.active ? vault.availableUsdc === null ? "Wallet" : `${amount(vault.availableUsdc)} USDC` : "Connect"}</span>
          </button>
        </div>
      </header>
      <main ref={main} tabIndex={-1} aria-label={title} className="view">
        <Chat visible={route.view === "chat"} start={!!route.start} covered={drawer !== null} chat={chat} wallet={wallet} vault={vault}
          mode={startMode} setMode={setStartMode} jump={jump} jumped={() => setJump(undefined)}
          relay={relay} directory={directory} telemetry={telemetry} openVault={openVault} openReceipts={openReceipts}
          openModel={model => setDrawer({ model })} />
        <Models route={route} switchSection={switchSection} relay={relay} directory={directory} telemetry={telemetry} requireE2ee={chat.requireE2ee}
          selected={chat.relayModel?.id ?? chat.selectedOffering?.id} startChat={startChat} useTools={useTools} />
        {alerts.count > 0 && <span className="sr-only" role="status">Activity has {alerts.count} items to review.</span>}
        <Points route={route} points={points} address={wallet.address} />
        <Activity route={route} chat={chat} wallet={wallet} vault={vault} points={points} alerts={alerts} requestId={requestId}
          openVault={openVault} openChat={openReply} />
        {route.view === "sell" && <Sell switchSection={switchSection} workspace={route.workspace} directory={directory} points={points} />}
        {route.view === "developers" && <Connect key={marketLink(route, "developers")} route={route} switchSection={switchSection} directory={directory}
          selected={route.model ? toolOffer : chat.selectedOffering} showTestBill={showTestBill} />}
      </main>
      {drawer === "palette" && (
        <CommandPalette chat={chat} relay={relay} directory={directory} light={light}
          onClose={() => setDrawer(open => open === "palette" ? null : open)}
          navigate={id => { if (id === "chat") openComposer(); location.hash = id; }} openVault={openVault} openReceipts={() => openReceipts()}
          toggleTheme={toggleTheme} />
      )}
      {drawer && typeof drawer === "object" && (
        <NodeDrawer item={inspected ?? drawer.model} probe={telemetry.get(drawer.model.id)}
          unavailable={!inspected || !!directory.error || !!inspected.evidence?.busy} onClose={closeDrawer} />
      )}
      {drawer === "vault" && (
        <Vault wallet={wallet} vault={vault} chat={chat} onClose={closeDrawer}
          openReceipts={() => openReceipts()} />
      )}
      <Receipts key={wallet.sessionPkHex} open={drawer === "receipts"} onClose={closeDrawer} openVault={openVault}
        wallet={wallet} vault={vault} chat={chat} receiptId={receiptId} inspect={setReceiptId} />
    </div>
  );
}
