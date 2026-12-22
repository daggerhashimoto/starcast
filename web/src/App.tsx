import "./styles/starcast.css";
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useChats } from "./lib/useChats";
import { InlinePanels, Sheet } from "./components/Controls";
import { Star } from "./components/Icon";
import { ChatPanels } from "./components/chat/ChatPanels";
import { ChatList } from "./components/chat/ChatList";
import type { Match } from "./components/chat/search";
import { OrbitDialog } from "./components/chat/Orbit";
import { useBackLayer } from "./components/chat/useBackLayer";
import { useChatEntrance } from "./components/chat/useChatEntrance";
import { SettlementView } from "./components/chat/SettlementView";
import type { MainView, Navigation, Panel } from "./components/chat/navigation";
import "./styles/reports.css";
import type { Keypair } from "@stellar/stellar-sdk";
import { BenchmarksView } from "./components/BenchmarksView";
import { ContractConfigDrawer } from "./components/ContractConfigDrawer";
import { MppStreamWorkbench } from "./components/MppStreamWorkbench";
import { TopInstrumentBar, WalletSheet } from "./components/TopInstrumentBar";
import { TxLogDrawer } from "./components/TxLogDrawer";
import {
  hasExplicitModelSlotParam,
  loadContractConfig,
  parseUrlConfigOverrides,
  saveContractConfig,
  saveContractConfigPatch,
} from "./config/contracts";
import {
  MODEL_CATALOG,
  findCatalogModel,
  isUnverifiedRelay,
  normalizeWorkerUrl,
  resolveModelWorkerUrl,
} from "./config/models";
import { fetchMppInfo, fetchRelayModels } from "./lib/mpp";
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
  fetchPaymentBalance,
  fundWithFriendbot,
  getOrCreateSessionKeypair,
  getOrCreateVarialVoucherKeypair,
  initBrowserKeypairs,
  rotateSessionKeypair,
  verifyFreighterStatus,
} from "./lib/wallet";
import { ensurePaymentBalance, WALLET_USDC_TARGET } from "./lib/payment";
import type {
  CartridgeProbeState,
  ContractConfig,
  EndpointProbeResult,
  MppProbeState,
  OpmlModelConfig,
  OpmlProbeState,
  TxLogEntry,
  WalletMode,
  WalletSigner,
  WalletState,
} from "./types/soroban";

const ArchivedRdView = lazy(async () => ({
  default: (await import("./components/ArchivedRdView")).ArchivedRdView,
}));
function useMinWidth(width: number) {
  const query = useMemo(() => window.matchMedia(`(min-width: ${width}px)`), [width]);
  const [matches, setMatches] = useState(() => query.matches);
  useEffect(() => {
    const update = () => setMatches(query.matches);
    update();
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  }, [query]);
  return matches;
}

function errorText(reason: unknown) {
  return reason instanceof Error ? reason.message : String(reason);
}

