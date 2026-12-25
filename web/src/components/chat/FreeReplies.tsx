import { useState, type CSSProperties } from "react";
import { formatHostLabel, truncateId } from "../../config/contracts";
import type { ChatTurn } from "../../lib/mppChat";
import type { ChatController } from "../../lib/useChats";
import type { FreeTier } from "../../lib/useFreeTier";
import { CopyButton, Fact, Notice, Sheet } from "../Controls";
import { Icon } from "../Icon";
import type { Navigation } from "./navigation";
import { ReceiptHashes, Slip, Standing, Technical, Ticket, Trace } from "./ReceiptParts";
import { OverrideCheck } from "./VaultPanels";

interface Props {
  chat: ChatController;
  nav: Navigation;
}

const clock = new Intl.DateTimeFormat(undefined, { timeStyle: "short" });
const replies = (n: number) => `${n.toLocaleString("en-US")} free ${n === 1 ? "reply" : "replies"}`;

/** What is left today, or what a day brings until the relay has said. */
export const freeLeft = ({ blocked, left, limit }: FreeTier) =>
  blocked
    ? "No free replies left today"
    : left === undefined
      ? `Up to ${replies(limit.replies)} a day`
      : `${replies(left)} left today`;

/** Takes the place of the balance while the relay pays. */
export function FreeBar({ free, nav }: { free: FreeTier; nav: Navigation }) {
  return (
    <button
      className="sc-channel-key"
      title="The relay pays for this chat"
      aria-haspopup="dialog"
      aria-expanded={nav.panel === "free"}
      onClick={() => nav.show("free")}
    >
      <span className="sc-bar-meter">{freeLeft(free)}</span>
      <Icon name="down" size={13} />
    </button>
  );
}

/** Why the next message can't be free. Only a click here moves the chat on to paid replies. */
export function FreeLimit({ chat, nav, free }: Props & { free: FreeTier }) {
  const { blocked, more, only, resetsAt } = free;
  if (!blocked || chat.busy) return null;
  const unlock = more > 0 && `Sign with this browser’s key to get ${more} a day. It costs nothing.`;
  const [title, detail] = {
    used: ["You’ve used today’s free replies", unlock || `You get more at ${clock.format(resetsAt)}.`],
    guests: [
      "Guests can’t send free replies here",
      unlock || (only ? "Try another relay in Settings." : "You can pay for this model instead."),
    ],
    closed: [
      "This relay has no free replies left today",
      `It gives out more at ${clock.format(resetsAt)}.`,
    ],
  }[blocked];
  return (
    <div className="sc-recovery" role="status">
      <strong>
        <Icon name="credits" size={16} />
        {title}
      </strong>
      <p>{detail}</p>
      <div className="sc-row">
        {more > 0 && (
          <button className="sc-text-action" onClick={() => nav.show("free")}>
            <Icon name="signature" size={15} />
            Get {more} a day
          </button>
        )}
        {!only && (
          <button className="sc-text-action" onClick={() => chat.payInstead(true)}>
            <Icon name="price" size={15} />
            Pay for replies
          </button>
        )}
      </div>
    </div>
  );
}

function Unlock({ chat, free, done }: { chat: ChatController; free: FreeTier; done: () => void }) {
  const [trusted, setTrusted] = useState(chat.trustsHost);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const address = free.address();
  async function sign() {
    setBusy(true);
    setError("");
    try {
      await free.unlock();
      chat.trustHost();
      done();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  }
  return (
    <section className="sc-stack">
      <h3>Get {free.more} a day</h3>
      <p>
        Your browser signs today’s date with its own key, and the relay counts replies for that key
        instead of your network address. The signature is free and can’t move money.
      </p>
      <dl>
        <Fact label="The relay will see">
          <code title={address}>{truncateId(address)}</code>
          <CopyButton label="Copy public key" value={address} />
        </Fact>
      </dl>
      {!chat.trustsHost && (
        <OverrideCheck chat={chat} checked={trusted} onChange={setTrusted} before="signing" />
      )}
      {error && (
        <p className="sc-gold" role="alert">
          {error}
        </p>
      )}
      <button className="sc-primary" disabled={busy || !trusted} onClick={() => void sign()}>
        {busy ? "Signing…" : `Sign and get ${free.more} a day`}
        <Icon name={busy ? "loading" : "signature"} className={busy ? "sc-spin" : ""} size={16} />
      </button>
    </section>
  );
}

export function FreePanel({ chat, nav }: Props) {
  const { free, storage } = chat;
  const close = () => nav.show(null);
  if (!free) return null;
  const { limit, left, resetsAt, more } = free;
  return (
    <Sheet title="Free replies" icon="credits" onClose={close}>
      <div className="sc-plate">
        <div className="sc-plate-in">
          <dl className="sc-most" aria-live="polite">
            <dt>Left today for {chat.activeModel.name}</dt>
            <dd style={{ "--len": 6 } as CSSProperties}>
              <span>{free.blocked ? 0 : (left ?? "—")}</span> <small>of {limit.replies}</small>
            </dd>
            <dd className="sc-plate-note">
              Up to {limit.tokens.toLocaleString("en-US")} tokens each · Resets at{" "}
              {clock.format(resetsAt)}
              {chat.webSearchInfo?.enabled && free.searchLimit !== undefined && (
                <>
                  <br />
                  {(free.searchLeft ?? free.searchLimit).toLocaleString("en-US")} of{" "}
                  {free.searchLimit.toLocaleString("en-US")} free web{" "}
                  {free.searchLimit === 1 ? "search" : "searches"} left today
                </>
              )}
            </dd>
          </dl>
        </div>
      </div>
      <p>
        The relay pays for these. Nothing is locked, signed for or charged, and each model has its
        own count.
      </p>
      {more > 0 && storage.ready && <Unlock chat={chat} free={free} done={close} />}
      <Notice>Free replies can’t be disputed, and the relay and its AI provider can read the full conversation.</Notice>
      {!free.only && (
        <button
          className="sc-button"
          disabled={chat.busy}
          onClick={() => {
            chat.payInstead(true);
            close();
          }}
        >
          <Icon name="price" size={16} />
          Pay for replies in this chat
        </button>
      )}
    </Sheet>
  );
}

export function FreeReceipt({ chat, nav, turn }: Props & { turn: ChatTurn }) {
  const { receipt } = turn;
  if (!receipt) return null;
  return (
    <Sheet title="Reply receipt" className="sc-reply" icon="voucher" onClose={() => nav.show(null)}>
      <Slip>
        <Ticket
          receipt={receipt}
          model={turn.modelLabel ?? "Relay model"}
          tokens={turn.tokens}
          reply={chat.current.turns.indexOf(turn) + 1}
        />
        <Trace receipt={receipt} relay />
      </Slip>
      <Standing relay />
      <Technical>
        <dl>
          <Fact label="Counted for">
            {turn.free === "wallet" ? "This browser’s key" : "Your network address"}
          </Fact>
          <Fact label="Relay">{formatHostLabel(chat.activeWorkerUrl)}</Fact>
          {(turn.searchProvider || turn.sources?.length) && (
            <Fact label="Web search">
              {turn.searchProvider || "Enabled"}
              {turn.sources?.length
                ? ` · ${turn.sources.length} ${turn.sources.length === 1 ? "source" : "sources"}`
                : ""}
            </Fact>
          )}
          <ReceiptHashes
            receipt={receipt}
            traceRoot={receipt.trace_root}
            responseHash={receipt.response_hash}
            relay
          />
        </dl>
      </Technical>
    </Sheet>
  );
}
