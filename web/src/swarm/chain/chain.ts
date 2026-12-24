/**
 * The swarm's contract on Stellar: sends it transactions, reads what it knows and hears what happens.
 *
 * A page has two accounts, because one account can only send one transaction per ledger. The owner holds
 * the money. The courier sends what needs nobody's money, so a call or a proof never has to wait for a
 * payment.
 */
import type { Asset, rpc, xdr } from "@stellar/stellar-sdk";
import { type StellarSdkModule, loadStellarSdk } from "../../lib/stellarSdk.ts";
import { HISTORY } from "../link/board.ts";
import { hex } from "../protocol.ts";
import { Contract, ask, orNull } from "./contract.ts";
import { type Happened, type Loss, readEvent } from "./events.ts";
import type { Network } from "./network.ts";
import { type Access, type Receipt, Sender, holdings, patiently } from "./sender.ts";

/** What was decided when the contract was created. */
export interface Setup {
  /** The contract of the asset that everybody is paid in. */
  token: string;
  window: number;
  turn: number;
  bond: bigint;
}

/** What the contract knows about a device. */
export interface DeviceRecord {
  /** All that it can lose. */
  funds: bigint;
  /** What it asked for, for which address, and the first ledger at which that gets it. */
  leaving: bigint;
  leaving_to: string | null;
  leaving_from: number;
  leaves: bigint;
  /** What it has promised for answers to contracts. Nobody else can count on that part of its funds. */
  behind: bigint;
  /** Open disputes against it, and the last ledger at which its funds are bound by them or by an answer. */
  disputes: number;
  bound_until: number;
  /** It got a number wrong, or it did not answer in a dispute, and the ledger at which that was clear. */
  caught: boolean;
  caught_at: number;
}

export interface SessionRecord {
  buyer: string;
  key: Uint8Array | null;
  /** The fingerprint of the model that a question is for. */
  model: Uint8Array | null;
  left: bigint;
  /** Set once the session is over. */
  refund_from: number | null;
}

export interface DisputeRecord {
  accuser: string;
  device: Uint8Array;
  session: bigint;
  lo: number;
  hi: number;
  position: number;
  work: Uint8Array;
  /** Whose turn it is: the device shows its lists, the accuser points at a row, the device shows it, and then comes the proof. */
  step: [name: "Lists" | "Point" | "Row" | "Proof", ...more: unknown[]];
  /** The last ledger for this step. */
  deadline: number;
}

/** What a contract asks the swarm. */
export interface QuestionRecord {
  prompt: number[];
  /** The most tokens of an answer, and the one that ends it early. */
  words: number;
  stop: number;
  /** What every device behind an answer has to put down, and what they get for it together. */
  stake: bigint;
  reward: bigint;
  /** The contract that wants to hear the answer. */
  reply_to: string | null;
}

export interface AnswerRecord {
  tokens: number[];
  /** The ledger at which it came in. */
  posted: number;
  shares: { device: Uint8Array; layers: number; final_from: number }[];
  /** Its devices have their reward, and the contract that asked has heard it. */
  paid: boolean;
  told: boolean;
}

/** Something that one device tells another, or everybody. */
export interface Note {
  /** 32 bytes. */
  to: Uint8Array;
  data: Uint8Array;
}

export interface Options {
  /** The secret bytes of the two accounts. */
  owner: Uint8Array;
  courier: Uint8Array;
  /** Waits so many ms, also while the page is hidden. */
  sleep(ms: number): Promise<void>;
}

/** Most XLM to pay for one USDC. */
const DEAR = 5n;
/** Events per request. */
const PAGE = 1_000;
/** Between two looks for a ledger that is due, and after a failed one, in ms. */
const LOOK = 700;
const REST = 3_000;
/** So often to look for a new account. */
const LOOKS = 40;
/** After so many ledgers, only their pace counts. A network can stand still, but never needs longer for one, in s. */
const LATELY = 10;
const SLOWEST = 6;

