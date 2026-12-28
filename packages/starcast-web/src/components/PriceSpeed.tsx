import type { CSSProperties } from "react";
import type { DirectoryOffering } from "../hooks/index.js";
import { axisTicks } from "./fleet.js";
import { gpuName, number, rate } from "./format.js";

/** Every measured listing by what its output costs and how fast it comes. The list has the same numbers. */
export function PriceSpeed({ offerings, inspect }: { offerings: DirectoryOffering[]; inspect: (id: string) => void }) {
  const measured = offerings.flatMap(item => item.tokensPerSec === null ? [] :
    [{ item, speed: item.tokensPerSec, price: item.offering.pricing_nusd.output }]);
  if (measured.length < 2) return null;
  const prices = axisTicks(Math.max(...measured.map(({ price }) => price)));
  const speeds = axisTicks(Math.max(...measured.map(({ speed }) => speed)));
  const right = prices.at(-1)!;
  const top = speeds.at(-1)!;
  return (
    <section className="price-speed" aria-label="Speed against price">
      <p>Higher is faster, further left is cheaper.</p>
      <div className="plot-unit" aria-hidden="true">Tokens per second</div>
      <div className="plot">
        <div className="plot-y" aria-hidden="true">
          {speeds.map(tick => <span key={tick} style={{ bottom: `${(tick / top) * 100}%` }}>{number(tick)}</span>)}
        </div>
        <div className="plot-area">
          {speeds.map(tick => <i key={tick} style={{ bottom: `${(tick / top) * 100}%` }} />)}
          {measured.map(({ item, speed, price }) => {
            const x = price / right;
            return (
              <button type="button" key={item.id} className="plot-mark" data-side={x > 0.6 ? "left" : "right"}
                style={{ left: `${x * 100}%`, bottom: `${(speed / top) * 100}%` } as CSSProperties} onClick={() => inspect(item.id)}
                aria-label={`${gpuName(item)}, ${item.offering.service_id}: ${number(speed)} tok/s at ${rate(price)} per 1M output tokens`}>
                <i aria-hidden="true" />
                <span className="plot-label"><strong>{gpuName(item)}</strong>
                  <span>{number(speed)} tok/s, {rate(price)}</span></span>
              </button>
            );
          })}
        </div>
        <div className="plot-x" aria-hidden="true">
          {prices.map(tick => <span key={tick} style={{ left: `${(tick / right) * 100}%` }}>{rate(tick)}</span>)}
        </div>
      </div>
      <div className="plot-unit" aria-hidden="true">USD per 1M output tokens</div>
    </section>
  );
}
