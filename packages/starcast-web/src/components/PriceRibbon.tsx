import type { DirectoryOffering } from "../hooks/index.js";
import { rate } from "./format.js";
import type { PriceScale } from "./prices.js";

/** What output costs next to the other listings, as a stroke of light. The price stands next to it in words. */
export function PriceRibbon({ nusd, scale }: { nusd: number; scale: PriceScale }) {
  return <span className="price-ribbon" aria-hidden="true"><i style={{ width: `${(scale.at(nusd) * 100).toFixed(1)}%` }} /></span>;
}

/** The scale that the ribbons under it share, with a blade for each listing. */
export function PriceAxis({ offerings, scale, active }: { offerings: DirectoryOffering[]; scale: PriceScale; active?: string }) {
  return (
    <div className="price-axis" aria-hidden="true">
      <small>Output, USD per 1M tokens</small>
      <div className="price-axis-line">
        {scale.ticks.map(({ nusd, at }) => <span key={nusd} style={{ left: `${at * 100}%` }}>{rate(nusd)}</span>)}
        {offerings.map(({ id, offering }) => (
          <i key={id} className={id === active ? "chosen" : ""} style={{ left: `${scale.at(offering.pricing_nusd.output) * 100}%` }} />
        ))}
      </div>
    </div>
  );
}
