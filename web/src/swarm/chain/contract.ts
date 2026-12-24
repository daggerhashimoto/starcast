/** One contract on the ledger, as the two accounts of this page reach it. */
import type { xdr } from "@stellar/stellar-sdk";
import type { StellarSdkModule } from "../../lib/stellarSdk.ts";
import { type Access, type Receipt, Refusal, type Sender, patiently } from "./sender.ts";

/** Entries of the ledger per request. */
const MOST_ENTRIES = 200;

/** Turns values into what contracts take. */
export type Values = ReturnType<typeof valuesFor>;

function valuesFor({ Address, nativeToScVal, xdr }: StellarSdkModule) {
  const symbol = (name: string) => xdr.ScVal.scvSymbol(name);
  return {
    symbol,
    address: (address: string) => new Address(address).toScVal(),
    bytes: (bytes: Uint8Array) => nativeToScVal(bytes, { type: "bytes" }),
    u32: (number: number) => nativeToScVal(number, { type: "u32" }),
    u64: (number: bigint) => nativeToScVal(number, { type: "u64" }),
    i128: (number: bigint) => nativeToScVal(number, { type: "i128" }),
    flag: (flag: boolean) => nativeToScVal(flag),
    list: (items: xdr.ScVal[]) => xdr.ScVal.scvVec(items),
    /** The network wants the fields in the order of the alphabet. */
    struct: (fields: Record<string, xdr.ScVal>) => {
      const names = Object.keys(fields).sort();
      return xdr.ScVal.scvMap(names.map((name) => new xdr.ScMapEntry({ key: symbol(name), val: fields[name] })));
    },
  };
}

/** Asks a contract something. Nothing is sent to the ledger. */
export async function ask<T>(access: Access, contract: string, method: string, ...args: xdr.ScVal[]): Promise<T> {
  const { sdk, server, passphrase } = access;
  // Nobody has to exist or to pay for this, so any address will do.
  const nobody = new sdk.Account(sdk.StrKey.encodeEd25519PublicKey(new Uint8Array(32)), "0");
  const question = new sdk.TransactionBuilder(nobody, { fee: "100", networkPassphrase: passphrase })
    .addOperation(new sdk.Contract(contract).call(method, ...args))
    .setTimeout(0)
    .build();
  const answer = await patiently(access, () => server.simulateTransaction(question));
  if (sdk.rpc.Api.isSimulationError(answer)) throw new Refusal(answer.error);
  return sdk.scValToNative(answer.result!.retval) as T;
}

export class Contract {
  readonly address: string;
  readonly values: Values;
  readonly #access: Access;
  readonly #owner: Sender;
  readonly #courier: Sender;

  constructor(address: string, access: Access, owner: Sender, courier: Sender) {
    this.address = address;
    this.values = valuesFor(access.sdk);
    this.#access = access;
    this.#owner = owner;
    this.#courier = courier;
  }

  /** A call that somebody can send. */
  calling(method: string, ...args: xdr.ScVal[]): xdr.Operation {
    return new this.#access.sdk.Contract(this.address).call(method, ...args);
  }

  /** Sends what the owner has to agree to, for example because it pays. */
  callAsOwner(method: string, ...args: xdr.ScVal[]): Promise<Receipt> {
    return this.#owner.send(this.calling(method, ...args));
  }

  /** Sends what anybody may send, from the account that is free first. */
  call(method: string, ...args: xdr.ScVal[]): Promise<Receipt> {
    const sender = this.#owner.busy < this.#courier.busy ? this.#owner : this.#courier;
    return sender.send(this.calling(method, ...args));
  }

  read<T>(method: string, ...args: xdr.ScVal[]): Promise<T> {
    return ask<T>(this.#access, this.address, method, ...args);
  }

  /** What the contract keeps under these keys. Leaves out what is not there. One question for every 200 of them. */
  async entries<K, V>(keys: readonly xdr.ScVal[]): Promise<[key: K, value: V][]> {
    // The network refuses a question that has the same key twice.
    const once = new Map(keys.map((key) => [key.toXDR("base64"), key]));
    const { sdk, server } = this.#access;
    const { Address, scValToNative, xdr } = sdk;
    const contract = new Address(this.address).toScAddress();
    const durability = xdr.ContractDataDurability.persistent;
    const places = [...once.values()].map((key) => {
      return xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData({ contract, key, durability }));
    });
    const found: [K, V][] = [];
    while (places.length > 0) {
      const some = places.splice(0, MOST_ENTRIES);
      const { entries } = await patiently(this.#access, () => server.getLedgerEntries(...some));
      for (const { val } of entries) {
        if (val.type !== "contractData") continue;
        found.push([scValToNative(val.contractData.key) as K, scValToNative(val.contractData.val) as V]);
      }
    }
    return found;
  }
}

/** For what does not have to be there: null if the contract does not know it. */
export function orNull(error: unknown): null {
  if (error instanceof Refusal) return null;
  throw error;
}
