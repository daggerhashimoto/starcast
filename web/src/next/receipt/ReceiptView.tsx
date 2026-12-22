import { useEffect, useState, type ReactNode } from "react";
import { CopyButton } from "../../components/Controls";
import { Icon, Star } from "../../components/Icon";
import { decodeReceipt, LAYERS, model, usd, type Model, type ReceiptData } from "../sim";
import { paths, useRoute } from "../route";
import { LayerSearch, lastRange, plain, ProofPath } from "../ui/ProofSteps";
import { Bill, Digits } from "./Bill";
import { inspect, verdictOf, type Inspection } from "./inspect";
import { Slab } from "./Slab";
import { clock, day, timeLeft, useTimeLeft } from "./time";
import "./receipt.css";

type Of<S extends ReceiptData["proof"]["state"]> = Extract<ReceiptData["proof"], { state: S }>;
const whole = (n: number) => n.toLocaleString("en-US").replace("-", "−");
const Stop = () => <i className="nx-rcpt-stop" aria-hidden="true" />;

export default function ReceiptView() {
  const route = useRoute();
  const link = route.name === "receipt" ? route.data : null;
  return <div className="nx-page nx-rcpt">{link && <Receipt key={link} link={link} />}</div>;
}

function Receipt({ link }: { link: string }) {
  const [data, setData] = useState<ReceiptData | null>();
  const [found, setFound] = useState<Inspection>();
  const [run, setRun] = useState(0);
  useEffect(() => {
    let current = true;
    void (async () => {
      const read = await decodeReceipt(link);
      const result = read && (await inspect(read));
      if (!current) return;
      setData(read);
      setFound(result ?? undefined);
    })();
    return () => void (current = false);
  }, [link, run]);

  if (data === null) return <Broken />;
  if (!data || !found) return <div className="nx-rcpt-wait" role="status" aria-label="Opening the receipt" />;
  return <Opened key={run} data={data} found={found} again={() => setRun(run + 1)} />;
}

function Opened({ data, found, again }: { data: ReceiptData; found: Inspection; again: () => void }) {
  const verdict = verdictOf(found);
  const checks = describe(data, found);
  // The checks finish in milliseconds. Show them one at a time so there is something to follow.
  const [shown, setShown] = useState(() =>
    matchMedia("(prefers-reduced-motion: reduce)").matches ? checks.length : 0,
  );
  const settled = shown >= checks.length;
  useEffect(() => {
    if (settled) return;
    const timer = setTimeout(() => setShown(shown + 1), shown ? 260 : 520);
    return () => clearTimeout(timer);
  }, [shown, settled]);

  const chosen = model(data.modelId);
  return (
    <article className={`is-${verdict}`}>
      <Slab
        cut={found.cut}
        other={found.other}
        fit={!settled || verdict === "unknown" ? "apart" : verdict === "good" ? "shut" : "never"}
        top={
          <>
            <div className="nx-rcpt-head">
              <span>
                <Star size={20} /> Starcast receipt
              </span>
              <span className="nx-rcpt-sim">Simulated. No money moved.</span>
            </div>
            {verdict === "bad" ? (
              <Refused data={data} found={found} chosen={chosen} />
            ) : (
              <Front data={data} chosen={chosen} />
            )}
          </>
        }
        base={
          <div className="nx-rcpt-checks">
            <div className="nx-rcpt-row">
              <h2 role="status">
                {!settled
                  ? "Checking it in your browser"
                  : verdict === "good"
                    ? "The two halves fit"
                    : verdict === "bad"
                      ? "The two halves don’t fit"
                      : "This browser can’t finish the check"}
              </h2>
              <p>
                {settled &&
                  `${verdict === "unknown" ? "The rest was checked" : "Checked in your browser"} in ${Math.max(1, Math.round(found.ms))} ms. Nothing was uploaded.`}
              </p>
              <button type="button" className="sc-text-action" onClick={again} disabled={!settled}>
                <Icon name="refresh" size={14} /> Check again
              </button>
            </div>
            <ul>
              {checks.map((check, i) => (
                <li key={check.name} className={i < shown ? `is-${check.mark}` : "is-waiting"}>
                  <Mark mark={i < shown ? check.mark : "waiting"} />
                  <h3>{check.name}</h3>
                  <p>{check.means}</p>
                </li>
              ))}
            </ul>
          </div>
        }
      />
      <p className="nx-rcpt-hint">
        The edge between the halves is cut from the numbers that were signed. Edit the link and they
        stop fitting.
      </p>
      {verdict === "bad" ? (
        <Section title="What to do now">
          <p>
            Ask for the original link and open that one. If it fails too, it was already changed when
            it reached the person who sent it.
          </p>
        </Section>
      ) : (
        <Story data={data} chosen={chosen} />
      )}
      <p className="nx-rcpt-invite">
        Starcast lets you pay for AI by the token, from a budget that can’t be overspent.
        <a className="sc-link" href={paths.home}>
          Try it with pretend money <Icon name="send" size={14} />
        </a>
      </p>
    </article>
  );
}

