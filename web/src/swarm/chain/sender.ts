/** An account on Stellar that sends transactions, one after the other. */
import type { Keypair, Transaction, rpc, xdr } from "@stellar/stellar-sdk";
import type { StellarSdkModule } from "../../lib/stellarSdk.ts";
import { hex } from "../protocol.ts";

/**
 * The most to pay for a place in a ledger, in stroops. The network takes the going rate, usually 100. Every
 * new try offers more, so nobody can cheaply fill the ledgers until it is too late to object to something.
 */
const FEE = 100_000;
const MORE = 3;
/** Seconds in which a transaction has to get into a ledger. After that it never does. */
const VALID = 30;
/** What fails on the ledger has changed nothing, so it can be sent again. */
const TRIES = 5;
/** Between two looks for a transaction that is on its way, and before another try, in ms. */
const LOOK = 500;
const REST = 1_000;
/** So many looks in a row can go without an answer. That is about ten minutes. */
const LOOKS = 300;
/** Transactions that can still be sent before one that was signed for later. */
const AHEAD = 1_000n;
/** The flag of a trustline whose account may take in the asset. */
const AUTHORIZED = 1;

/** What a transaction led to. */
export interface Receipt {
  hash: string;
  ledger: number;
  /** What the contract returned. */
  value: unknown;
}

/** What it takes to reach the ledger. */
export interface Access {
  sdk: StellarSdkModule;
  server: rpc.Server;
  passphrase: string;
  /** Waits so many ms, also while the page is hidden. */
  sleep(ms: number): Promise<void>;
}

/** What an account needs besides. */
export interface Desk extends Access {
  /** Seconds since 1970 by the ledger's clock. */
  now(): number;
}

/** The contract said no. It would say so again. */
export class Refusal extends Error {
  /** A number of `contracts/starcast-swarm/src/error.rs`, or 0 if something else went wrong. */
  readonly code: number;