function collectWorkerUrls(cfg: ContractConfig): string[] {
  const seen = new Set<string>();
  const add = (url?: string) => {
    if (!url) return;
    const norm = normalizeWorkerUrl(url);
    if (norm) seen.add(norm);
  };
  add(resolveModelWorkerUrl(cfg, cfg.opmlModelSlot));
  add(cfg.opmlWorkerUrl);
  for (const url of Object.values(cfg.modelEndpoints ?? {})) add(url);
  return [...seen];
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
  const urlOverrides = useMemo(() => parseUrlConfigOverrides(), []);
  const [config, setConfig] = useState<ContractConfig>(() => loadContractConfig());
  const [probeNonce, setProbeNonce] = useState(0);
  const [activeView, setActiveView] = useState<MainView>("stream");
  const [panel, setPanel] = useState<Panel | null>(null);
  const [match, setMatch] = useState<Match>();
  const [historyQuery, setHistoryQuery] = useState("");
  const [pin, setPin] = useState(() => {
    try {
      return localStorage.getItem("starcast.sidebar") !== "collapsed";
    } catch {
      return true;
    }
  });
  const [receiptStream, setReceiptStream] = useState<string>();
  const [recordFrom, setRecordFrom] = useState<Navigation["recordFrom"]>("stream");
  const desktop = useMinWidth(700);
  const roomForInspector = useMinWidth(930);
  const roomForBoth = useMinWidth(1230);
  const [startPage, setStartPage] = useState(0);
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
  const slotPinnedRef = useRef(hasExplicitModelSlotParam());
  const configRef = useRef(config);
  configRef.current = config;
  const [txLog, setTxLog] = useState<TxLogEntry[]>([]);

  const sessionKeypairRef = useRef<Keypair | null>(null);
  const providerKeypairRef = useRef<Keypair | null>(null);
  const varialVoucherKeypairRef = useRef<Keypair | null>(null);

  const [walletsReady, setWalletsReady] = useState(false);
  const [providerKeypair, setProviderKeypair] = useState<Keypair | null>(null);
  const [recoveryKeys, setRecoveryKeys] = useState<{
    session: Keypair;
    extension: Keypair;
  } | null>(null);

  const [wallet, setWallet] = useState<WalletState>(() => ({
    mode: "session",
    address: null,
    funded: false,
    balanceXlm: null,
    paymentUnits: null,
    trustline: null,
    balanceStroops: null,
    networkMatch: true,
    freighterAvailable: false,
    freighterNetwork: null,
    busy: false,
    error: null,
  }));

  // Initialize WebCrypto-encrypted browser keypairs before opening chat recovery.
  useEffect(() => {
    let active = true;
    void initBrowserKeypairs().then(
      ({ session, provider, voucher }) => {
        if (!active) return;
        sessionKeypairRef.current = session;
        providerKeypairRef.current = provider;
        varialVoucherKeypairRef.current = voucher;
        setProviderKeypair(provider);
        setRecoveryKeys({ session, extension: voucher });
        setWallet((prev) =>
          prev.mode === "session" ? { ...prev, address: session.publicKey() } : prev,
        );
        setWalletsReady(true);
      },
      () => {
        if (!active) return;
        const addr = sessionKeypairRef.current?.publicKey() ?? null;
        setWallet((prev) => (prev.mode === "session" ? { ...prev, address: addr } : prev));
        setWalletsReady(true);
      },
    );
    return () => {
      active = false;
    };
  }, []);

  const [bitguardProbe, setBitguardProbe] = useState<CartridgeProbeState>(INITIAL_PROBE);
  const [tinystoryProbe, setTinystoryProbe] = useState<CartridgeProbeState>(INITIAL_PROBE);
  const [opmlProbe, setOpmlProbe] = useState<OpmlProbeState>(INITIAL_OPML_PROBE);
  const [mppProbe, setMppProbe] = useState<MppProbeState>(INITIAL_MPP_PROBE);

  const appendTxLog = useCallback((entry: TxLogEntry) => {
    setTxLog((prev) => [entry, ...prev].slice(0, 120));
  }, []);

  const refreshBalanceForAddress = useCallback(async (address: string | null, cfg: ContractConfig) => {
    if (!address) return;
    try {
      const [bal, payment] = await Promise.all([
        fetchAccountBalance(address, cfg.rpcUrl),
        fetchPaymentBalance(address, cfg).then(
          (units) => ({ units, read: true }),
          () => ({ units: null, read: false }),
        ),
      ]);
      setWallet((prev) => {
        if (prev.address !== address) return prev;
        return {
          ...prev,
          funded: bal.funded,
          balanceStroops: bal.balanceStroops,
          balanceXlm: bal.balanceXlm,
          ...(payment.read
            ? { paymentUnits: payment.units, trustline: payment.units !== null }
            : {}),
        };
      });
    } catch {
      // Keep existing state on transient RPC hiccup
    }
  }, []);

  // Initial wallet balance check + Varial (Freighter) detection
  useEffect(() => {
    if (!walletsReady) return;
    let active = true;
    const addr = sessionKeypairRef.current?.publicKey() ?? null;
    if (addr) {
      refreshBalanceForAddress(addr, config);
    }
    detectFreighter().then((avail) => {
      if (!active) return;
      setWallet((prev) => ({ ...prev, freighterAvailable: avail }));
    });
    return () => {
      active = false;
    };
  }, [walletsReady, config, refreshBalanceForAddress]);

  // A slow RPC must not delay the provider availability or price display.
  // Probe every configured provider endpoint in parallel so the model switcher shows live status per model.
  const runMppProbe = useCallback((cfg: ContractConfig) => {
    const request = ++mppRequest.current;
    const urls = collectWorkerUrls(cfg);
    const activeUrl = resolveModelWorkerUrl(cfg, cfg.opmlModelSlot);
    const initialEndpoints: Record<string, EndpointProbeResult> = {};
    for (const url of urls) {
      initialEndpoints[url] = { loading: true, checked: false, info: null, error: null };
    }
    setMppProbe({ ...INITIAL_MPP_PROBE, endpoints: initialEndpoints });
    const apply = (updater: (prev: MppProbeState) => MppProbeState) => {
      if (request === mppRequest.current) setMppProbe(updater);
    };
    for (const url of urls) {
      void fetchMppInfo(url).then(
        (mppInfo) => {
          const relay = isUnverifiedRelay(mppInfo);
          apply((prev) => {
            const endpoints = {
              ...(prev.endpoints ?? {}),
              [url]: {
                loading: false,
                checked: true,
                info: mppInfo,
                error: null,
                ...(relay && mppInfo.models?.length ? { v1Models: mppInfo.models } : {}),
              },
            };
            const isActive =
              url === resolveModelWorkerUrl(configRef.current, configRef.current.opmlModelSlot);
            return {
              ...prev,
              endpoints,
              ...(isActive
                ? { infoLoading: false, infoChecked: true, mppInfo, infoError: null }
                : {}),
            };
          });
          if (relay) {
            void fetchRelayModels(url).then(
              (v1Models) => {
                if (!v1Models.length) return;
                apply((prev) => {
                  const existing = prev.endpoints?.[url];
                  if (!existing) return prev;
                  return {
                    ...prev,
                    endpoints: {
                      ...(prev.endpoints ?? {}),
                      [url]: { ...existing, v1Models },
                    },
                  };
                });
              },
              () => {
                // Non-fatal: info.models fallback remains available.
              },
            );
          } else if (
            mppInfo.ready &&
            Number.isInteger(mppInfo.model_slot) &&
            mppInfo.model_slot > 0
          ) {
            void probeOpmlJudgeConfig(cfg, undefined, mppInfo.model_slot).then(
              (modelCfg) => {
                setOpmlProbe((prev) => ({
                  ...prev,
                  slotModels: { ...(prev.slotModels ?? {}), [mppInfo.model_slot]: modelCfg },
                }));
              },
              () => {
                // Non-fatal if a live gateway serves an unregistered slot.
              },
            );
          }
          if (
            !relay &&
            url === activeUrl &&
            !slotPinnedRef.current &&
            mppInfo.ready &&
            Number.isInteger(mppInfo.model_slot) &&
            mppInfo.model_slot > 0 &&
            mppInfo.model_slot !== cfg.opmlModelSlot
          ) {
            setConfig((prev) => {
              if (slotPinnedRef.current) return prev;
              if (resolveModelWorkerUrl(prev, prev.opmlModelSlot) !== url) return prev;
              if (prev.opmlModelSlot === mppInfo.model_slot) return prev;
              if (resolveModelWorkerUrl(prev, mppInfo.model_slot) !== url) return prev;
              return {
                ...prev,
                opmlModelSlot: mppInfo.model_slot,
                deepseekWeightsRoot: mppInfo.weights_root || prev.deepseekWeightsRoot,
              };
            });
          }
        },
        (error) => {
          const msg = errorText(error);
          apply((prev) => {
            const endpoints = {
              ...(prev.endpoints ?? {}),
              [url]: { loading: false, checked: true, info: null, error: msg },
            };
            const isActive = url === resolveModelWorkerUrl(configRef.current, configRef.current.opmlModelSlot);
            return {
              ...prev,
              endpoints,
              ...(isActive
                ? { infoLoading: false, infoChecked: true, mppInfo: null, infoError: msg }
                : {}),
            };
          });
        },
      );
    }
    void probeMppChannelFactory(cfg).then(
      ({ factoryConfig, channelCount }) =>
        apply((prev) => ({
          ...prev,
          channelLoading: false,
          channelChecked: true,
          factoryConfig,
          channelCount,
          channelError: null,
        })),
      (error) =>
        apply((prev) => ({
          ...prev,
          channelLoading: false,
          channelChecked: true,
          channelError: errorText(error),
        })),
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
    const slots = [...new Set([cfg.opmlModelSlot, ...MODEL_CATALOG.map((m) => m.slot)])].filter(
      (s) => Number.isInteger(s) && s > 0,
    );
    const [slotResults, arbiter, worker] = await Promise.all([
      Promise.allSettled(slots.map((slot) => probeOpmlJudgeConfig(cfg, undefined, slot))),
      archive
        ? probeAiArbiter(cfg).then(
            (value) => ({ status: "fulfilled" as const, value }),
            (reason) => ({ status: "rejected" as const, reason }),
          )
        : Promise.resolve({ status: "fulfilled" as const, value: null }),
      archive
        ? fetchOpmlWorkerHealth(cfg.opmlWorkerUrl).then(
            (value) => ({ status: "fulfilled" as const, value }),
            (reason) => ({ status: "rejected" as const, reason }),
          )
        : Promise.resolve({ status: "fulfilled" as const, value: null }),
    ]);
    if (request !== judgeRequest.current) return;
    const slotModels: Record<number, OpmlModelConfig> = {};
    let activeJudgeConfig: OpmlModelConfig | null = null;
    let activeJudgeError: string | null = null;
    slots.forEach((slot, idx) => {
      const res = slotResults[idx];
      if (res.status === "fulfilled") {
        slotModels[slot] = res.value;
        if (slot === cfg.opmlModelSlot) activeJudgeConfig = res.value;
      } else if (slot === cfg.opmlModelSlot) {
        activeJudgeError = errorText(res.reason);
      }
    });
    setOpmlProbe((prev) => ({
      judgeLoading: false,
      judgeChecked: true,
      judgeConfig: activeJudgeConfig,
      judgeError: activeJudgeError,
      slotModels: { ...(prev.slotModels ?? {}), ...slotModels },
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
    }));
  }, []);

  const mppProbeKey = useMemo(
    () =>
      JSON.stringify([
        probeNonce,
        config.rpcUrl,
        config.networkPassphrase,
        config.mppChannelId,
        ...collectWorkerUrls(config).sort(),
      ]),
    [
      probeNonce,
      config.rpcUrl,
      config.networkPassphrase,
      config.mppChannelId,
      config.opmlWorkerUrl,
      config.modelEndpoints,
    ],
  );
  useEffect(() => {
    runMppProbe(configRef.current);
  }, [mppProbeKey, runMppProbe]);

  const archive = activeView === "archive";
  const opmlProbeKey = useMemo(
    () =>
      JSON.stringify([
        probeNonce,
        config.rpcUrl,
        config.networkPassphrase,
        config.opmlJudgeId,
        config.aiArbiterId,
        config.opmlWorkerUrl,
        archive,
      ]),
    [
      probeNonce,
      config.rpcUrl,
      config.networkPassphrase,
      config.opmlJudgeId,
      config.aiArbiterId,
      config.opmlWorkerUrl,
      archive,
    ],
  );
  useEffect(() => {
    runOpmlProbe(configRef.current, archive);
    if (archive) runCartridgeProbes(configRef.current);
  }, [opmlProbeKey, archive, runOpmlProbe, runCartridgeProbes]);

  // If the user switches to a custom on-chain slot not yet in slotModels, probe just that slot without flicker.
  useEffect(() => {
    const slot = config.opmlModelSlot;
    if (!Number.isInteger(slot) || slot < 1) return;
    if (!opmlProbe.judgeChecked || opmlProbe.slotModels?.[slot]) return;
    let cancelled = false;
    void probeOpmlJudgeConfig(configRef.current, undefined, slot).then(
      (modelCfg) => {
        if (cancelled) return;
        setOpmlProbe((prev) => ({
          ...prev,
          slotModels: { ...(prev.slotModels ?? {}), [slot]: modelCfg },
        }));
      },
      () => {
        // Non-fatal; slot may not be registered on this judge contract.
      },
    );
    return () => {
      cancelled = true;
    };
  }, [config.opmlModelSlot, opmlProbe.judgeChecked, opmlProbe.slotModels]);

  const activeWorkerUrl = resolveModelWorkerUrl(config, config.opmlModelSlot);
  const effectiveMppProbe = useMemo<MppProbeState>(() => {
    const ep = mppProbe.endpoints?.[activeWorkerUrl];
    if (!ep) return mppProbe;
    return {
      ...mppProbe,
      infoLoading: ep.loading,
      infoChecked: ep.checked,
      mppInfo: ep.info,
      infoError: ep.error,
    };
  }, [mppProbe, activeWorkerUrl]);

  const effectiveOpmlProbe = useMemo<OpmlProbeState>(() => {
    const slotCfg = opmlProbe.slotModels?.[config.opmlModelSlot];
    if (slotCfg) return { ...opmlProbe, judgeConfig: slotCfg, judgeError: null };
    if (opmlProbe.judgeConfig && opmlProbe.judgeConfig.modelSlot !== config.opmlModelSlot) {
      return { ...opmlProbe, judgeConfig: null };
    }
    return opmlProbe;
  }, [opmlProbe, config.opmlModelSlot]);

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
      // A wallet this app created also gets the USDC trustline and test USDC, in one transaction.
      const setup = bal.funded
        ? await ensurePaymentBalance({
            config,
            signer: createSessionSigner(kp),
            minimumUnits: WALLET_USDC_TARGET,
            targetUnits: WALLET_USDC_TARGET,
          })
        : null;
      setWallet((prev) => ({
        ...prev,
        mode: "session",
        address: addr,
        funded: bal.funded,
        balanceStroops: bal.balanceStroops,
        balanceXlm: bal.balanceXlm,
        ...(setup ? { paymentUnits: setup.balanceUnits, trustline: true } : {}),
        networkMatch: true,
        busy: false,
        error: bal.funded
          ? null
          : "Friendbot submitted, but balance is still propagating. Click refresh in 2s.",
      }));
      if (setup?.txHash) void refreshBalanceForAddress(addr, config);
      return bal.funded;
    } catch (err) {
      setWallet((prev) => ({
        ...prev,
        busy: false,
        error: err instanceof Error ? err.message : String(err),
      }));
      return false;
    }
  }, [config, refreshBalanceForAddress]);

  const handleConnectFreighter = useCallback(async () => {
    setWallet((prev) => ({
      ...prev,
      mode: "freighter",
      address: null,
      funded: false,
      balanceStroops: null,
      balanceXlm: null,
      paymentUnits: null,
      trustline: null,
      busy: true,
      error: null,
    }));
    try {
      const res = await connectFreighter(config.networkPassphrase);
      const [bal, payment] = await Promise.all([
        fetchAccountBalance(res.address, config.rpcUrl),
        fetchPaymentBalance(res.address, config).catch(() => undefined),
      ]);
      setWallet((prev) => ({
        ...prev,
        mode: "freighter",
        address: res.address,
        funded: bal.funded,
        balanceStroops: bal.balanceStroops,
        balanceXlm: bal.balanceXlm,
        ...(payment !== undefined ? { paymentUnits: payment, trustline: payment !== null } : {}),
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
        paymentUnits: null,
        trustline: null,
        balanceStroops: null,
        busy: false,
        error: err instanceof Error ? err.message : String(err),
      }));
    }
  }, [config]);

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
          paymentUnits: null,
          trustline: null,
          balanceStroops: null,
          networkMatch: true,
          error: null,
        }));
        refreshBalanceForAddress(addr, config);
      } else {
        setWallet((prev) => ({
          ...prev,
          mode: "freighter",
          address: null,
          networkMatch: true,
          funded: false,
          balanceXlm: null,
          paymentUnits: null,
          trustline: null,
          balanceStroops: null,
          error: null,
        }));
      }
    },
    [config, refreshBalanceForAddress],
  );

  const handleRotateSessionWallet = useCallback(async () => {
    const kp = await rotateSessionKeypair();
    sessionKeypairRef.current = kp;
    setRecoveryKeys((prev) => (prev ? { ...prev, session: kp } : null));
    const addr = kp.publicKey();
    setWallet((prev) => ({
      ...prev,
      mode: "session",
      address: addr,
      funded: false,
      balanceXlm: null,
      paymentUnits: null,
      trustline: null,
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

  /**
   * "Get test USDC": swap the wallet's test XLM for what it needs, in the same single transaction
   * the app uses for its own wallets. A connected wallet shows the transaction for approval first.
   */
  const handleGetTestUsdc = useCallback(
    async (neededUnits: bigint, status: (msg: string) => void = () => {}) => {
      const signer = await getSignerOrAutoFund(status);
      status(
        signer.mode === "freighter"
          ? `Approve the ${config.assetCode} swap in Varial (Freighter)…`
          : `Buying test ${config.assetCode}…`,
      );
      const units = neededUnits > 0n ? neededUnits : WALLET_USDC_TARGET;
      const setup = await ensurePaymentBalance({
        config,
        signer,
        minimumUnits: units,
        targetUnits: units,
        status,
      });
      setWallet((prev) =>
        prev.address === signer.address
          ? { ...prev, paymentUnits: setup.balanceUnits, trustline: true }
          : prev,
      );
      void refreshBalanceForAddress(signer.address, config);
    },
    [config, getSignerOrAutoFund, refreshBalanceForAddress],
  );

  const handleSaveConfig = (next: ContractConfig) => {
    if (next.opmlModelSlot !== config.opmlModelSlot) {
      slotPinnedRef.current = true;
    }
    const preset = findCatalogModel(next.opmlModelSlot);
    const slotModel = opmlProbe.slotModels?.[next.opmlModelSlot];
    const normalized: ContractConfig = {
      ...next,
      opmlWorkerUrl: normalizeWorkerUrl(next.opmlWorkerUrl),
      deepseekWeightsRoot:
        next.opmlModelSlot !== config.opmlModelSlot
          ? (slotModel?.modelWeightsRootHex ?? preset?.weightsRoot ?? next.deepseekWeightsRoot)
          : next.deepseekWeightsRoot,
    };
    saveContractConfig(normalized);
    configRef.current = normalized;
    setConfig(normalized);
    setProbeNonce((n) => n + 1);
  };

  const handleSelectModel = useCallback(
    (slot: number) => {
      if (!Number.isInteger(slot) || slot < 1) return;
      slotPinnedRef.current = true;
      setConfig((prev) => {
        const slotModel = opmlProbe.slotModels?.[slot];
        const preset = findCatalogModel(slot);
        const liveMatch = Object.values(mppProbe.endpoints ?? {}).find(
          (ep) => ep.info?.ready && ep.info.model_slot === slot,
        )?.info;
        const nextRoot =
          slotModel?.modelWeightsRootHex ??
          liveMatch?.weights_root ??
          preset?.weightsRoot ??
          prev.deepseekWeightsRoot;
        const next: ContractConfig = {
          ...prev,
          opmlModelSlot: slot,
          deepseekWeightsRoot: nextRoot,
        };
        saveContractConfigPatch({
          opmlModelSlot: slot,
          deepseekWeightsRoot: nextRoot,
        });
        return next;
      });
    },
    [opmlProbe.slotModels, mppProbe.endpoints],
  );

  const handleSelectRelayModel = useCallback((modelId: string) => {
    const cleaned = modelId.trim();
    if (!cleaned) return;
    setConfig((prev) => {
      if (prev.selectedRelayModel === cleaned) return prev;
      saveContractConfigPatch({ selectedRelayModel: cleaned });
      return { ...prev, selectedRelayModel: cleaned };
    });
  }, []);

  const handleSetModelEndpoint = useCallback((slot: number, rawUrl: string) => {
    if (!Number.isInteger(slot) || slot < 1) return;
    slotPinnedRef.current = true;
    setConfig((prev) => {
      const cleaned = normalizeWorkerUrl(rawUrl);
      const shared = normalizeWorkerUrl(prev.opmlWorkerUrl);
      const nextEndpoints = { ...(prev.modelEndpoints ?? {}) };
      if (!cleaned || cleaned === shared) {
        delete nextEndpoints[String(slot)];
      } else {
        nextEndpoints[String(slot)] = cleaned;
      }
      const hasAny = Object.keys(nextEndpoints).length > 0;
      const next: ContractConfig = {
        ...prev,
        ...(hasAny ? { modelEndpoints: nextEndpoints } : { modelEndpoints: undefined }),
      };
      if (!hasAny) delete next.modelEndpoints;
      saveContractConfigPatch({
        modelEndpoints: hasAny ? nextEndpoints : undefined,
      });
      return next;
    });
  }, []);

  const handleReprobeAll = useCallback(() => {
    runMppProbe(configRef.current);
    runOpmlProbe(configRef.current, archive);
  }, [archive, runMppProbe, runOpmlProbe]);

  const refreshBalance = () => refreshBalanceForAddress(wallet.address, config);
  const chat = useChats({
    config,
    urlOverrides,
    walletsReady,
    providerKeypair,
    wallet,
    mppProbe: effectiveMppProbe,
    opmlProbe: effectiveOpmlProbe,
    onSelectModel: handleSelectModel,
    onSelectRelayModel: handleSelectRelayModel,
    onSetModelEndpoint: handleSetModelEndpoint,
    getSignerOrAutoFund,
    getVoucherKeypair,
    recoveryKeys,
    onRestore(buyer, entries) {
      if (entries.length) setTxLog(entries);
      if (buyer?.mode === "freighter") {
        setWallet((prev) => ({
          ...prev,
          mode: buyer.mode,
          address: buyer.address,
          balanceXlm: null,
          paymentUnits: null,
          trustline: null,
          balanceStroops: null,
          networkMatch: false,
        }));
        void refreshBalanceForAddress(buyer.address, configRef.current);
        void verifyFreighterStatus(buyer.address, configRef.current.networkPassphrase).then(
          (status) => {
            setWallet((prev) => {
              if (prev.mode !== "freighter" || prev.address !== buyer.address) return prev;
              const error = !status.connected
                ? "Varial (Freighter) extension not detected. Reconnect before settling."
                : !status.networkMatch
                  ? `Varial (Freighter) is currently connected to ${status.network ?? "another network"}. Switch Varial to Stellar TESTNET to submit transactions.`
                  : !status.addressMatch
                    ? "Varial (Freighter) is unlocked to a different address than the recovered channel."
                    : null;
              return {
                ...prev,
                freighterAvailable: status.connected,
                freighterNetwork: status.network,
                networkMatch: status.connected && status.networkMatch && status.addressMatch,
                error,
              };
            });
          },
        );
      }
    },
    onBalanceRefresh: refreshBalance,
    onGetTestUsdc: handleGetTestUsdc,
    onLogTx: appendTxLog,
    onReprobeAll: handleReprobeAll,
    onSettlement: () => {
      setPanel(null);
      setActiveView("settlement");
    },
  });
  const thread = !!(
    chat.current.channel ||
    chat.current.turns.length ||
    chat.current.context.length ||
    chat.pendingPrompt
  );
  const inChat = activeView === "stream" && thread;
  const welcome = activeView === "stream" && !thread;
  const entrance = useChatEntrance(inChat, chat);
  const pinned = inChat && desktop && pin;
  // At laptop widths, float the inspector over the reading column instead
  // of unpinning the sidebar and moving the reader's place in the thread.
  const inline = inChat && panel !== "history" && (pinned ? roomForBoth : roomForInspector);
  const inspector =
    inline &&
    panel &&
    !(panel === "channel" && !chat.current.channel) &&
    panel !== "settle" &&
    panel !== "topup" &&
    panel !== "commands" &&
    panel !== "model";
  const searchChats = useCallback(() => {
    const search = document.querySelector<HTMLInputElement>(
      ".sc-sidebar:not([inert]) input[type=search]",
    );
    if (!search) {
      setHistoryQuery("");
      setPanel("history");
      return;
    }
    // A modal still owns focus until the command palette unmounts.
    const focusSearch = () => {
      search.focus();
      search.select();
    };
    if (panel === "commands") {
      setPanel(null);
      requestAnimationFrame(focusSearch);
    } else focusSearch();
  }, [panel]);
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
    mobileChat: inChat && !desktop,
    pinned,
    togglePin:
      inChat && desktop
        ? () => {
            setPin(!pinned);
            const fromMenu = panel === "history" || panel === "commands";
            if (fromMenu) setPanel(null);
            if (fromMenu || document.activeElement?.matches(".sc-sidebar-toggle")) {
              requestAnimationFrame(() => {
                const scope = pinned ? ".sc-chat-heading" : ".sc-sidebar";
                document
                  .querySelector<HTMLButtonElement>(scope + " .sc-sidebar-toggle")
                  ?.focus({ preventScroll: true });
              });
            }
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
      const receipt = chat.current.settlement?.receipt ?? chat.tampered ?? chat.lastReceipt;
      if (!(receipt || chat.canSettle) || chat.busy || wallet.busy) return;
      setPanel(null);
      chat.settle(receipt);
    },
    cooperativeSettle: () => {
      const receipt = chat.current.settlement?.receipt ?? chat.tampered ?? chat.lastReceipt;
      if (!(receipt || chat.canSettle) || chat.busy || wallet.busy) return;
      setPanel(null);
      chat.settle(receipt, { cooperative: true });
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
  if (!walletsReady || !chat.storage.ready)
    return (
      <div ref={app} className="sc-loading" role="status">
        <Star size={38} />
        <span className="sr-only">Opening Starcast…</span>
      </div>
    );
  return (
    <div
      ref={app}
      className={[
        "sc-app",
        `view-${activeView}`,
        welcome && "is-welcome",
        inChat && "is-chat",
        pinned && "has-sidebar",
        entrance.departure && "is-entering",
      ]
        .filter(Boolean)
        .join(" ")}
    >
      {(!inChat || entrance.departure) && (
        <TopInstrumentBar
          nav={nav}
          wallet={wallet}
          vault={chat.vault}
          orbit={activeView !== "archive" && activeView !== "stream"}
          leaving={!!entrance.departure}
        />
      )}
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
      {inChat && desktop && (
        <div className="sc-sidebar sc-main" inert={!pinned || panel === "history"}>
          <ChatList chat={chat} nav={nav} wallet={wallet} docked />
        </div>
      )}
      {activeView === "stream" ? (
        <main className={`sc-main${inspector ? " with-inspector" : ""}`}>
          <MppStreamWorkbench
            key={startPage}
            chat={chat}
            nav={nav}
            offline={chat.offline}
            networkMatch={wallet.networkMatch}
            entrance={entrance}
          />
        </main>
      ) : activeView === "benchmarks" ? (
        <BenchmarksView nav={nav} />
      ) : activeView === "archive" ? (
        <main className="sc-legacy">
          <div className="sc-legacy-wrap">
            <Suspense fallback={<p role="status">Loading archive…</p>}>
              <ArchivedRdView
                config={config}
                wallet={wallet}
                bitguardProbe={bitguardProbe}
                tinystoryProbe={tinystoryProbe}
                opmlProbe={effectiveOpmlProbe}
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
              urlOverrides={urlOverrides}
              onClose={() => setPanel(null)}
              onSave={handleSaveConfig}
              mpp={effectiveMppProbe}
              opml={effectiveOpmlProbe}
              onReprobe={handleReprobeAll}
              locked={locked}
              busy={busy}
            />
          ) : panel === "wallet" ? (
            <WalletSheet
              wallet={wallet}
              nav={nav}
              locked={locked}
              holdsVault={chat.vault.holdsBalance}
              busy={chat.busy}
              onSwitchWalletMode={handleSwitchWalletMode}
              onFundSessionWallet={handleFundSessionWallet}
              onConnectFreighter={handleConnectFreighter}
              onRefreshBalance={refreshBalance}
              onGetTestUsdc={() => handleGetTestUsdc(WALLET_USDC_TARGET)}
              onRotate={handleRotateSessionWallet}
            />
          ) : panel === "activity" ? (
            <TxLogDrawer
              entries={txLog}
              chats={chat.chats}
              config={config}
              onClose={() => setPanel(null)}
              onClear={() => {
                chat.clearActivity();
                setTxLog([]);
              }}
              onRecord={() => go("record")}
            />
          ) : panel ? (
            <ChatPanels
              key={panel === "dispute" || panel === "settings" ? `settings-${chat.current.id}` : panel}
              panel={panel}
              nav={nav}
              chat={chat}
              wallet={wallet}
              mppProbe={effectiveMppProbe}
              opmlProbe={effectiveOpmlProbe}
              reprobe={handleReprobeAll}
            />
          ) : null}
        </InlinePanels.Provider>
      </div>
    </div>
  );
}

export default App;
