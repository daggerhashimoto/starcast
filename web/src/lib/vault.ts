import type { Keypair } from "@stellar/stellar-sdk";
import { normalizeWorkerUrl } from "../config/models";
import type { ChannelTier, VaultConfigRecord } from "../types/soroban";
import {
  getKeypairEd25519PkHex,
  getNetworkIdHex,
  writeBigInt128BE,
  writeBigUInt64BE,
} from "./mpp";
import { bytesToHex, hexToBytes } from "./stellar";
import { loadStellarSdk } from "./stellarSdk";
import {
  decodeContractIdBytes,
  decodePublicKeyBytes,
  networkIdBytesFromPassphrase,
  sha256Bytes,
} from "./strkey";

/**
 * `mpp-vault` wire formats and the Lease Coordinator client.
 * Bytes match `docs/VAULT_SPEC.md` and `contracts/mpp-vault/testdata/vault-vectors.json`.
 */

const encoder = new TextEncoder();
const PREFIX_LEN = 88;

export type TierName = "opml_verified" | "unverified_relay";
export const tierName = (tier: ChannelTier): TierName =>
  tier === "UnverifiedRelay" ? "unverified_relay" : "opml_verified";
export const tierU32 = (tier: ChannelTier) => (tier === "UnverifiedRelay" ? 1 : 0);

function writeU32BE(out: Uint8Array, offset: number, value: number) {
  if (!Number.isInteger(value) || value < 0 || value > 0xffff_ffff)
    throw new RangeError(`u32 out of range: ${value}`);
  new DataView(out.buffer, out.byteOffset).setUint32(offset, value, false);
}

function bytes32(hex: string, name: string) {
  if (!/^[0-9a-f]{64}$/i.test(hex)) throw new Error(`${name} must be 32 bytes of hex.`);
  return hexToBytes(hex);
}

/** `SHA-256` of the XDR of `ScVal::Address`: 44 bytes for `G…`, 40 bytes for `C…`. */
export async function providerXdrHash(address: string): Promise<Uint8Array> {
  const contract = address.startsWith("C");
  const key = contract ? decodeContractIdBytes(address) : decodePublicKeyBytes(address);
  const xdr = new Uint8Array(contract ? 40 : 44);
  xdr[3] = 18; // SCV_ADDRESS
  if (contract) xdr[7] = 1; // SC_ADDRESS_TYPE_CONTRACT; an account has two zero discriminants.
  xdr.set(key, contract ? 8 : 12);
  return sha256Bytes(xdr);
}

export interface VaultDomain {
  networkPassphrase: string;
  vaultContractId: string;
  vaultId: bigint;
}

function preimage(tag: string, length: number, domain: VaultDomain) {
  const out = new Uint8Array(length);
  out.set(encoder.encode(tag), 0);
  out.set(networkIdBytesFromPassphrase(domain.networkPassphrase), 16);
  out.set(decodeContractIdBytes(domain.vaultContractId), 48);
  writeBigUInt64BE(out, 80, domain.vaultId);
  return out;
}

export interface LeaseTerms {
  provider: string;
  leaseId: bigint;
  tier: ChannelTier;
  cap: bigint;
  expiryLedger: number;
}

/** 152-byte `STARCAST_VLT_LS1`, signed by the Router. */
export async function buildVaultLeasePreimage(domain: VaultDomain, lease: LeaseTerms) {
  const out = preimage("STARCAST_VLT_LS1", 152, domain);
  out.set(await providerXdrHash(lease.provider), PREFIX_LEN);
  writeBigUInt64BE(out, 120, lease.leaseId);
  writeU32BE(out, 128, tierU32(lease.tier));
  writeBigInt128BE(out, 132, lease.cap);
  writeU32BE(out, 148, lease.expiryLedger);
  return out;
}

export interface VaultVoucherTerms {
  provider: string;
  leaseId: bigint;
  tier: ChannelTier;
  modelSlot: number;
  voucherSeq: number | bigint;
  cumulativeAmount: bigint;
  traceRootHex: string;
  responseHashHex: string;
}

