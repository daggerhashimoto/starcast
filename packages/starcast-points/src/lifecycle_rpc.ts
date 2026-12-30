/** Read-only RPC adapter. This process never prepares, signs, simulates or submits a payment. */

import { Contract, rpc, scValToNative, xdr } from "@stellar/stellar-sdk";
import { within } from "./deadline.js";
import {
  MAX_I128, MAX_U64, USER_AGENT, ValidationError, isLoopbackUrl, readAddress, readHex32, readInteger,
  readRecord, readServiceUrl,
} from "./json.js";
import type { LedgerArchive, LedgerPage } from "./ledger_archive.js";
import { bytes32, ledgerNumber, magnitude, rawEvent } from "./ledger_events.js";

export interface CurrentChannel {
  channel_id: string;
  buyer: string;
  seller: string;
  status: number;
  highest_seq: string;
  reserved_stroops: string;
  opened_ledger: number;
  expiry_ledger: number;
  close_requested_ledger: number;
  live_until: number | null;
}

export interface ContractState {
  ledger: number;
  instance_live_until: number | null;
  code_live_until: number | null;
  channels: Map<string, CurrentChannel>;
}

export interface LifecycleSource {
  scan(archive: LedgerArchive, signal?: AbortSignal): Promise<LedgerPage>;
  inspect(id: string, channelIds: string[], signal?: AbortSignal): Promise<ContractState>;
}

export class LifecycleRpc implements LifecycleSource {
  readonly #rpc: rpc.Server;
  readonly #limit: number;
  readonly #timeout: number;
  readonly #network: string;

  constructor(options: { rpcUrl: string; networkPassphrase: string; pageSize?: number; timeoutMs?: number }) {
    const url = readServiceUrl(options.rpcUrl, "RPC URL");
    this.#timeout = options.timeoutMs ?? 15_000;
    this.#limit = readInteger(options.pageSize ?? 1000, "page size", 1, 1000);
    this.#network = options.networkPassphrase;
    this.#rpc = new rpc.Server(url, {
      allowHttp: isLoopbackUrl(url), timeout: this.#timeout + 1_000, headers: { "User-Agent": USER_AGENT },
    });
  }

  #call<T>(operation: string, run: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    return within(run, { ms: this.#timeout, what: "Lifecycle RPC " + operation, signal });
  }

  async #checkNetwork(signal?: AbortSignal): Promise<void> {
    const network = await this.#call("getNetwork", () => this.#rpc.getNetwork(), signal);
    if (network.passphrase !== this.#network) throw new ValidationError("Lifecycle RPC network mismatch");
  }

  async scan(archive: LedgerArchive, signal?: AbortSignal): Promise<LedgerPage> {
    await this.#checkNetwork(signal);
    const health = await this.#call("getHealth", () => this.#rpc.getHealth(), signal);
    const oldest = ledgerNumber(health.oldestLedger, "oldest ledger");
    const latest = ledgerNumber(health.latestLedger, "latest ledger");
    if (health.status !== "healthy" || latest < archive.progress.latest || latest < oldest) {
      throw new ValidationError("Lifecycle RPC is unavailable or behind the checkpoint");
    }
    const from = archive.next(oldest);
    const filters: rpc.Api.EventFilter[] = [{ type: "contract", contractIds: [archive.source.contract] }];
    const response = await this.#call("getEvents", () => this.#rpc.getEvents({
      filters, ...from, limit: this.#limit,
    }), signal);
    if (response.latestLedger < latest) throw new ValidationError("RPC events lag behind its reported ledger");
    return {
      from, cursor: response.cursor, oldest: response.oldestLedger, latest: response.latestLedger,
      latestClosedAtUnix: readInteger(Number(response.latestLedgerCloseTime), "close time", 1),
      limit: this.#limit, events: response.events.map(rawEvent),
    };
  }

  async inspect(id: string, channelIds: string[], signal?: AbortSignal): Promise<ContractState> {
    await this.#checkNetwork(signal);
    const contract = new Contract(id);
    const footprint = contract.getFootprint();
    const byKey = new Map<string, string>();
    const keys = channelIds.map((hex) => {
      const key = channelKey(contract, hex);
      byKey.set(key.toXDR("base64"), hex);
      return key;
    });
    const response = await this.#call("getLedgerEntries", () => this.#rpc.getLedgerEntries(footprint, ...keys), signal);
    const ledger = ledgerNumber(response.latestLedger, "reconciliation ledger");
    const channels = new Map<string, CurrentChannel>();
    const state: ContractState = { ledger, instance_live_until: null, code_live_until: null, channels };
    for (const entry of response.entries) {
      if (entry.val.type !== "contractData") throw new ValidationError("Unexpected contract state");
      const data = entry.val.value;
      const key = entry.key.toXDR("base64");
      const value = data.val;
      if (entry.key.type !== "contractData" ||
          data.contract.toXDR("base64") !== contract.address().toScAddress().toXDR("base64") ||
          data.key.toXDR("base64") !== entry.key.value.key.toXDR("base64")) {
        throw new ValidationError("Contract state belongs to another key");
      }
      if (key === footprint.toXDR("base64")) {
        state.instance_live_until = liveUntil(entry);
        if (value.type === "scvContractInstance" && value.value.executable.type === "contractExecutableWasm") {
          const codeKey = xdr.LedgerKey.contractCode(new xdr.LedgerKeyContractCode({ hash: value.value.executable.value }));
          const code = await this.#call("getLedgerEntries", () => this.#rpc.getLedgerEntries(codeKey), signal);
          const result = code.entries[0];
          if (result?.val.type === "contractCode" && result.key.toXDR("base64") === codeKey.toXDR("base64")) {
            state.code_live_until = liveUntil(result);
          }
        }
        continue;
      }
      const expected = byKey.get(key);
      const raw = readRecord(scValToNative(value), "ChannelRecord");
      const channel_id = bytes32(raw.channel_id, "channel_id");
      if (channel_id !== expected || channels.has(channel_id)) throw new ValidationError("Wrong channel record");
      channels.set(channel_id, {
        channel_id, buyer: readAddress(raw.buyer, "buyer"), seller: readAddress(raw.seller, "seller"),
        reserved_stroops: magnitude(raw.reserved_stroops, MAX_I128, "reserve", true),
        highest_seq: magnitude(raw.highest_seq, MAX_U64, "sequence"),
        status: readInteger(raw.status, "channel status", 0, 2),
        opened_ledger: ledgerNumber(raw.opened_ledger, "opened"),
        expiry_ledger: ledgerNumber(raw.expiry_ledger, "expiry"),
        close_requested_ledger: readInteger(raw.close_requested_ledger, "close request", 0, ledger),
        live_until: liveUntil(entry),
      });
    }
    return state;
  }
}

function liveUntil(entry: rpc.Api.LedgerEntryResult): number | null {
  return entry.liveUntilLedgerSeq === undefined ? null : ledgerNumber(entry.liveUntilLedgerSeq, "TTL");
}

export function channelKey(contract: Contract, channelId: string): xdr.LedgerKey {
  return xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData({
    contract: contract.address().toScAddress(),
    durability: xdr.ContractDataDurability.persistent,
    key: xdr.ScVal.scvVec([
      xdr.ScVal.scvSymbol("Channel"), xdr.ScVal.scvBytes(Buffer.from(readHex32(channelId, "channel_id"), "hex")),
    ]),
  }));
}
