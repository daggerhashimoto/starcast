/** Test-only preload for the isolated gateway process. The in-memory ledger stays in the parent
 * across real SIGTERM/restart. Only public contract reads cross this pipe. Never invoke Stellar. */
import type { xdr } from "@stellar/stellar-sdk";
import { SorobanCallError } from "../shared/stellar.js";
import { StarcastV2ContractClient } from "../v2_settlement.js";

if (!process.send || !process.channel) throw new Error("Run only from the offline gateway rehearsal.");

export interface Query { id: number; contract: string; method: string; args: string[] }
interface Result { id: number; value?: unknown; error?: string }

let serial = 0;
const pending = new Map<number, (result: Result) => void>();
process.on("message", (result: Result) => pending.get(result.id)?.(result));
process.channel.unref();

function query(contract: string, method: string, args: xdr.ScVal[]) {
  const id = ++serial;
  return new Promise<unknown>((resolve, reject) => {
    const timer = setTimeout(() => { pending.delete(id); reject(new Error("Mock ledger timed out.")); }, 10_000);
    pending.set(id, ({ error, value }) => {
      clearTimeout(timer);
      pending.delete(id);
      if (error) reject(new SorobanCallError({ contractLabel: "starcast-deposits", codeName: error, message: error }));
      else resolve(value);
    });
    process.send!({ id, contract, method, args: args.map(arg => arg.toXDR("base64")) } satisfies Query);
  });
}

Object.assign(StarcastV2ContractClient.prototype, {
  async read(_label: string, contract: string, method: string, args: xdr.ScVal[], parse: (v: unknown) => unknown) {
    return parse(await query(contract, method, args));
  },
  async write() { throw new Error("No browser, wallet or RPC writes in the gateway rehearsal."); },
  getLatestLedgerSequence: () => query("", "sequence", []),
  getPaymentBalance: async () => 0n,
});

const localFetch = globalThis.fetch;
globalThis.fetch = (url, options) => {
  const target = new URL(url instanceof Request ? url.url : String(url));
  if (target.protocol !== "http:" || target.hostname !== "127.0.0.1") throw new Error("Loopback fixtures only.");
  return localFetch(url, { ...options, redirect: "error" });
};
