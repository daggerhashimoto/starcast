/** Decode the v2 contract events independently of points scoring. Amounts stay decimal strings. */

import { StrKey, type rpc, scValToNative, xdr } from "@stellar/stellar-sdk";
import { MAX_I128, MAX_U64, ValidationError, readAddress, readHex32, readInteger, readString, readTime } from "./json.js";

export type ContractKind = "channels" | "deposits";
export interface LedgerSource {
  contract: string;
  kind: ContractKind;
  /** First possible event. Leave unknown if the deployment ledger cannot be established. */
  startLedger?: number;
}

export const MAX_LEDGER = 0xffff_ffff;
export const ledgerNumber = (value: unknown, label: string) => readInteger(value, label, 1, MAX_LEDGER);

export function contractId(value: unknown): string {
  if (typeof value !== "string" || !StrKey.isValidContract(value)) throw new ValidationError("Expected a contract ID");
  return value;
}

/** RPC event IDs and cursors sort by position and then by event index. */
export function position(value: unknown) {
  const parts = /^(\d{1,20})-(\d{1,10})$/.exec(readString(value, "event cursor"));
  if (!parts) throw new ValidationError("Invalid RPC event cursor");
  const first = BigInt(parts[1]!);
  const index = readInteger(Number(parts[2]), "event index", 0, MAX_LEDGER);
  return { ledger: ledgerNumber(Number(first >> 32n), "cursor ledger"), order: (first << 32n) + BigInt(index) };
}

export interface EventHeader {
  event_id: string;
  ledger: number;
  ledger_closed_at_unix: number;
  tx_hash: string;
}

export type ChannelEvent = EventHeader & {
  channel_id: string;
  buyer: string;
  seller: string;
} & (
  | { type: "channel_opened"; reserved_stroops: string; expiry_ledger: number }
  | { type: "channel_topped_up"; added_stroops: string; reserved_stroops: string }
  | { type: "channel_close_requested"; unlock_ledger: number }
  | { type: "channel_cancelled" | "channel_timeout_refunded"; refunded_stroops: string }
  | { type: "channel_settled"; seq: string; spent_stroops: string; seller_payout_stroops: string;
      protocol_fee_stroops: string; usage_hash: string; receipt_hash: string }
);

type DepositEvent = EventHeader & (
  | { type: "deposited" | "withdrawn"; buyer: string; amount_stroops: string; available_stroops: string }
  | { type: "treasury_fee_deferred"; channel_id: string; channel_mod: string; treasury: string; amount_stroops: string }
  | { type: "unpaid_fee_claimed"; treasury: string; amount_stroops: string }
  | { type: "signing_key_rotated"; buyer: string }
  | { type: "nonce_floor_bumped"; buyer: string; reserve_nonce_floor: string }
  | { type: "module_approved" | "module_approval_revoked"; channel_mod: string; buyer: string }
  | { type: "channel_module_proposed"; channel_mod: string; activate_at_ledger: number } & (
      | { expires_at_ledger: number; wasm_hash: string }
      | { expires_at_ledger: null; wasm_hash: null }
    )
  | { type: "channel_module_cancelled" | "channel_module_activated" | "channel_module_frozen"; channel_mod: string }
);

export type LedgerEvent = ChannelEvent | DepositEvent | (EventHeader & { type: "unknown"; topic: string });
export type RawEvent = rpc.Api.RawEventResponse;

/** Retain original payload and topic XDR alongside each normalized event. */
export function rawEvent(event: rpc.Api.EventResponse): RawEvent {
  if (!event.contractId) throw new ValidationError("Missing event contract");
  return {
    id: event.id, type: event.type, ledger: event.ledger, ledgerClosedAt: event.ledgerClosedAt,
    contractId: event.contractId.contractId(), txHash: event.txHash, transactionIndex: event.transactionIndex,
    operationIndex: event.operationIndex, inSuccessfulContractCall: event.inSuccessfulContractCall,
    topic: event.topic.map((topic) => topic.toXDR("base64")), value: event.value.toXDR("base64"),
  };
}

export function bytes32(value: unknown, label: string): string {
  if (!(value instanceof Uint8Array)) throw new ValidationError("Expected bytes in " + label);
  return readHex32(Buffer.from(value).toString("hex"), label);
}

export function magnitude(value: unknown, max: bigint, label: string, positive = false): string {
  if (typeof value !== "bigint" || value < (positive ? 1n : 0n) || value > max) {
    throw new ValidationError("Invalid integer in " + label);
  }
  return value.toString();
}

function fields(value: xdr.ScVal) {
  if (value.type !== "scvMap" || !value.value) throw new ValidationError("Expected an event field map");
  const map = new Map<string, xdr.ScVal>();
  for (const { key, val } of value.value) {
    if (key.type !== "scvSymbol") throw new ValidationError("Invalid event field name");
    const name = readString(scValToNative(key), "field name");
    if (map.has(name)) throw new ValidationError("Duplicate event field");
    map.set(name, val);
  }
  return (name: string, kind: xdr.ScVal["type"]): unknown => {
    const field = map.get(name);
    if (field?.type !== kind) throw new ValidationError("Invalid type for event field " + name);
    return scValToNative(field);
  };
}

