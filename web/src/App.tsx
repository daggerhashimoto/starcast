import "./styles/starcast.css";
import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";
import { useChats } from "./lib/useChats";
import { InlinePanels, Sheet } from "./components/Controls";
import { Star } from "./components/Icon";
import { ChatPanels } from "./components/chat/ChatPanels";
import { ChatList } from "./components/chat/ChatList";
import type { Match } from "./components/chat/search";
import { OrbitDialog } from "./components/chat/Orbit";
import { useBackLayer } from "./components/chat/useBackLayer";
import { SettlementView } from "./components/chat/SettlementView";
import type { MainView, Navigation, Panel } from "./components/chat/navigation";
import "./styles/reports.css";
import type { Keypair } from "@stellar/stellar-sdk";
import { BenchmarksView } from "./components/BenchmarksView";
import { ContractConfigDrawer } from "./components/ContractConfigDrawer";
import { MppStreamWorkbench } from "./components/MppStreamWorkbench";
import { TopInstrumentBar, WalletSheet } from "./components/TopInstrumentBar";
import { TxLogDrawer } from "./components/TxLogDrawer";
import { loadContractConfig, saveContractConfig } from "./config/contracts";
import { fetchMppInfo } from "./lib/mpp";
import { fetchOpmlWorkerHealth } from "./lib/opmlWorker";
import {
  probeAiArbiter,
  probeCartridge,
  probeMppChannelFactory,
  probeOpmlJudgeConfig,
} from "./lib/stellar";
import {
  connectFreighter,
  createFreighterSigner,
  createSessionSigner,
  detectFreighter,
  fetchAccountBalance,
  fundWithFriendbot,
  getOrCreateSessionKeypair,
  getOrCreateVarialVoucherKeypair,
  regenerateSessionKeypair,
} from "./lib/wallet";
import type {
  CartridgeProbeState,
  ContractConfig,
  MppProbeState,
  OpmlProbeState,
  TxLogEntry,
  WalletMode,
  WalletSigner,
  WalletState,
} from "./types/soroban";

const ArchivedRdView = lazy(async () => ({
  default: (await import("./components/ArchivedRdView")).ArchivedRdView,
}));
const desktopQuery = "(min-width:1081px)";

function errorText(reason: unknown) {
  return reason instanceof Error ? reason.message : String(reason);
}
const INITIAL_PROBE: CartridgeProbeState = {
  loading: true,
  checked: false,
  info: null,
  error: null,
};

const INITIAL_OPML_PROBE: OpmlProbeState = {
  judgeLoading: true,
  judgeChecked: false,
  judgeConfig: null,
  judgeError: null,
  arbiterLoading: true,
  arbiterChecked: false,
  arbiterJudgeId: null,
  arbiterEscrowCount: null,
  arbiterError: null,
  workerLoading: true,
  workerChecked: false,
  workerHealth: null,
  workerError: null,
};

const INITIAL_MPP_PROBE: MppProbeState = {
  channelLoading: true,
  channelChecked: false,
  factoryConfig: null,
  channelCount: null,
  channelError: null,
  infoLoading: true,
  infoChecked: false,
  mppInfo: null,
  infoError: null,
};