type MarkName = "yes" | "no" | "none" | "waiting";
function Mark({ mark }: { mark: MarkName }) {
  const said = { yes: "Passed", no: "Failed", none: "Not checked", waiting: "Checking" }[mark];
  return (
    <svg className="nx-rcpt-mark" viewBox="0 0 20 20" width="20" height="20" role="img" aria-label={said}>
      <path className="nx-rcpt-slat" d="M5 2.5h13L15 17.5H2Z" />
      {mark === "yes" && <path d="m6.4 10.3 2.5 2.6 4.9-6" />}
      {mark === "no" && <path d="m7 7 6 6M13 7l-6 6" />}
      {mark === "none" && <path d="M7 10h6" />}
    </svg>
  );
}

/** Each check, what it found, and what that means to someone who has never seen a receipt. */
function describe(d: ReceiptData, f: Inspection): { name: string; means: string; mark: MarkName }[] {
  const { proof } = d;
  const mark = (ok: boolean | null): MarkName => (ok === null ? "none" : ok ? "yes" : "no");
  return [
    {
      name: "Signature",
      mark: mark(f.signature),
      means:
        f.signature === null
          ? "This browser can’t read this kind of signature. Try a newer one."
          : f.signature
            ? "The amount, tokens and reply fingerprint are as they were signed."
            : d.voucher.sig
              ? "The amount, the token count or a fingerprint was changed after signing."
              : "Nobody signed this receipt.",
    },
    {
      name: "Sum",
      mark: mark(f.amount),
      means: f.amount
        ? `The tokens times the prices come to exactly ${usd(d.voucher.amount)}.`
        : f.worth !== d.voucher.amount
          ? `The link says ${usd(d.voucher.amount)}. Its tokens and prices come to ${usd(f.worth)}.`
          : "The tokens listed don’t add up to the number that was signed.",
    },
    {
      name: "Reply",
      mark: mark(f.text),
      means:
        f.text === null
          ? "Left out of this link, so there are no words to compare."
          : f.text
            ? "The words below match the fingerprint that was signed."
            : "The words in the link are not the ones that were signed.",
    },
    {
      name: "Outcome",
      mark: mark(f.outcome),
      means: !f.outcome
        ? "What the link says happened doesn’t match what was signed."
        : proof.state === "refunded"
          ? `Your browser redid the disputed row and also got ${whole(proof.mismatch.computed)}.`
          : proof.state === "upheld"
            ? `Your browser redid all ${LAYERS} layers and got what the provider signed up to.`
            : proof.state === "open"
              ? "It claims no result yet, and its deadline fits its date."
              : "Signed and nothing more, as a reply from a resold model should be.",
    },
  ];
}

function Front({ data, chosen }: { data: ReceiptData; chosen: Model }) {
  const { proof, voucher } = data;
  if (proof.state === "refunded") return <Refunded data={data} proof={proof} chosen={chosen} />;
  const price = usd(voucher.amount);
  const many = Math.floor(1e7 / Math.max(1, voucher.amount));
  const about = Number(many.toPrecision(2)).toLocaleString("en-US");
  return (
    <div className="nx-rcpt-front">
      <div className="nx-rcpt-main">
        <h1>
          One reply from {chosen.name}
          <Stop />
        </h1>
        <p className="nx-rcpt-price" style={{ ["--n" as string]: price.length }}>
          <Digits>{price}</Digits>
        </p>
        <p className="nx-rcpt-facts">
          <span>{whole(voucher.tokens)} tokens</span>
          <span>{day(data.at)}</span>
          {many >= 10 && <span>$1 buys about {about} like it</span>}
        </p>
      </div>
      <div className="nx-rcpt-stub">
        {proof.state === "open" ? (
          <OpenStub until={proof.until} />
        ) : proof.state === "upheld" ? (
          <>
            <h2>Challenged, and no error found</h2>
            <LayerSearch rounds={proof.rounds} {...lastRange(proof.rounds)} end="same" />
            <p>
              Someone put down {plain(proof.bond)} to dispute this reply. Every comparison matched, so
              the provider kept it.
            </p>
          </>
        ) : (
          <>
            <ProofPath at={1} relay />
            <h2>Signed only</h2>
            <p>
              The buyer signed what they paid. This model is resold, so nobody can dispute the reply
              itself.
            </p>
          </>
        )}
      </div>
    </div>
  );
}

