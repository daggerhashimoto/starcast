import { useContext } from "react";
import type { Catch, Share } from "../state";
import { Sheet } from "./Sheet";
import { SwarmContext, turnIn, useSwarm } from "./useSwarm";
import { capital, count, layersOf, listOf, nameIn, nameOnStar, usdc, whole } from "./words";

/** Who worked on an answer, and the one signature that paid them. */
export function ProofSheet({ id, onClose, onTell }: { id: number; onClose: () => void; onTell: (lie: Catch) => void }) {
  const { state } = useContext(SwarmContext);
  const me = useSwarm((s) => s.me);
  // The link to the payment comes some seconds after the end of an answer.
  const { words, proof } = useSwarm((s) => turnIn(s, id));
  const lie = useSwarm((s) => s.catches.filter((c) => c.turn === id).at(-1));
  if (!proof) return null;
  const { shares, payment, model, modelId } = proof;
  const devices = byDevice(shares);
  const liars = devices.filter((own) => own.some((s) => s.caught)).map(([{ device }]) => nameIn(state, device));
  // No signature pays a device for the work it lied about.
  const paid = (own: readonly Share[]) => own.reduce((sum, s) => sum + (s.caught ? 0 : s.paid), 0);
  // An engine also counts the question and the end of the answer. Here it is about the words in between.
  const most = (counts: number[]) => Math.min(words.length, Math.max(...counts));
  const links = new Map(proof.links.map(({ label, url }) => [url, label]));
  if (lie?.link) links.set(lie.link, "See the ruling on Stellar");
  return (
    <Sheet title="Who made this answer" onClose={onClose}>
      <p>
        {count(words.length, "word")} by {count(devices.length, "device")}.{" "}
        {devices.length === 1
          ? `It ran every layer of ${model}, and nobody checked it.`
          : aboutChecks(shares, words.length, model, liars)}
      </p>
      <ol className="sw-shares">
        {devices.map((own) => (
          <li key={own[0].device} data-caught={own.some((s) => s.caught) || undefined}>
            <b>{nameOnStar(own[0].device, me)}</b>
            <Strip own={own} layers={Math.max(...shares.map((s) => s.layers[1]))} />
            <span>
              {spans(own).map((span) => (
                <span key={span[0]}>{layersOf(span)}</span>
              ))}
            </span>
            <span>
              {own.some((s) => s.caught)
                ? "caught lying"
                : `${count(most(own.map((s) => s.words)), "word")}, ${most(own.map((s) => s.checked))} checked`}
            </span>
            {payment && <span className="sw-money">{usdc(paid(own))}</span>}
          </li>
        ))}
      </ol>
      {payment ? (
        <section>
          <h3>One signature paid {devices.length === 1 ? "for it" : lie ? "all the others" : "all of them"}</h3>
          <dl className="sw-facts">
            <Fact name="Together">{usdc(paid(shares))} USDC, test money for now</Fact>
            <Fact name="All answers so far">
              {usdc(payment.total)} USDC, by signature number {whole(payment.number)}
            </Fact>
            <Fact name="Signature">{payment.signature}</Fact>
            <Fact name="Signed with key">{payment.key}</Fact>
            <Fact name="Fingerprint of the AI">{modelId}</Fact>
          </dl>
        </section>
      ) : (
        <p className="sw-quiet">
          Nobody was paid for this answer. That needs a connection to Stellar while the words are written.
        </p>
      )}
      <div className="sw-choices">
        {[...links].map(([url, label]) => (
          <a key={url} className="sc-button" href={url} target="_blank" rel="noreferrer">
            {label}
          </a>
        ))}
        {lie && (
          <button className="sc-button sw-red" onClick={() => (onClose(), onTell(lie))}>
            See the lie again
          </button>
        )}
      </div>
      {payment && !proof.links.length && (
        <p className="sw-quiet">
          Nothing is on Stellar for this answer yet. Any device can send this signature there to collect
          the money.
        </p>
      )}
    </Sheet>
  );
}

/** A device can have several slices: its own, and the ones that it checks. */
function byDevice(shares: readonly Share[]): Share[][] {
  const devices = new Map<string, Share[]>();
  for (const share of shares) devices.set(share.device, [...(devices.get(share.device) ?? []), share]);
  return [...devices.values()];
}

/** The layers that a device ran, from the first to the last. Slices next to each other become one span. */
function spans(own: readonly Share[]): [from: number, to: number][] {
  const all: [number, number][] = [];
  for (const { layers } of [...own].sort((a, b) => a.layers[0] - b.layers[0])) {
    const last = all.at(-1);
    if (last && layers[0] <= last[1]) last[1] = Math.max(last[1], layers[1]);
    else all.push([...layers]);
  }
  return all;
}

/** How much of the work was done twice, and what came of it. */
function aboutChecks(shares: readonly Share[], words: number, model: string, liars: string[]): string {
  const caught = `${listOf(liars)} ${liars.length > 1 ? "were" : "was"} caught`;
  if (ranTwice(shares, words))
    return liars.length > 0
      ? `Every layer of ${model} ran on two of them. That is how ${caught}.`
      : `Every layer of ${model} ran on two of them, and they agreed on every number.`;
  const rest = shares.some(({ checked }) => checked > 0)
    ? `Some layers of ${model} ran on only one of them, at least for a while, so nobody checked that part.`
    : `Every layer of ${model} ran on only one of them, so nobody checked their work.`;
  return liars.length > 0 ? `${capital(caught)}. ${rest}` : rest;
}

/** Whether two devices got the same numbers for every word, all the way through the AI. */
function ranTwice(shares: readonly Share[], words: number): boolean {
  let layer = 0;
  for (const { layers, checked, caught } of [...shares].sort((a, b) => a.layers[0] - b.layers[0]))
    if (layers[0] <= layer && checked >= words && !caught) layer = Math.max(layer, layers[1]);
  return layer === Math.max(...shares.map((s) => s.layers[1]));
}

/** All layers of the AI, with the ones that a device ran in color. */
function Strip({ own, layers }: { own: Share[]; layers: number }) {
  const at = (layer: number) => `${(100 * layer) / layers}%`;
  return (
    <span className="sw-strip" style={{ "--one": at(1) } as React.CSSProperties}>
      {spans(own).map(([from, to]) => (
        <i key={from} style={{ left: at(from), width: `calc(${at(to - from)} - 2px)` }} />
      ))}
    </span>
  );
}

function Fact({ name, children }: { name: string; children: React.ReactNode }) {
  return (
    <div>
      <dt>{name}</dt>
      <dd>{children}</dd>
    </div>
  );
}
