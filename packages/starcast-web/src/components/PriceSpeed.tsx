import type { DirectoryOffering } from "../hooks/index.js";
import { axisTicks } from "./fleet.js";
import { compact, gpuName, number, rate, shorten } from "./format.js";

interface Point {
  speed: number;
  price: number;
  offers: DirectoryOffering[];
}

/** An exact tie is one point with a separate, selectable row for every seller and model. */
export function PriceSpeed({ offerings, inspect }: { offerings: DirectoryOffering[]; inspect: (id: string) => void }) {
  const byValue = new Map<string, Point>();
  for (const item of offerings) {
    const speed = item.tokensPerSec;
    if (speed == null) continue;
    const price = item.offering.pricing_nusd.output;
    const key = `${speed}/${price}`;
    const point = byValue.get(key);
    if (point) point.offers.push(item);
    else byValue.set(key, { speed, price, offers: [item] });
  }
  const points = [...byValue.values()];
  if (!points.length) return null;
  const prices = axisTicks(Math.max(...points.map(p => p.price)));
  const speeds = axisTicks(Math.max(...points.map(p => p.speed)));
  const right = prices.at(-1)!;
  const top = speeds.at(-1)!;
  // Keep the actual coordinates even for a crowded plot. Show numbers only if
  // they will fit at the narrowest width. Hover or focus a row to find its dot.
  const numbered = points.length <= 8 && points.every((a, i) => points.slice(0, i).every(b =>
    Math.max(Math.abs(a.price - b.price) / right, Math.abs(a.speed - b.speed) / top) >= 0.2));
  return (
    <section className="price-speed" aria-label="Speed against price">
      <p>Faster offers appear higher. Lower prices are on the left. Choose an offer to see its details.</p>
      <div className="plot-unit" aria-hidden="true">Tokens per second</div>
      <div className="plot">
        <div className="plot-area" aria-hidden="true">
          {speeds.map(tick => <div key={tick} style={{ bottom: `${(tick / top) * 100}%` }}>
            <span>{compact(tick)}</span>
          </div>)}
        </div>
        <div className="plot-x" aria-hidden="true">
          {prices.filter(Number.isInteger).map(tick =>
            <span key={tick} style={{ left: `${(tick / right) * 100}%` }}>{rate(tick)}</span>)}
        </div>
        <div className="plot-unit" aria-hidden="true">USD per 1M output tokens</div>
        <div className="plot-key">
          {points.map(({ speed, price, offers }, i) => {
            const details = `${number(speed)} tok/s at ${rate(price)} per 1M output tokens`;
            const first = offers[0]!;
            const description = offers.length === 1 ? `${gpuName(first)}, ${first.offering.service_id}` : `Compare ${offers.length} offers`;
            const position = { left: `${(price / right) * 100}%`, top: `calc(var(--plot-height) * ${1 - speed / top})` };
            return (
              <div className="plot-set" key={`${speed}/${price}`}>
                {numbered ? <button type="button" className="plot-mark" tabIndex={-1} style={position}
                  title={`${description} · ${details}`} aria-label={`Point ${i + 1}, ${description}, ${details}`}
                  onClick={event => {
                    if (offers.length === 1) inspect(first.id);
                    else event.currentTarget.parentElement?.querySelector<HTMLButtonElement>(".plot-label")?.focus();
                  }}>
                  <span>{i + 1}</span>
                </button> : <span aria-hidden="true" className="plot-mark" style={position}><span /></span>}
                {offers.map(item => (
                  <button type="button" key={item.id} className="plot-label" onClick={() => inspect(item.id)}
                    aria-description={`${item.sellerAddress}. Price per 1M output tokens.`}>
                    <span className="plot-index" aria-hidden="true">{numbered ? i + 1 : "•"}</span>
                    <span className="plot-name"><strong>{item.offering.service_id}</strong>
                      <span>{gpuName(item)} <span className="plot-seller">· {shorten(item.sellerAddress)}</span></span></span>
                    <span className="plot-values"><strong>{rate(price)}</strong><span>{number(speed)} tok/s</span></span>
                  </button>
                ))}
              </div>
            );
          })}
        </div>
      </div>
    </section>
  );
}
