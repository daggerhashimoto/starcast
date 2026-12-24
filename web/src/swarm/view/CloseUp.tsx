import { useContext, type CSSProperties } from "react";
import type { Catch } from "../state";
import { COLUMN } from "./sky/scene";
import type { Story } from "./useStory";
import { SwarmContext } from "./useSwarm";
import { NameIn, whole } from "./words";

/** The words and numbers on top of the columns of light, one of which is wrong. */
export function CloseUp({ step, found, end }: Story) {
  const { state } = useContext(SwarmContext);
  const { said, right, judge, index, row, layer, word } = found;
  const ruled = step === "ruled";
  return (
    <div className="sw-close-up">
      {step !== "dive" && (
        <>
          <Lens said={said} right={right} ruled={ruled} />
          <ol className="sw-numbers" aria-hidden="true">
            {numbersAround(found).map(([place, text]) => (
              <li
                key={place}
                data-wrong={place === index || undefined}
                style={{ "--off": `${(place - index) * COLUMN}px` } as CSSProperties}
              >
                {text}
              </li>
            ))}
          </ol>
          <div className="sw-ruling" role="status">
            <p>
              It said <b className="sw-red">{whole(said)}</b>.{" "}
              {ruled ? (
                <span key="ruled">
                  {judge === "proven" ? "Stellar worked it out: " : `${NameIn(state, found.by)} gets `}
                  <b className="sw-mint">{whole(right)}</b>.
                </span>
              ) : (
                judge !== "unreachable" && (
                  <span key="waits" className="sw-waiting">
                    Stellar is working it out
                  </span>
                )
              )}
            </p>
            <small>
              {ruled && judge !== "proven"
                ? "Stellar can’t be reached right now, so nobody has lost any money yet."
                : `Number ${whole(index + 1)} of ${whole(row)} in layer ${layer + 1}, for word ${word + 1}.`}
            </small>
          </div>
        </>
      )}
      <button className="sc-button sw-back" onClick={end}>
        Back to the sky
      </button>
    </div>
  );
}

function numbersAround({ near, nearFrom, index, said }: Catch): [number, string][] {
  const numbers = near.map((n, i): [number, string] => [nearFrom + i, whole(nearFrom + i === index ? said : n)]);
  // Long ones have no room next to each other.
  const every = numbers.some(([, text]) => text.length > 7) ? 2 : 1;
  return numbers.filter(([place]) => (place - index) % every === 0);
}

/** Pixels from one mark to the next. */
const GAP = 30;

/** A ruler for whole numbers. There is nothing between two marks, so only one answer is right. */
function Lens({ said, right, ruled }: { said: number; right: number; ruled: boolean }) {
  const apart = Math.abs(said - right);
  const step = apart <= 3 ? 1 : roundStep(apart / 2);
  const middle = Math.round((said + right) / 2 / step) * step;
  const y = (n: number) => ((middle - n) / step) * GAP;
  const marks = [-3, -2, -1, 0, 1, 2, 3].map((i) => middle - i * step);
  const letters = Math.max(...marks.map((n) => whole(n).length));
  return (
    <svg className="sw-lens" viewBox="-130 -130 260 260" fontSize={Math.max(10, Math.min(15, 86 / letters))} aria-hidden="true">
      <clipPath id="sw-glass">
        <circle r="104" />
      </clipPath>
      <linearGradient id="sw-lie" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0" stopColor="#ff5a45" />
        <stop offset="1" stopColor="#ff5a45" stopOpacity=".2" />
      </linearGradient>
      <circle r="104" fill="#050b0a" />
      <g clipPath="url(#sw-glass)">
        <rect x="6" y={y(said)} width="58" height="260" fill="url(#sw-lie)" />
        <rect x="6" y={y(said)} width="58" height="2.5" fill="#ffd9d2" />
        {marks.map((n) => (
          <g key={n} transform={`translate(0 ${y(n)})`}>
            <path d="M-26 0H-8" stroke="#8fb8ac" strokeWidth="1.5" />
            {/* The round glass has no room for words at its top and bottom. */}
            {Math.abs(n - middle) <= 2 * step && (
              <text x="-34" dy=".34em" textAnchor="end" data-tone={n === said ? "red" : ruled && n === right ? "mint" : undefined}>
                {whole(n)}
              </text>
            )}
          </g>
        ))}
        {ruled && <path className="sw-truth" d={`M-26 ${y(right)}H110`} stroke="#98f7d5" strokeWidth="2.5" />}
      </g>
      <circle r="106" fill="none" stroke="#cfeefa" strokeWidth="2.5" />
      <circle r="118" fill="none" stroke="#a9d3e2" strokeWidth="9" strokeDasharray="4 11.44" opacity=".75" />
      <path d="M-78 -56A96 96 0 0 1 -20 -94" fill="none" stroke="#fff" strokeWidth="3" opacity=".28" />
    </svg>
  );
}

/** The next larger number that people like to count in: 1, 2, 5, 10, 20, 50 and so on. */
function roundStep(n: number): number {
  const ten = Math.pow(10, Math.floor(Math.log10(n)));
  return ([1, 2, 5].find((k) => k * ten >= n) ?? 10) * ten;
}