export function App() {
  const [config, setConfig] = useState<ContractConfig>(() => loadContractConfig());
  const [activeView, setActiveView] = useState<MainView>("stream");
  const [panel, setPanel] = useState<Panel | null>(null);
  const [match, setMatch] = useState<Match>();
  const [historyQuery, setHistoryQuery] = useState("");
  const [pin, setPin] = useState(() => {
    try {
      return localStorage.getItem("starcast.sidebar") === "pinned";
    } catch {
      return false;
    }
  });
  const [receiptStream, setReceiptStream] = useState<string>();
  const [recordFrom, setRecordFrom] = useState<Navigation["recordFrom"]>("stream");
  const [desktop, setDesktop] = useState(() => window.matchMedia(desktopQuery).matches);
  const [wide, setWide] = useState(() => window.matchMedia("(min-width:1420px)").matches);
  const [startPage, setStartPage] = useState(0);
  useEffect(() => {
    const query = window.matchMedia(desktopQuery);
    const bothSides = window.matchMedia("(min-width:1420px)");
    const update = () => {
      setDesktop(query.matches);
      setWide(bothSides.matches);
    };
    query.addEventListener("change", update);
    bothSides.addEventListener("change", update);
    return () => {
      query.removeEventListener("change", update);
      bothSides.removeEventListener("change", update);
    };
  }, []);
  // Some mobile browsers pan the visual viewport instead of resizing the
  // page for a keyboard. Keep the dock and sheets inside the visible area.
  const app = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const viewport = window.visualViewport;
    const root = app.current;
    if (!viewport || !root) return;
    const sync = () => {
      const keyboard = viewport.scale === 1 && window.innerHeight - viewport.height > 100;
      if (keyboard) {
        root.style.setProperty("--screen", viewport.height + "px");
        root.style.setProperty("--keyboard-top", viewport.offsetTop + "px");
      } else {
        root.style.removeProperty("--screen");
        root.style.removeProperty("--keyboard-top");
      }
    };
    sync();
    viewport.addEventListener("resize", sync);
    viewport.addEventListener("scroll", sync);
    return () => {
      viewport.removeEventListener("resize", sync);
      viewport.removeEventListener("scroll", sync);
    };
  }, []);
  const mppRequest = useRef(0);
  const judgeRequest = useRef(0);
  const [txLog, setTxLog] = useState<TxLogEntry[]>([]);

  const sessionKeypairRef = useRef<Keypair | null>(null);
  if (sessionKeypairRef.current === null) {
    sessionKeypairRef.current = getOrCreateSessionKeypair();
  }

  const varialVoucherKeypairRef = useRef<Keypair | null>(null);
  if (varialVoucherKeypairRef.current === null) {
    varialVoucherKeypairRef.current = getOrCreateVarialVoucherKeypair();
  }

  const [wallet, setWallet] = useState<WalletState>(() => ({
    mode: "session",
    address: sessionKeypairRef.current?.publicKey() ?? null,
    funded: false,
    balanceXlm: null,
    balanceStroops: null,
    networkMatch: true,
    freighterAvailable: false,
    freighterNetwork: null,
    busy: false,
    error: null,
  }));

  const [bitguardProbe, setBitguardProbe] = useState<CartridgeProbeState>(INITIAL_PROBE);
  const [tinystoryProbe, setTinystoryProbe] = useState<CartridgeProbeState>(INITIAL_PROBE);
  const [opmlProbe, setOpmlProbe] = useState<OpmlProbeState>(INITIAL_OPML_PROBE);
  const [mppProbe, setMppProbe] = useState<MppProbeState>(INITIAL_MPP_PROBE);

  const appendTxLog = useCallback((entry: TxLogEntry) => {
    setTxLog((prev) => [entry, ...prev].slice(0, 120));
  }, []);

  const refreshBalanceForAddress = useCallback(async (address: string | null, rpcUrl: string) => {
    if (!address) return;
    try {
      const bal = await fetchAccountBalance(address, rpcUrl);
      setWallet((prev) => {
        if (prev.address !== address) return prev;
        return {
          ...prev,
          funded: bal.funded,
          balanceStroops: bal.balanceStroops,
          balanceXlm: bal.balanceXlm,
        };
      });
    } catch {
      // Keep existing state on transient RPC hiccup
    }
  }, []);

  // Initial wallet balance check + Varial (Freighter) detection
  useEffect(() => {
    let active = true;
    const addr = sessionKeypairRef.current?.publicKey() ?? null;
    if (addr) {
      refreshBalanceForAddress(addr, config.rpcUrl);
    }
    detectFreighter().then((avail) => {
      if (!active) return;
      setWallet((prev) => ({ ...prev, freighterAvailable: avail }));
    });
    return () => {
      active = false;
    };
  }, [config.rpcUrl, refreshBalanceForAddress]);

  // A slow RPC must not delay the provider availability or price display.
  const runMppProbe = useCallback((cfg: ContractConfig) => {
    const request = ++mppRequest.current;
    const apply = (update: Partial<MppProbeState>) => {
      if (request === mppRequest.current) setMppProbe((prev) => ({ ...prev, ...update }));
    };
    setMppProbe(INITIAL_MPP_PROBE);
    void fetchMppInfo(cfg.opmlWorkerUrl).then(
      (mppInfo) => apply({ infoLoading: false, infoChecked: true, mppInfo }),
      (error) => apply({ infoLoading: false, infoChecked: true, infoError: errorText(error) }),
    );
    void probeMppChannelFactory(cfg).then(
      ({ factoryConfig, channelCount }) =>
        apply({ channelLoading: false, channelChecked: true, factoryConfig, channelCount }),
      (error) =>
        apply({ channelLoading: false, channelChecked: true, channelError: errorText(error) }),
    );
  }, []);

  // Live on-chain cartridge probe (Archived Slots 01–02)
  const runCartridgeProbes = useCallback(async (cfg: ContractConfig) => {
    setBitguardProbe({ loading: true, checked: false, info: null, error: null });
    setTinystoryProbe({ loading: true, checked: false, info: null, error: null });

    const [p1, p2] = await Promise.allSettled([
      probeCartridge(cfg, cfg.bitguardCartridgeId),
      probeCartridge(cfg, cfg.tinystoryCartridgeId),
    ]);

    if (p1.status === "fulfilled") {
      setBitguardProbe({
        loading: false,
        checked: true,
        info: p1.value,
        error: null,
      });
    } else {
      setBitguardProbe({
        loading: false,
        checked: true,
        info: null,
        error: p1.reason instanceof Error ? p1.reason.message : String(p1.reason),
      });
    }

    if (p2.status === "fulfilled") {
      setTinystoryProbe({
        loading: false,
        checked: true,
        info: p2.value,
        error: null,
      });
    } else {
      setTinystoryProbe({
        loading: false,
        checked: true,
        info: null,
        error: p2.reason instanceof Error ? p2.reason.message : String(p2.reason),
      });
    }
  }, []);

  const runOpmlProbe = useCallback(async (cfg: ContractConfig, archive = false) => {
    const request = ++judgeRequest.current;
    setOpmlProbe(INITIAL_OPML_PROBE);
    const [judge, arbiter, worker] = await Promise.allSettled([
      probeOpmlJudgeConfig(cfg),
      archive ? probeAiArbiter(cfg) : null,
      archive ? fetchOpmlWorkerHealth(cfg.opmlWorkerUrl) : null,
    ]);
    if (request !== judgeRequest.current) return;
    setOpmlProbe({
      judgeLoading: false,
      judgeChecked: true,
      judgeConfig: judge.status === "fulfilled" ? judge.value : null,
      judgeError: judge.status === "rejected" ? errorText(judge.reason) : null,
      arbiterLoading: false,
      arbiterChecked: archive,
      arbiterJudgeId: arbiter.status === "fulfilled" ? (arbiter.value?.judgeId ?? null) : null,
      arbiterEscrowCount:
        arbiter.status === "fulfilled" ? (arbiter.value?.escrowCount ?? null) : null,
      arbiterError: arbiter.status === "rejected" ? errorText(arbiter.reason) : null,
      workerLoading: false,
      workerChecked: archive,
      workerHealth: worker.status === "fulfilled" ? worker.value : null,
      workerError: worker.status === "rejected" ? errorText(worker.reason) : null,
    });
  }, []);

  useEffect(() => {
    runMppProbe(config);
  }, [config, runMppProbe]);
  const archive = activeView === "archive";
  useEffect(() => {
    runOpmlProbe(config, archive);
    if (archive) runCartridgeProbes(config);
  }, [config, archive, runOpmlProbe, runCartridgeProbes]);

  const handleFundSessionWallet = useCallback(async () => {
    const kp = sessionKeypairRef.current ?? getOrCreateSessionKeypair();
    sessionKeypairRef.current = kp;
    const addr = kp.publicKey();

    setWallet((prev) => ({
      ...prev,
      mode: "session",
      address: addr,
      busy: true,
      error: null,
    }));

    try {
      const bal = await fundWithFriendbot(addr, config);
      setWallet((prev) => ({
        ...prev,
        mode: "session",
        address: addr,
        funded: bal.funded,
        balanceStroops: bal.balanceStroops,
        balanceXlm: bal.balanceXlm,
        networkMatch: true,
        busy: false,
        error: bal.funded
          ? null
          : "Friendbot submitted, but balance is still propagating. Click refresh in 2s.",
      }));
      return bal.funded;
    } catch (err) {
      setWallet((prev) => ({
        ...prev,
        busy: false,
        error: err instanceof Error ? err.message : String(err),
      }));
      return false;
    }
  }, [config]);

  const handleConnectFreighter = useCallback(async () => {
    setWallet((prev) => ({
      ...prev,
      mode: "freighter",
      address: null,
      funded: false,
      balanceStroops: null,
      balanceXlm: null,
      busy: true,
      error: null,
    }));
    try {
      const res = await connectFreighter(config.networkPassphrase);
      const bal = await fetchAccountBalance(res.address, config.rpcUrl);
      setWallet((prev) => ({
        ...prev,
        mode: "freighter",
        address: res.address,
        funded: bal.funded,
        balanceStroops: bal.balanceStroops,
        balanceXlm: bal.balanceXlm,
        networkMatch: res.networkMatch,
        freighterAvailable: true,
        freighterNetwork: res.network,
        busy: false,
        error: res.networkMatch
          ? null
          : `Varial (Freighter) is currently connected to ${res.network}. Switch Varial to Stellar TESTNET to submit transactions.`,
      }));
    } catch (err) {
      setWallet((prev) => ({
        ...prev,
        mode: "freighter",
        address: null,
        funded: false,
        balanceXlm: null,
        balanceStroops: null,
        busy: false,
        error: err instanceof Error ? err.message : String(err),
      }));
    }
  }, [config.networkPassphrase, config.rpcUrl]);

  const handleSwitchWalletMode = useCallback(
    (mode: WalletMode) => {
      if (mode === "session") {
        const kp = sessionKeypairRef.current ?? getOrCreateSessionKeypair();
        sessionKeypairRef.current = kp;
        const addr = kp.publicKey();
        setWallet((prev) => ({
          ...prev,
          mode: "session",
          address: addr,
          funded: false,
          balanceXlm: null,
          balanceStroops: null,
          networkMatch: true,
          error: null,
        }));
        refreshBalanceForAddress(addr, config.rpcUrl);
      } else {
        setWallet((prev) => ({
          ...prev,
          mode: "freighter",
          address: null,
          networkMatch: true,
          funded: false,
          balanceXlm: null,
          balanceStroops: null,
          error: null,
        }));
      }
    },
    [config.rpcUrl, refreshBalanceForAddress],
  );

  const handleRotateSessionWallet = useCallback(() => {
    const kp = regenerateSessionKeypair();
    sessionKeypairRef.current = kp;
    const addr = kp.publicKey();
    setWallet((prev) => ({
      ...prev,
      mode: "session",
      address: addr,
      funded: false,
      balanceXlm: null,
      balanceStroops: null,
      networkMatch: true,
      error: null,
    }));
  }, []);

  /**
   * Returns the Ed25519 voucher-signing keypair bound as `client_ed25519_pk`:
   * - 1-Click Session Wallet: uses the Session Keypair directly (0 popups)
   * - Varial (Freighter): uses an auto-generated ephemeral Session Voucher Keypair so Varial
   *   users sign `open_channel` ONCE and then stream 100+ tokens with zero wallet popups!
   */
  const getVoucherKeypair = useCallback((): {
    keypair: Keypair;
    label: string;
  } => {
    if (wallet.mode === "freighter") {
      const vkp = varialVoucherKeypairRef.current ?? getOrCreateVarialVoucherKeypair();
      varialVoucherKeypairRef.current = vkp;
      return {
        keypair: vkp,
        label: "Varial Session Voucher Key · 0 Popups",
      };
    }
    const skp = sessionKeypairRef.current ?? getOrCreateSessionKeypair();
    sessionKeypairRef.current = skp;
    return {
      keypair: skp,
      label: "Session Ed25519 · 0 Popups",
    };
  }, [wallet.mode]);

  /**
   * Returns a ready WalletSigner for real on-chain execution.
   * In Session Wallet mode, automatically funds via Friendbot on first use for 1-click judging!
   */
  const getSignerOrAutoFund = useCallback(
    async (onStatus?: (msg: string) => void): Promise<WalletSigner> => {
      if (wallet.mode === "freighter") {
        if (!wallet.address) {
          throw new Error(
            "Connect Varial (Freighter) in the wallet menu or choose a session wallet.",
          );
        }
        if (!wallet.networkMatch) {
          throw new Error(
            "Varial (Freighter) is not on Stellar Testnet. Switch Varial to TESTNET and reconnect.",
          );
        }
        return createFreighterSigner(wallet.address);
      }

      const kp = sessionKeypairRef.current ?? getOrCreateSessionKeypair();
      sessionKeypairRef.current = kp;
      const addr = kp.publicKey();

      if (!wallet.funded) {
        onStatus?.("Funding your Testnet session wallet with Friendbot…");
        const bal = await fundWithFriendbot(addr, config);
        setWallet((prev) => ({
          ...prev,
          mode: "session",
          address: addr,
          funded: bal.funded,
          balanceStroops: bal.balanceStroops,
          balanceXlm: bal.balanceXlm,
          networkMatch: true,
          error: null,
        }));
        if (!bal.funded) {
          throw new Error(
            "Friendbot funding did not confirm in time. Refresh your wallet balance and retry.",
          );
        }
      }

      return createSessionSigner(kp);
    },
    [config, wallet.address, wallet.funded, wallet.mode, wallet.networkMatch],
  );

  const handleSaveConfig = (next: ContractConfig) => {
    saveContractConfig(next);
    setConfig(next);
  };

  const handleReprobeAll = useCallback(() => {
    runMppProbe(config);
    runOpmlProbe(config, archive);
  }, [config, archive, runMppProbe, runOpmlProbe]);

  const refreshBalance = () => refreshBalanceForAddress(wallet.address, config.rpcUrl);
  const chat = useChats({
    config,
    wallet,
    mppProbe,
    getSignerOrAutoFund,
    getVoucherKeypair,
    recoveryKeys: {
      session: sessionKeypairRef.current,
      extension: varialVoucherKeypairRef.current,
    },
    onRestore(buyer, entries) {
      if (entries.length) setTxLog(entries);
      if (buyer?.mode === "freighter") {
        setWallet((prev) => ({
          ...prev,
          mode: buyer.mode,
          address: buyer.address,
          balanceXlm: null,
          balanceStroops: null,
        }));
        void refreshBalanceForAddress(buyer.address, config.rpcUrl);
      }
    },
    onBalanceRefresh: refreshBalance,
    onLogTx: appendTxLog,
    onReprobeAll: handleReprobeAll,
    onSettlement: () => {
      setPanel(null);
      setActiveView("settlement");
    },
  });
  const thread = !!(chat.current.channel || chat.current.context.length || chat.pendingPrompt);
  const inline = desktop && activeView === "stream" && thread;
  const inspector =
    inline && panel && panel !== "settle" && panel !== "topup" && panel !== "commands";
  const pinned = inline && pin && panel !== "history" && (!inspector || wide);
  const searchChats = useCallback(() => {
    const search = document.querySelector<HTMLInputElement>(".sc-chats input[type=search]");
    if (search) {
      search.focus();
      search.select();
    } else {
      setHistoryQuery("");
      setPanel("history");
    }
  }, []);
  const go = useCallback(
    (view: MainView) => {
      if (view === "record" && activeView !== "record") {
        setRecordFrom(
          panel === "activity" ? "activity" : activeView === "benchmarks" ? "benchmarks" : "stream",
        );
      }
      setPanel(null);
      setReceiptStream(undefined);
      setMatch(undefined);
      setActiveView(view);
      if (view === "stream" && !thread) setStartPage((page) => page + 1);
      window.scrollTo(0, 0);
    },
    [thread, activeView, panel],
  );
  const startConversation = chat.newChat;
  const newChat = useCallback(() => {
    startConversation();
    go("stream");
  }, [go, startConversation]);
  const nav: Navigation = {
    go,
    panel,
    match: match?.uid === chat.current.uid ? match : undefined,
    historyQuery,
    returnToResults() {
      setHistoryQuery(match?.query ?? "");
      setMatch(undefined);
      if (pinned) searchChats();
      else setPanel("history");
    },
    clearMatch: () => setMatch(undefined),
    searchChats,
    pinned,
    togglePin: inline
      ? () => {
          setPin(!pinned);
          setPanel(null);
          try {
            localStorage.setItem("starcast.sidebar", pinned ? "collapsed" : "pinned");
          } catch {
            /* The sidebar still works in this tab. */
          }
        }
      : undefined,
    receiptStream,
    inspect: (id, target = "receipt") => {
      setReceiptStream(id);
      setPanel(target);
    },
    show(next) {
      if (next === "history") setHistoryQuery("");
      if (!(next === "vouchers" && panel === "receipt")) setReceiptStream(undefined);
      setPanel(next);
    },
    recordFrom,
    backFromRecord: () => {
      go(recordFrom === "benchmarks" ? "benchmarks" : "stream");
      if (recordFrom === "activity") setPanel("activity");
    },
    newChat,
    selectChat: (id, hit) => {
      chat.selectChat(id);
      go("stream");
      setMatch(hit);
    },
    settle: () => {
      const receipt = chat.current.settlement?.receipt ?? chat.tampered ?? chat.lastTurn?.receipt;
      if (!receipt || chat.busy || wallet.busy) return;
      setPanel(null);
      chat.settle(receipt);
    },
  };
  const locked = chat.unsettled > 0;
  useBackLayer(!!nav.match && nav.match.index >= 0, nav.returnToResults, 2);
  useBackLayer(activeView !== "stream", () => {
    if (activeView === "record") nav.backFromRecord();
    else go("stream");
  });
  const busy = chat.busy || wallet.busy;
  useEffect(() => {
    if (activeView === "archive") return;
    const shortcuts = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        event.altKey ||
        event.isComposing ||
        !(event.metaKey || event.ctrlKey) ||
        document.querySelector("dialog:modal")
      )
        return;
      if (event.key.toLowerCase() === "k") {
        event.preventDefault();
        if (event.shiftKey) setPanel("commands");
        else searchChats();
      }
      if (event.key.toLowerCase() === "o" && event.shiftKey && !busy) {
        event.preventDefault();
        newChat();
      }
    };
    window.addEventListener("keydown", shortcuts);
    return () => window.removeEventListener("keydown", shortcuts);
  }, [activeView, busy, panel, newChat, searchChats]);
  if (!chat.storage.ready)
    return (
      <div ref={app} className="sc-loading" role="status">
        <Star size={38} />
        <span className="sr-only">Opening Starcast…</span>
      </div>
    );
  return (
    <div
      ref={app}
      className={`sc-app view-${activeView}${activeView === "stream" && !thread ? " is-welcome" : ""}${pinned ? " has-sidebar" : ""}`}
    >
      <TopInstrumentBar
        nav={nav}
        wallet={wallet}
        orbit={activeView !== "archive" && (activeView !== "stream" || thread)}
      />
      {chat.storage.blocked ? (
        <Sheet compact title="Recovery paused" icon="guard" onClose={chat.storage.dismiss}>
          <p>{chat.storage.notice}</p>
          <p>
            No payments were sent. If you start fresh, new chats will stay in memory only until you
            reload.
          </p>
          <div className="sc-actions">
            <button className="sc-text-action" onClick={chat.storage.dismiss}>
              Start fresh
            </button>
            <button className="sc-primary" onClick={() => location.reload()}>
              Try again
            </button>
          </div>
        </Sheet>
      ) : (
        chat.storage.notice && (
          <div className="sc-storage-warning sc-main" role="alert">
            {chat.storage.notice}
            <button className="sc-text-action" onClick={chat.storage.dismiss}>
              Dismiss
            </button>
          </div>
        )
      )}
      {pinned && (
        <div className="sc-sidebar sc-main">
          <ChatList chat={chat} nav={nav} />
        </div>
      )}
      {activeView === "stream" ? (
        <main className={`sc-main${inspector ? " with-inspector" : ""}`}>
          <MppStreamWorkbench key={startPage} chat={chat} nav={nav} offline={chat.offline} />
        </main>
      ) : activeView === "benchmarks" ? (
        <BenchmarksView nav={nav} />
      ) : activeView === "archive" ? (
        <main className="sc-legacy">
          <div className="mx-auto w-full max-w-[1380px] space-y-5 px-4 py-5 sm:px-6">
            <Suspense fallback={<p role="status">Loading archive…</p>}>
              <ArchivedRdView
                config={config}
                wallet={wallet}
                bitguardProbe={bitguardProbe}
                tinystoryProbe={tinystoryProbe}
                opmlProbe={opmlProbe}
                getSignerOrAutoFund={getSignerOrAutoFund}
                onBalanceRefresh={refreshBalance}
                onLogTx={appendTxLog}
                onReprobeOpml={() => runOpmlProbe(config, true)}
                onOpenConfig={() => setPanel("config")}
              />
            </Suspense>
          </div>
        </main>
      ) : (
        <SettlementView chat={chat} nav={nav} example={activeView === "record"} />
      )}
      <div className={inspector ? "sc-panel-stack is-open" : "sc-panel-stack"}>
        <InlinePanels.Provider value={inline}>
          {panel === "orbit" ? (
            <OrbitDialog chat={chat} nav={nav} view={activeView} />
          ) : panel === "config" ? (
            <ContractConfigDrawer
              config={config}
              onClose={() => setPanel(null)}
              onSave={handleSaveConfig}
              mpp={mppProbe}
              opml={opmlProbe}
              onReprobe={handleReprobeAll}
              locked={locked}
              busy={busy}
            />
          ) : panel === "wallet" ? (
            <WalletSheet
              wallet={wallet}
              nav={nav}
              locked={locked}
              busy={chat.busy}
              onSwitchWalletMode={handleSwitchWalletMode}
              onFundSessionWallet={handleFundSessionWallet}
              onConnectFreighter={handleConnectFreighter}
              onRefreshBalance={refreshBalance}
              onRotate={handleRotateSessionWallet}
            />
          ) : panel === "activity" ? (
            <TxLogDrawer
              entries={txLog}
              chats={chat.chats}
              onClose={() => setPanel(null)}
              onClear={() => {
                chat.clearActivity();
                setTxLog([]);
              }}
              onRecord={() => go("record")}
            />
          ) : panel ? (
            <ChatPanels
              key={panel === "dispute" ? "settings" : panel}
              panel={panel}
              nav={nav}
              chat={chat}
              wallet={wallet}
              mppProbe={mppProbe}
              opmlProbe={opmlProbe}
              reprobe={handleReprobeAll}
            />
          ) : null}
        </InlinePanels.Provider>
      </div>
    </div>
  );
}

export default App;
