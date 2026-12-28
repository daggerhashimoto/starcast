import { useEffect, useMemo, useState } from "react";
import { type DirectoryOffering, useDirectory, useFreeRelay, usePoints, useV2Chat, useVault, useWallet } from "./hooks/index.js";
import { Chat } from "./components/Chat.js";
import { CommandPalette, shortcutKeys } from "./components/CommandPalette.js";
import { Connect } from "./components/Connect.js";
import { Models } from "./components/Models.js";
import { NodeDrawer } from "./components/NodeDrawer.js";
import { Points } from "./components/Points.js";
import { Popup } from "./components/Popup.js";
import { Receipts } from "./components/Receipts.js";
import { Vault } from "./components/Vault.js";
import { Settings } from "./components/Settings.js";
import { Icon, Star } from "./components/StarcastIcon.js";
import { amount } from "./components/format.js";

const views = [
  { id: "chat", label: "Chat", icon: "chat" },
  { id: "models", label: "Models", icon: "model" },
  { id: "points", label: "Points", icon: "benchmarks" },
  { id: "connect", label: "Connect & sell", icon: "terminal" },
] as const;

/** Buying and selling share a page, and each has an address of its own. */
const isSelling = () => location.hash === "#sell";

function currentView() {
  return views.find(({ id }) => location.hash === `#${id}`) ?? (isSelling() ? views[3] : views[0]);
}

export function App({ onToggleTheme }: { onToggleTheme: () => boolean }) {
  const directory = useDirectory();
  const wallet = useWallet();
  const vault = useVault(wallet);
  const relay = useFreeRelay(wallet);
  const chat = useV2Chat({ wallet, vault, relay, offerings: directory.offerings });
  const points = usePoints();
  const telemetry = useMemo(() => new Map(directory.telemetry.map(t => [t.id, t])), [directory.telemetry]);
  const [view, setView] = useState(currentView);
  const [selling, setSelling] = useState(isSelling);
  const [drawer, setDrawer] = useState<"vault" | "receipts" | "palette" | { model: DirectoryOffering } | null>(null);
  const [receiptId, setReceiptId] = useState<string>();
  const [light, setLight] = useState(document.documentElement.dataset.theme === "light");
  const warnOnUnload = wallet.mode === "freighter" && (vault.activeChannels > 0 || chat.isStreaming || chat.isSettling);

  useEffect(() => {
    const navigate = () => {
      setView(currentView());
      setSelling(isSelling());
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
  const navigation = (close?: () => void) => (
    <nav aria-label="Main">
      {views.map(({ id, label, icon }) => (
        <a href={`#${id}`} key={id} onClick={close} aria-current={view.id === id ? "page" : undefined}>
          <Icon name={icon} size={17} />{label}
          {id === "chat" && view.id !== "chat" && chat.isStreaming && <span className="dot busy" role="img" aria-label="Replying" />}
        </a>
      ))}
    </nav>
  );
  return (
    <div className="app">
      <header className="topbar">
        <div className="identity">
          <Popup label="Navigation" className="navigation-menu" buttonClass="icon-btn" title="Navigation" rows="a"
            button={<Icon name="menu" size={19} label="Navigation" />}>{navigation}</Popup>
          <a className="brand" href="#chat" aria-label="Starcast home">
            <Star size={25} /><span>Starcast</span>
          </a>
          <span className="network">Testnet</span>
        </div>
        {navigation()}
        <div className="top-actions">
          <button className="icon-btn palette-trigger" type="button" title={`Search and commands (${shortcutKeys})`}
            aria-haspopup="dialog" aria-keyshortcuts="Meta+K Control+K" onClick={() => setDrawer("palette")}>
            <Icon name="search" size={18} /><span className="sr-only">Open command palette</span><kbd>{shortcutKeys}</kbd>
          </button>
          <Settings chat={chat} light={light} toggleTheme={toggleTheme} />
          <button className="btn sc-wallet" type="button" onClick={openVault} aria-haspopup="dialog" title="Wallet">
            <Icon name="wallet" size={16} />
            <span>{wallet.isConnecting ? "Connecting…" : wallet.active ? vault.availableUsdc === null ? "Wallet" : `${amount(vault.availableUsdc)} USDC` : "Connect"}</span>
          </button>
        </div>
      </header>
      <main className="view">
        <Chat visible={view.id === "chat"} covered={drawer !== null} chat={chat} wallet={wallet} vault={vault}
          relay={relay} directory={directory} telemetry={telemetry} openVault={openVault} openReceipts={openReceipts}
          openModel={model => setDrawer({ model })} />
        {view.id === "models" && <Models relay={relay} directory={directory} telemetry={telemetry}
          selected={chat.relayModel?.id ?? chat.selectedOffering?.id} startChat={startChat} />}
        <Points visible={view.id === "points"} points={points} address={wallet.address} />
        {view.id === "connect" && <Connect selling={selling} directory={directory} points={points} selected={chat.selectedOffering} />}
      </main>
      {drawer === "palette" && (
        <CommandPalette chat={chat} relay={relay} directory={directory} light={light}
          onClose={() => setDrawer(open => open === "palette" ? null : open)}
          navigate={id => { location.hash = id; }} openVault={openVault} openReceipts={() => openReceipts()}
          toggleTheme={toggleTheme} />
      )}
      {drawer && typeof drawer === "object" && (
        <NodeDrawer item={drawer.model} probe={telemetry.get(drawer.model.id)} onClose={closeDrawer} />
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
