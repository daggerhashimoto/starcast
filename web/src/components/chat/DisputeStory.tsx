import { useEffect, useState } from "react";
import type { TokenMoney } from "../../config/contracts";
import type { OpmlFraudVerdict } from "../../types/soroban";
import { Icon } from "../Icon";
import { LayerTrace } from "./LayerTrace";
import { countOf } from "./ReceiptParts";

export interface Range {
  lo: number;
  hi: number;
}
type Verdict = Pick<
  OpmlFraudVerdict,
  "layerIdx" | "rowIdx" | "claimedYQ10" | "computedYQ10" | "slashedStakeStroops" | "fraudProven"
>;

/** The judge always asks about the middle layer, so the layer it ends on fixes every round before it. */
export function searchFor(layer: number, layers: number): Range[] {
  const rounds: Range[] = [{ lo: 0, hi: layers - 1 }];
  for (;;) {
    const { lo, hi } = rounds[rounds.length - 1];
    if (lo >= hi) return rounds;
    const mid = Math.floor((lo + hi) / 2);
    rounds.push(layer > mid ? { lo: mid + 1, hi } : { lo, hi: mid });
  }
}

const signed = (value: number) => String(value).replace("-", "−");

function explain(rounds: Range[], at: number, row?: number | null) {
  const { lo, hi } = rounds[at];
  if (!at)
    return `All ${hi - lo + 1} layers are in question. Each round compares one hash and rules out about half of them.`;
  const before = rounds[at - 1];
  const middle = Math.floor((before.lo + before.hi) / 2);
  const finding =
    lo > before.lo
      ? `The hashes for layer ${middle} match, so the mismatch comes later.`
      : `The hashes for layer ${middle} differ, so the mismatch is there or earlier.`;
  return lo === hi
    ? `Round ${at}. ${finding} Only layer ${lo} is left${row == null ? "." : `, and the contract checked row ${row} of it.`}`
    : `Round ${at}. ${finding} Layers ${lo} to ${hi} are left.`;
}

/** How a dispute narrows the whole model down to one layer. */
function Search({
  rounds,
  layer,
  row,
  count,
  hashes,
}: {
  rounds: Range[];
  layer?: number;
  row?: number | null;
  count: number;
  hashes?: string[];
}) {
  const last = rounds.length - 1;
  const [at, setAt] = useState(last);
  const [playing, setPlaying] = useState(false);
  useEffect(() => {
    if (!playing) return;
    if (at >= last) {
      setPlaying(false);
      return;
    }
    const timer = setTimeout(() => setAt(at + 1), 1100);
    return () => clearTimeout(timer);
  }, [playing, at, last]);
  const found = at === last;
  return (
    <>
      <LayerTrace
        count={count}
        layer={found ? layer : undefined}
        bounds={rounds[at]}
        hashes={hashes}
      />
      {last > 0 && (
        <>
          <div className="sc-rounds" role="group" aria-label={`${last} dispute rounds`}>
            {rounds.map(({ lo, hi }, i) => (
              <button
                key={i}
                type="button"
                aria-pressed={i === at}
                aria-label={`${i ? `Round ${i}` : "Start"}: ${countOf(hi - lo + 1, "layer")} left`}
                className={i <= at ? "is-past" : undefined}
                onClick={() => {
                  setPlaying(false);
                  setAt(i);
                }}
              >
                {hi - lo + 1}
                {(!i || i === last) && <small> {hi === lo ? "layer" : "layers"}</small>}
              </button>
            ))}
          </div>
          <div className="sc-rounds-note">
            <p aria-live="polite">{explain(rounds, at, row)}</p>
            <button
              type="button"
              className="sc-text-action"
              onClick={() => {
                if (!playing && found) setAt(0);
                setPlaying(!playing);
              }}
            >
              <Icon name={playing ? "stop" : "how"} size={16} />
              {playing ? "Pause" : "Replay the search"}
            </button>
          </div>
        </>
      )}
    </>
  );
}

/** A finished dispute, in order: what was searched, what was claimed, what was true, who paid. */
export function DisputeStory({
  rounds,
  layer,
  row,
  count,
  hashes,
  verdict,
  money,
  example = false,
}: {
  rounds: Range[];
  layer?: number;
  row?: number | null;
  count: number;
  hashes?: string[];
  verdict?: Verdict;
  money: TokenMoney;
  /** A recorded run that belongs to someone else. */
  example?: boolean;
}) {
  return (
    <>
      <Search rounds={rounds} layer={layer} row={row} count={count} hashes={hashes} />
      {verdict && (
        <ol className="sc-verdict">
          <li>
            <span>The provider claimed</span>
            <strong className="sc-gold">{signed(verdict.claimedYQ10)}</strong>
            <span className="sc-small">
              for row {row} of layer {layer}.
            </span>
          </li>
          <li>
            <span>The contract computed</span>
            <strong>{signed(verdict.computedYQ10)}</strong>
            <span className="sc-small">when it did the same row itself on Stellar.</span>
          </li>
          {verdict.fraudProven && (
            <li>
              <span>So the provider lost</span>
              <strong>
                {money.amount(verdict.slashedStakeStroops)} <small>{money.unit}</small>
              </strong>
              <span className="sc-small">
                from the separate bond it posted for this result.{" "}
                {example ? "The buyer’s" : "Your"} deposit came back in full.
              </span>
            </li>
          )}
        </ol>
      )}
      {example && (
        <p className="sc-story-note">
          The recording kept the layer, the row and the number of rounds. The steps between them
          follow from the contract’s rule of always comparing the middle layer.
        </p>
      )}
    </>
  );
}
