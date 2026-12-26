import { useEffect, useMemo, useState } from "react";
import { useDirectory, usePoints, useV2Chat, useVault, useWallet } from "./hooks/index.js";
import { Chat } from "./components/Chat.js";
import { CommandPalette, shortcutKeys } from "./components/CommandPalette.js";
import { Connect } from "./components/Connect.js";
import { Models } from "./components/Models.js";
import { Points } from "./components/Points.js";
import { Receipts } from "./components/Receipts.js";
import { Vault } from "./components/Vault.js";
import { Icon, Star } from "./components/StarcastIcon.js";
import { fleetStats } from "./components/fleet.js";
import { amount, plural } from "./components/format.js";

const views = [
  { id: "chat", label: "Chat", icon: "stream" },
  { id: "models", label: "Models", icon: "model" },
  { id: "points", label: "Points", icon: "benchmarks" },
  { id: "connect", label: "Connect & Sell", icon: "orbit" },
] as const;

function currentView() {
  return views.find(({ id }) => location.hash === `#${id}`) ?? views[0];
}

export function App({ onToggleTheme }: { onToggleTheme: () => boolean }) {
  const directory = useDirectory();
  const wallet = useWallet();
  const vault = useVault(wallet);
  const chat = useV2Chat({ wallet, vault, offerings: directory.offerings });
  const points = usePoints();
  const telemetry = useMemo(() => new Map(directory.telemetry.map(t => [t.id, t])), [directory.telemetry]);
  const [view, setView] = useState(currentView);
  const [drawer, setDrawer] = useState<"vault" | "receipts" | "palette" | null>(null);
  const [receiptId, setReceiptId] = useState<string>();
  const [light, setLight] = useState(document.documentElement.dataset.theme === "light");
  const warnOnUnload = wallet.mode === "freighter" && (vault.activeChannels > 0 || chat.isStreaming || chat.isSettling);

  useEffect(() => {
    const navigate = () => {
      setView(currentView());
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
  useEffect(() => { document.title = `Starcast · ${view.label}`; }, [view]);
  const isMoneyMoving = chat.isStreaming || chat.isSettling || wallet.isConnecting || vault.pending !== null;
  useEffect(() => window.starcastDesktop?.setBusy(isMoneyMoving), [isMoneyMoving]);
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
  const closeDrawer = () => setDrawer(null);
  function openReceipts(id?: string) {
    setReceiptId(id);
    setDrawer("receipts");
  }
  function startChat(id: string) {
    // Starting from the marketplace must not give a new seller an existing thread's history.
    chat.newChat();
    chat.selectModel(id);
    location.hash = "chat";
  }

  const toggleTheme = () => setLight(onToggleTheme());
  const themeLabel = `Switch to ${light ? "dark" : "light"} theme`;
  const fleet = fleetStats(directory.offerings);
  return (
    <div className="app">
      <header className="topbar">
        <a className="brand" href="#chat" aria-label="Starcast home">
          <Star size={25} /><span>Starcast</span><span className="network">TESTNET</span>
        </a>
        <nav aria-label="Main">
          {views.map(({ id, label, icon }) => (
            <a href={`#${id}`} key={id} aria-current={view.id === id ? "page" : undefined}>
              <Icon name={icon} size={16} />{label}
              {id === "chat" && chat.isStreaming && <span className="dot live" role="img" aria-label="Streaming" />}
            </a>
          ))}
        </nav>
        <div className="top-actions">
          <a className="pulse" href="#models" title="Verified listings in the directory">
            <span className={`dot ${fleet.sellers ? "live" : "off"}`} />
            {fleet.sellers ? (
              <><span>{plural(fleet.sellers, "GPU")} online</span>
                <span className="pulse-cover">{fleet.encrypted}/{fleet.models} encrypted</span></>
            ) : <span>{directory.loading ? "Checking network" : "No GPUs online"}</span>}
          </a>
          <button className="palette-trigger" type="button" aria-label="Open command palette" aria-haspopup="dialog"
            aria-keyshortcuts="Meta+K Control+K" onClick={() => setDrawer("palette")}>
            <Icon name="search" size={15} /><kbd>{shortcutKeys}</kbd>
          </button>
          <button className="icon-btn" type="button" aria-label={themeLabel} title={themeLabel} onClick={toggleTheme}>
            <Icon name={light ? "night" : "day"} size={17} />
          </button>
          <button className="btn secondary sc-wallet" type="button" onClick={openVault} aria-haspopup="dialog"
            title="Vault & Wallet">
            {wallet.active && vault.activeChannels > 0 ? <span className="dot" /> : <Icon name="wallet" size={16} />}
            {wallet.isConnecting ? "Connecting…" : wallet.active ? (
              <><span className="mono">{amount(vault.availableUsdc)} USDC</span>
                {chat.e2eeActive && <Icon name="guard" size={14} className="positive" label="E2EE" />}</>
            ) : "Connect"}
          </button>
        </div>
      </header>
      <main className="view">
        <Chat visible={view.id === "chat"} covered={drawer !== null} chat={chat} wallet={wallet} vault={vault}
          directory={directory} telemetry={telemetry} openVault={openVault} openReceipts={openReceipts} />
        {view.id === "models" && <Models directory={directory} telemetry={telemetry}
          balance={wallet.active ? vault.availableUsdc : null} selected={chat.selectedOffering?.id} startChat={startChat} />}
        <Points visible={view.id === "points"} points={points} address={wallet.address} />
        {view.id === "connect" && <Connect directory={directory} points={points} selected={chat.selectedOffering} />}
      </main>
      {drawer === "palette" && (
        <CommandPalette chat={chat} directory={directory} light={light}
          onClose={() => setDrawer(open => open === "palette" ? null : open)}
          navigate={id => { location.hash = id; }} openVault={openVault} openReceipts={() => openReceipts()}
          toggleTheme={toggleTheme} />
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