/** 224-byte `STARCAST_VLT_VC1`, signed by the buyer. */
export async function buildVaultVoucherPreimage(domain: VaultDomain, voucher: VaultVoucherTerms) {
  const out = preimage("STARCAST_VLT_VC1", 224, domain);
  out.set(await providerXdrHash(voucher.provider), PREFIX_LEN);
  writeBigUInt64BE(out, 120, voucher.leaseId);
  writeU32BE(out, 128, tierU32(voucher.tier));
  writeU32BE(out, 132, voucher.modelSlot);
  writeBigUInt64BE(out, 136, BigInt(voucher.voucherSeq));
  writeBigInt128BE(out, 144, voucher.cumulativeAmount);
  out.set(bytes32(voucher.traceRootHex, "traceRootHex"), 160);
  out.set(bytes32(voucher.responseHashHex, "responseHashHex"), 192);
  return out;
}

export interface WithdrawTerms {
  withdrawNonce: bigint;
  maxWithdrawAmount: bigint;
  expiryLedger: number;
}

/** 116-byte `STARCAST_VLT_WD1`, signed by the Router. */
export function buildVaultWithdrawPreimage(domain: VaultDomain, ticket: WithdrawTerms) {
  const out = preimage("STARCAST_VLT_WD1", 116, domain);
  writeBigUInt64BE(out, PREFIX_LEN, ticket.withdrawNonce);
  writeBigInt128BE(out, 96, ticket.maxWithdrawAmount);
  writeU32BE(out, 112, ticket.expiryLedger);
  return out;
}

/** 144-byte `STARCAST_VLT_RL1`, signed by the provider. */
export async function buildVaultReleasePreimage(
  domain: VaultDomain,
  release: { provider: string; leaseId: bigint; finalAmount: bigint },
) {
  const out = preimage("STARCAST_VLT_RL1", 144, domain);
  out.set(await providerXdrHash(release.provider), PREFIX_LEN);
  writeBigUInt64BE(out, 120, release.leaseId);
  writeBigInt128BE(out, 128, release.finalAmount);
  return out;
}

export async function verifyEd25519(message: Uint8Array, signatureHex: string, publicKeyHex: string) {
  if (!/^[0-9a-f]{128}$/i.test(signatureHex) || !/^[0-9a-f]{64}$/i.test(publicKeyHex)) return false;
  const sdk = await loadStellarSdk();
  try {
    return sdk.Keypair.fromPublicKey(
      sdk.StrKey.encodeEd25519PublicKey(hexToBytes(publicKeyHex)),
    ).verify(message, hexToBytes(signatureHex));
  } catch {
    return false;
  }
}

/** `path` has no origin or query; `body` is the exact text that will be sent. */
export async function signVaultAuthHeaders(
  key: Keypair,
  method: "GET" | "POST",
  path: string,
  body = "",
  now = Date.now(),
): Promise<Record<string, string>> {
  const timestamp = String(Math.floor(now / 1000));
  const digest = bytesToHex(await sha256Bytes(encoder.encode(body)));
  const message = ["STARCAST_VLT_AUTH1", method, path, timestamp, digest].join("\n");
  return {
    "X-Vault-Client-Pk": getKeypairEd25519PkHex(key),
    "X-Vault-Timestamp": timestamp,
    "X-Vault-Signature": bytesToHex(key.sign(encoder.encode(message))),
  };
}

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------

/** The service answered with an error. A failed connection stays a plain `Error`. */
export class VaultServiceError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string,
    readonly body: Record<string, unknown>,
  ) {
    super(message);
    this.name = "VaultServiceError";
  }
}

const serviceMessages: Record<string, string> = {
  insufficient_vault_balance: "Your vault has no unreserved balance left for this provider. Top up to continue.",
  withdraw_in_progress: "A withdrawal is still pending. Try again when it finishes.",
  vault_not_active: "This vault is closing. It can’t pay for new messages.",
  vault_auth_expired: "Your device clock differs from the Coordinator’s. Correct it, then retry.",
  client_key_mismatch: "This browser no longer holds the signing key for this vault. Use the exit hatch to recover its balance.",
  self_lease_not_allowed: "This provider uses your own wallet address, so your vault can’t pay it.",
};

type Json = Record<string, unknown>;

