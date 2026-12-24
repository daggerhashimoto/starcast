import { Component, createRef, useState, type ButtonHTMLAttributes } from "react";
import type { TokenMoney } from "../../config/contracts";
import { VOUCHER_CADENCE, type ChatTurn } from "../../lib/mppChat";
import { Icon } from "../Icon";

/** Strokes of light per signed total, on the live trail, and in the mark on a finished receipt. */
const PER_TOTAL = 8;
const TRAIL = 80;
const MARK = 16;
const PITCH = 4.6;
const GAP = 3.4;
const CENT = 100_000n;

const reach = (stroke: number) => stroke * PITCH + Math.floor(stroke / PER_TOTAL) * GAP;

/** Pads a running cost to the decimals of its price, so the digits never change its width. */
export function steady(text: string, price: bigint): string {
  const [whole, fraction] = text.split(".");
  if (fraction === undefined) return text;
  const trailing = /0*$/.exec(price.toString())![0].length;
  return `${whole}.${fraction.padEnd(Math.max(4, 7 - trailing), "0")}`;
}

/** What an amount of USDC means to someone who thinks in cents. */
function inCents(units: bigint): string {
  if (units <= 0n) return "";
  if (units < CENT) return "less than a cent";
  const cents = Number((units + CENT / 2n) / CENT);
  return cents < 100 ? `about ${cents} ${cents === 1 ? "cent" : "cents"}` : "";
}

/** Quiet leading zeros, so 0.0000126 reads as 126 of something very small. */
function Figure({ value, unit }: { value: string; unit: string }) {
  const zeros = /^0\.0*/.exec(value)?.[0] ?? "";
  return (
    <>
      <span className="sc-zeros">{zeros}</span>
      {value.slice(zeros.length)} <small>{unit}</small>
    </>
  );
}

/**
 * The money as light. Eight strokes make one running total, newest first. It leaves the
 * number dim and brightens once your browser has signed for it.
 */
function Ribbon({
  tokens,
  cadence,
  done,
  flaw,
}: {
  tokens: number;
  cadence: number;
  done: boolean;
  flaw?: number;
}) {
  const drawn = Math.ceil((tokens * PER_TOTAL) / cadence);
  const signed = Math.floor(tokens / cadence) * PER_TOTAL;
  const front = drawn - 1;
  const shown = done ? MARK : Math.min(drawn, TRAIL);
  const width = Math.ceil(reach(done ? MARK : TRAIL) + GAP);
  return (
    <svg
      className="sc-ribbon"
      viewBox={`0 0 ${width} 21`}
      preserveAspectRatio="xMinYMid slice"
      fill="none"
      aria-hidden="true"
    >
      <g style={{ transform: `translateX(${reach(front)}px)` }}>
        {Array.from({ length: shown }, (_, rank) => {
          const stroke = front - rank;
          // A total signs from its newest stroke outwards.
          const place = PER_TOTAL - 1 - (((stroke % PER_TOTAL) + PER_TOTAL) % PER_TOTAL);
          return (
            <path
              key={stroke}
              className={done || stroke < signed ? "is-lit" : undefined}
              d={`M${1 - reach(stroke)} 18.5l3.75-15`}
              style={{ animationDelay: (done ? rank * 12 : place * 22) + "ms" }}
              strokeOpacity={0.7 + 0.3 * Math.cos(stroke * 0.68)}
              stroke={rank === flaw ? "#ffb885" : "currentColor"}
              strokeWidth="1.9"
            />
          );
        })}
      </g>
    </svg>
  );
}

/**
 * The live meter and the receipt are one button. When the reply ends, its number and its ribbon
 * glide from where they were to their place in the receipt line.
 */
class Condensing extends Component<
  ButtonHTMLAttributes<HTMLButtonElement> & { done: boolean },
  object,
  DOMRect[] | null
