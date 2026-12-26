/**
 * Gives new visitors a little Testnet USDC, so that they can try a chat at once.
 *
 * Every payment is signed for Testnet, so not even a wrong Horizon URL can make it spend real money.
 * The limits are kept in memory and start anew with the process.
 */

import { readFileSync, statSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { isIP } from "node:net";
import {
  ValidationError,
  bytesToHex,
  optional,
  readArray,
  readBaseUrl,
  readDecimal,
  readRecord,
  readString,
} from "@starcast/protocol";
import {
  Account,
  Asset,
  Keypair,
  Networks,
  Operation,
  StrKey,
  TransactionBuilder,
} from "@stellar/stellar-sdk";

const USDC = "USDC";
const STROOPS_PER_USDC = 10_000_000n;
/** Circle's. */
export const TESTNET_USDC_ISSUER = "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";
export const TESTNET_HORIZON_URL = "https://horizon-testnet.stellar.org";
const DEFAULT_DRIP_STROOPS = 2_500_000n;
const MAX_DRIP_STROOPS = STROOPS_PER_USDC;
const DEFAULT_DAILY_CAP_STROOPS = 15n * STROOPS_PER_USDC;
/** Who has this much can try a chat already. */
const ENOUGH_STROOPS = 2_000_000n;

const DAY_MS = 24 * 60 * 60_000;
const MAX_DRIPS_PER_IP = 3;
/** Addresses, and as many IPs, to remember for a day. */
const MAX_TRACKED = 10_000;
/** Payments go out one by one, about one per ledger. */
const MAX_PENDING = 16;

const MAX_FEE_STROOPS = "10000";
const PAYMENT_VALID_SEC = 30;
const READ_TIMEOUT_MS = 10_000;
/** Longer than a payment is valid, so that one without an answer can no longer take a later one's place. */
const SUBMIT_TIMEOUT_MS = 40_000;
const MAX_BALANCES = 10_000;
const MAX_I64 = (1n << 63n) - 1n;

export interface FaucetAccount {
  sequence: bigint;
  /** What it holds of issued assets. An entry with zero is a trustline all the same. */
  balances: { code: string; issuer: string; stroops: bigint }[];
}

/** What the faucet needs from the ledger. */
export interface FaucetLedger {
  /** Null if there is no such account. */
  account(address: string): Promise<FaucetAccount | null>;
  /**
   * Resolves when the transaction is on the ledger. Throws a `PaymentRefusedError` if it certainly
   * did not pay, and anything else if that is not known.
   */
  submit(transactionXdr: string): Promise<void>;
}

export class PaymentRefusedError extends Error {}

export interface TestnetFaucetOptions {
  /** Secret key (S...) of the account that pays. It needs Testnet USDC, and XLM for the fees. */
  secret: string;
  ledger: FaucetLedger;
  usdcIssuer?: string;
  dripStroops?: bigint;
  /** Most to give away in one UTC day. */
  dailyCapStroops?: bigint;
}

/** The answer of `POST /v1/testnet/faucet`. */
export interface DripResponse {
  ok: true;
  address: string;
  amount_usdc: string;
  tx_hash: string;
}

export class FaucetError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly retryAfterSec?: number,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

export class TestnetFaucet {
  /** The account that pays. */
  readonly address: string;
  readonly #keypair: Keypair;
  readonly #ledger: FaucetLedger;
  readonly #usdc: Asset;
  readonly #drip: bigint;
  readonly #dailyCap: bigint;
  /** When each address was paid in the last 24 hours. Like the two below, it counts payments on their way. */
  readonly #byAddress = new Map<string, number>();
  readonly #byIp = new Map<string, number[]>();
  #spentToday = 0n;
  #day = 0;
  /** Addresses whose request is not answered yet. */
  readonly #pending = new Set<string>();
  #lastPayment: Promise<unknown> = Promise.resolve();
  /** Of the last payment, if it is known to be on the ledger. Horizon can still show an older one. */
  #sequence = 0n;

  constructor(
    options: TestnetFaucetOptions,
    private readonly now: () => number,
    private readonly log: (message: string) => void,
  ) {
    if (!StrKey.isValidEd25519SecretSeed(options.secret)) {
      throw new Error("The Testnet faucet needs a Stellar secret key (S...)");
    }
    const issuer = options.usdcIssuer ?? TESTNET_USDC_ISSUER;
    if (!StrKey.isValidEd25519PublicKey(issuer)) {
      throw new ValidationError("The USDC issuer of the Testnet faucet must be a Stellar account (G...)");
    }
    this.#keypair = Keypair.fromSecret(options.secret);
    this.address = this.#keypair.publicKey();
    this.#ledger = options.ledger;
    this.#usdc = new Asset(USDC, issuer);
    this.#drip = options.dripStroops ?? DEFAULT_DRIP_STROOPS;
    this.#dailyCap = options.dailyCapStroops ?? DEFAULT_DAILY_CAP_STROOPS;
    if (this.#drip <= 0n || this.#drip > MAX_DRIP_STROOPS) {
      throw new ValidationError("The Testnet faucet must give more than 0 and at most 1 USDC at a time");
    }
    if (this.#dailyCap < this.#drip) {
      throw new ValidationError("The daily cap of the Testnet faucet is less than it gives at a time");
    }
  }

  async drip(body: unknown, ip: string): Promise<DripResponse> {
    const { address } = readRecord(body, "The body");
    // Not repeated in the message, as people paste their secret key by mistake.
    if (typeof address !== "string" || !StrKey.isValidEd25519PublicKey(address)) {
      throw new ValidationError("address must be a Stellar account (G...)");
    }
    // Before anything is awaited, or requests at the same time would all find the limits untouched.
    const release = this.#reserve(address, ip);
    this.#pending.add(address);
    try {
      await this.#checkRecipient(address);
      const txHash = await this.#inTurn(() => this.#pay(address));
      return { ok: true, address, amount_usdc: formatUsdc(this.#drip), tx_hash: txHash };
    } catch (err) {
      if (!(err instanceof UnconfirmedPaymentError)) release();
      throw err;
    } finally {
      this.#pending.delete(address);
    }
  }

  /** Counts a payment against every limit. Returns what takes it back if nothing was paid. */
  #reserve(address: string, ip: string): () => void {
    const now = this.now();
    this.#forget(now);
    if (this.#pending.has(address)) {
      throw new FaucetError(429, "drip_in_progress", "A payment to this account is on its way", 5);
    }
    if (this.#pending.size >= MAX_PENDING) {
      throw new FaucetError(503, "faucet_busy", "Too many people are asking right now", 10);
    }
    const tooMany = (code: string, message: string, until: number) =>
      new FaucetError(429, code, message, Math.max(Math.ceil((until - now) / 1_000), 1));
    const paidAt = this.#byAddress.get(address);
    if (paidAt !== undefined) {
      const message = "This account already got demo USDC in the last 24 hours";
      throw tooMany("address_limit", message, paidAt + DAY_MS);
    }
    const ipPaidAt = this.#byIp.get(ip) ?? [];
    if (ipPaidAt.length >= MAX_DRIPS_PER_IP) {
      const message = "Your network already got demo USDC several times in the last 24 hours";
      throw tooMany("ip_limit", message, ipPaidAt[0]! + DAY_MS);
    }
    const day = this.#day;
    // A full memory ends the day too: to forget somebody early would lift their limit.
    const isFull = this.#byAddress.size >= MAX_TRACKED || this.#byIp.size >= MAX_TRACKED;
    if (isFull || this.#spentToday + this.#drip > this.#dailyCap) {
      throw tooMany("daily_cap", "The faucet has given away all it has for today", (day + 1) * DAY_MS);
    }

    this.#byAddress.set(address, now);
    this.#byIp.set(ip, [...ipPaidAt, now]);
    this.#spentToday += this.#drip;
    return () => {
      this.#byAddress.delete(address);
      const others = this.#byIp.get(ip) ?? [];
      const own = others.indexOf(now);
      this.#setIp(ip, others.filter((_, i) => i !== own));
      if (this.#day === day) this.#spentToday -= this.#drip;
    };
  }

  #forget(now: number): void {
    const day = Math.floor(now / DAY_MS);
    if (day !== this.#day) {
      this.#day = day;
      this.#spentToday = 0n;
    }
    const isRecent = (paidAt: number) => now - paidAt < DAY_MS;
    for (const [address, paidAt] of this.#byAddress) if (!isRecent(paidAt)) this.#byAddress.delete(address);
    for (const [ip, paidAt] of this.#byIp) this.#setIp(ip, paidAt.filter(isRecent));
  }

  #setIp(ip: string, paidAt: number[]): void {
    if (paidAt.length > 0) this.#byIp.set(ip, paidAt);
    else this.#byIp.delete(ip);
  }

  async #checkRecipient(address: string): Promise<void> {
    const account = await this.#account(address);
    if (!account) {
      const message = "Fund the Testnet account with XLM via Friendbot first";
      throw new FaucetError(400, "account_not_funded", message);
    }
    const usdc = account.balances.find(
      ({ code, issuer }) => code === this.#usdc.code && issuer === this.#usdc.issuer,
    );
    if (!usdc) {
      const message = "Add the Testnet USDC trustline before requesting demo USDC";
      throw new FaucetError(400, "missing_usdc_trustline", message);
    }
    if (usdc.stroops >= ENOUGH_STROOPS || usdc.stroops >= this.#drip) {
      throw new FaucetError(409, "already_funded", "Account already holds enough Testnet USDC");
    }
  }

  async #account(address: string): Promise<FaucetAccount | null> {
    try {
      return await this.#ledger.account(address);
    } catch (err) {
      this.log(`The Testnet faucet cannot read an account: ${textOf(err)}`);
      throw new FaucetError(502, "horizon_unavailable", "Stellar Testnet does not answer. Try again later");
    }
  }

  /** Runs one after another: two payments built at the same time would get the same sequence number. */
  #inTurn<T>(run: () => Promise<T>): Promise<T> {
    const result = this.#lastPayment.then(run);
    this.#lastPayment = result.catch(() => {});
    return result;
  }

  async #pay(destination: string): Promise<string> {
    const own = await this.#account(this.address);
    if (!own) throw this.#cannotPay("its account does not exist");
    const sequence = own.sequence > this.#sequence ? own.sequence : this.#sequence;
    const payment = new TransactionBuilder(new Account(this.address, sequence.toString()), {
      fee: MAX_FEE_STROOPS,
      networkPassphrase: Networks.TESTNET,
    })
      .addOperation(Operation.payment({ destination, asset: this.#usdc, amount: formatUsdc(this.#drip) }))
      .setTimeout(PAYMENT_VALID_SEC)
      .build();
    payment.sign(this.#keypair);
    const txHash = bytesToHex(payment.hash());
    // Unless this one is known to have used its number, only the ledger can tell the next.
    this.#sequence = 0n;
    try {
      await this.#ledger.submit(payment.toXDR());
    } catch (err) {
      if (err instanceof PaymentRefusedError) throw this.#cannotPay(err.message);
      this.log(`The Testnet faucet does not know if ${txHash} was paid: ${textOf(err)}`);
      throw new UnconfirmedPaymentError(txHash);
    }
    this.#sequence = BigInt(payment.sequence);
    return txHash;
  }

  #cannotPay(reason: string): FaucetError {
    this.log(`WARNING: the Testnet faucet ${this.address} cannot pay: ${reason}`);
    return new FaucetError(503, "faucet_unavailable", "The faucet cannot pay right now. Try again later");
  }
}

/** It may still arrive, so it counts as paid. */
class UnconfirmedPaymentError extends FaucetError {
  constructor(txHash: string) {
    const message = "Stellar Testnet did not confirm the payment. Look at the balance in a minute";
    super(502, "payment_unconfirmed", message, undefined, { retryable: false, tx_hash: txHash });
  }
}

/** The ledger as Horizon shows it. */
export class HorizonFaucetLedger implements FaucetLedger {
  readonly #url: string;

  constructor(horizonUrl: string = TESTNET_HORIZON_URL) {
    this.#url = readBaseUrl(horizonUrl, "The Horizon URL", { allowLocal: true });
  }

  async account(address: string): Promise<FaucetAccount | null> {
    const response = await this.#fetch(`/accounts/${address}`, READ_TIMEOUT_MS);
    const body: unknown = await response.json().catch(() => null);
    if (response.status === 404) return null;
    if (!response.ok) throw new Error(`Horizon answered with HTTP ${response.status}`);
    const account = readRecord(body, "account");
    return {
      sequence: readDecimal(account.sequence, "account.sequence", MAX_I64),
      balances: readArray(account.balances, "account.balances", MAX_BALANCES).flatMap((value) => {
        const line = readRecord(value, "account.balances");
        // XLM and pool shares have no code.
        if (line.asset_code === undefined) return [];
        return {
          code: readString(line.asset_code, "asset_code"),
          issuer: readString(line.asset_issuer, "asset_issuer"),
          stroops: parseUsdc(line.balance, "balance"),
        };
      }),
    };
  }

  async submit(transactionXdr: string): Promise<void> {
    const response = await this.#fetch("/transactions", SUBMIT_TIMEOUT_MS, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ tx: transactionXdr }).toString(),
    });
    const body = (await response.json().catch(() => null)) as {
      successful?: unknown;
      title?: unknown;
      extras?: { result_codes?: unknown };
    } | null;
    if (response.ok && body?.successful === true) return;
    const reason = body?.extras?.result_codes ?? body?.title ?? null;
    const answer = `HTTP ${response.status} ${JSON.stringify(reason).slice(0, 200)}`;
    // Horizon gives up waiting with a 504, and the payment can still go through after that.
    const isRefused = response.status >= 400 && response.status < 500 && response.status !== 408;
    throw isRefused ? new PaymentRefusedError(answer) : new Error(answer);
  }

  #fetch(path: string, timeoutMs: number, init: RequestInit = {}): Promise<Response> {
    return fetch(this.#url + path, {
      ...init,
      headers: { accept: "application/json", "user-agent": "starcast-directory/1.0", ...init.headers },
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
  }
}

