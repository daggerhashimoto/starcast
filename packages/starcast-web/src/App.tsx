import { useEffect, useMemo, useState } from "react";
import { Boxes, ChartNoAxesColumn, LockKeyhole, MessageSquare, Moon, Plug, Sun, Wallet } from "lucide-react";
import { useDirectory, usePoints, useV2Chat, useVault, useWallet } from "./hooks/index.js";
import { Chat } from "./components/Chat.js";
import { Connect } from "./components/Connect.js";
import { Models } from "./components/Models.js";
import { Points } from "./components/Points.js";
import { Receipts } from "./components/Receipts.js";
import { Vault } from "./components/Vault.js";
import { Mark } from "./components/ui.js";
import { amount } from "./components/format.js";

const views = [
  { id: "chat", label: "Chat", Icon: MessageSquare },
  { id: "models", label: "Models", Icon: Boxes },
  { id: "points", label: "Points", Icon: ChartNoAxesColumn },
  { id: "connect", label: "Connect & Sell", Icon: Plug },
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
  const [drawer, setDrawer] = useState<"vault" | "receipts" | null>(null);
  const [receiptId, setReceiptId] = useState<string>();
  const [light, setLight] = useState(document.documentElement.dataset.theme === "light");
  const warnOnUnload = wallet.mode === "freighter" && (vault.activeChannels > 0 || chat.isStreaming || chat.isSettling);

  useEffect(() => {
    const navigate = () => {
      setView(currentView());
      setDrawer(null);
    };
    window.addEventListener("hashchange", navigate);
    return () => window.removeEventListener("hashchange", navigate);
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

  const themeLabel = `Switch to ${light ? "dark" : "light"} theme`;
  return (
    <div className="app">
      <header className="topbar">
        <a className="brand" href="#chat" aria-label="Starcast home">
          <Mark /><span>Starcast</span><span className="network">Testnet</span>
        </a>
        <nav aria-label="Main">
          {views.map(({ id, label, Icon }) => (
            <a href={`#${id}`} key={id} aria-current={view.id === id ? "page" : undefined}>
              <Icon size={16} />{label}
              {id === "chat" && chat.isStreaming && <span className="dot live" aria-label="Streaming" />}
            </a>
          ))}
        </nav>
        <div className="top-actions">
          <button className="icon-btn" type="button" aria-label={themeLabel} title={themeLabel}
            onClick={() => setLight(onToggleTheme())}>
            {light ? <Moon size={18} /> : <Sun size={19} />}
          </button>
          <button className="btn secondary wallet-btn" type="button" onClick={openVault} aria-haspopup="dialog"
            title="Vault & Wallet">
            <Wallet size={16} />
            {wallet.isConnecting ? "Connecting…" : wallet.active ? (
              <><span>{amount(vault.availableUsdc)} USDC</span>
                {chat.e2eeActive && <LockKeyhole size={13} className="positive" aria-label="E2EE" />}</>
            ) : "Connect"}
          </button>
        </div>
      </header>
      <main className="view">
        <Chat visible={view.id === "chat"} chat={chat} wallet={wallet} vault={vault}
          directory={directory} telemetry={telemetry} openVault={openVault} openReceipts={openReceipts} />
        {view.id === "models" && <Models directory={directory} telemetry={telemetry} startChat={startChat} />}
        <Points visible={view.id === "points"} points={points} address={wallet.address} />
        {view.id === "connect" && <Connect directory={directory} points={points} selected={chat.selectedOffering} />}
      </main>
      {drawer === "vault" && (
        <Vault wallet={wallet} vault={vault} chat={chat} onClose={closeDrawer}
          openReceipts={() => openReceipts()} />
      )}
      <Receipts key={wallet.sessionPkHex} open={drawer === "receipts"} onClose={closeDrawer} openVault={openVault}
        wallet={wallet} vault={vault} chat={chat} receiptId={receiptId} inspect={setReceiptId} />
    </div>
  );
}