  constructor(why: string) {
    const code = Number(/Error\(Contract, #(\d+)\)/.exec(why)?.[1] ?? 0);
    super(code ? `The contract refused this (${code}).` : why.split("\n")[0]);
    this.name = "Refusal";
    this.code = code;
  }
}

/** Nobody can say any more whether a transaction got into a ledger. Another one could do the same thing twice. */
export class Unsure extends Error {
  constructor(hash: string) {
    super(`It is not known what became of a transaction: ${hash}.`);
    this.name = "Unsure";
  }
}

/** Tries something again if the network was too busy for it. */
export async function patiently<T>({ sleep }: Pick<Access, "sleep">, work: (tries: number) => Promise<T>): Promise<T> {
  for (let tries = 1; ; tries++) {
    try {
      return await work(tries);
    } catch (error) {
      if (error instanceof Refusal || error instanceof Unsure || tries === TRIES) throw error;
      await sleep(REST * tries);
    }
  }
}

/** What the ledger knows about an account. */
export interface Holdings {
  exists: boolean;
  /** How much of an asset it has. Null if it cannot hold any. */
  units: bigint | null;
  /** How much more of it can come in. */
  room: bigint;
}

export async function holdings(
  access: Access,
  address: string,
  asset: InstanceType<StellarSdkModule["Asset"]>,
): Promise<Holdings> {
  const { Keypair, xdr } = access.sdk;
  const accountId = Keypair.fromPublicKey(address).xdrAccountId();
  const keys = [
    xdr.LedgerKey.account(new xdr.LedgerKeyAccount({ accountId })),
    xdr.LedgerKey.trustline(new xdr.LedgerKeyTrustLine({ accountId, asset: asset.toTrustLineXDRObject() })),
  ];
  const { entries } = await patiently(access, () => access.server.getLedgerEntries(...keys));
  const exists = entries.some(({ val }) => val.type === "account");
  const line = entries.map(({ val }) => val).find((val) => val.type === "trustline");
  if (!line) return { exists, units: null, room: 0n };
  const { balance, flags, limit } = line.trustLine;
  const isAllowed = (flags & AUTHORIZED) !== 0;
  return { exists, units: BigInt(balance), room: isAllowed ? BigInt(limit) - BigInt(balance) : 0n };
}

interface Terms {
  fee?: number;
  since?: string;
}

export class Sender {
  readonly address: string;
  readonly #desk: Desk;
  readonly #keypair: Keypair;
  #turn: Promise<unknown> = Promise.resolve();
  /** Transactions that wait or are on their way. */
  busy = 0;

  constructor(desk: Desk, seed: Uint8Array) {
    this.#desk = desk;
    this.#keypair = desk.sdk.Keypair.fromRawEd25519Seed(seed);
    this.address = this.#keypair.publicKey();
  }

  holds(asset: InstanceType<StellarSdkModule["Asset"]>): Promise<Holdings> {
    return holdings(this.#desk, this.address, asset);
  }

  /** Sends some operations, and waits until they are on the ledger. */
  send(...operations: xdr.Operation[]): Promise<Receipt> {
    this.busy++;
    const sent = this.#turn.then(() => patiently(this.#desk, (tries) => this.#once(operations, FEE * MORE ** (tries - 1))));
    this.#turn = sent.catch(() => undefined).finally(() => this.busy--);
    return sent;
  }

  /**
   * Signs a transaction that somebody else may send at any time before `until`, or never. It does not get
   * in the way of what this account sends before that or after it. Returns it as text.
   */
  async prepare(operation: xdr.Operation, until: number): Promise<string> {
    const [account, prepare] = await Promise.all([
      this.#desk.server.getAccount(this.address),
      this.#simulate(this.#build([operation], "0", until)),
    ]);
    const now = BigInt(account.sequenceNumber());
    const transaction = prepare(this.#build([operation], `${now + AHEAD}`, until, { since: `${now}` }));
    transaction.sign(this.#keypair);
    return transaction.toXdr();
  }

  async #once(operations: xdr.Operation[], fee: number): Promise<Receipt> {
    const { server, now } = this.#desk;
    const until = Math.floor(now()) + VALID;
    const [account, prepare] = await Promise.all([
      server.getAccount(this.address),
      this.#simulate(this.#build(operations, "0", until)),
    ]);
    const transaction = prepare(this.#build(operations, account.sequenceNumber(), until, { fee }));
    transaction.sign(this.#keypair);
    // If only the answer gets lost, the transaction is on its way all the same.
    const sent = await server.sendTransaction(transaction).catch(() => null);
    if (sent?.status === "ERROR" || sent?.status === "TRY_AGAIN_LATER") {
      throw new Error(`Stellar did not take a transaction: ${sent.errorResult?.result.type ?? "it is busy"}.`);
    }
    return this.#outcome(hex(transaction.hash()), until);
  }

  /**
   * Waits until a transaction is on the ledger, or can never get there. Only Stellar can say which of the
   * two it is: this computer may have slept in the meantime, or lost its connection.
   */
  async #outcome(hash: string, until: number): Promise<Receipt> {
    const { sdk, server, sleep } = this.#desk;
    for (let silent = 0; silent < LOOKS; ) {
      await sleep(silent > 0 ? 2 * REST : LOOK);
      const found = await server.getTransaction(hash).catch(() => null);
      silent = found ? 0 : silent + 1;
      if (found?.status === "FAILED") throw new Error(`A transaction failed: ${hash}.`);
      if (found?.status === "SUCCESS") {
        const { ledger, returnValue } = found;
        return { hash, ledger, value: returnValue && (sdk.scValToNative(returnValue) as unknown) };
      }
      if (!found || Number(found.latestLedgerCloseTime) <= until) continue;
      // Servers forget old ledgers, usually after a day or a week.
      if (Number(found.oldestLedgerCloseTime) > until) break;
      throw new Error(`A transaction did not get into a ledger: ${hash}.`);
    }
    throw new Unsure(hash);
  }

  /** With `since`, the transaction counts from that sequence number of the account on, and not only right after `sequence`. */
  #build(operations: xdr.Operation[], sequence: string, until: number, { fee = FEE, since }: Terms = {}): Transaction {
    const { sdk, passphrase } = this.#desk;
    const builder = new sdk.TransactionBuilder(new sdk.Account(this.address, sequence), {
      fee: `${fee}`,
      networkPassphrase: passphrase,
      timebounds: { minTime: 0, maxTime: until },
      minAccountSequence: since,
    });
    for (const operation of operations) builder.addOperation(operation);
    return builder.build();
  }

  /** Tries a call to a contract, and returns what adds the resources that it needs. */
  async #simulate(draft: Transaction): Promise<(transaction: Transaction) => Transaction> {
    const { sdk, server } = this.#desk;
    const [call] = draft.operations;
    if (call.type !== "invokeHostFunction") return (transaction) => transaction;
    const { func } = call;
    const result = await server.simulateTransaction(draft);
    if (sdk.rpc.Api.isSimulationError(result)) throw new Refusal(result.error);
    // Along with the transaction, this account agrees to all that is in here.
    const agreed = result.result?.auth ?? [];
    if (func.type === "hostFunctionTypeInvokeContract" && !agreed.every((one) => this.#isOnly(one, func.invokeContract))) {
      throw new Refusal("This call wants more from the account than it says.");
    }
    return (transaction) => sdk.rpc.assembleTransaction(transaction, result).build();
  }

  /**
   * Whether somebody who has to agree only agrees to this very call. A contract could have called another one,
   * which asks for something that nobody here has seen. Of a long argument, the hash is enough.
   */
  #isOnly({ rootInvocation }: xdr.SorobanAuthorizationEntry, call: xdr.InvokeContractArgs): boolean {
    const agreed = rootInvocation.function;
    if (agreed.type !== "sorobanAuthorizedFunctionTypeContractFn") return false;
    const { contractAddress, functionName, args } = agreed.contractFn;
    const { hash, xdr } = this.#desk.sdk;
    const isHash = (arg: xdr.ScVal, whole: xdr.ScVal) =>
      whole.type === "scvBytes" && isSame(arg, xdr.ScVal.scvBytes(hash(whole.bytes.toBytes())));
    return (
      isSame(contractAddress, call.contractAddress) &&
      functionName.toString() === call.functionName.toString() &&
      args.length === call.args.length &&
      args.every((arg, i) => isSame(arg, call.args[i]) || isHash(arg, call.args[i]))
    );
  }
}

type Xdr = Pick<xdr.ScVal, "toXDR">;
const isSame = (one: Xdr, other: Xdr) => one.toXDR("base64") === other.toXDR("base64");