async function call(
  base: string,
  method: "GET" | "POST",
  path: string,
  options: { key?: Keypair; body?: Json; timeoutMs?: number } = {},
): Promise<Json> {
  const body = options.body ? JSON.stringify(options.body) : "";
  let response: Response;
  try {
    response = await fetch(normalizeWorkerUrl(base) + path, {
      method,
      headers: {
        ...(body ? { "Content-Type": "application/json" } : {}),
        ...(options.key ? await signVaultAuthHeaders(options.key, method, path, body) : {}),
      },
      ...(body ? { body } : {}),
      redirect: "error",
      signal: AbortSignal.timeout(options.timeoutMs ?? 8_000),
    });
  } catch {
    throw new Error("Couldn’t reach the vault Coordinator.");
  }
  const parsed: unknown = await response.json().catch(() => null);
  const json = (parsed && typeof parsed === "object" ? parsed : {}) as Json;
  if (!response.ok) {
    const code = String(json.error_code ?? json.error ?? `http_${response.status}`);
    const detail = typeof json.detail === "string" ? json.detail : `HTTP ${response.status}`;
    throw new VaultServiceError(serviceMessages[code] ?? detail, response.status, code, json);
  }
  return json;
}

/** Rough time between ledgers, for countdowns and expiry estimates. */
export const LEDGER_MS = 5_000;

export function integer(value: unknown, name: string): bigint {
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return BigInt(value);
  if (typeof value === "string" && /^\d{1,39}$/.test(value)) return BigInt(value);
  throw new Error(`The Coordinator sent an invalid ${name}.`);
}
const ledger = (value: unknown, name: string) => Number(integer(value, name));
const hex = (value: unknown) => String(value ?? "").toLowerCase();

export interface VaultServiceInfo {
  vaultContractId: string;
  opmlJudgeId: string;
  leaseSignerPkHex: string;
  networkIdHex: string;
  defaultLeaseStroops: bigint;
  /** The most one lease may hold. Missing means the default. */
  maxLeaseStroops?: bigint;
  /** The token the Coordinator leases in. Null from a Coordinator older than the move to USDC. */
  tokenContractId: string | null;
}

export async function fetchVaultInfo(coordinatorUrl: string): Promise<VaultServiceInfo> {
  const json = await call(coordinatorUrl, "GET", "/api/vault/info");
  if (json.protocol !== "starcast-mpp-vault" || json.protocol_version !== 1)
    throw new Error("The Coordinator uses an unsupported vault protocol.");
  return {
    vaultContractId: String(json.vault_contract_id),
    opmlJudgeId: String(json.opml_judge_id),
    leaseSignerPkHex: hex(json.lease_signer_pk_hex),
    networkIdHex: hex(json.network_id_hex),
    defaultLeaseStroops: integer(json.default_lease_stroops, "lease size"),
    ...(json.max_lease_stroops === undefined
      ? {}
      : { maxLeaseStroops: integer(json.max_lease_stroops, "lease limit") }),
    tokenContractId:
      typeof json.token_contract_id === "string" && json.token_contract_id.trim()
        ? json.token_contract_id.trim()
        : null,
  };
}

export interface HostLease {
  leaseId: bigint;
  provider: string;
  providerUrl: string;
  tier: ChannelTier;
  cap: bigint;
  /** What the lease still holds back from a withdrawal. */
  locked: bigint;
  expiryLedger: number;
  unlockLedger: number;
  /** Signed by the provider when it released the lease. The Coordinator may keep more locked. */
  finalAmount?: bigint;
}

function hostLeases(value: unknown): HostLease[] {
  if (!Array.isArray(value)) return [];
  return value.map((item: Json) => ({
    leaseId: integer(item.lease_id, "lease ID"),
    provider: String(item.provider),
    providerUrl: String(item.provider_url ?? ""),
    tier: item.tier === "unverified_relay" ? "UnverifiedRelay" : "OpmlVerified",
    cap: integer(item.cap_stroops, "lease cap"),
    locked: integer(item.locked_stroops, "locked amount"),
    expiryLedger: ledger(item.expiry_ledger, "lease expiry"),
    unlockLedger: ledger(item.unlock_ledger, "unlock ledger"),
    finalAmount:
      item.final_amount_stroops == null
        ? undefined
        : integer(item.final_amount_stroops, "final amount"),
  }));
}