function OpenStub({ until }: { until: number }) {
  const left = useTimeLeft(until);
  return left > 0 ? (
    <>
      <ProofPath at={1} />
      <h2>Can be disputed</h2>
      <p className="nx-rcpt-clock">{timeLeft(left)}</p>
      <p>
        Until {clock(until)}, anyone can put down $1 and challenge the provider’s work. Nobody had when
        this link was made.
      </p>
    </>
  ) : (
    <>
      <ProofPath at={1} closed />
      <h2>The time to dispute has passed</h2>
      <p>
        It ended on {day(until)}. If someone challenged it after this link was made, that won’t show
        here.
      </p>
    </>
  );
}

function Refunded({ data, proof, chosen }: { data: ReceiptData; proof: Of<"refunded">; chosen: Model }) {
  const { mismatch: m, refund, bond, stake } = proof;
  const [claimed, computed] = [whole(m.claimed), whole(m.computed)];
  const n = Math.max(claimed.length, computed.length);
  return (
    <div className="nx-rcpt-front">
      <div className="nx-rcpt-main">
        <h1>
          One number was wrong, so this reply was free
          <Stop />
        </h1>
        <div className="nx-rcpt-duel" style={{ ["--n" as string]: n }}>
          <p className="is-claimed">
            <s>{claimed}</s> <span>is what the provider said</span>
          </p>
          <p className="is-computed">
            <b>{computed}</b> <span>is what it adds up to</span>
          </p>
        </div>
        <p className="nx-rcpt-facts">
          <span>{chosen.name}</span>
          <span>
            Layer {m.layer}, row {whole(m.row)}
          </span>
          <span>{day(data.at)}</span>
        </p>
      </div>
      <div className="nx-rcpt-stub">
        <h2>What came back</h2>
        <dl className="nx-rcpt-back">
          <div>
            <dt>The reply’s cost</dt>
            <dd>
              <Digits>{usd(refund)}</Digits>
            </dd>
          </div>
          <div>
            <dt>The challenger’s deposit</dt>
            <dd className="nx-money">{plain(bond)}</dd>
          </div>
          <div>
            <dt>The provider’s deposit</dt>
            <dd className="nx-money">{plain(stake)}</dd>
          </div>
        </dl>
        <LayerSearch rounds={proof.rounds} lo={m.layer} hi={m.layer} end="wrong" />
      </div>
    </div>
  );
}

/** Loud on purpose. Nothing the link claims is shown as if it were true. */
function Refused({ data, found, chosen }: { data: ReceiptData; found: Inspection; chosen: Model }) {
  const why =
    found.signature === false
      ? data.voucher.sig
        ? "Something on it was changed after it was signed."
        : "It was never signed, so anyone could have typed these numbers."
      : found.text === false
        ? "The reply in it is not the one that was signed."
        : !found.amount
          ? "Its tokens and prices don’t come to the amount that was signed."
          : "What it says happened doesn’t match what was signed.";
  const outcome = {
    open: "Can be disputed",
    signed: "Signed only",
    refunded: "Refunded",
    upheld: "Challenged, no error found",
    pending: "",
    challenged: "",
  }[data.proof.state];
  return (
    <div className="nx-rcpt-front">
      <div className="nx-rcpt-main">
        <h1 className="nx-rcpt-loud">
          Don’t trust this receipt
          <Stop />
        </h1>
        <p className="nx-rcpt-why">{why}</p>
      </div>
      <div className="nx-rcpt-stub">
        <h2>What the link claims</h2>
        <dl className="nx-rcpt-back is-claims">
          <div>
            <dt>Model</dt>
            <dd>{chosen.name}</dd>
          </div>
          <div>
            <dt>Amount</dt>
            <dd className="nx-money">{usd(data.voucher.amount)}</dd>
          </div>
          <div>
            <dt>Outcome</dt>
            <dd>{outcome}</dd>
          </div>
        </dl>
      </div>
    </div>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="nx-rcpt-section">
      <h2>{title}</h2>
      <div>{children}</div>
    </section>
  );
}

