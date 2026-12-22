import { formatUsdcMeter as usdc, truncateId } from "../../config/contracts";
import { PROOF, priceLabel } from "../../config/labels";
import { describeOnChainModel } from "../../config/models";
import type { ChatTurn } from "../../lib/mppChat";
import type { ChatController } from "../../lib/useChats";
import { CopyButton, Fact, PanelLink, Sheet } from "../Controls";
import { Icon } from "../Icon";
import { LayerTrace } from "./LayerTrace";
import type { Navigation } from "./navigation";
import { TierBadge } from "./VaultPanels";

function Hash({ label, value }: { label: string; value: string }) {
  return (
    <Fact label={label}>
      <span title={value}>{truncateId(value, 7, 7)}</span>
      <CopyButton label={"Copy " + label.toLowerCase()} value={value} />
    </Fact>
  );
}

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
  const reply = chat.current.turns.indexOf(turn) + 1;
  const model = turn.modelLabel ?? describeOnChainModel(payment.model).name;
  return (
    <Sheet title="Reply receipt" className="sc-reply" icon="voucher" onClose={() => nav.show(null)}>
      <div className="sc-split sc-caption">
        <span>
          Vault #{String(payment.vaultId)} <span className="sc-sep">/</span> Reply {reply}
        </span>
        <TierBadge tier={tier} />
      </div>
      <div className="sc-ticket">
        <h3>
          {usdc(receipt.turn_amount_stroops)} <small>USDC</small>
        </h3>
        <p>
          {turn.tokens} tokens at {priceLabel(payment.price)}{receipt.stopped ? " · Stopped" : ""}{" "}
          · {model}
        </p>
      </div>
      <section className="sc-track">
        <div className="sc-split">
          <strong>{relay ? "Reply hashes" : "Model trace"}</strong>
          <span className="sc-small">
            {relay ? "No model trace" : `${receipt.layer_hashes.length} layers`}
          </span>
        </div>
        {relay ? (
          <p>
            {PROOF.UnverifiedRelay.detail}
          </p>
        ) : (
          <>
            <LayerTrace
              layer={
                receipt.bait_and_switch_tampered ? (receipt.tampered_layer ?? undefined) : undefined
              }
              count={receipt.layer_hashes.length}
            />
            <p>
              The final voucher links the reply to these {receipt.layer_hashes.length} layer hashes.
              It records what the provider returned.
            </p>
          </>
        )}
      </section>
      <section className="sc-verify">
        {voucher ? (
          <div className="sc-stack">
            <div className="sc-split">
              <strong className="sc-row">
                <Icon name="signature" size={17} />
                Final voucher #{voucher.voucherSeq}
              </strong>
              <span className="sc-mint">Acknowledged</span>
            </div>
            <p>
              It covers {usdc(voucher.cumulativeAmount)} USDC in total, across every chat with this
              provider.
            </p>
            <details className="sc-disclosure" open={nav.panel === "vouchers"}>
              <summary>
                Hashes and signature
                <Icon name="down" size={15} />
              </summary>
              <dl>
                <Fact label="Lease">#{String(payment.leaseId)}</Fact>
                <Hash label="Provider" value={payment.provider} />
                <Hash label="Trace root" value={voucher.traceRootHex} />
                <Hash label="Response hash" value={voucher.responseHashHex} />
                <Hash label="Prompt hash" value={receipt.prompt_hash} />
                <Hash label="Weights root" value={receipt.weights_root} />
                <Hash label="Signature" value={voucher.clientSigHex} />
              </dl>
            </details>
          </div>
        ) : (
          <p>The provider hasn’t acknowledged a final voucher for this reply.</p>
        )}
      </section>
      <PanelLink icon="credits" onClick={() => nav.show("vault")}>
        Starcast Vault
      </PanelLink>
    </Sheet>
  );
}
