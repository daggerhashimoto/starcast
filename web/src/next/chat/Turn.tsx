import { memo } from "react";
import Answer from "../../components/chat/Answer";
import { CopyButton } from "../../components/Controls";
import { Icon, Star } from "../../components/Icon";
import { countTokens, model, usd, type Reply } from "../sim";
import { ProofBadge } from "../ui/ProofBadge";
import { Catch } from "./Catch";
import { Fine, roundUp } from "./Fine";

export const isLive = (reply: Reply) =>
  reply.phase === "reading" || reply.phase === "thinking" || reply.phase === "writing";
/** Tokens the reply used, thinking included. The limit counts both. */
export const written = (reply: Reply) => reply.usage.thinking + reply.usage.output;
export const hitLimit = (reply: Reply) =>
  reply.phase === "done" && written(reply) >= reply.maxOutput;
/** What the reply cost you in the end. Nothing, if the provider was caught. */
export const paid = (reply: Reply) => (reply.proof.state === "refunded" ? 0 : reply.cost.total);
/** The next reply limit to offer when this one was too small. */
export const roomier = (reply: Reply) =>
  Math.min(model(reply.modelId).maxOutput, Math.max(4_096, reply.maxOutput * 2));
/** The last signature takes a moment after the last word. */
export const isSettled = (reply: Reply) => reply.proof.state !== "pending";

const whole = (n: number) => n.toLocaleString("en-US");

export interface TurnProps {
  reply: Reply;
  /** The model changed since the reply before this one. */
  switched: boolean;
  isLast: boolean;
  /** Another reply is being written, so nothing new can be sent. */
  busy: boolean;
  /** Only passed to the last reply, which offers the way out when money or the limit runs out. */
  out: boolean;
  isOpen: boolean;
  againLabel: string;
  addLabel: string | null;
  canChallenge: boolean;
  onAgain: (reply: Reply, higherLimit?: boolean) => void;
  onReceipt: (id: string) => void;
  onAdd: () => void;
}

