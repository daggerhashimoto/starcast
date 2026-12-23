import type { TokenMoney } from "../../config/contracts";
import { publishedRate } from "../../config/labels";
import { chargeLines } from "../../lib/finalCharge";
import type { ChatTurn } from "../../lib/mppChat";
import { Icon } from "../Icon";
import { countOf } from "./ReceiptParts";

interface Props {
  turn: ChatTurn;
  /** The reply's price per token. */
  price: bigint;
  money: TokenMoney;
}

/** What a relay's final charge was for, or why the app did not pay it. */
export function FinalChargeBill({ turn, price, money }: Props) {
  if (turn.charge?.declined)
    return (
      <section className="sc-record sc-bill">
        <h4 className="sc-row sc-gold">
          <Icon name="attention" size={17} />
          Final charge declined
        </h4>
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
    <section className="sc-record sc-bill" aria-label="Cost breakdown">
      <h4>Cost breakdown</h4>
      <dl>
        {lines.map((line) => (
          <div key={line.label}>
            <dt>
              {line.label}
              <small>
                {countOf(line.tokens, "token")} at {publishedRate(line.rate)} / 1M
              </small>
            </dt>
            <dd>
              {money.meter(line.amount)} {money.unit}
              {line.rounded && <small>rounded</small>}
            </dd>
          </div>
        ))}
        {rest !== 0n && (
          <div>
            <dt>{rest > -price ? "Rounding to whole tokens" : "Not charged to you"}</dt>
            <dd>
              {money.meter(rest)} {money.unit}
            </dd>
          </div>
        )}
        <div className="sc-bill-total">
          <dt>Total</dt>
          <dd>
            {money.meter(total)} {money.unit}
          </dd>
        </div>
      </dl>
      <p>
        {turn.tokens === 1 ? "1 token was" : `${turn.tokens.toLocaleString("en-US")} tokens were`}{" "}
        paid for as they arrived. The final charge of {money.meter(BigInt(turn.charge.units) * price)}{" "}
        {money.unit} paid the rest.
        {charge.long_prompt_applied && " The request was long enough for the long-prompt rates."}
        {turn.receipt!.stopped &&
          " This reply ended early. You don’t pay for text you didn’t get, but your input and the model’s thinking still count."}
      </p>
    </section>
  );
}
