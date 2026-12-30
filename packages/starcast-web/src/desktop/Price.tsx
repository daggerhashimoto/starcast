/** One draft, priced by the buyer that will send it. No second estimate or payment path. */
import { useState } from "react";
import { dateTime, inputSummary, number, plural, rate, shorten } from "../components/format.js";
import type { DirectoryOffering } from "../lib/directory.js";
import type { DraftQuote } from "../lib/draft.js";
import { manifestExpiresAt } from "../lib/manifest.js";
import { providerName } from "../lib/market.js";
import { nanodollarsToStroopsCeil, type PricingNusd, type TokenRates } from "../lib/metering.js";
import { exact } from "./money.js";
import { Facts, Sheet } from "./parts.js";

interface PriceProps {
  item: DirectoryOffering;
  quote: DraftQuote;
  hasText: boolean;
  changed: boolean;
  outputLimit: number | undefined;
  setOutputLimit: (limit?: number) => void;
  onAccept: () => void;
  onReload: () => void;
  stale: boolean;
}

function RateLine({ rates }: { rates: TokenRates }) {
  return <Facts rows={[
    ["Fresh input / output", `${rate(rates.input)} / ${rate(rates.output)}`],
    ["Cache read / write", `${rate(rates.cache_read)} / ${rate(rates.cache_write)}`],
  ]} />;
}

export function Rates({ pricing }: { pricing: PricingNusd }) {
  return <>
    <h3>Seller rates per million tokens</h3>
    <RateLine rates={pricing} />
    {pricing.long_context && <>
      <h3>Above {number(pricing.long_context_threshold)} input tokens</h3>
      <RateLine rates={pricing.long_context} />
    </>}
  </>;
}

export function Price({ item, quote, hasText, changed, outputLimit, setOutputLimit, onAccept, onReload, stale }: PriceProps) {
  const [open, setOpen] = useState(false);
  const { offering } = item;
  const provider = providerName(offering);
  const priced = "maxOutput" in quote ? quote : null;
  const additional = priced?.approval.maxAdditionalLockStroops;
  const summary = hasText && priced && !quote.error;
  const error = stale ? "Couldn’t refresh prices." : quote.error;
  const address = item.sellerAddress;
  const limit = priced?.maxOutput;
  return (
    <>
      <div className="quote">
        <div className="quote-line">
          <div>
            <span className="mono" title={address}>Seller {shorten(address)}</span>
            {provider && <span>{provider}</span>}
          </div>
          <button type="button" className="link" aria-haspopup="dialog" onClick={() => setOpen(true)}>
            {changed ? "Review Changes…" : "Price & Limit…"}
          </button>
        </div>
        {changed && <p className="warn" role="alert">The seller or offer changed. Review it before sending.</p>}
        {error && <p className="warn" role="alert">{error}
          <button type="button" className="link" onClick={onReload}>Refresh Offers</button>
        </p>}
        {!error && <div className="quote-line num" aria-label="Price of this request">
          {summary ? <>
            <span>Est. {exact(nanodollarsToStroopsCeil(priced.estimatedNusd))} USDC</span>
            <span>Max {exact(priced.maxTurnStroops)} USDC</span>
            <span>{additional ? `Hold up to ${exact(additional)} USDC` : "No extra hold"}</span>
          </> : <span>{offering.pricing_nusd.long_context && "Base · "}{rate(offering.pricing_nusd.input)} in · {rate(offering.pricing_nusd.output)} out per 1M</span>}
          {limit !== undefined && <span>{number(limit)} output limit</span>}
        </div>}
        {hasText && priced && (priced.withheld > 0 || priced.omitted > 0) &&
          <p>{priced.withheld > 0 && `${plural(priced.withheld, "earlier message")} left out. `}
            {priced.omitted > 0 && `${plural(priced.omitted, "message")} left out for length.`}</p>}
      </div>
      {open && <Sheet label="Price and limit" className="review" onClose={() => setOpen(false)}>
        <header><h2>Price and limit</h2><button type="button" className="btn" onClick={() => setOpen(false)}>{changed ? "Cancel" : "Done"}</button></header>
        <section>
          {changed && <p className="warn" role="alert">Check the seller, price and limits before accepting.</p>}
          <label className="amount">
            <span>Output limit</span>
            <input type="number" className="in num" aria-label="Output limit" min={1} max={offering.max_output_tokens}
              placeholder={limit?.toString() ?? "Enter a limit"} inputMode="numeric" value={outputLimit || ""}
              onChange={e => setOutputLimit(e.target.value === "" ? 0 : Number(e.target.value))} />
            <span>tokens</span>
            <button type="button" className="btn" onClick={() => setOutputLimit()}>Reset</button>
          </label>
          {error && <p className="warn" role="alert">{error}
            <button type="button" className="link" onClick={onReload}>Refresh Offers</button>
          </p>}
          {summary && <>
            <Facts rows={[
              ["Estimated charge", `${exact(nanodollarsToStroopsCeil(priced.estimatedNusd))} USDC`],
              ["Maximum charge", `${exact(priced.maxTurnStroops)} USDC`],
              ["Already reserved", priced.unconfirmed ? "Unconfirmed" : `${exact(priced.lockedStroops)} USDC`],
              ["Maximum extra reserve", `${exact(priced.approval.maxAdditionalLockStroops)} USDC`],
            ]} />
            <p className="hint">{inputSummary(priced.estimatedInput, priced.included)}{" "}
              The estimate uses the full output limit with no cache discount. Reasoning counts as output. The maximum includes formatting, cache writes and long-request rates.</p>
            <p className="hint">Up to {exact(priced.reservedAfterStroops)} USDC may be reserved for this seller. Any unused USDC becomes available when the channel closes.</p>
          </>}
        </section>
        <section>
          <h3>Signed offer</h3>
          <Facts rows={[
            ["Model", offering.service_id],
            ["Seller", <span className="mono">{address}</span>],
            item.supportsE2ee && ["Messages", "Encrypted"],
            !!provider && ["Provider", provider],
            ["Context / output", `${number(offering.context_length)} / ${number(offering.max_output_tokens)} tokens`],
            ["Expires", dateTime(manifestExpiresAt(item.manifest))],
          ]} />
          <p className="hint">The seller signed this offer. Starcast hasn’t verified its location or hardware.</p>
          <Rates pricing={offering.pricing_nusd} />
          <p className="hint">Last test · {item.lastProbeAtUnix ? dateTime(item.lastProbeAtUnix) : "No recent result"}. The seller’s signature doesn’t cover test results.</p>
        </section>
        {changed && <footer><button type="button" className="btn main-btn" disabled={!!error}
          onClick={() => { onAccept(); setOpen(false); }}>Accept New Terms</button></footer>}
      </Sheet>}
    </>
  );
}