export const Turn = memo(function Turn({
  reply,
  switched,
  isLast,
  busy,
  out,
  isOpen,
  againLabel,
  addLabel,
  canChallenge,
  onAgain,
  onReceipt,
  onAdd,
}: TurnProps) {
  const m = model(reply.modelId);
  const { usage, cost, phase, proof } = reply;
  const live = isLive(reply);
  const uncharged = !live && cost.total === 0;
  const reading = roundUp(cost.input + cost.cached);
  const withEarlier = usage.input + usage.cached > countTokens(reply.prompt);
  const parts = reading > 0 || cost.thinking > 0;
  const count = `${whole(written(reply))} tokens`;
  const capped = phase === "capped";
  const limited = hitLimit(reply);
  const isWaiting = phase === "reading" || phase === "thinking";
  const hasLead = usage.thinking > 0 || phase === "reading";

  return (
    <article
      className={`nx-chat-turn is-${phase}${live ? " is-live" : ""}`}
      aria-label={`Reply from ${m.name}`}
      aria-busy={live}
    >
      {switched && (
        <p className="nx-chat-switch">
          <span>
            Now {m.name}.{" "}
            {m.tier === "relay"
              ? "It is resold, so its replies can’t be disputed."
              : "Its replies can be disputed."}
          </span>
        </p>
      )}
      <div className="nx-chat-ask">
        <p>{reply.prompt}</p>
      </div>
      <p className={`nx-chat-cell is-reading${reading > 0 ? "" : " is-free"}`}>
        {reply.firstTokenAt === null ? (
          <small>{live ? "Reading" : ""}</small>
        ) : reading > 0 ? (
          <>
            <Fine units={reading} /> <small>to read</small>
            {withEarlier && <small className="nx-chat-why"> with earlier messages</small>}
          </>
        ) : (
          <small>Free to read</small>
        )}
      </p>

      {hasLead && (
        <>
          <p className="nx-chat-think">
            <Star size={22} />
            <Icon name="spark" size={14} />
            {phase === "reading"
              ? withEarlier
                ? "Reading the chat so far"
                : "Reading your message"
              : phase === "thinking"
                ? "Thinking"
                : "Thought first"}
            {usage.thinking > 0 && <span>{whole(usage.thinking)} tokens</span>}
          </p>
          <p className={`nx-chat-cell is-thinking${phase === "thinking" ? " is-now" : ""}`}>
            {phase === "thinking" ? (
              <Fine units={cost.total} live />
            ) : (
              usage.thinking > 0 && (
                <>
                  <Fine units={roundUp(cost.thinking)} /> <small>to think</small>
                </>
              )
            )}
          </p>
        </>
      )}

      {reply.text && (
        <>
          <div className={`nx-chat-answer${phase === "writing" ? " is-streaming" : ""}`}>
            {!hasLead && <Star size={22} />}
            <Answer text={reply.text} streaming={live} />
            {capped && (
              <span className="sr-only">The reply stops here because the budget ran out.</span>
            )}
          </div>
          <i className="nx-chat-rule" aria-hidden="true" />
        </>
      )}

      {!isWaiting && (
        <>
          <div className="nx-chat-row">
            <div className="nx-chat-line">
              <span className="nx-chat-count">
                {live
                  ? phase === "writing"
                    ? count
                    : ""
                  : uncharged
                    ? "Stopped before the first word"
                    : phase === "stopped"
                      ? `Stopped at ${count}`
                      : capped
                        ? `Ran out at ${count}`
                        : count}
              </span>
              {!live && !uncharged && (
                <>
                  {isSettled(reply) ? (
                    <ProofBadge proof={proof} tier={m.tier} />
                  ) : (
                    <span className="nx-chat-signing">Signing</span>
                  )}
                </>
              )}
            </div>
            {!live && (
              <div className="nx-chat-acts">
                {reply.text && <CopyButton value={reply.text} label="Copy reply" />}
                <button
                  type="button"
                  className="sc-icon-button"
                  title={againLabel}
                  aria-label={againLabel}
                  disabled={busy}
                  onClick={() => onAgain(reply)}
                >
                  <Icon name="again" size={16} />
                </button>
                {!uncharged && (
                  <button
                    type="button"
                    className="sc-text-action nx-chat-open"
                    aria-expanded={isOpen}
                    onClick={() => onReceipt(reply.id)}
                  >
                    <Icon name="voucher" size={16} />
                    Receipt
                  </button>
                )}
              </div>
            )}
          </div>
          <p className={`nx-chat-cell is-total${parts ? " has-parts" : ""}`}>
            {uncharged ? (
              <small>Nothing charged</small>
            ) : (
              <>
                <Fine
                  units={cost.total}
                  live={live}
                  className={proof.state === "refunded" ? "is-undone" : ""}
                />
                {proof.state === "refunded" ? (
                  <small> refunded</small>
                ) : (
                  parts && !live && <small> in all</small>
                )}
              </>
            )}
          </p>
        </>
      )}

      {capped && (
        <div className="nx-chat-end">
          <h3>
            {out || !isLast ? "The budget ran out here" : "There is money again, so you can go on"}
          </h3>
          <p>
            {out || !isLast
              ? `You paid ${usd(cost.total)} and that is all. The reply stopped instead of going into debt.`
              : "Asking again starts the reply from the beginning."}
          </p>
          {isLast &&
            (out ? (
              addLabel ? (
                <button type="button" className="sc-primary" onClick={onAdd}>
                  {addLabel}
                </button>
              ) : (
                <p>There is no money in your wallet to add.</p>
              )
            ) : (
              <button
                type="button"
                className="sc-primary"
                disabled={busy}
                onClick={() => onAgain(reply)}
              >
                Ask it again
              </button>
            ))}
        </div>
      )}
      {limited && (
        <div className="nx-chat-end is-limit">
          <h3>
            {reply.text
              ? `It reached your ${whole(reply.maxOutput)} token limit`
              : `Thinking used up your ${whole(reply.maxOutput)} token limit`}
          </h3>
          {isLast && reply.maxOutput < m.maxOutput && (
            <button
              type="button"
              className="sc-button"
              disabled={busy}
              onClick={() => onAgain(reply, true)}
            >
              Allow {whole(roomier(reply))} and ask again
            </button>
          )}
        </div>
      )}

      {(proof.state === "challenged" ||
        proof.state === "refunded" ||
        proof.state === "upheld" ||
        (reply.tampered && proof.state === "open")) && (
        <Catch reply={reply} canChallenge={canChallenge} onReceipt={onReceipt} />
      )}
    </article>
  );
});