> {
  private box = createRef<HTMLButtonElement>();
  private parts() {
    return [...this.box.current!.querySelectorAll<Element>(".sc-turn-cost, .sc-ribbon")];
  }
  getSnapshotBeforeUpdate(previous: { done: boolean }) {
    if (previous.done || !this.props.done || !this.box.current?.animate) return null;
    if (matchMedia("(prefers-reduced-motion: reduce)").matches) return null;
    return this.parts().map((el) => el.getBoundingClientRect());
  }
  componentDidUpdate(_: unknown, __: unknown, before: DOMRect[] | null) {
    if (!before) return;
    this.parts().forEach((el, i) => {
      const from = before[i];
      const to = el.getBoundingClientRect();
      if (!from?.width || !to.width || !to.height) return;
      const x = from.left - to.left;
      const y = from.top - to.top;
      const size = from.height / to.height;
      el.animate(
        [
          { transform: `translate(${x}px, ${y}px) scale(${size})` },
          { transform: "none" },
        ],
        { duration: 400, easing: "cubic-bezier(.22,.78,.16,1)" },
      );
    });
  }
  render() {
    const { done: _, ...button } = this.props;
    return <button ref={this.box} type="button" {...button} />;
  }
}

export function TurnMeter({
  turn,
  price,
  money,
  selected,
  label,
  onToggle,
}: {
  turn: ChatTurn;
  price: bigint;
  money: TokenMoney;
  selected: boolean;
  /** Names the receipt for a screen reader: which reply, and what paid for it. */
  label: string;
  onToggle: () => void;
}) {
  const { receipt, tokens } = turn;
  const [wasLive] = useState(!receipt);
  const cadence = turn.cadence ?? VOUCHER_CADENCE;
  const signatures = Math.floor(tokens / cadence);
  const { free } = turn;
  const cost = receipt ? BigInt(receipt.turn_amount_stroops) : BigInt(tokens) * price;
  const count = `${tokens.toLocaleString()} ${tokens === 1 ? "token" : "tokens"}`;
  const cents = money.isPayment ? inCents(cost) : "";
  const flaw = receipt?.bait_and_switch_tampered
    ? Math.min(
        MARK - 1,
        Math.floor(((receipt.tampered_layer ?? 0) * MARK) / Math.max(1, receipt.layer_hashes.length)),
      )
    : undefined;
  return (
    <Condensing
      done={!!receipt}
      className={receipt ? "sc-receipt" + (wasLive ? " is-signed" : "") : "sc-token-count"}
      disabled={!receipt}
      aria-expanded={receipt ? selected : undefined}
      onClick={onToggle}
    >
      {receipt?.stopped && <strong>Stopped</strong>}
      <span className="sc-meter-text">
        <span className="sc-meter-sum">
          {receipt && (
            <span className="sc-meter-lead">This reply {free ? "was" : "cost"} </span>
          )}
          <span className="sc-turn-cost">
            {free ? (
              receipt ? (
                "free"
              ) : (
                "Free"
              )
            ) : (
              <Figure
                value={receipt ? money.meter(cost) : steady(money.meter(cost), price)}
                unit={money.unit}
              />
            )}
          </span>
        </span>
        <span className="sc-meter-note">
          {free
            ? tokens
              ? count
              : "The relay pays for this reply"
            : receipt
              ? turn.charge?.units
                ? `${count} + final charge`
                : [cents, count].filter(Boolean).join(" · ")
              : !tokens
                ? // A relay may bill for input and hidden thinking once the reply ends. Say so before it does.
                  turn.open
                  ? "Input is added at the end"
                  : "You pay as the words arrive"
                : `${count} · ${
                    turn.open
                      ? "input is added at the end"
                      : signatures ? `signed ${signatures === 1 ? "once" : `${signatures} times`}` : `signing every ${cadence}`
                  }`}
        </span>
      </span>
      {/* The strokes stand for signed money. */}
      {!free && <Ribbon tokens={tokens} cadence={cadence} done={!!receipt} flaw={flaw} />}
      {receipt ? (
        <>
          <Icon name="down" size={13} className="sc-next" />
          <span className="sr-only">{label}</span>
        </>
      ) : (
        !free && signatures > 0 && <i className="sc-signing" key={signatures} aria-hidden="true" />
      )}
    </Condensing>
  );
}
