import { useEffect, useMemo, useRef, useState, type RefObject } from "react";
import type { Keypair } from "@stellar/stellar-sdk";
import { formatUsdcMeter as usdc } from "../config/contracts";
import { normalizeWorkerUrl } from "../config/models";
import type {
  ChannelTier,
  ContractConfig,
  ExecutionMeta,
  MppStreamReceiptEvent,
  TxLogEntry,
  VaultAccountRecord,
  VaultLeaseClaimRecord,
  VaultStatus,
  WalletSigner,
  WalletState,
} from "../types/soroban";
import { tabIsOpen, type VaultStore } from "./chatStorage";
import {
  assertHostPaymentToken,
  FINAL_COST_WAIT_MS,
  getKeypairEd25519PkHex,
  unlessAborted,
} from "./mpp";
import { ensureSpendable, PaymentBalanceError } from "./payment";
import { named, openIds, savedCharge, type LeaseCharge } from "./unpaid";
import {
  findOpenedVault,
  ForgottenTransaction,
  invokeVaultFinalizeExit,
  invokeVaultOpen,
  invokeVaultReclaimStalledClaim,
  invokeVaultRequestExit,
  invokeVaultSettleLeaseClaim,
  invokeVaultTopUp,
  invokeVaultWithdrawInstant,
  readVaultAccount,
  readVaultConfig,
  readVaultLeaseClaim,
  type SentTransaction,
} from "./stellar";
import {
  checkVaultInfo,
  fetchVaultInfo,
  fetchVaultState,
  integer,
  LEDGER_MS,
  prepareVaultWithdraw,
  releaseVaultLease,
  requestVaultLease,
  VaultServiceError,
  type HostLease,
  type LeaseTicket,
  type VaultDomain,
  type VaultServiceInfo,
  type VaultTrust,
} from "./vault";

// Never start a reply on a lease that could expire while it streams: about 10 minutes, as in the CLI.
const EXPIRY_MARGIN = 120;

export interface VaultVoucher {
  streamId: string;
  modelSlot: number;
  voucherSeq: number;
  cumulativeAmount: bigint;
  traceRootHex: string;
  responseHashHex: string;
  clientSigHex: string;
}

export interface VaultLease extends LeaseTicket {
  contractId: string;
  vaultId: bigint;
  workerUrl: string;
  /** Last ledger at which the provider can still claim. */
  deadline: number;
  /** Only this tab may sign with the lease, so a voucher number is never reused. */
  tab: string;
  seq: number;
  /** Lease-wide cost of every token received, across all chats. */
  spent: bigint;
  /** Newest reply voucher that the provider accepted. */
  final?: VaultVoucher;
  renew?: boolean;
  /** `final` pays a charge and was not acknowledged: the next request has to carry it. */
  unsentCharge?: boolean;
  /** No new reply may use this lease. */
  retired?: boolean;
  /** The Coordinator has already freed the unspent part. */
  released?: boolean;
  claim?: VaultLeaseClaimRecord;
  /** The reply on this lease, until its final voucher is accepted or it is declined. */
  openCharge?: LeaseCharge;
  /**
   * The same for a request that got no answer, which the relay may still have run and charged. Its
   * `streamId` is empty until a relay names it.
   */
  asked?: LeaseCharge;
}

/** Saved before a deposit is sent, and kept until its outcome is known. One per wallet and vault contract. */
export interface PendingVaultOpen extends SentTransaction {
  contractId: string;
  owner: string;
  signingKey: string;
}

export interface VaultRecord {
  contractId: string;
  owner: string;
  /** Public key bound to the vault. Its private half stays in `wallet.ts`. */
  signingKey: string;
  vaultId: bigint;
  account: VaultAccountRecord;
  ledger: number;
  readAt: number;
  transactions: TxLogEntry[];
}

export interface LeaseHandle {
  readonly domain: VaultDomain;
  readonly key: Keypair;
  current(): VaultLease;
  /** Updates the running cost on screen. */
  meter(spent: bigint): void;
  /** Resolves once this browser has stored it. */
  save(changes: Partial<VaultLease>): Promise<void> | undefined;
  /** No later reply may use this lease. */
  retire(): void;
}

export interface LeaseRow {
  id: string;
  provider: string;
  tier: ChannelTier;
  leaseId: bigint;
  cap: bigint;
  /** Unknown for a lease that another browser opened. */
  spent?: bigint;
  locked: bigint;
  expiryLedger: number;
  unlockLedger: number;
}

interface Options {
  config: ContractConfig;
  wallet: WalletState;
  store: VaultStore | undefined;
  storageReady: boolean;
  /** Shared with chat, so a payment and a reply never run at the same time. */
  lock: RefObject<boolean>;
  getSignerOrAutoFund: (onStatus?: (msg: string) => void) => Promise<WalletSigner>;
  getVoucherKeypair: () => { keypair: Keypair };
  onLogTx: (entry: TxLogEntry) => void;
  onBalanceRefresh: () => void;
  onGetTestUsdc: (neededUnits: bigint, status: (msg: string) => void) => Promise<void>;
  /**
   * Pays what one saved reply still owes, and signs nothing once `stopped`. False when that may
   * remain owed.
   */
  settleOwed: (
    streamId: string,
    workerUrl: string,
    provider: string,
    stopped: () => boolean,
  ) => Promise<boolean>;
}