const SETTINGS = [
  "testnet-faucet-usdc-issuer",
  "testnet-faucet-horizon-url",
  "testnet-faucet-drip-usdc",
  "testnet-faucet-daily-cap-usdc",
] as const;

export type FaucetFlags = Partial<Record<(typeof SETTINGS)[number] | "testnet-faucet-secret-file", string>>;

/** The faucet that the command line asks for, if any. Its secret only ever comes from a private file. */
export function readFaucetOptions(flags: FaucetFlags, env: NodeJS.ProcessEnv): TestnetFaucetOptions | undefined {
  const path = flags["testnet-faucet-secret-file"] ?? env.STARCAST_TESTNET_FAUCET_SECRET_FILE;
  if (!path) {
    const unused = SETTINGS.find((name) => flags[name] !== undefined);
    if (unused) throw new Error(`--${unused} needs --testnet-faucet-secret-file`);
    return undefined;
  }
  if ((statSync(path).mode & 0o077) !== 0) {
    throw new Error(`${path} can be read by other users; run: chmod 600 ${path}`);
  }
  const usdc = (name: (typeof SETTINGS)[number]) => optional(flags[name], (v) => parseUsdc(v, `--${name}`));
  return {
    secret: readFileSync(path, "utf8").trim(),
    ledger: new HorizonFaucetLedger(flags["testnet-faucet-horizon-url"]),
    usdcIssuer: flags["testnet-faucet-usdc-issuer"] ?? TESTNET_USDC_ISSUER,
    dripStroops: usdc("testnet-faucet-drip-usdc") ?? DEFAULT_DRIP_STROOPS,
    dailyCapStroops: usdc("testnet-faucet-daily-cap-usdc") ?? DEFAULT_DAILY_CAP_STROOPS,
  };
}

