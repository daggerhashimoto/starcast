import { formatUsdcUnits } from "../../config/contracts";
import { chargeLines } from "../../lib/finalCharge";
import type { ChatTurn } from "../../lib/mppChat";
import { Icon } from "../Icon";

interface Props {
  turn: ChatTurn;
  /** The reply's price per token. */
  price: bigint;
  unit: string;
  meter: (units: bigint) => string;
}

/** What a relay's final charge was for, or why the app did not pay it. */
export function FinalChargeBill({ turn, price, unit, meter }: Props) {
  if (turn.charge?.declined)
    return (
      <section className="sc-bill">
        <strong className="sc-row sc-gold">
          <Icon name="attention" size={17} />
          Final charge declined
        </strong>
        <p>
          {turn.charge.declined} You paid only for the tokens that arrived, and Starcast won’t pay
          this host again in this tab.
        </p>
      </section>
    );
  const charge = turn.receipt?.final_charge;
  if (!charge || !turn.charge?.units) return null;
  const total = BigInt(turn.receipt!.turn_amount_stroops);
  const lines = chargeLines(charge);
  // Lines are rounded and tokens are whole, so say what makes up the difference to the total.
  const rest = total - lines.reduce((sum, line) => sum + line.amount, 0n);
  return (
    <section className="sc-bill" aria-label="Cost breakdown">
      <strong>Cost breakdown</strong>
      <dl>
        {lines.map((line) => (
          <div key={line.label}>
            <dt>
              {line.label}
              <small>
                {line.tokens.toLocaleString()} tokens × {formatUsdcUnits(line.rate)} {unit} per 1M
              </small>
            </dt>
            <dd>
              {meter(line.amount)} {unit}
              {line.rounded && <small>rounded</small>}
            </dd>
          </div>
        ))}
        {rest !== 0n && (
          <div>
            <dt>{rest > -price ? "Rounding to whole tokens" : "Not charged to you"}</dt>
            <dd>
              {meter(rest)} {unit}
            </dd>
          </div>
        )}
        <div className="sc-bill-total">
          <dt>Total</dt>
          <dd>
            {meter(total)} {unit}
          </dd>
        </div>
      </dl>
      <p>
        {turn.tokens.toLocaleString()} tokens were paid as they arrived. The final charge of{" "}
        {meter(BigInt(turn.charge.units) * price)} {unit} paid the rest.
        {charge.long_prompt_applied && " The request was long enough for the long-prompt rates."}
      </p>
    </section>
  );
}
