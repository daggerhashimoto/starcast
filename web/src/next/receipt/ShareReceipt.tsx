import { useEffect, useMemo, useRef, useState } from "react";
import { Sheet } from "../../components/Controls";
import { Icon, Star } from "../../components/Icon";
import { encodeReceipt, model, receiptOf, usd, useReply, type ReceiptData, type Reply } from "../sim";
import { paths } from "../route";
import { ProofBadge } from "../ui/ProofBadge";
import { ProofSteps } from "../ui/ProofSteps";
import { Digits } from "./Bill";
import { cutOf } from "./inspect";
import { Slab } from "./Slab";
import "./receipt.css";

/** `decodeReceipt` refuses a longer link, so never hand one out. */
const LONGEST = 60_000;

/** Lets you pick what a receipt shows, then copy its link. Opened from chat and from the home demo. */
export function ShareReceipt({ replyId, onClose }: { replyId: string; onClose: () => void }) {
  const reply = useReply(replyId);
  const [prompt, setPrompt] = useState(false);
  const [text, setText] = useState(false);
  const data = useMemo(() => reply && receiptOf(reply, { prompt, text }), [reply, prompt, text]);
  return (
    <Sheet title="Share receipt" compact onClose={onClose} className="nx-rcpt-share">
      {data ? (
        <Ready data={data} prompt={prompt} text={text} setPrompt={setPrompt} setText={setText} />
      ) : (
        <NotYet reply={reply} />
      )}
    </Sheet>
  );
}

interface Link {
  data: ReceiptData;
  cut: string;
  url: string | null;
}

function Ready({
  data,
  prompt,
  text,
  setPrompt,
  setText,
}: {
  data: ReceiptData;
  prompt: boolean;
  text: boolean;
  setPrompt: (on: boolean) => void;
  setText: (on: boolean) => void;
}) {
  const [link, setLink] = useState<Link>();
  const [copied, setCopied] = useState<"no" | "yes" | "refused">("no");
  const field = useRef<HTMLInputElement>(null);
  useEffect(() => {
    let current = true;
    setCopied("no");
    void (async () => {
      const cut = await cutOf(data);
      const code = await encodeReceipt(data).catch(() => null);
      const url =
        code && code.length <= LONGEST
          ? location.origin + location.pathname + paths.receipt(code)
          : null;
      if (current) setLink({ data, cut, url });
    })();
    return () => void (current = false);
  }, [data]);
  useEffect(() => {
    if (copied === "refused") field.current?.select();
    if (copied !== "yes") return;
    const timer = setTimeout(() => setCopied("no"), 2_400);
    return () => clearTimeout(timer);
  }, [copied]);

  // The link is made ahead of time, because some browsers only allow copying right after a click.
  const url = link?.data === data ? link.url : undefined;
  async function copy() {
    if (!url) return;
    try {
      await navigator.clipboard.writeText(url);
      setCopied("yes");
    } catch {
      setCopied("refused");
    }
  }
  const shown = [prompt && "your question", text && "the reply"].filter(Boolean).join(" and ");
  return (
    <>
      {link && <Preview data={data} cut={link.cut} />}
      <div className="nx-rcpt-switches">
        <Switch on={prompt} onChange={setPrompt}>
          Include my question
        </Switch>
        <Switch on={text} onChange={setText}>
          Include the reply
        </Switch>
        <p className={shown ? "is-warned" : ""} role="status">
          <Icon name={shown ? "attention" : "info"} size={16} />
          {shown
            ? `Anyone with the link can read ${shown}. You can’t take a link back once it’s sent.`
            : "Anyone with the link can see the model, the price and what happened, but not what was said."}
        </p>
      </div>
      {url === null ? (
        <p className="nx-rcpt-blocked" role="alert">
          That’s too much text to fit in a link. Turn off {text ? "the reply" : "your question"} and try
          again.
        </p>
      ) : (
        copied === "refused" && (
          <label className="nx-rcpt-blocked">
            <span role="alert">Your browser didn’t allow copying. Copy the link from here.</span>
            <input ref={field} readOnly value={url ?? ""} onFocus={(e) => e.currentTarget.select()} />
          </label>
        )
      )}
      <div className="nx-rcpt-send">
        <button type="button" className="sc-primary" onClick={copy} disabled={!url}>
          <Icon name={copied === "yes" ? "check" : "copy"} size={16} />
          {copied === "yes" ? "Link copied" : "Copy link"}
        </button>
        <span role="status" className="sr-only">
          {copied === "yes" && "Link copied"}
        </span>
        {url && (
          <a className="sc-button" href={url} target="_blank" rel="noreferrer">
            Open receipt <Icon name="launch" size={15} />
            <span className="sr-only">in a new tab</span>
          </a>
        )}
      </div>
      <p className="nx-rcpt-lives">
        The receipt lives inside the link itself{url && `, about ${rough(url.length)} characters long`}.
        Nothing is uploaded.
      </p>
    </>
  );
}
const rough = (n: number) => Number(n.toPrecision(2)).toLocaleString("en-US");