/** The longest a way out spends on paying relays that are still owed. */
const EXIT_SETTLE_MS = 5_000;
const STILL_OWED = " · A relay may still be owed for an earlier reply";
/** How often a lease is asked for again while its relay is still billing a reply on it. */
const BUSY_RETRY_MS = 1_000;
export const EARLIER_COST =
  "Getting the final cost of an earlier reply first. This can take up to 30 seconds…";

const leaseKey = (l: Pick<VaultLease, "contractId" | "vaultId" | "provider" | "leaseId">) =>
  `lease:${l.contractId}:${l.vaultId}:${l.provider}:${l.leaseId}`;
const openKey = (o: Pick<PendingVaultOpen, "contractId" | "owner">) => `open:${o.contractId}:${o.owner}`;
const recordKey = (r: Pick<VaultRecord, "contractId" | "owner">) => `${r.contractId}:${r.owner}`;
const least = (a: bigint, b: bigint) => (a < b ? a : b);
const atLeastZero = (value: bigint) => (value > 0n ? value : 0n);

export function useVault(options: Options) {
  const { config, wallet, store, lock } = options;
  const contractId = config.mppVaultId;
  const coordinatorUrl = config.vaultCoordinatorUrl;
  const enabled = !!(contractId && coordinatorUrl);
  const [perChat, setPerChat] = useState(false);
  const mode: "vault" | "channel" = enabled && !perChat ? "vault" : "channel";
  const tab = useRef("");
  tab.current = store?.tab ?? (tab.current || crypto.randomUUID());

  const [loaded, setLoaded] = useState(false);
  const [data, setData] = useState<{
    records: VaultRecord[];
    leases: VaultLease[];
    opens: PendingVaultOpen[];
  }>({ records: [], leases: [], opens: [] });
  const latest = useRef(data);
  const [service, setService] = useState<{ online: boolean; leases: HostLease[] }>();
  const [lockedLeases, setLockedLeases] = useState<HostLease[]>([]);
  const [action, setAction] = useState<{ busy: string; error: string; fundsNeeded?: bigint }>({
    busy: "",
    error: "",
  });
  const [, tick] = useState(0);
  // A withdrawal waits for a relay that is still working out what a stopped reply costs.
  const [billing, setBilling] = useState(false);
  const patience = useRef(new AbortController());

  const id = enabled && wallet.address ? `${contractId}:${wallet.address}` : "";
  const identity = useRef(id);
  identity.current = id;
  const record = data.records.find((r) => recordKey(r) === id);

  function commit(next: Partial<typeof data>) {
    latest.current = { ...latest.current, ...next };
    setData(latest.current);
  }
  function persist(key: string, value: VaultRecord | VaultLease | null) {
    return store?.put(key, value).catch(() =>
      setAction((prev) => ({
        ...prev,
        error: "Couldn’t save the vault in this browser. Keep this tab open.",
      })),
    );
  }
  function saveRecord(next: VaultRecord) {
    const key = recordKey(next);
    commit({ records: [...latest.current.records.filter((r) => recordKey(r) !== key), next] });
    persist(key, next);
  }
  function patchLease(key: string, changes: Partial<VaultLease>, save = true) {
    let stored: Promise<void> | undefined;
    commit({
      leases: latest.current.leases.map((lease) => {
        if (leaseKey(lease) !== key) return lease;
        const next = { ...lease, ...changes };
        // Another tab's row is only read here: this copy of it may be old.
        if (save && lease.tab === tab.current) stored = persist(key, next);
        return next;
      }),
    });
    return stored;
  }

  /** Picks up what other tabs of this browser saved since this one loaded. */
  async function reload() {
    const rows = await store?.load().catch(() => undefined);
    if (!rows) return;
    const mine = new Set(
      latest.current.leases.filter((l) => l.tab === tab.current).map((l) => leaseKey(l)),
    );
    const known = new Set(latest.current.records.map((r) => recordKey(r)));
    const saved = (r: VaultRecord) => rows.records.find((n) => recordKey(n) === recordKey(r));
    const pending = new Set(rows.opens.map(openKey));
    commit({
      opens: [...rows.opens, ...latest.current.opens.filter((o) => !pending.has(openKey(o)))],
      records: [
        ...latest.current.records.map((r) => {
          const other = saved(r);
          return other && other.vaultId > r.vaultId ? other : r;
        }),
        ...rows.records.filter((r) => !known.has(recordKey(r))),
      ],
      leases: [
        ...latest.current.leases.filter((l) => mine.has(leaseKey(l))),
        ...rows.leases.filter((l) => l.tab !== tab.current),
      ],
    });
  }

  useEffect(() => {
    if (!options.storageReady) return;
    if (!store) return setLoaded(true);
    let cancelled = false;
    void store
      .load()
      .catch(() => ({ records: [], leases: [], opens: [] }))
      .then((rows) => {
        if (cancelled) return;
        commit(rows);
        for (const row of rows.records) for (const entry of row.transactions) options.onLogTx(entry);
        setLoaded(true);
      });
    return () => {
      cancelled = true;
    };
  }, [store, options.storageReady]);

  function current(): VaultRecord {
    const found = latest.current.records.find((r) => recordKey(r) === identity.current);
    if (!found) throw new Error("Fund your vault first.");
    return found;
  }
  const domainOf = (r: { contractId: string; vaultId: bigint }): VaultDomain => ({
    networkPassphrase: config.networkPassphrase,
    vaultContractId: r.contractId,
    vaultId: r.vaultId,
  });
  const leasesOf = (r: VaultRecord) =>
    latest.current.leases.filter((l) => l.contractId === r.contractId && l.vaultId === r.vaultId);
  const ledgerOf = (r: VaultRecord) =>
    r.ledger + Math.max(0, Math.floor((Date.now() - r.readAt) / LEDGER_MS));

  /** The key bound to the vault. A Freighter voucher key does not survive a reload. */
  function signingKey(r: VaultRecord): Keypair | undefined {
    try {
      const { keypair } = options.getVoucherKeypair();
      return keypair.publicKey() === r.signingKey ? keypair : undefined;
    } catch {
      return undefined;
    }
  }
  function requireKey(r: VaultRecord) {
    const key = signingKey(r);
    if (!key)
      throw new Error(
        "This browser no longer holds the signing key for this vault. Use the exit hatch to recover its balance.",
      );
    return key;
  }

  // The contract decides which Coordinator key counts. Leases reuse the answer; money moves don't.
  const connection = useRef<{ key: string; value: Promise<[VaultTrust["onChain"], VaultServiceInfo]> }>(
    undefined,
  );
  async function connect({ vaultId = 0n, fresh = false } = {}) {
    if (!contractId || !coordinatorUrl) throw new Error("No unified vault is configured.");
    const domain = domainOf({ contractId, vaultId });
    const key = [contractId, coordinatorUrl, config.rpcUrl, config.opmlJudgeId].join("|");
    if (fresh || connection.current?.key !== key) {
      const value = Promise.all([readVaultConfig(config), fetchVaultInfo(coordinatorUrl)]).then(
        (pair) => {
          const [onChain, info] = pair;
          if (onChain.opmlJudge !== config.opmlJudgeId)
            throw new Error("The vault contract uses a different judge than Settings. No payment was sent.");
          checkVaultInfo(info, { domain, onChain });
          return pair;
        },
      );
      connection.current = { key, value };
      value.catch(() => {
        if (connection.current?.value === value) connection.current = undefined;
      });
    }
    const [onChain, info] = await connection.current.value;
    return { trust: { domain, onChain }, info };
  }

  function log(
    r: VaultRecord,
    method: string,
    meta: ExecutionMeta,
    summary: string,
  ): VaultRecord {
    const entry: TxLogEntry = {
      ...meta,
      id: meta.txHash ?? crypto.randomUUID(),
      vaultId: r.vaultId,
      contract: "mpp-vault",
      contractId: r.contractId,
      method,
      summary,
      status: "SUCCESS",
    };
    options.onLogTx(entry);
    return { ...r, transactions: [...r.transactions, entry].slice(-40) };
  }
  function confirmed(method: string, account: VaultAccountRecord, meta: ExecutionMeta, summary: string) {
    const r = current();
    const at = meta.ledger ? { ledger: meta.ledger, readAt: Date.now() } : {};
    const next = log({ ...r, account, ...at }, method, meta, summary);
    saveRecord(next);
    options.onBalanceRefresh();
    return next;
  }

  /** Reads the vault from the contract. The Coordinator only adds leases from other browsers. */
  async function refresh() {
    await reload();
    const before = current();
    const { vault: account, meta } = await readVaultAccount({ config, vaultId: before.vaultId });
    if (account.vaultId !== before.vaultId || account.client !== before.owner)
      throw new Error("The saved vault does not match its contract record.");
    const ledger = meta.ledger ?? ledgerOf(before);
    const claims = await Promise.all(
      leasesOf(before)
        .filter((l) => l.spent > 0n)
        .map(async (l) => {
          const claim = await readVaultLeaseClaim({ config, ...l }).catch(() => undefined);
          return [leaseKey(l), claim] as const;
        }),
    );
    // A payment that confirmed meanwhile already saved a newer balance.
    if (identity.current !== recordKey(before) || current().account !== before.account) return;
    for (const [key, claim] of claims) if (claim) patchLease(key, { claim, retired: true });
    // A relay takes a late payment at any time, and refuses this key until then. Only what is saved
    // on the lease can tell whether what it asks for is right.
    const done = leasesOf(before).filter(
      (l) =>
        l.deadline < ledger && l.claim?.status !== "ClosingPending" && !l.openCharge && !l.asked,
    );
    if (done.length) {
      for (const l of done) persist(leaseKey(l), null);
      commit({ leases: latest.current.leases.filter((l) => !done.includes(l)) });
    }
    saveRecord({ ...current(), account, ledger, readAt: Date.now() });
    const key = signingKey(before);
    if (!key || !coordinatorUrl || account.status !== "Active") return;
    await fetchVaultState(coordinatorUrl, key, before.vaultId).then(
      (state) => setService({ online: true, leases: state.leases }),
      () => setService({ online: false, leases: [] }),
    );
  }

  useEffect(() => {
    setService(undefined);
    setLockedLeases([]);
    setAction({ busy: "", error: "" });
    if (!loaded || !record || record.account.status === "Closed") return;
    void refresh().catch(() => undefined);
    if (record.account.status === "Active") void connect().catch(() => undefined);
  }, [id, loaded, coordinatorUrl, config.rpcUrl]);

  // Keep countdowns moving while something is waiting for a ledger.
  const waiting = record?.account.status === "Exiting" || lockedLeases.length > 0;
  useEffect(() => {
    if (!waiting) return;
    const timer = window.setInterval(() => tick((n) => n + 1), LEDGER_MS);
    return () => window.clearInterval(timer);
  }, [waiting]);

  /** Never deposit into a vault whose Coordinator leases in another token. */
  function checkCoordinatorToken({ info }: { info: VaultServiceInfo }) {
    assertHostPaymentToken(
      `Coordinator ${coordinatorUrl}`,
      [info.tokenContractId],
      config.tokenContractId,
      config.assetCode,
    );
  }

  async function openVault(depositStroops: bigint, status: (message: string) => void = () => {}) {
    if (!contractId) throw new Error("No unified vault is configured.");
    if (depositStroops <= 0n) throw new Error("Enter a positive amount to deposit.");
    status("Checking the vault and its Coordinator…");
    await checkCoordinatorToken(await connect({ fresh: true }));
    const signer = await options.getSignerOrAutoFund(status);
    const { keypair } = options.getVoucherKeypair();
    // Another tab may have funded this wallet's vault already. Never pay for a second one.
    await reload();
    identity.current = `${contractId}:${signer.address}`;
    const existing = latest.current.records.find((r) => recordKey(r) === identity.current);
    if (existing && existing.account.status !== "Closed") {
      await refresh();
      if (current().account.status !== "Closed") return;
    }
    if (await recoverOpen({ contractId, owner: signer.address }, status)) return;
    await ensureSpendable({
      config,
      signer,
      neededUnits: depositStroops,
      purpose: "Funding your vault",
      status,
    });
    status(`Funding your vault with ${usdc(depositStroops)} test USDC…`);
    const clientEd25519PkHex = getKeypairEd25519PkHex(keypair);
    const { vaultId, meta } = await invokeVaultOpen({
      config,
      clientEd25519PkHex,
      depositStroops,
      signer,
      status,
      beforeSend: (sent) =>
        savePending({ ...sent, contractId, owner: signer.address, signingKey: keypair.publicKey() }),
    });
    // Save the vault number first. Without it, this browser can't find the deposit again.
    const opened: VaultRecord = {
      contractId,
      owner: signer.address,
      signingKey: keypair.publicKey(),
      vaultId,
      ledger: meta.ledger ?? 0,
      readAt: Date.now(),
      transactions: [],
      account: {
        vaultId,
        client: signer.address,
        clientEd25519PkHex,
        token: config.tokenContractId,
        totalDeposited: depositStroops,
        availableBalance: depositStroops,
        totalPending: 0n,
        totalSettled: 0n,
        totalWithdrawn: 0n,
        challengeWindowLedgers: 20,
        withdrawNonce: 0n,
        pendingClaimCount: 0,
        status: "Active",
        exitUnlockLedger: 0,
      },
    };
    identity.current = recordKey(opened);
    saveRecord(log(opened, "open_vault", meta, `${usdc(depositStroops)} USDC deposited`));
    forgetPending(opened);
    options.onBalanceRefresh();
  }

  async function savePending(pending: PendingVaultOpen) {
    const others = latest.current.opens.filter((o) => openKey(o) !== openKey(pending));
    commit({ opens: [...others, pending] });
    // Without storage this tab still remembers it.
    await store?.put(openKey(pending), pending).catch(() => undefined);
  }
  function forgetPending(of: Pick<PendingVaultOpen, "contractId" | "owner">) {
    commit({ opens: latest.current.opens.filter((o) => openKey(o) !== openKey(of)) });
    void store?.put(openKey(of), null).catch(() => undefined);
  }

  /** Uses the vault of an earlier deposit whose confirmation got lost, instead of paying twice. */
  async function recoverOpen(
    of: Pick<PendingVaultOpen, "contractId" | "owner">,
    status: (message: string) => void,
  ) {
    const pending = latest.current.opens.find((o) => openKey(o) === openKey(of));
    if (!pending) return false;
    status("Checking your earlier deposit…");
    const found = await findOpenedVault({ config, sent: pending }).catch((e) => {
      if (e instanceof ForgottenTransaction) forgetPending(pending);
      throw e;
    });
    if (!found) {
      forgetPending(pending);
      return false;
    }
    const { vault: account, meta } = await readVaultAccount({ config, vaultId: found.vaultId });
    if (account.status !== "Closed") {
      const { contractId, owner, signingKey } = pending;
      const recovered: VaultRecord = {
        contractId,
        owner,
        signingKey,
        vaultId: found.vaultId,
        account,
        ledger: meta.ledger ?? found.meta.ledger ?? 0,
        readAt: Date.now(),
        transactions: [],
      };
      identity.current = recordKey(recovered);
      saveRecord(
        log(recovered, "open_vault", found.meta, `${usdc(account.totalDeposited)} USDC deposited`),
      );
      options.onBalanceRefresh();
    }
    forgetPending(pending);
    return account.status !== "Closed";
  }

  async function topUpVault(extraStroops: bigint) {
    if (extraStroops <= 0n) throw new Error("Enter a positive amount to add.");
    const { vaultId } = current();
    // Read the Coordinator again: it must still lease in this token before more is locked.
    await checkCoordinatorToken(await connect({ vaultId, fresh: true }));
    const signer = await options.getSignerOrAutoFund();
    await ensureSpendable({ config, signer, neededUnits: extraStroops, purpose: "This top-up" });
    const { vault, meta } = await invokeVaultTopUp({ config, vaultId, extraStroops, signer });
    confirmed("top_up_vault", vault, meta, `${usdc(extraStroops)} USDC added`);
  }

  /** `wait` sits out a relay that is still working out what a stopped reply on the lease costs. */
  async function release(
    lease: VaultLease,
    { wait = true, onBusy }: { wait?: boolean; onBusy?: () => void } = {},
  ) {
    const r = current();
    const key = signingKey(r);
    patchLease(leaseKey(lease), { retired: true });
    if (!key || !coordinatorUrl) return false;
    const { signal } = patience.current;
    const until = Date.now() + FINAL_COST_WAIT_MS;
    for (;;) {
      try {
        const freed = await releaseVaultLease(coordinatorUrl, key, domainOf(r), {
          ...lease,
          ticket: lease,
        });
        if (freed > 0n) {
          patchLease(leaseKey(lease), { released: true });
          setService(
            (prev) =>
              prev && {
                ...prev,
                leases: prev.leases.map((l) =>
                  l.provider === lease.provider && l.leaseId === lease.leaseId
                    ? { ...l, locked: atLeastZero(l.locked - freed) }
                    : l,
                ),
              },
          );
        }
        return freed > 0n;
      } catch (error) {
        // An offline host keeps its lease until the claim deadline.
        const busy = error instanceof VaultServiceError && error.code === "lease_busy";
        if (!busy || !wait || signal.aborted || Date.now() > until) return false;
        onBusy?.();
        await new Promise((next) => window.setTimeout(next, BUSY_RETRY_MS));
      }
    }
  }

  function handle(key: Keypair, lease: VaultLease): LeaseHandle {
    const name = leaseKey(lease);
    return {
      domain: domainOf(lease),
      key,
      current: () => latest.current.leases.find((l) => leaseKey(l) === name) ?? lease,
      meter: (spent) => patchLease(name, { spent }, false),
      save: (changes) => patchLease(name, changes),
      retire: () => patchLease(name, { retired: true }),
    };
  }

  /** The lease that paid for an earlier reply, to settle that reply. Only the tab that took it may. */
  function replyLease(
    paidBy: { vaultId: bigint; leaseId: bigint; provider: string },
    contractId: string | undefined,
  ): LeaseHandle | undefined {
    const { vaultId, leaseId, provider } = paidBy;
    const r = latest.current.records.find((r) => recordKey(r) === identity.current);
    if (!r || r.vaultId !== vaultId || r.contractId !== contractId) return;
    const lease = leasesOf(r).find(
      (l) => l.tab === tab.current && l.provider === provider && l.leaseId === leaseId,
    );
    return lease && handle(requireKey(r), lease);
  }

  /**
   * The lease whose reply `streamId` still waits for its final voucher, if this tab may sign on it:
   * the tab that took it, or any tab once that one has closed. A tab holds a lock under its name for
   * as long as it is open, so a free name means nothing else can be signing. An open tab's lease is
   * left alone, idle or not, since it wouldn't see what was signed here.
   *
   * The lease can be of an earlier vault: a relay refuses the key, whichever vault pays now.
   *
   * `charged` is for a reply nothing here knows, whose response was lost before its id arrived: its
   * receipt says which lease the relay charged, to find the numbers saved before the request.
   */
  async function claimReply(
    streamId: string,
    workerUrl: string,
    charged?: () => Promise<MppStreamReceiptEvent | null>,
  ) {
    const r = latest.current.records.find((r) => recordKey(r) === identity.current);
    if (!r || !navigator.locks) return;
    // One claim at a time, so that two tabs can't both take a closed tab's lease.
    return navigator.locks.request("starcast.vault.claim", async () => {
      // The saved row, not this tab's copy, says which tab has the lease now.
      const load = async () => (store ? (await store.load()).leases : latest.current.leases);
      const here = (await load()).filter(
        (l) => l.contractId === r.contractId && normalizeWorkerUrl(l.workerUrl) === workerUrl,
      );
      let saved = here.find((l) => savedCharge(l, streamId));
      let unanswered = false;
      if (!saved && charged && here.some((l) => l.asked?.streamId === "")) {
        const receipt = await charged();
        saved = here.find(
          (l) =>
            l.asked?.streamId === "" &&
            Number(l.vaultId) === receipt?.vault_id &&
            Number(l.leaseId) === receipt.lease_id,
        );
        unanswered = !!saved;
      }
      if (!saved) return;
      const name = leaseKey(saved);
      const keep = (next: VaultLease) =>
        commit({ leases: [...latest.current.leases.filter((l) => leaseKey(l) !== name), next] });
      let lease = latest.current.leases.find((l) => leaseKey(l) === name) ?? saved;
      const foreign = saved.tab !== tab.current;
      if (foreign) {
        // This tab may have loaded the row before an open tab took it.
        if (await tabIsOpen(saved.tab)) return keep(saved);
        requireKey(r); // A tab that can't sign must not take the lease.
        // Read again: that tab may have paid and then closed while this one waited.
        const now = (await load()).find((l) => leaseKey(l) === name);
        if (!now || now.tab !== saved.tab) return;
        lease = { ...now, tab: tab.current, retired: true };
      }
      if (unanswered && lease.asked?.streamId === "")
        lease = { ...lease, asked: named(lease.asked, streamId) };
      const open = savedCharge(lease, streamId);
      if (!open) return;
      // Saved before anything is signed, so that the next tab to look sees an open owner.
      if (foreign || unanswered) await store?.put(name, lease);
      keep(lease);
      return { lease: handle(requireKey(r), lease), open };
    });
  }

  /**
   * Returns a lease that can pay this provider. Reuses the current one below 80% use,
   * and otherwise asks the Coordinator for the next. Never opens a wallet or sends a transaction.
   */
  async function ensureHostLease(
    provider: string,
    tier: ChannelTier,
    providerUrl: string,
    /** `reserve` is what a relay sets aside for the input when it can add a final charge. */
    reply: { price: bigint; tokens: number; reserve?: bigint },
  ): Promise<LeaseHandle> {
    const r = current();
    const key = requireKey(r);
    if (r.account.status !== "Active")
      throw new Error("This vault is closing. It can’t pay for new messages.");
    if (provider === r.owner)
      throw new Error("This provider uses your own wallet address, so your vault can’t pay it.");
    const workerUrl = normalizeWorkerUrl(providerUrl);
    const now = ledgerOf(r);
    const here = leasesOf(r).filter(
      (l) =>
        l.tab === tab.current &&
        l.provider === provider &&
        l.tier === tier &&
        l.workerUrl === workerUrl,
    );
    const usable = here
      .filter(
        (l) =>
          !l.retired &&
          // An interrupted reply leaves the provider's total uncertain.
          l.spent === (l.final?.cumulativeAmount ?? 0n) &&
          now + EXPIRY_MARGIN < l.expiryLedger,
      )
      .at(-1);
    const left = usable ? usable.cap - usable.spent : 0n;
    const reserve = reply.reserve ?? 0n;
    const oneToken = reserve + reply.price;
    if (
      usable &&
      (usable.unsentCharge
        ? left >= oneToken
        : !usable.renew &&
          usable.spent * 100n < usable.cap * 80n &&
          left >= least(reserve + BigInt(reply.tokens) * reply.price, reserve + usable.cap / 2n))
    )
      return handle(key, usable);

    try {
      const { trust, info } = await connect({ vaultId: r.vaultId });
      const largest = info.maxLeaseStroops ?? info.defaultLeaseStroops;
      let cap = reserve ? least(info.defaultLeaseStroops + reserve, largest) : info.defaultLeaseStroops;
      if (reserve && cap < oneToken)
        throw new Error(
          "This conversation is too long for one vault lease. Start a new chat or choose a cheaper model.",
        );
      let freedIdle = false;
      for (let attempt = 0; ; attempt++) {
        try {
          const { ticket, currentLedger } = await requestVaultLease(coordinatorUrl!, key, trust, {
            provider,
            tier,
            cap,
            providerUrl: workerUrl,
          });
          const lease: VaultLease = {
            ...ticket,
            contractId: r.contractId,
            vaultId: r.vaultId,
            workerUrl,
            deadline: ticket.expiryLedger + trust.onChain.claimGraceLedgers,
            tab: tab.current,
            seq: 0,
            spent: 0n,
          };
          commit({ leases: [...latest.current.leases, lease] });
          persist(leaseKey(lease), lease);
          saveRecord({ ...current(), ledger: currentLedger, readAt: Date.now() });
          // Give back the unused part of every older lease at this host.
          for (const old of here)
            if (!old.released && !old.claim && old.deadline >= now) void release(old);
          return handle(key, lease);
        } catch (error) {
          if (
            attempt >= 3 ||
            !(error instanceof VaultServiceError) ||
            error.code !== "insufficient_vault_balance"
          )
            throw error;
          if (!freedIdle) {
            freedIdle = true;
            const idle = leasesOf(r).filter(
              (l) => l.tab === tab.current && l !== usable && !l.released && l.deadline >= now,
            );
            // The message waits for this provider anyway. Without another's, a smaller lease may do.
            const freed = idle.map((l) => release(l, { wait: here.includes(l) }));
            if ((await Promise.all(freed)).some(Boolean)) continue;
          }
          const rest = integer(error.body.available_headroom_stroops ?? 0, "available balance");
          if (rest < oneToken || rest >= cap) throw error;
          cap = rest;
        }
      }
    } catch (error) {
      // The rest of the old lease still pays for a shorter reply.
      if (usable && left >= oneToken) return handle(key, usable);
      if (!(error instanceof VaultServiceError)) connection.current = undefined;
      throw error;
    }
  }

  /** Returns the amount paid out. `lockedLeases` lists what is held back until a lease ends. */
  async function withdrawVault(amount?: bigint): Promise<bigint> {
    const r = current();
    const key = requireKey(r);
    const { trust } = await connect({ vaultId: r.vaultId, fresh: true });
    const now = ledgerOf(r);
    const { signal } = patience.current;
    const onBusy = () => setBilling(true);
    // Ask each host to let go of its lease. A host that is offline keeps it until it expires.
    const releases = leasesOf(r)
      .filter((l) => !l.released && !l.claim && l.deadline >= now)
      .map((l) => release(l, { onBusy }));
    // The bills are in by then, and this may be the last chance to pay: no message has to follow.
    const settled = await unlessAborted(
      Promise.all(releases).then(() => settleBeforeExit(signal, onBusy)),
      signal,
      "Withdrawal stopped. Nothing was withdrawn.",
    ).finally(() => setBilling(false));
    const { ticket, lockedLeases, currentLedger } = await prepareVaultWithdraw(
      coordinatorUrl!,
      key,
      trust,
      amount,
    );
    // A released lease can stay locked in full if the Coordinator doesn't trust its provider.
    setLockedLeases(lockedLeases.filter((l) => l.locked > (l.finalAmount ?? 0n)));
    setService({ online: true, leases: lockedLeases });
    saveRecord({ ...current(), ledger: currentLedger, readAt: Date.now() });
    if (!ticket) return 0n;
    const payout = amount === undefined ? ticket.maxWithdrawAmount : least(amount, ticket.maxWithdrawAmount);
    const signer = await options.getSignerOrAutoFund();
    const { vault, meta } = await invokeVaultWithdrawInstant({
      config,
      vaultId: r.vaultId,
      amount: payout,
      ...ticket,
      signer,
    });
    const owing = settled ? "" : STILL_OWED;
    confirmed("withdraw_instant", vault, meta, `${usdc(payout)} USDC returned to your wallet${owing}`);
    return payout;
  }

  /**
   * Pays, as far as this tab may, what relays are still owed. Signs nothing once `signal` aborts.
   * False when something may remain.
   */
  async function settleBeforeExit(signal?: AbortSignal, onOwed?: () => void) {
    let late = false;
    const stopped = () => late || !!signal?.aborted;
    const settle = async () => {
      await reload();
      if (stopped()) return false;
      // Each relay's in turn, so that one caught overcharging is paid no more. Relays don't wait
      // for each other.
      const relays = new Map<string, Promise<boolean>>();
      for (const l of leasesOf(current()))
        for (const streamId of openIds(l)) {
          const url = normalizeWorkerUrl(l.workerUrl);
          const pay = async () => {
            // A request that got no answer has no id to ask about, and may be owed.
            if (!streamId) return false;
            // An open tab pays for its own, and asking would end a reply that still runs there.
            if (l.tab !== tab.current && (await tabIsOpen(l.tab))) return false;
            return options.settleOwed(streamId, url, l.provider, stopped);
          };
          const next = async (paid: boolean) => (await pay().catch(() => false)) && paid;
          relays.set(url, (relays.get(url) ?? Promise.resolve(true)).then(next));
        }
      if (relays.size) onOwed?.();
      return (await Promise.all(relays.values())).every(Boolean);
    };
    // The way out comes first: a relay that hangs or refuses is only noted.
    return Promise.race([
      settle().catch(() => false),
      new Promise<boolean>((resolve) =>
        window.setTimeout(() => {
          late = true;
          resolve(false);
        }, EXIT_SETTLE_MS),
      ),
    ]);
  }

  /** Needs only the wallet and Stellar. Works when the Coordinator is gone. */
  async function requestVaultExit(status: (message: string) => void = () => {}) {
    const { vaultId } = current();
    // A relay refuses a key that owes it, for the next vault too, and only this one's leases can pay.
    status("Checking for unpaid replies…");
    const settled = await settleBeforeExit();
    status("Starting the exit countdown…");
    const signer = await options.getSignerOrAutoFund();
    const { vault, meta } = await invokeVaultRequestExit({ config, vaultId, signer });
    for (const l of leasesOf(current())) patchLease(leaseKey(l), { retired: true });
    const owing = settled ? "" : STILL_OWED;
    confirmed("request_exit", vault, meta, "Exit countdown started" + owing);
  }

  async function finalizeVaultExit() {
    const signer = await options.getSignerOrAutoFund();
    await refresh();
    const r = current();
    for (const l of leasesOf(r)) {
      if (l.claim?.status !== "ClosingPending") continue;
      const target = { config, ...l, signer };
      // A claim whose dispute can never finish must not hold the rest of the vault.
      const { claim } = await invokeVaultSettleLeaseClaim(target).catch((reason) =>
        invokeVaultReclaimStalledClaim(target).catch(() => {
          throw reason;
        }),
      );
      patchLease(leaseKey(l), { claim });
    }
    const { vault, meta } = await invokeVaultFinalizeExit({ config, vaultId: r.vaultId, signer });
    const returned = vault.totalWithdrawn - r.account.totalWithdrawn;
    confirmed("finalize_exit", vault, meta, `${usdc(returned)} USDC returned · Vault closed`);
  }

  /** Runs one drawer action, with its progress and error shown in the drawer. */
  async function run<T>(
    busy: string,
    task: (status: (message: string) => void) => Promise<T>,
  ): Promise<T | undefined> {
    if (lock.current) return undefined;
    lock.current = true;
    setAction({ busy, error: "" });
    try {
      const value = await task((message) => setAction({ busy: message, error: "" }));
      setAction({ busy: "", error: "" });
      return value;
    } catch (error) {
      setAction({
        busy: "",
        error: error instanceof Error ? error.message : String(error),
        ...(error instanceof PaymentBalanceError ? { fundsNeeded: error.neededUnits } : {}),
      });
      return undefined;
    } finally {
      lock.current = false;
    }
  }

  const ledger = record ? ledgerOf(record) : 0;
  const leases = useMemo(
    () =>
      record
        ? data.leases.filter((l) => l.contractId === record.contractId && l.vaultId === record.vaultId)
        : [],
    [data.leases, record?.contractId, record?.vaultId],
  );
  const activeLeases = useMemo<LeaseRow[]>(() => {
    const rows = new Map<string, LeaseRow>();
    for (const l of service?.leases ?? [])
      rows.set(l.provider + l.leaseId, { id: l.provider + l.leaseId, ...l });
    for (const l of leases) {
      const rowId = l.provider + l.leaseId;
      if (l.claim) rows.delete(rowId);
      else
        rows.set(rowId, {
          id: rowId,
          provider: l.provider,
          tier: l.tier,
          leaseId: l.leaseId,
          cap: l.cap,
          spent: l.spent,
          // The Coordinator decides what a lease holds back. Without it, assume the most.
          locked: rows.get(rowId)?.locked ?? (l.released ? l.spent : l.cap),
          expiryLedger: l.expiryLedger,
          unlockLedger: l.deadline + 1,
        });
    }
    return [...rows.values()].filter((l) => l.locked > 0n && l.unlockLedger > ledger);
  }, [service, leases, ledger]);

  const available = record?.account.availableBalance ?? 0n;
  const status: VaultStatus | undefined = record?.account.status;
  // Signed for, but not yet claimed: the contract still counts it as ours.
  const owed = activeLeases.reduce((sum, l) => sum + (l.spent ?? 0n), 0n);
  const leased = least(
    activeLeases.reduce((sum, l) => sum + l.locked, 0n),
    available,
  );
  const canSign = !!record && !!signingKey(record);
  return {
    enabled,
    mode,
    /** Falls back to one deposit per chat until the page reloads. */
    usePerChat: setPerChat,
    loaded,
    contractId,
    coordinatorUrl,
    vaultId: record?.vaultId,
    status,
    funded: status === "Active",
    /** This wallet still has USDC in a vault at any contract, even with vault payments turned off. */
    holdsBalance: data.records.some(
      ({ owner, account: a }) =>
        owner === wallet.address &&
        a.status !== "Closed" &&
        (a.availableBalance > 0n || a.pendingClaimCount > 0),
    ),
    /** A Freighter voucher key is gone after a reload. */
    keyInMemory: wallet.mode === "freighter",
    canSign,
    ready: status === "Active" && canSign,
    totalDeposited: record?.account.totalDeposited ?? 0n,
    availableBalance: available,
    balance: atLeastZero(available - owed),
    leased,
    pendingClaims: record?.account.pendingClaimCount ?? 0,
    activeLeases,
    withdrawableNow: atLeastZero(available - leased),
    lockedLeases: lockedLeases.filter((l) => l.unlockLedger > ledger),
    exitUnlockLedger: record?.account.exitUnlockLedger ?? 0,
    ledger,
    online: service?.online,
    busy: billing ? EARLIER_COST : action.busy,
    /** A withdrawal waits for a provider, and can be given up. */
    waiting: billing,
    async stopWaiting() {
      patience.current.abort();
      patience.current = new AbortController();
      while (lock.current) await new Promise((next) => window.setTimeout(next, 50));
    },
    error: action.error,
    /** What the connected wallet lacked for the last deposit, for "Get test USDC". */
    fundsNeeded: action.fundsNeeded,
    clearError: () => setAction((prev) => ({ ...prev, error: "", fundsNeeded: undefined })),
    getTestUsdc: () => {
      const needed = action.fundsNeeded;
      if (needed === undefined) return;
      return run(`Getting test ${config.assetCode}…`, (status) =>
        options.onGetTestUsdc(needed, status),
      );
    },
    clearTransactions: () => {
      if (record?.transactions.length) saveRecord({ ...record, transactions: [] });
    },
    run,
    refresh,
    openVault,
    topUpVault,
    ensureHostLease,
    replyLease,
    claimReply,
    knowsReply: (streamId: string) =>
      latest.current.leases.some((l) => openIds(l).includes(streamId)),
    withdrawVault,
    requestVaultExit,
    finalizeVaultExit,
  };
}
export type VaultController = ReturnType<typeof useVault>;