export interface VaultServiceState {
  withdrawableNow: bigint;
  currentLedger: number;
  leases: HostLease[];
}

export async function fetchVaultState(
  coordinatorUrl: string,
  key: Keypair,
  vaultId: bigint,
): Promise<VaultServiceState> {
  const json = await call(coordinatorUrl, "GET", `/api/vault/${vaultId}/state`, { key });
  if (integer(json.vault_id, "vault ID") !== vaultId)
    throw new Error("The Coordinator answered for a different vault.");
  return {
    withdrawableNow: integer(json.withdrawable_now, "withdrawable balance"),
    currentLedger: ledger(json.current_ledger, "ledger"),
    leases: hostLeases(json.active_leases),
  };
}

export interface LeaseTicket extends LeaseTerms {
  routerPkHex: string;
  routerSigHex: string;
}

export interface VaultTrust {
  domain: VaultDomain;
  /** Read from the contract, never from the Coordinator. */
  onChain: VaultConfigRecord;
}

/** Same rule as the contract's `check_router_signer`: a rotated-out key works only until its last ledger. */
function isRouterKey(onChain: VaultConfigRecord, publicKeyHex: string, reportedLedger = 0) {
  if (publicKeyHex === onChain.leaseSignerPkHex) return true;
  // The Coordinator can only move this forward, so it can't keep an expired key alive.
  const elapsed = Math.floor((Date.now() - onChain.readAt) / LEDGER_MS);
  const now = Math.max(onChain.ledger + elapsed, reportedLedger);
  return (
    publicKeyHex === onChain.prevLeaseSignerPkHex &&
    !/^0*$/.test(publicKeyHex) &&
    now <= onChain.prevSignerValidUntil
  );
}

/** Fails unless the Coordinator serves exactly this contract, network and Router key. */
export function checkVaultInfo(info: VaultServiceInfo, { domain, onChain }: VaultTrust) {
  if (
    info.vaultContractId !== domain.vaultContractId ||
    info.networkIdHex !== getNetworkIdHex(domain.networkPassphrase)
  )
    throw new Error("The Coordinator serves a different vault contract. No payment was sent.");
  if (!isRouterKey(onChain, info.leaseSignerPkHex))
    throw new Error("The vault contract does not recognize this Coordinator’s key. No payment was sent.");
}

/** Requests a lease and returns it only if the contract would accept the Router's signature. */
export async function requestVaultLease(
  coordinatorUrl: string,
  key: Keypair,
  trust: VaultTrust,
  want: { provider: string; tier: ChannelTier; cap: bigint; providerUrl: string },
): Promise<{ ticket: LeaseTicket; currentLedger: number }> {
  const { domain, onChain } = trust;
  const json = await call(coordinatorUrl, "POST", "/api/vault/lease", {
    key,
    body: {
      vault_id: Number(domain.vaultId),
      provider: want.provider,
      tier: tierName(want.tier),
      requested_cap_stroops: Number(want.cap),
      provider_url: want.providerUrl,
    },
  });
  const ticket: LeaseTicket = {
    provider: want.provider,
    tier: want.tier,
    leaseId: integer(json.lease_id, "lease ID"),
    cap: integer(json.cap_stroops, "lease cap"),
    expiryLedger: ledger(json.expiry_ledger, "lease expiry"),
    routerPkHex: hex(json.router_signer_pk_hex),
    routerSigHex: hex(json.router_sig_hex),
  };
  const currentLedger = ledger(json.current_ledger, "ledger");
  if (
    integer(json.vault_id, "vault ID") !== domain.vaultId ||
    json.provider !== want.provider ||
    json.tier !== tierName(want.tier) ||
    json.vault_contract_id !== domain.vaultContractId ||
    ticket.cap <= 0n ||
    ticket.cap > want.cap ||
    !isRouterKey(onChain, ticket.routerPkHex, currentLedger) ||
    !(await verifyEd25519(
      await buildVaultLeasePreimage(domain, ticket),
      ticket.routerSigHex,
      ticket.routerPkHex,
    ))
  )
    throw new Error("The Coordinator sent a lease this vault would reject. No voucher was signed.");
  return { ticket, currentLedger };
}