export class Chain {
  readonly network: Network;
  readonly setup: Setup;
  /** The 32 bytes that every signature names: the network's and the contract's. */
  readonly networkId: Uint8Array;
  readonly contractId: Uint8Array;
  /**
   * The newest ledger that this page knows of, when it closed, and when the page heard of it. That is by
   * the clock on the wall, because `performance.now()` stands still while a computer sleeps.
   */
  ledger: number;
  #closed: number;
  #heard = Date.now();
  /** Whether the last look at the ledger worked. */
  isReachable = true;
  /** Called at every new ledger, and when the network cannot be reached any more. */
  onledger: () => void = () => undefined;
  /** Waits so many ms, also while the page is hidden. */
  readonly sleep: Options["sleep"];

  readonly sdk: StellarSdkModule;
  readonly #access: Access;
  readonly #server: rpc.Server;
  readonly #swarm: Contract;
  readonly #asset: Asset;
  readonly #owner: Sender;
  readonly #courier: Sender;
  readonly #listeners = new Set<(event: Happened) => void>();
  /** What happened in the last `HISTORY` seconds. */
  #recent: Happened[] = [];
  #cursor: string | null = null;
  #start = 0;
  /** Seconds between two ledgers. */
  pace = 5;
  #isOver = false;

  private constructor(network: Network, access: Access, setup: Setup, options: Options) {
    const { sdk, server } = access;
    this.network = network;
    this.setup = setup;
    this.networkId = sdk.hash(network.passphrase);
    this.contractId = sdk.StrKey.decodeContract(network.contract);
    this.ledger = 0;
    this.#closed = Date.now() / 1000;
    this.sdk = sdk;
    this.#access = access;
    this.#server = server;
    this.#asset = new sdk.Asset(network.asset.code, network.asset.issuer);
    this.sleep = options.sleep;
    const desk = { ...access, now: () => this.now() };
    this.#owner = new Sender(desk, options.owner);
    this.#courier = new Sender(desk, options.courier);
    this.#swarm = this.contractAt(network.contract);
  }