export function decodeEvent(source: LedgerSource, event: RawEvent): LedgerEvent {
  if (event.type !== "contract" || (event.inSuccessfulContractCall !== undefined && event.inSuccessfulContractCall !== true) ||
      contractId(event.contractId) !== source.contract || !Array.isArray(event.topic) || !event.topic.length) {
    throw new ValidationError("Event is not from the expected successful contract call");
  }
  const ledger = ledgerNumber(event.ledger, "event ledger");
  if (position(event.id).ledger !== ledger) throw new ValidationError("Event ID names another ledger");
  readInteger(event.operationIndex, "operation index");
  readInteger(event.transactionIndex, "transaction index");
  const header = {
    event_id: event.id, ledger, ledger_closed_at_unix: readTime(event.ledgerClosedAt, "ledgerClosedAt"),
    tx_hash: readHex32(event.txHash, "tx_hash"),
  };
  const topic = xdr.ScVal.fromXDR(event.topic[0]!, "base64");
  const type = topic.type === "scvSymbol" ? readString(scValToNative(topic), "event name") : "unrecognized";
  const value = xdr.ScVal.fromXDR(event.value, "base64");
  const unknown = (): LedgerEvent => ({ ...header, type: "unknown", topic: type });
  if (event.topic.length !== 1 || value.type !== "scvMap") return unknown();
  const get = fields(value);
  if (value.value?.some(({ key }) => scValToNative(key) === "version")) return unknown();
  const hash = (name: string) => bytes32(get(name, "scvBytes"), name);
  const amount = (name: string, positive = false) => magnitude(get(name, "scvI128"), MAX_I128, name, positive);
  const integer = (name: string) => ledgerNumber(get(name, "scvU32"), name);
  const address = (name: string) => readAddress(get(name, "scvAddress"), name);
  const channelMod = () => contractId(address("channel_mod"));
  if (source.kind === "deposits") {
    switch (type) {
      case "deposited":
      case "withdrawn":
        if (type === "deposited") hash("buyer_ed25519_pk");
        return { ...header, type, buyer: address("buyer"), amount_stroops: amount("amount", true),
          available_stroops: amount("available") };
      case "treasury_fee_deferred":
        return { ...header, type, channel_id: hash("channel_id"), channel_mod: channelMod(),
          treasury: address("treasury"), amount_stroops: amount("amount") };
      case "unpaid_fee_claimed":
        return { ...header, type, treasury: address("treasury"), amount_stroops: amount("amount", true) };
      case "signing_key_rotated":
        hash("buyer_ed25519_pk");
        return { ...header, type, buyer: address("buyer") };
      case "nonce_floor_bumped":
        return { ...header, type, buyer: address("buyer"),
          reserve_nonce_floor: magnitude(get("reserve_nonce_floor", "scvU64"), MAX_U64, "reserve_nonce_floor") };
      case "module_approved":
      case "module_approval_revoked":
        return { ...header, type, buyer: address("buyer"), channel_mod: channelMod() };
      case "channel_module_proposed": {
        const proposal = { ...header, channel_mod: channelMod(), activate_at_ledger: integer("activate_at_ledger") };
        // The original v2 deposits contract emitted exactly these two fields.
        // A partial v2.1 proposal still has to pass both of the checks below.
        if (value.value?.length === 2) return { ...proposal, type, expires_at_ledger: null, wasm_hash: null };
        return { ...proposal, type, expires_at_ledger: integer("expires_at_ledger"), wasm_hash: hash("wasm_hash") };
      }
      case "channel_module_cancelled":
      case "channel_module_activated":
      case "channel_module_frozen":
        return { ...header, type, channel_mod: channelMod() };
      default: return unknown();
    }
  }
  if (!["channel_opened", "channel_topped_up", "channel_close_requested", "channel_settled",
    "channel_cancelled", "channel_timeout_refunded"].includes(type)) return unknown();
  const identity = { ...header, buyer: address("buyer"), seller: address("seller"), channel_id: hash("channel_id") };
  if (identity.buyer === identity.seller) throw new ValidationError("Buyer and seller must differ");
  switch (type) {
    case "channel_opened": {
      const expiry_ledger = integer("expiry_ledger");
      if (expiry_ledger <= ledger) throw new ValidationError("Channel expired before opening");
      return { ...identity, type, reserved_stroops: amount("reserved_stroops", true), expiry_ledger };
    }
    case "channel_topped_up":
      return { ...identity, type, added_stroops: amount("added_stroops", true), reserved_stroops: amount("reserved_stroops", true) };
    case "channel_close_requested":
      return { ...identity, type, unlock_ledger: integer("unlock_ledger") };
    case "channel_cancelled":
    case "channel_timeout_refunded":
      return { ...identity, type, refunded_stroops: amount("refunded_stroops", true) };
    case "channel_settled": {
      const spent_stroops = amount("spent_stroops");
      const protocol_fee_stroops = amount("protocol_fee");
      const seller_payout_stroops = amount("seller_payout");
      if (BigInt(spent_stroops) !== BigInt(protocol_fee_stroops) + BigInt(seller_payout_stroops)) {
        throw new ValidationError("Settlement does not balance");
      }
      return { ...identity, type, spent_stroops, protocol_fee_stroops, seller_payout_stroops,
        seq: magnitude(get("seq", "scvU64"), MAX_U64, "seq", true),
        receipt_hash: hash("receipt_hash"), usage_hash: hash("usage_hash") };
    }
    default: return unknown();
  }
}