/** Reads an amount such as "0.25" without the rounding of a float. */
export function parseUsdc(value: unknown, label: string): bigint {
  const match = typeof value === "string" ? /^(\d{1,12})(?:\.(\d{1,7}))?$/.exec(value) : null;
  if (!match) throw new ValidationError(`${label} must be an amount such as 0.25`);
  return BigInt(match[1]!) * STROOPS_PER_USDC + BigInt((match[2] ?? "").padEnd(7, "0"));
}

export function formatUsdc(stroops: bigint): string {
  const fraction = (stroops % STROOPS_PER_USDC).toString().padStart(7, "0").replace(/0+$/, "");
  return `${stroops / STROOPS_PER_USDC}${fraction && `.${fraction}`}`;
}

/**
 * Whose limit a request counts against. Only a proxy on this machine is believed when it names
 * somebody else, as everyone can send these headers.
 */
export function clientIp(request: IncomingMessage): string {
  const peer = unmapped(request.socket.remoteAddress ?? "");
  if (peer !== "::1" && !peer.startsWith("127.")) return networkOf(peer);
  for (const name of ["cf-connecting-ip", "x-forwarded-for"]) {
    const claimed = unmapped(String(request.headers[name] ?? "").split(",", 1)[0]!.trim());
    if (isIP(claimed)) return networkOf(claimed);
  }
  return peer;
}

/** An IPv4 address written as IPv6 is still the same one. */
const unmapped = (ip: string) => ip.replace(/^::ffff:(?=\d+\.)/i, "");

/** One home or server gets a whole /64 of IPv6 addresses, so that is what counts as one. */
function networkOf(ip: string): string {
  if (isIP(ip) !== 6) return ip;
  // A URL writes every address in one way: lower case, and no zeros in front.
  const { hostname } = new URL(`http://[${ip.split("%", 1)[0]}]`);
  const [start, end] = hostname.slice(1, -1).split("::").map((part) => (part ? part.split(":") : []));
  const zeros = Array<string>(8 - start!.length - (end?.length ?? 0)).fill("0");
  return `${[...start!, ...zeros, ...(end ?? [])].slice(0, 4).join(":")}::/64`;
}

const textOf = (err: unknown) => (err instanceof Error ? err.message : String(err));
