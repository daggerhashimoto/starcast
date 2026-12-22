import { CopyButton, Fact } from "../../components/Controls";
import { Icon } from "../../components/Icon";
import {
  BOND,
  challenge,
  costOf,
  countTokens,
  model,
  rate,
  receiptOf,
  usd,
  useSim,
  type Reply,
} from "../sim";
import { useTimeLeft } from "../receipt/time";
import { ProofSteps } from "../ui/ProofSteps";
import { Fine, roundUp } from "./Fine";
import { isLive } from "./Turn";

const whole = (n: number) => n.toLocaleString("en-US");
const short = (hex: string) => `${hex.slice(0, 8)}…${hex.slice(-8)}`;

/** Everything known about one reply: what it cost, what was signed, and how to dispute it. */
export function Receipt({ reply, onShare }: { reply: Reply; onShare: () => void }) {
  const canPay = useSim((s) => s.wallet >= BOND);
  const m = model(reply.modelId);
  const { usage, cost, proof } = reply;
  const live = isLive(reply);
  const time = useTimeLeft(proof.state === "open" ? proof.until : null);
  const most = costOf(m, { ...usage, thinking: 0, output: reply.maxOutput }).total;
  const voucher = reply.vouchers.at(-1);
  const charged = reply.firstTokenAt !== null;

  // A model with no lower price for earlier messages counts them as ordinary reading.
  const mine = Math.min(usage.input, countTokens(reply.prompt));
  const earlier = usage.input - mine;
  const parts = [
    {
      key: "reading",
      label: "Reading",
      detail:
        earlier > 0
          ? `${whole(mine)} new and ${whole(earlier)} earlier tokens at ${rate(m.input)}`
          : `${whole(usage.input)} tokens at ${rate(m.input)}`,
      tokens: usage.input,
      units: cost.input,
      price: m.input,
    },
    {
      key: "cached",
      label: "Earlier messages",
      detail: `${whole(usage.cached)} tokens at ${rate(m.cached ?? 0)}`,
      tokens: usage.cached,
      units: cost.cached,
      price: m.cached ?? 0,
    },
    {
      key: "thinking",
      label: "Thinking",
      detail: `${whole(usage.thinking)} tokens at ${rate(m.output)}`,
      tokens: usage.thinking,
      units: cost.thinking,
      price: m.output,
    },
    {
      key: "writing",
      label: "Writing",
      detail: `${whole(usage.output)} tokens at ${rate(m.output)}`,
      tokens: usage.output,
      units: cost.output,
      price: m.output,
    },
  ].filter((part) => part.tokens > 0 || part.key === "writing");
  const sum = Math.max(1, cost.input + cost.cached + cost.thinking + cost.output);

  return (
    <div className="nx-chat-receipt">
      <div className="nx-chat-sum">
        <Fine units={cost.total} live={live} />
        <p>
          {m.name}. You allowed up to {usd(most)}
          {!live && cost.total < most && <>, and the rest never left your budget</>}.
        </p>
      </div>

      <div className="nx-chat-split">
        <span className="nx-chat-bar" aria-hidden="true">
          {parts.map(
            (part) =>
              charged &&
              part.units > 0 && (
                <i
                  key={part.key}
                  className={`is-${part.key}`}
                  style={{ flexGrow: part.units / sum }}
                />
              ),
          )}
        </span>
        <dl>
          {parts.map((part) => (
            <div key={part.key}>
              <dt>
                <i className={`is-${part.key}`} aria-hidden="true" />
                {part.label}
              </dt>
              <dd>{!charged ? "$0" : part.price === 0 ? "Free" : usd(roundUp(part.units))}</dd>
              <dd>{part.detail}</dd>
            </div>
          ))}
        </dl>
        <p className="nx-chat-tiny">
          Prices are per 1M tokens. Amounts are rounded up to $0.0000001.
        </p>
      </div>

      <section className="nx-chat-proof">
        <ProofSteps proof={proof} tier={m.tier} />
        {proof.state === "open" && time > 0 && (
          <button
            type="button"
            className="sc-button"
            disabled={!canPay}
            onClick={() => void challenge(reply.id)}
          >
            <Icon name="dispute" size={16} />
            {canPay ? "Challenge it for $1" : "You need $1 in your wallet to challenge"}
          </button>
        )}
      </section>

      {voucher && (
        <details className="nx-chat-signature">
          <summary>
            <span>
              Your signature
              <code>{voucher.sig ? short(voucher.sig) : "Not available"}</code>
            </span>
            <Icon name="down" size={14} />
          </summary>
          <p>
            {voucher.sig
              ? `Your browser signed ${whole(reply.vouchers.length)} running totals during this reply. Each one replaced the last, so only this one counts.`
              : "This browser can’t make this kind of signature, so there is nothing to check here."}
          </p>
          <dl>
            <Fact label="Signed amount">{usd(voucher.amount)}</Fact>
            <Fact label="Tokens">{whole(voucher.tokens)}</Fact>
            {voucher.sig && (
              <Fact label="Signature">
                {short(voucher.sig)}
                <CopyButton value={voucher.sig} label="Copy signature" />
              </Fact>
            )}
            {reply.publicKey && (
              <Fact label="This budget’s key">
                {short(reply.publicKey)}
                <CopyButton value={reply.publicKey} label="Copy key" />
              </Fact>
            )}
            <Fact label="Fingerprint of the words">{short(voucher.responseHash)}</Fact>
            {reply.layers.length > 0 && !live && (
              <Fact label={`Fingerprint of ${reply.layers.length} layers`}>
                {short(voucher.root)}
              </Fact>
            )}
          </dl>
        </details>
      )}

      <button
        type="button"
        className="sc-button nx-chat-share"
        disabled={!receiptOf(reply)}
        onClick={onShare}
      >
        <Icon name="launch" size={16} />
        Share this receipt
      </button>
    </div>
  );
}
