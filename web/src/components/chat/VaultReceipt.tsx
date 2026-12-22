import { formatUsdcMeter as usdc } from "../../config/contracts";
import { describeOnChainModel } from "../../config/models";
import type { ChatTurn } from "../../lib/mppChat";
import type { ChatController } from "../../lib/useChats";
import { Fact, PanelLink, Sheet } from "../Controls";
import { FinalChargeBill } from "./FinalChargeBill";
import type { Navigation } from "./navigation";
import {
  Hash,
  ReceiptHashes,
  Signature,
  Slip,
  Standing,
  Technical,
  Ticket,
  Trace,
  TraceLink,
} from "./ReceiptParts";

/** A vault holds only the payment token, so its amounts are always USDC. */
const money = { isPayment: true, unit: "USDC", meter: usdc, amount: usdc };

export function VaultReceipt({
  chat,
  nav,
  turn,
}: {
  chat: ChatController;
  nav: Navigation;
  turn: ChatTurn;
}) {
  const { receipt, payment } = turn;
  if (!receipt || !payment) return null;
  const { voucher, tier } = payment;
  const relay = tier === "UnverifiedRelay";
  return (
    <Sheet title="Reply receipt" className="sc-reply" icon="voucher" onClose={() => nav.show(null)}>
      <Slip>
        <Ticket
          receipt={receipt}
          model={turn.modelLabel ?? describeOnChainModel(payment.model).name}
          tokens={turn.tokens}
          price={payment.price}
          money={money}
          reply={chat.current.turns.indexOf(turn) + 1}
          charged={!!turn.charge?.units}
        />
        <FinalChargeBill turn={turn} price={payment.price} money={money} />
        <Trace receipt={receipt} relay={relay} />
      </Slip>
      <Standing relay={relay} />
      <Signature accepted={!!voucher}>
        {voucher ? (
          <p>
            Your browser signed a running total as the reply arrived. The last one covers{" "}
            {usdc(voucher.cumulativeAmount)} USDC in total, across every chat with this provider.
          </p>
        ) : (
          <p>The provider hasn’t acknowledged a final voucher for this reply.</p>
        )}
      </Signature>
      <Technical open={nav.panel === "vouchers"}>
        {voucher && !relay && <TraceLink count={receipt.layer_hashes.length} />}
        <dl>
          <Fact label="Vault">#{String(payment.vaultId)}</Fact>
          <Fact label="Lease">#{String(payment.leaseId)}</Fact>
          {voucher && <Fact label={`Final voucher #${voucher.voucherSeq}`}>Acknowledged</Fact>}
          <Hash label="Provider" value={payment.provider} />
          <ReceiptHashes
            receipt={receipt}
            traceRoot={voucher?.traceRootHex ?? receipt.trace_root}
            responseHash={voucher?.responseHashHex ?? receipt.response_hash}
            signature={voucher?.clientSigHex}
            relay={relay}
          />
        </dl>
      </Technical>
      <PanelLink icon="credits" onClick={() => nav.show("vault")}>
        Starcast Vault
      </PanelLink>
    </Sheet>
  );
}