function Story({ data, chosen }: { data: ReceiptData; chosen: Model }) {
  const { voucher, prompt, text } = data;
  const relay = chosen.tier === "relay";
  return (
    <>
      <Section title="What was bought">
        <p>
          One reply from {chosen.name}, a model by {chosen.maker}, on {day(data.at)}. It was paid for
          as it was written and came to {whole(voucher.tokens)} tokens.
        </p>
        {prompt !== undefined && (
          <Words title="The question" note="The signature doesn’t cover the question, so treat it as what the sender says was asked.">
            {prompt}
          </Words>
        )}
        {text !== undefined && <Words title="The reply">{text}</Words>}
        {(prompt === undefined || text === undefined) && (
          <p className="nx-rcpt-left-out">
            <span aria-hidden="true" />
            {prompt === undefined && text === undefined
              ? "The question and the reply are not in this link. A receipt leaves them out unless the person sharing it adds them."
              : `The ${prompt === undefined ? "question" : "reply"} is not in this link. A receipt leaves it out unless the person sharing it adds it.`}
          </p>
        )}
      </Section>
      <Section title="What it cost, and why">
        <Bill data={data} />
      </Section>
      <Section title="Who can check it">
        {relay ? (
          <p>
            You can check the signature and the sum, and your browser just did. Nobody can check how the
            reply was made. Starcast resells this model, so no provider published its work or put down
            money that a challenge could win.
          </p>
        ) : (
          <>
            <p>
              Anyone, for about 20 minutes after the reply. The provider published a fingerprint of its
              work for each of the model’s {LAYERS} layers and put down $1. To challenge it, you put down
              $1 too.
            </p>
            <p>
              If the provider was wrong, the challenger gets the reply’s cost, their $1 and the
              provider’s $1. If it was right, it keeps the challenger’s $1.
            </p>
          </>
        )}
      </Section>
      <Section title="What happened to it">
        <Happened data={data} />
      </Section>
      <Section title="What it doesn’t prove">
        <ul className="nx-rcpt-limits">
          <li>
            <b>Who made it.</b> Anyone can sign a receipt with a key of their own. The signature only
            shows that what was signed hasn’t changed since.
          </li>
          <li>
            <b>That the reply is right, or any good.</b>{" "}
            {relay
              ? "It shows what was paid, not what the answer is worth."
              : "A challenge checks the arithmetic of one row in one layer. It can’t judge an answer."}
          </li>
          <li>
            <b>
              {relay || data.proof.state === "open"
                ? "The date, the model’s name or its prices."
                : "The date, the model’s name or that a challenge was held."}
            </b>{" "}
            The signature doesn’t cover them. They are what the link says.
          </li>
          <li>
            <b>That money moved.</b> This is a simulation. The reply was scripted, no model ran, and the
            dollars are pretend.
          </li>
        </ul>
      </Section>
      <Details data={data} />
    </>
  );
}

function Happened({ data }: { data: ReceiptData }) {
  const { proof } = data;
  const until = proof.state === "open" ? proof.until : null;
  const left = useTimeLeft(until);
  if (proof.state === "refunded" || proof.state === "upheld") {
    const layers = proof.rounds.map((r) => r.mid);
    const list = `${layers.slice(0, -1).join(", ")} and ${layers.at(-1)}`;
    return proof.state === "upheld" ? (
      <>
        <p>
          Someone put down {plain(proof.bond)} and said the provider’s work was wrong. The two sides
          compared layers {list}. All of them matched, so there was nothing to refund and the provider
          kept the deposit.
        </p>
        <figure>
          <LayerSearch rounds={proof.rounds} {...lastRange(proof.rounds)} end="same" />
          <SearchKey />
        </figure>
      </>
    ) : (
      <Mismatch proof={proof} list={list} />
    );
  }
  if (proof.state === "open")
    return (
      <p>
        {left > 0
          ? `Nothing yet. When this link was made, nobody had challenged the reply. That can change until ${clock(proof.until)}, and this link won’t update.`
          : `Nobody had challenged the reply when this link was made. The time to do it ended on ${day(proof.until)}. A link doesn’t update, so a later challenge would not show here.`}
      </p>
    );
  return (
    <p>
      The buyer signed the total, and that is as far as it goes. A reply from a resold model can’t be
      challenged or refunded.
    </p>
  );
}

function SearchKey({ wrong }: { wrong?: number }) {
  return (
    <figcaption className="nx-rcpt-key">
      <span className="is-same">both sides had the same number</span>
      {wrong !== undefined && (
        <>
          <span className="is-different">different numbers, so look earlier</span>
          <span className="is-wrong">layer {wrong}, the first difference</span>
        </>
      )}
    </figcaption>
  );
}