  static async open(network: Network, options: Options): Promise<Chain> {
    const sdk = await loadStellarSdk();
    const allowHttp = /^http:\/\/(localhost|127\.0\.0\.1)\b/.test(network.rpc);
    const server = new sdk.rpc.Server(network.rpc, { allowHttp, timeout: 20_000 });
    const access = { sdk, server, passphrase: network.passphrase, sleep: options.sleep };
    const chain = new Chain(network, access, await ask<Setup>(access, network.contract, "setup"), options);
    if (chain.#asset.contractId(network.passphrase) !== chain.setup.token) {
      throw new Error("The contract pays in something else than this page does.");
    }
    await patiently(access, () => chain.#begin());
    void chain.#follow();
    return chain;
  }

  /** The address of the account that holds this page's money. */
  get address(): string {
    return this.#owner.address;
  }

  /** The same contract for two other accounts. It does not listen, so `watch` tells nothing. */
  as(owner: Uint8Array, courier: Uint8Array): Chain {
    const chain = new Chain(this.network, this.#access, this.setup, { owner, courier, sleep: this.sleep });
    chain.ledger = this.ledger;
    chain.pace = this.pace;
    chain.#closed = this.#closed;
    chain.#heard = this.#heard;
    return chain;
  }

  /** Another contract, for the same two accounts. */
  contractAt(address: string): Contract {
    return new Contract(address, this.#access, this.#owner, this.#courier);
  }

  /** Seconds since 1970 by the ledger's clock. */
  now(): number {
    return this.#closed + (Date.now() - this.#heard) / 1000;
  }

  close(): void {
    this.#isOver = true;
  }

  /** Where people can look at a transaction. */
  linkTo(hash: string): string | null {
    return this.network.explorer && this.network.explorer + hash;
  }

  // ------------------------------------------------------------------ what happens

  /** Hands out what happened in the last `HISTORY` seconds, then all that happens until the returned function is called. */
  watch(listener: (event: Happened) => void): () => void {
    const missed = this.#recent;
    this.#listeners.add(listener);
    queueMicrotask(() => missed.forEach((event) => this.#listeners.has(listener) && listener(event)));
    return () => this.#listeners.delete(listener);
  }

  /** When a ledger will have ended, in ms since 1970. */
  timeOf(ledger: number): number {
    return Date.now() + 1000 * Math.max(0, (ledger - this.ledger + 1) * this.pace);
  }

  /** When an earlier ledger ended, in ms since 1970. */
  timeSince(ledger: number): number {
    return Date.now() - 1000 * (this.now() - this.#closed + (this.ledger - ledger) * this.pace);
  }

  /** Finds the ledger of `HISTORY` seconds ago. */
  async #begin(): Promise<void> {
    const { sequence } = await this.#server.getLatestLedger();
    const now = await this.#server.getEvents({ startLedger: sequence, filters: this.#filters, limit: 1 });
    const { oldestLedger, oldestLedgerCloseTime, latestLedger, latestLedgerCloseTime } = now;
    const closed = Number(latestLedgerCloseTime);
    if (latestLedger > oldestLedger) {
      this.pace = Math.min(SLOWEST, (closed - Number(oldestLedgerCloseTime)) / (latestLedger - oldestLedger));
    }
    this.#hear(latestLedger, closed);
    this.#start = Math.max(oldestLedger, latestLedger - Math.ceil(HISTORY / Math.max(this.pace, 0.1)));
  }

  get #filters(): rpc.Api.EventFilter[] {
    const { contract, dares } = this.network;
    return [{ type: "contract", contractIds: dares ? [contract, dares] : [contract] }];
  }

  async #follow(): Promise<void> {
    while (!this.#isOver) {
      const before = this.ledger;
      const isFine = await this.#look().then(
        () => true,
        () => false,
      );
      if (this.#isOver) return;
      const isNews = this.ledger > before || isFine !== this.isReachable;
      this.isReachable = isFine;
      if (isNews) this.onledger();
      // Right after a ledger there is nothing to see until the next one is due.
      const due = 1000 * this.pace - (Date.now() - this.#heard);
      await this.sleep(isFine ? Math.max(LOOK, due) : REST);
    }
  }

  async #look(): Promise<void> {
    for (let isMore = true; isMore; ) {
      const from = this.#cursor === null ? { startLedger: this.#start } : { cursor: this.#cursor };
      const { events, cursor, latestLedger, latestLedgerCloseTime } = await this.#server.getEvents({
        ...from,
        filters: this.#filters,
        limit: PAGE,
      });
      this.#cursor = cursor;
      this.#hear(latestLedger, Number(latestLedgerCloseTime));
      isMore = events.length === PAGE;
      const news = events.map((event) => readEvent(this.sdk, event)).filter((event) => event !== null);
      this.#recent = [...this.#recent, ...news].filter(({ at }) => at > this.now() - HISTORY);
      for (const event of news) for (const listener of [...this.#listeners]) listener(event);
    }
  }

  #hear(ledger: number, closed: number): void {
    const more = ledger - this.ledger;
    if (more <= 0) return;
    if (this.ledger > 0) {
      const pace = Math.min(SLOWEST, (closed - this.#closed) / more);
      this.pace += Math.min(1, more / LATELY) * (pace - this.pace);
    }
    this.ledger = ledger;
    this.#closed = closed;
    this.#heard = Date.now();
  }

  // ------------------------------------------------------------------ accounts

  /** Makes sure that the courier can send something. */
  openCourier(): Promise<void> {
    return this.#open(this.#courier);
  }

  /** Whether the courier can send something, and the owner has so many units of USDC. */
  async isStocked(units: bigint): Promise<boolean> {
    const [owner, courier] = await Promise.all([this.#owner, this.#courier].map((one) => one.holds(this.#asset)));
    return courier.exists && (owner.units ?? 0n) >= units;
  }

  /** Makes sure that the owner has so many units of USDC. If not, it buys `more` with test XLM. */
  async stock(units: bigint, more = 2n * units): Promise<void> {
    await this.#open(this.#owner);
    const { Asset, Operation } = this.sdk;
    const { units: held } = await this.#owner.holds(this.#asset);
    if (held !== null && held >= units) return;
    const operations = held === null ? [Operation.changeTrust({ asset: this.#asset })] : [];
    operations.push(
      Operation.pathPaymentStrictReceive({
        sendAsset: Asset.native(),
        sendMax: decimal(more * DEAR),
        destination: this.#owner.address,
        destAsset: this.#asset,
        destAmount: decimal(more),
        path: [],
      }),
    );
    await this.#owner.send(...operations);
  }

  async #open(account: Sender): Promise<void> {
    const exists = async () => (await account.holds(this.#asset)).exists;
    for (let looks = 0; looks < LOOKS; looks++) {
      if (await exists()) return;
      // It says no if the account was opened a moment ago, which does not matter, or if too many ask at once.
      if (looks % 5 === 0) await fetch(`${this.network.friendbot}?addr=${account.address}`).catch(() => undefined);
      else await this.sleep(LOOK);
    }
    throw new Error("Stellar's test network has no money for new accounts right now.");
  }

  // ------------------------------------------------------------------ what the contract does

  /** Pays into a new session and returns its number. `key` signs the lists that pay the devices. */
  async start(key: Uint8Array, deposit: bigint): Promise<bigint> {
    const { address, bytes, i128 } = this.#swarm.values;
    const { value } = await this.#swarm.callAsOwner("start", address(this.address), bytes(key), i128(deposit));
    return value as bigint;
  }

  add(session: bigint, amount: bigint): Promise<Receipt> {
    const { address, i128, u64 } = this.#swarm.values;
    return this.#swarm.callAsOwner("add", u64(session), address(this.address), i128(amount));
  }

  /** Puts down something for each of these devices. */
  stake(stakes: readonly { device: Uint8Array; amount: bigint }[]): Promise<Receipt> {
    const { address, bytes, i128, list } = this.#swarm.values;
    const items = stakes.map(({ device, amount }) => list([bytes(device), i128(amount)]));
    return this.#swarm.callAsOwner("stake", address(this.address), list(items));
  }

  /** Pays everybody in a signed list. */
  pay(
    session: bigint,
    number: bigint,
    totals: readonly { device: Uint8Array; total: bigint }[],
    signature: Uint8Array,
  ): Promise<Receipt> {
    const { bytes, i128, list, u64 } = this.#swarm.values;
    const items = totals.map(({ device, total }) => list([bytes(device), i128(total)]));
    return this.#swarm.call("pay", u64(session), u64(number), list(items), bytes(signature));
  }

  /** Shows the contract that a device was wrong. It works the number out itself before it takes the stake. */
  async prove(finder: Uint8Array, evidence: Uint8Array): Promise<{ loss: Loss; hash: string }> {
    const { bytes } = this.#swarm.values;
    const { value, hash } = await this.#swarm.call("prove", bytes(finder), bytes(evidence));
    return { loss: value as Loss, hash };
  }

  /**
   * Makes a device show what it signed, and returns the number of the dispute. See `Liar.claim`. The owner
   * puts down a bond, and loses it by not going on after the device has answered: half of it goes to the
   * device, and half is destroyed.
   */
  async accuse(claim: Uint8Array): Promise<bigint> {
    const { address, bytes } = this.#swarm.values;
    const { value } = await this.#swarm.callAsOwner("accuse", address(this.address), bytes(claim));
    return value as bigint;
  }

  /** Shows what a dispute asks for. */
  show(dispute: bigint, shown: Uint8Array): Promise<Receipt> {
    const { bytes, u64 } = this.#swarm.values;
    return this.#swarm.call("show", u64(dispute), bytes(shown));
  }

  /** Asks for the row behind an entry that differs. Only who accused may do that. */
  point(dispute: bigint, layer: number, place: number): Promise<Receipt> {
    const { u32, u64 } = this.#swarm.values;
    return this.#swarm.callAsOwner("point", u64(dispute), u32(layer), u32(place));
  }

  /** Ends a dispute in which somebody missed a deadline. Returns what a silent device lost, or null. */
  async late(dispute: bigint): Promise<{ loss: Loss | null; hash: string }> {
    const { value, hash } = await this.#swarm.call("late", this.#swarm.values.u64(dispute));
    return { loss: (value as Loss | null) ?? null, hash };
  }

  /** Answers a question of a contract. See `Asker.solve`. */
  answer(question: bigint, answer: Uint8Array): Promise<Receipt> {
    const { bytes, u64 } = this.#swarm.values;
    return this.#swarm.call("answer", u64(question), bytes(answer));
  }

  /** Pays for an answer that is final, and tells it to the contract that asked. */
  settle(question: bigint): Promise<Receipt> {
    const { flag, u64 } = this.#swarm.values;
    return this.#swarm.call("settle", u64(question), flag(true));
  }

  question(id: bigint): Promise<QuestionRecord | null> {
    return this.#swarm.read<QuestionRecord>("question", this.#swarm.values.u64(id)).catch(orNull);
  }

  /** Null if nobody has answered yet. */
  answerTo(question: bigint): Promise<AnswerRecord | null> {
    return this.#swarm.read("answer_to", this.#swarm.values.u64(question));
  }

  /**
   * What one of the devices behind an answer has signed, by its place in `shares`. It is the start of an
   * accusation. Null once nobody can take the answer back any more.
   */
  signed(question: bigint, part: number): Promise<Uint8Array | null> {
    const { u32, u64 } = this.#swarm.values;
    return this.#swarm.read("signed", u64(question), u32(part));
  }

  /** Leaves notes for others. Nothing of it is stored, but everybody hears it. */
  say(room: Uint8Array, posts: readonly Note[]): Promise<Receipt> {
    return this.#courier.send(this.#say(room, posts));
  }

  /**
   * Gets notes ready that can go out while the page is closed, when nothing can be signed any more. The
   * returned function sends them, until `until` in seconds by the ledger's clock.
   */
  async prepare(room: Uint8Array, posts: readonly Note[], until: number): Promise<() => void> {
    const write = async (sender: Sender) => {
      const transaction = await sender.prepare(this.#say(room, posts), until);
      return JSON.stringify({ jsonrpc: "2.0", id: 1, method: "sendTransaction", params: { transaction } });
    };
    // Perhaps the owner has no account yet.
    const [first, second = first] = await Promise.all([
      write(this.#courier),
      write(this.#owner).catch(() => undefined),
    ]);
    const headers = { "content-type": "application/json" };
    return () => {
      // Stellar takes no transaction of an account that has another one on its way.
      const body = this.#courier.busy > 0 ? second : first;
      // Nobody is there any more to hear whether it worked.
      void fetch(this.network.rpc, { method: "POST", headers, body, keepalive: true }).catch(() => undefined);
    };
  }

  #say(room: Uint8Array, posts: readonly Note[]): xdr.Operation {
    const { bytes, list } = this.#swarm.values;
    const items = posts.map(({ to, data }) => list([bytes(to), bytes(data)]));
    return this.#swarm.calling("say", bytes(room), list(items));
  }

  /** What a device signs to get its money out to an address. */
  leavingMessage(leaves: bigint, to: string): Uint8Array {
    const { Address, hash } = this.sdk;
    const number = new Uint8Array(new BigUint64Array([leaves]).buffer);
    const who = hash(new Address(to).toScVal().toXDR());
    const parts = [new TextEncoder().encode("starcast-swarm-w"), this.networkId, this.contractId, number, who];
    return Uint8Array.from(parts.flatMap((part) => [...part]));
  }

  /** Asks for all that a device has. The address gets it with `take`, `window` ledgers later. */
  leave(device: Uint8Array, to: string, signature: Uint8Array): Promise<Receipt> {
    const { address, bytes } = this.#swarm.values;
    return this.#swarm.call("leave", bytes(device), address(to), bytes(signature));
  }

  /** What is in the way of sending somebody so many units of USDC, in words for people. Null if nothing is. */
  async whyNotTo(to: string, units: bigint): Promise<string | null> {
    const { Address, StrKey, xdr } = this.sdk;
    if (StrKey.isValidEd25519SecretSeed(to)) return "This is a secret key. Never paste it anywhere. Your address begins with G.";
    if (StrKey.isValidContract(to)) {
      if (to === this.network.contract || to === this.setup.token) {
        return "This address belongs to the swarm, and the money would be lost. Take the one from your wallet.";
      }
      const contract = new Address(to).toScAddress();
      const key = xdr.ScVal.scvLedgerKeyContractInstance();
      const durability = xdr.ContractDataDurability.persistent;
      const place = xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData({ contract, key, durability }));
      const { entries } = await this.#server.getLedgerEntries(place);
      return entries.length > 0 ? null : "There is nothing at this address on Stellar’s test network. Take the one from your wallet.";
    }
    if (!StrKey.isValidEd25519PublicKey(to)) return "This is not a Stellar address. Yours begins with G and has 56 characters.";
    const { exists, units: held, room } = await holdings(this.#access, to, this.#asset);
    if (!exists) return "This account is not on Stellar’s test network yet. Open it in your wallet, then try again.";
    if (held === null) {
      const { issuer } = this.network.asset;
      const who = `${issuer.slice(0, 4)}…${issuer.slice(-4)}`;
      return `This account cannot hold this USDC yet. Add it in your wallet (its issuer is ${who}), then try again.`;
    }
    return room >= units ? null : "This account cannot take in that much USDC. Raise its limit in your wallet, then try again.";
  }

  take(device: Uint8Array): Promise<Receipt> {
    return this.#swarm.call("take", this.#swarm.values.bytes(device));
  }

  device(key: Uint8Array): Promise<DeviceRecord> {
    return this.#swarm.read("device", this.#swarm.values.bytes(key));
  }

  /** The devices of these that the contract knows, by their keys in hex. */
  async devices(keys: readonly Uint8Array[]): Promise<Map<string, DeviceRecord>> {
    const { bytes, list, symbol } = this.#swarm.values;
    const places = keys.map((device) => list([symbol("Device"), bytes(device)]));
    const found = await this.#swarm.entries<[name: string, device: Uint8Array], DeviceRecord>(places);
    return new Map(found.map(([[, device], record]) => [hex(device), record]));
  }

  /** Null if there is no such session. */
  session(id: bigint): Promise<SessionRecord | null> {
    return this.#swarm.read<SessionRecord>("session", this.#swarm.values.u64(id)).catch(orNull);
  }

  /** Units that a device has got out of a session so far. */
  paid(session: bigint, device: Uint8Array): Promise<bigint> {
    const { bytes, u64 } = this.#swarm.values;
    return this.#swarm.read("paid", u64(session), bytes(device));
  }

  dispute(id: bigint): Promise<DisputeRecord | null> {
    return this.#swarm.read<DisputeRecord>("dispute", this.#swarm.values.u64(id)).catch(orNull);
  }

  /** What a device has shown in a dispute so far: the bytes behind its work hash, then those of one row. */
  shown(dispute: bigint): Promise<Uint8Array[]> {
    return this.#swarm.read("shown", this.#swarm.values.u64(dispute));
  }
}

/** Units as an amount with seven decimals. */
function decimal(units: bigint): string {
  return `${units / 10_000_000n}.${`${units % 10_000_000n}`.padStart(7, "0")}`;
}