function Switch({
  on,
  onChange,
  children,
}: {
  on: boolean;
  onChange: (on: boolean) => void;
  children: string;
}) {
  return (
    <button type="button" role="switch" aria-checked={on} onClick={() => onChange(!on)}>
      {children}
      <span className="sc-switch" aria-checked={on} aria-hidden="true">
        <i />
      </span>
    </button>
  );
}

/** The receipt as a stranger will get it, with whatever was left out blacked out. */
function Preview({ data, cut }: { data: ReceiptData; cut: string }) {
  const { name, tier } = model(data.modelId);
  return (
    <div className="nx-rcpt-preview" role="img" aria-label="Preview of the receipt">
      <Slab
        small
        cut={cut}
        other={cut}
        fit="shut"
        top={
          <div className="nx-rcpt-mini">
            <span className="nx-rcpt-mini-name">
              <Star size={15} /> One reply from {name}
            </span>
            <ProofBadge proof={data.proof} tier={tier} />
            <Digits>{usd(data.voucher.amount)}</Digits>
            <small>Simulated. No money moved.</small>
          </div>
        }
        base={
          <dl className="nx-rcpt-mini-words">
            <Line name="Question" words={data.prompt} />
            <Line name="Reply" words={data.text} />
          </dl>
        }
      />
    </div>
  );
}
function Line({ name, words }: { name: string; words?: string }) {
  return (
    <div>
      <dt>{name}</dt>
      <dd className={words === undefined ? "is-out" : ""}>
        {words === undefined ? <i>Left out</i> : words.slice(0, 160).replace(/\s+/g, " ")}
      </dd>
    </div>
  );
}

/** There is only a receipt once the last signature is in and nothing is being argued about. */
function NotYet({ reply }: { reply: Reply | null }) {
  if (!reply) return <p>This reply is gone. Reloading the page clears the simulation.</p>;
  const { proof, phase, cost, publicKey } = reply;
  const writing = phase === "reading" || phase === "thinking" || phase === "writing";
  const said = writing
    ? ["The reply is still being written", "The receipt appears here as soon as it ends."]
    : proof.state === "challenged"
      ? [
          "This reply is being challenged",
          "The receipt shows how that ends, so it appears here in a few seconds.",
        ]
      : cost.total === 0
        ? [
            "There is nothing to put on a receipt",
            "The reply ended before it cost anything, so nothing was signed.",
          ]
        : publicKey === null && proof.state !== "pending"
          ? [
              "This browser can’t sign receipts",
              "It is missing the kind of signature Starcast uses. A newer browser will work.",
            ]
          : ["Signing the final total", "The receipt appears here in a moment."];
  return (
    <>
      <div className="nx-rcpt-notyet">
        <h3 role="status">{said[0]}</h3>
        <p>{said[1]}</p>
      </div>
      {proof.state === "challenged" && (
        <ProofSteps proof={proof} tier={model(reply.modelId).tier} />
      )}
    </>
  );
}