function Mismatch({ proof, list }: { proof: Of<"refunded">; list: string }) {
  const { mismatch: m, rounds } = proof;
  const off = m.claimed - m.computed;
  return (
    <>
      <p>
        Someone put down {plain(proof.bond)} and said the provider’s work was wrong. The two sides
        compared layers {list}, ruling out half of what was left each time, until only layer {m.layer}{" "}
        remained.
      </p>
      <figure>
        <LayerSearch rounds={rounds} lo={m.layer} hi={m.layer} end="wrong" />
        <SearchKey wrong={m.layer} />
      </figure>
      <p>Then one row of that layer, row {whole(m.row)}, was multiplied out again.</p>
      <div className="nx-rcpt-sum">
        <p>
          {m.terms.map((t, i) => (
            <span key={i}>
              {i > 0 && "+ "}({whole(t.w)} × {whole(t.x)})
            </span>
          ))}
          <span>+ {m.termCount - m.terms.length} more</span>
        </p>
        <dl>
          <div>
            <dt>It adds up to</dt>
            <dd>{whole(m.computed)}</dd>
          </div>
          <div className="is-wrong">
            <dt>The provider said</dt>
            <dd>
              <s>{whole(m.claimed)}</s>
            </dd>
          </div>
          <div>
            <dt>Off by</dt>
            <dd>{whole(Math.abs(off))}</dd>
          </div>
        </dl>
      </div>
      <p className="nx-rcpt-quiet">
        These numbers come from a small stand-in model made for this simulation, with {LAYERS} layers
        and {m.termCount} products in a row.
      </p>
    </>
  );
}

const LONG = 700;
/** Text from a link is never trusted: shown as plain characters, cut short until asked for. */
function Words({ title, note, children }: { title: string; note?: string; children: string }) {
  const long = children.length > LONG || children.split("\n").length > 14;
  const [open, setOpen] = useState(false);
  return (
    <figure className="nx-rcpt-words">
      <figcaption>{title}</figcaption>
      <blockquote dir="auto" className={long && !open ? "is-cut" : ""}>
        {children.trim() || "(empty)"}
      </blockquote>
      {long && (
        <button type="button" className="sc-text-action" aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? "Show less" : `Show all ${whole(children.length)} characters`}
        </button>
      )}
      {note && <p className="nx-rcpt-quiet">{note}</p>}
    </figure>
  );
}

function Details({ data }: { data: ReceiptData }) {
  const { voucher, publicKey, budget, id } = data;
  const relay = /^0+$/.test(voucher.root);
  const rows: [string, string][] = [
    ["Receipt", id],
    ["Budget", budget],
    ["Signed total, number", String(voucher.seq)],
    ["Reply fingerprint", voucher.responseHash],
    ...(relay ? [] : [["Layers fingerprint", voucher.root] as [string, string]]),
    ["Public key", publicKey],
    ["Signature", voucher.sig ?? "none"],
  ];
  return (
    <details className="nx-rcpt-details">
      <summary>
        Details for checking it yourself <Icon name="down" size={14} />
      </summary>
      <p>
        The buyer’s browser signs a running total as the reply arrives, called a voucher. Each one
        replaces the last. This is the final one, signed with Ed25519. Fingerprints are SHA-256.
      </p>
      <dl>
        {rows.map(([name, value]) => (
          <div key={name}>
            <dt>{name}</dt>
            <dd>
              <code>{value}</code>
              {value.length > 40 && <CopyButton value={value} label={`Copy ${name.toLowerCase()}`} />}
            </dd>
          </div>
        ))}
      </dl>
    </details>
  );
}

function Broken() {
  return (
    <div className="nx-rcpt-broken">
      <Slab
        cut="47a90c5e81f3b26d"
        other="47a90c5e81f3b26d"
        fit="missing"
        top={
          <>
            <div className="nx-rcpt-head">
              <span>
                <Star size={20} /> Starcast receipt
              </span>
            </div>
            <div className="nx-rcpt-front">
              <div className="nx-rcpt-main">
                <h1 className="nx-rcpt-loud">
                  This link is broken
                  <Stop />
                </h1>
                <p className="nx-rcpt-why">Part of it is missing or was changed, so there is no receipt to show.</p>
              </div>
            </div>
          </>
        }
        base={
          <div className="nx-rcpt-gone">
            <p>
              A receipt lives entirely inside its link, and the links are long. Some apps cut them
              short. Ask for it again and copy the whole thing.
            </p>
            <a className="sc-text-action" href={paths.home}>
              Go to Starcast <Icon name="send" size={14} />
            </a>
          </div>
        }
      />
    </div>
  );
}

