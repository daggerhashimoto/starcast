import { memo, type CSSProperties } from "react";
import { LAYERS, ROWS } from "../sim";

interface Props {
  /** The layers still in question. They spread out to fill the row, so each round zooms in. */
  lo?: number;
  hi?: number;
  /** Being compared right now. */
  probe?: number | null;
  /** Known to differ. */
  bad?: number | null;
  /** Lifted out of the row once the story is over. */
  raised?: boolean;
  /** Tokens are passing through. */
  live?: boolean;
  /** The wrong row, drawn at its real height among the 2,048. */
  row?: number;
  prints?: string[];
}

const all = Array.from({ length: LAYERS }, (_, i) => i);
const EDGE = 6;

/** The 48 layers behind a reply, as plates. Edge-on in a crowd, and turned to face you at the end. */
export const Stack = memo(function Stack({
  lo = 0,
  hi = LAYERS - 1,
  probe = null,
  bad = null,
  raised = false,
  live = false,
  row,
  prints,
}: Props) {
  const count = hi - lo + 1;
  const at = (layer: number) => EDGE + ((layer - lo + 0.5) / count) * (100 - 2 * EDGE);
  const crowd = Math.log2(count) / Math.log2(LAYERS);
  const stage = {
    "--turn": `${20 + 48 * crowd}deg`,
    "--size": 1.3 - 0.3 * crowd,
    "--row": row === undefined ? 0 : row / ROWS,
  } as CSSProperties;
  return (
    <div className={`nx-home-stack${live ? " is-live" : ""}`} aria-hidden="true" style={stage}>
      <div className="nx-home-plates">
        {all.map((layer) => {
          const state =
            layer < lo || layer > hi
              ? " is-out"
              : layer === bad
                ? ` is-bad${raised ? " is-raised" : ""}`
                : layer === probe
                  ? " is-probe"
                  : "";
          return (
            <div
              key={layer}
              className={`nx-home-plate${state}`}
              style={{ "--x": at(layer), "--i": layer } as CSSProperties}
            >
              <i />
              <u />
              {layer === bad && row !== undefined && <s />}
              {count <= 6 && !state.includes("out") && (
                <span>
                  <b>Layer {layer}</b>
                  {prints?.[layer]?.slice(0, 6)}
                </span>
              )}
            </div>
          );
        })}
      </div>
      {row !== undefined && <p className="nx-home-wire" />}
      {probe !== null && count > 6 && (
        <p className="nx-home-probe" style={{ "--x": at(probe) } as CSSProperties}>
          {probe}
        </p>
      )}
    </div>
  );
});