/** The fields a gateway needs to check a lease for itself. */
export function leaseWire(domain: VaultDomain, lease: LeaseTicket) {
  return {
    vault_id: Number(domain.vaultId),
    vault_contract_id: domain.vaultContractId,
    provider: lease.provider,
    lease_id: Number(lease.leaseId),
    tier: tierName(lease.tier),
    cap_stroops: Number(lease.cap),
    expiry_ledger: lease.expiryLedger,
    router_signer_pk_hex: lease.routerPkHex,
    router_sig_hex: lease.routerSigHex,
  };
}

/**
 * Ends a lease early: the provider signs its final amount, and the Coordinator
 * frees the rest if it trusts that provider. Returns what was freed.
 */
export async function releaseVaultLease(
  coordinatorUrl: string,
  key: Keypair,
  domain: VaultDomain,
  lease: { provider: string; leaseId: bigint; workerUrl: string; ticket?: LeaseTicket },
  timeoutMs = 2_500,
): Promise<bigint> {
  const release = await call(lease.workerUrl, "POST", "/api/mpp/lease/release", {
    key,
    timeoutMs,
    body: {
      vault_id: Number(domain.vaultId),
      lease_id: Number(lease.leaseId),
      client_ed25519_pk_hex: getKeypairEd25519PkHex(key),
      // A gateway that never streamed on this lease needs the ticket as proof that it exists.
      ...(lease.ticket ? { vault_lease: leaseWire(domain, lease.ticket) } : {}),
    },
  });
  const json = await call(coordinatorUrl, "POST", "/api/vault/lease/release", {
    timeoutMs,
    body: {
      vault_id: Number(domain.vaultId),
      provider: lease.provider,
      lease_id: Number(lease.leaseId),
      final_amount_stroops: Number(integer(release.final_amount_stroops, "final amount")),
      provider_ed25519_pk_hex: hex(release.provider_ed25519_pk_hex),
      release_sig_hex: hex(release.release_sig_hex),
    },
  });
  return integer(json.freed_stroops, "freed amount");
}

export interface WithdrawTicket extends WithdrawTerms {
  routerPkHex: string;
  routerSigHex: string;
}

export interface WithdrawQuote {
  /** Missing when every coin is still reserved by a lease. */
  ticket?: WithdrawTicket;
  lockedLeases: HostLease[];
  currentLedger: number;
}

export async function prepareVaultWithdraw(
  coordinatorUrl: string,
  key: Keypair,
  trust: VaultTrust,
  amount?: bigint,
): Promise<WithdrawQuote> {
  const { domain, onChain } = trust;
  let json: Json;
  try {
    json = await call(coordinatorUrl, "POST", "/api/vault/prepare-withdraw", {
      key,
      body: {
        vault_id: Number(domain.vaultId),
        ...(amount === undefined ? {} : { requested_amount_stroops: Number(amount) }),
      },
    });
  } catch (error) {
    if (error instanceof VaultServiceError && error.code === "nothing_withdrawable")
      return {
        lockedLeases: hostLeases(error.body.locked_leases),
        currentLedger: ledger(error.body.current_ledger, "ledger"),
      };
    throw error;
  }
  const ticket: WithdrawTicket = {
    withdrawNonce: integer(json.withdraw_nonce, "withdrawal nonce"),
    maxWithdrawAmount: integer(json.max_withdraw_amount, "withdrawal amount"),
    expiryLedger: ledger(json.expiry_ledger, "ticket expiry"),
    routerPkHex: hex(json.router_signer_pk_hex),
    routerSigHex: hex(json.router_sig_hex),
  };
  const currentLedger = ledger(json.current_ledger, "ledger");
  if (
    integer(json.vault_id, "vault ID") !== domain.vaultId ||
    ticket.maxWithdrawAmount <= 0n ||
    !isRouterKey(onChain, ticket.routerPkHex, currentLedger) ||
    !(await verifyEd25519(
      buildVaultWithdrawPreimage(domain, ticket),
      ticket.routerSigHex,
      ticket.routerPkHex,
    ))
  )
    throw new Error("The Coordinator sent a withdrawal ticket this vault would reject.");
  return {
    ticket,
    lockedLeases: hostLeases(json.locked_leases),
    currentLedger,
  };
}
