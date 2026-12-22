import { useId, useState } from "react";
import type { TokenMoney } from "../../config/contracts";
import type { MppSignedVoucher } from "../../types/soroban";
import { Scrub } from "./Scrub";
import { countOf } from "./ReceiptParts";

const WIDTH = 360;
const HEIGHT = 132;
/** How far each step leans to the right, for every unit of height. */
const LEAN = 0.13;
/** More steps than this would be thinner than a pixel on a phone. */
const MOST = 90;

/** The payment growing: one ribbon step per signature, as high as the total it covers. */
export function PaymentSteps({
  vouchers,
  money,
  from,
  charged,
}: {
  vouchers: MppSignedVoucher[];
  money: TokenMoney;
  /** Tokens that were already paid for before the first of these signatures. */
  from: number;
  /** A final charge is in these totals, so they count more than the tokens that arrived. */
  charged: boolean;
}) {
  const id = useId();
  const [hover, setHover] = useState<number>();
  const [kept, setKept] = useState<number>();
  const every = Math.ceil(vouchers.length / MOST);
  const steps = vouchers.filter((_, i) => (vouchers.length - 1 - i) % every === 0);
  const last = steps.length - 1;
  const index = Math.min(hover ?? kept ?? last, last);
  const now = steps[index];
  const span = Math.max(1, steps[last].cumulativeTokens - from);
  const covers = !charged
    ? `after ${countOf(now.cumulativeTokens, "token")}`
    : now.paysCharge
      ? "with the final charge"
      : "";
  const pitch = (WIDTH - HEIGHT * LEAN) / steps.length;
  return (
    <figure className="sc-steps-paid">
      <div className="sc-split sc-steps-now">
        <strong>
          {money.meter(now.cumulativeAmountStroops)} <small>{money.unit}</small>
        </strong>
        <span className="sc-small">{covers}</span>
      </div>
      <div className={vouchers.length > 1 ? "sc-steps-view" : "sc-steps-view is-single"}>
        <svg viewBox={`0 0 ${WIDTH} ${HEIGHT}`} preserveAspectRatio="none" aria-hidden="true">
          <defs>
            <linearGradient id={id} x1="0" y1="0" x2="0" y2="1">
              <stop stopColor="#d8fff1" />
              <stop offset=".1" stopColor="#98f7d5" />
              <stop offset="1" stopColor="#3d8871" stopOpacity=".5" />
            </linearGradient>
          </defs>
          {steps.map((v, i) => {
            const height = 8 + ((v.cumulativeTokens - from) / span) * (HEIGHT - 12);
            const x = i * pitch;
            const width = Math.max(1, pitch - Math.min(4, pitch * 0.24));
            const lean = height * LEAN;
            return (
              <path
                key={v.voucherSeq}
                className={i > index ? "is-later" : i === index ? "is-now" : undefined}
                d={`M${x} ${HEIGHT}l${lean} ${-height}h${width}l${-lean} ${height}Z`}
                fill={`url(#${id})`}
                style={{ animationDelay: Math.round((i / steps.length) * 260) + "ms" }}
              />
            );
          })}
        </svg>
        {steps.length > 1 && (
          <Scrub
            count={steps.length}
            width={100 - (HEIGHT * LEAN * 50) / WIDTH}
            value={index}
            label="Signature"
            text={[now.voucherSeq, covers, `${money.meter(now.cumulativeAmountStroops)} ${money.unit}`].filter(Boolean).join(", ")}
            onHover={setHover}
            onPick={setKept}
          />
        )}
      </div>
      <figcaption className="sc-split sc-caption">
        <span>{!from ? "Start" : charged ? "Earlier replies" : `${countOf(from, "token")} before`}</span>
        <span>{every > 1 ? `1 in ${every} signatures shown` : `Signature #${now.voucherSeq}`}</span>
      </figcaption>
    </figure>
  );
}
