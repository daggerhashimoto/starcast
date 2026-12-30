/** The two v2 contracts on a ledger in memory, in place of the calls to Soroban. */

import assert from "node:assert/strict";
import { type Keypair, scValToNative, type xdr } from "@stellar/stellar-sdk";
import { SorobanCallError } from "../shared/stellar.js";
import {
  type BuyerAccount,
  type ChannelRecord,
  type InMemoryV2Ledger,
  StarcastV2ContractClient,
} from "../v2_settlement.js";

export const DEPOSITS = "CCS4YM2WB4MY3Q6HICSYKR6FQNZRNIBCPWY3RSDZY5Y6Y7PMWN74ZGNZ";
const STATUS = { active: 0, close_requested: 1, closed: 2 };
const bytes = (hex: string) => Buffer.from(hex, "hex");
const hex = (value: unknown) => Buffer.from(value as Uint8Array).toString("hex");

/** What the contracts would return, as the SDK decodes it. */
const rawBuyer = (b: BuyerAccount) => ({
  buyer: b.buyer,
  buyer_ed25519_pk: bytes(b.buyerPkHex),
  available: b.availableStroops,
  locked: b.lockedStroops,
  total_deposited: b.totalDepositedStroops,
  total_settled: b.totalSettledStroops,
  total_withdrawn: b.totalWithdrawnStroops,
  active_channels: b.activeChannels,
  reserve_nonce_floor: b.reserveNonceFloor,
});
const rawChannel = (c: ChannelRecord) => ({
  channel_id: bytes(c.channelIdHex),
  buyer: c.buyer,
  buyer_ed25519_pk: bytes(c.buyerPkHex),
  seller: c.seller,
  reserved_stroops: c.reservedStroops,
  highest_seq: c.highestSeq,
  status: STATUS[c.status],
  opened_ledger: c.openedLedger,
  expiry_ledger: c.expiryLedger,
  close_requested_ledger: c.closeRequestedLedger,
});

export function contractCall(
  ledger: InMemoryV2Ledger,
  contract: string,
  method: string,
  scVals: xdr.ScVal[],
  caller: string,
  token: string,
  deposits = DEPOSITS,
): unknown {
  const args = scVals.map((arg) => scValToNative(arg) as unknown);
  const missing = (codeName: string) =>
    new SorobanCallError({ message: codeName, contractLabel: "starcast-deposits", codeName });
  switch (method) {
    case "get_config":
      return contract === deposits
        ? { token }
        : {
            deposits_contract: deposits,
            protocol_fee_bps: 250,
            close_timeout_ledgers: ledger.config.closeTimeoutLedgers,
            max_session_ttl_ledgers: ledger.config.maxSessionTtlLedgers,
          };
    case "is_authorized_module":
      return true;
    case "get_buyer": {
      const buyer = ledger.getBuyer(args[0] as string);
      if (!buyer) throw missing("BuyerNotFound");
      return rawBuyer(buyer);
    }
    case "get_channel": {
      const channel = ledger.getChannel(hex(args[0]));
      if (!channel) throw missing("ChannelNotFound");
      return rawChannel(channel);
    }
    case "deposit":
      assert.equal(args[0], caller);
      return rawBuyer(ledger.deposit(caller, hex(args[1]), args[2] as bigint).value);
    case "is_module_approved":
      return ledger.isModuleApproved(args[0] as string, args[1] as string);
    case "approve_module":
    case "revoke_module_approval":
      assert.equal(args[0], caller);
      ledger.setModuleApproval(caller, args[1] as string, method === "approve_module");
      return null;
    case "bump_nonce_floor":
      assert.equal(args[0], caller);
      return rawBuyer(ledger.bumpNonceFloor(caller, args[1] as bigint).value);
    case "withdraw":
      return rawBuyer(ledger.withdraw(caller, args[1] as bigint).value);
    case "request_close":
      return rawChannel(ledger.requestClose(caller, hex(args[0])).value);
    case "finalize_timeout_close":
      return rawChannel(ledger.finalizeTimeoutClose(hex(args[0])).value);
    default:
      throw new Error(`Unexpected call of ${method}`);
  }
}

/** Every wallet holds 5 USDC. Returns a function that undoes it. */
export function fakeContracts(ledger: InMemoryV2Ledger, deposits = DEPOSITS): () => void {
  const { read, write, getLatestLedgerSequence, getPaymentBalance } = StarcastV2ContractClient.prototype;
  Object.assign(StarcastV2ContractClient.prototype, {
    async read(this: StarcastV2ContractClient, _l: string, id: string, method: string, args: xdr.ScVal[], parse: (v: unknown) => unknown) {
      return parse(contractCall(ledger, id, method, args, "", this.config.tokenContractId, deposits));
    },
    async write(this: StarcastV2ContractClient, _l: string, id: string, method: string, args: xdr.ScVal[], signer: Keypair, parse: (v: unknown) => unknown) {
      const value = contractCall(ledger, id, method, args, signer.publicKey(), this.config.tokenContractId, deposits);
      return { value: parse(value), txHash: "ab".repeat(32) };
    },
    getLatestLedgerSequence: async () => ledger.sequence,
    getPaymentBalance: async () => 50_000_000n,
  });
  return () => {
    Object.assign(StarcastV2ContractClient.prototype, { read, write, getLatestLedgerSequence, getPaymentBalance });
  };
}
