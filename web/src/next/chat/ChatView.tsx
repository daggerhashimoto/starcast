import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Sheet } from "../../components/Controls";
import { Icon } from "../../components/Icon";
import { ShareReceipt } from "../receipt/ShareReceipt";
import { go, paths, useRoute } from "../route";
import {
  BOND,
  countTokens,
  createBudget,
  estimate,
  model,
  raiseCap,
  resumeBudget,
  scripts,
  send,
  stopReply,
  usd,
  USD,
  useBudget,
  useReplies,
  useSim,
  whyNot,
  type Reply,
} from "../sim";
import { CostPreview } from "../ui/CostPreview";
import { useFocusBudget } from "../ui/focus";
import { Composer, type ComposerHandle } from "./Composer";
import { Empty } from "./Empty";
import { Fine } from "./Fine";
import { Receipt } from "./Receipt";
import { useKept, useStable } from "./session";
import { hitLimit, isLive, paid, roomier, Turn, written } from "./Turn";
import { useFollow, useKeyboard } from "./useFollow";
import "../../styles/thread.css";
import "./chat.css";

/** The one model whose replies can be disputed. */
const CHECKABLE = "qwen3-30b";
/** 79 tokens. The first suggestion then runs out while writing "I stop mid-sentence". */
const TINY = 790;

export default function ChatView() {
  const route = useRoute();
  const id = route.name === "chat" ? route.budgetId : "chat";
  const known = useSim((s) => Object.hasOwn(s.budgets, id));
  return known ? <Conversation budgetId={id} /> : <NoBudget />;
}

function NoBudget() {
  return (
    <div className="nx-page nx-chat-lost">
      <h1>
        That budget isn’t here
        <span className="nx-chat-stop" aria-hidden="true" />
      </h1>
      <p>
        Budgets in this simulation live in one browser tab. Reloading the page or opening a link in
        a new one starts over, so a budget you made is gone.
      </p>
      <div>
        <a className="sc-primary" href={paths.chat()}>
          Go to your chat
        </a>
        <a className="sc-button" href={paths.budgets}>
          See all budgets
        </a>
      </div>
    </div>
  );
}

function useMedia(query: string) {
  const [matches, setMatches] = useState(() => matchMedia(query).matches);
  useEffect(() => {
    const list = matchMedia(query);
    const update = () => setMatches(list.matches);
    update();
    list.addEventListener("change", update);
    return () => list.removeEventListener("change", update);
  }, [query]);
  return matches;
}

function Conversation({ budgetId }: { budgetId: string }) {
  const budget = useBudget(budgetId);
  const wallet = useSim((s) => s.wallet);
  const replies = useReplies(budgetId);
  const [{ draft, modelId, limit, since }, keep] = useKept(
    // "Start over" makes a new budget with the same id.
    `${budgetId}:${budget.createdAt}`,
    budget.modelId,
  );
  const [armed, setArmed] = useState(false);
  const [showsEarlier, setShowsEarlier] = useState(false);
  const [openId, setOpenId] = useState<string | null>(null);
  const [sharing, setSharing] = useState<string | null>(null);
  const isWide = useMedia("(width >= 1180px)");
  const body = useRef<HTMLDivElement>(null);
  const foot = useRef<HTMLDivElement>(null);
  const composer = useRef<ComposerHandle>(null);
  useFocusBudget(budgetId);
  useKeyboard(foot);

  const start = since ? replies.findIndex((r) => r.id === since) + 1 : 0;
  const current = useMemo(() => replies.slice(start), [replies, start]);
  const shown = showsEarlier ? replies : current;
  const last = current.at(-1);
  const live = replies.find(isLive) ?? null;
  const open = replies.find((r) => r.id === openId) ?? null;

  const chosen = model(modelId);
  const maxOutput = Math.min(limit, chosen.maxOutput);
  const left = Math.max(0, budget.cap - budget.spent);
  // Each reply's input already holds everything before it, so the last one is the whole chat.
  // Thinking is not sent again.
  const context = last ? last.usage.input + last.usage.cached + last.usage.output : 0;

  const { away, follow } = useFollow(body, shown.length > 0);

  const topUp = Math.min(USD, wallet);
  const addLabel = topUp > 0 ? `Add ${usd(topUp)}` : null;
  const add = useStable(() => {
    raiseCap(budgetId, topUp);
    if (budget.state === "stopped") resumeBudget(budgetId);
    composer.current?.focus();
  });

  const tooLong = countTokens(draft) + context > chosen.context;
  const reason = tooLong
    ? `That is more than ${chosen.name} can read at once. Its limit is ${chosen.context.toLocaleString("en-US")} tokens.`
    : budget.state === "active"
      ? null
      : whyNot({ budgetId, modelId, prompt: draft, context, maxOutput });
  // The card under the last reply already says the money ran out, and has the button.
  const isSaid = budget.state === "capped" && last?.phase === "capped" && !draft.trim();
  const blocked = !!reason || !!whyNot({ budgetId, modelId, prompt: draft, context, maxOutput });
  const fix =
    budget.state === "stopped" && left > 0
      ? { label: "Resume this budget", run: () => resumeBudget(budgetId) }
      : !tooLong && addLabel
        ? { label: addLabel, run: add }
        : undefined;

  const ask = (
    prompt: string,
    extra: { tamper?: boolean; modelId?: string; limit?: number } = {},
  ) => {
    if (live) return false;
    const using = model(extra.modelId ?? modelId);
    const sent = send({
      budgetId,
      modelId: using.id,
      prompt,
      context,
      maxOutput: Math.min(extra.limit ?? limit, using.maxOutput),
      tamper: extra.tamper ?? armed,
    });
    if (!sent) return false;
    if (extra.modelId) keep({ modelId: extra.modelId });
    if (extra.limit) keep({ limit: extra.limit });
    setArmed(false);
    follow();
    return true;
  };
  const again = useStable((reply: Reply, higherLimit = false) => {
    const extra = higherLimit ? { limit: roomier(reply), modelId: reply.modelId } : {};
    if (ask(reply.prompt, extra)) composer.current?.focus();
  });
  const toggleReceipt = useStable((id: string) => setOpenId(openId === id ? null : id));
  const closeReceipt = useCallback(() => setOpenId(null), []);

  function fresh() {
    keep({ since: replies.at(-1)?.id ?? null });
    setShowsEarlier(false);
    setOpenId(null);
    scrollTo(0, 0);
    composer.current?.focus();
  }

  function runOut() {
    const id = createBudget({
      name: "Tiny budget",
      cap: TINY,
      modelId: CHECKABLE,
      kind: "you",
      demo: true,
    });
    if (!id) return;
    send({ budgetId: id, modelId: CHECKABLE, prompt: scripts[0].prompt });
    go(paths.chat(id));
  }

  const next = estimate(chosen, { prompt: last?.prompt ?? "", context, maxOutput });
  const againLabel = live ? "Ask again" : `Ask again, up to ${usd(next.most)}`;
  const spent = current.reduce((sum, r) => sum + paid(r), 0);
  const canFreshen = !live && context > 0;

  return (
    <div className={`nx-chat${open && isWide ? " has-receipt" : ""}`}>
      <div className="nx-chat-main" ref={body}>
        {budgetId !== "chat" && (
          <p className="nx-chat-payer">
            You are paying from {budget.name}
            {budget.kind === "agent" && ", the budget your agent uses"}.{" "}
            <a href={paths.chat()}>Use your own</a>
          </p>
        )}
        <div className="nx-chat-thread">
          {shown.length > 0 && <h1 className="sr-only">Chat</h1>}
          {start > 0 && !showsEarlier && (
            <button
              type="button"
              className="sc-text-action nx-chat-past"
              onClick={() => setShowsEarlier(true)}
            >
              <Icon name="history" size={15} />
              Show {start === 1 ? "the earlier reply" : `${start} earlier replies`}
            </button>
          )}
          {shown.map((reply, i) => {
            const isLast = reply.id === last?.id;
            const before = shown[i - 1];
            const turn = (
              <Turn
                key={reply.id}
                reply={reply}
                switched={!!before && before.modelId !== reply.modelId}
                isLast={isLast}
                busy={!!live}
                out={isLast && budget.state !== "active"}
                isOpen={openId === reply.id}
                againLabel={isLast ? againLabel : "Ask again"}
                addLabel={isLast ? addLabel : null}
                canChallenge={wallet >= BOND}
                onAgain={again}
                onReceipt={toggleReceipt}
                onAdd={add}
              />
            );
            return showsEarlier && start > 0 && reply.id === since ? (
              <div className="nx-chat-group" key={reply.id}>
                {turn}
                <p className="nx-chat-switch">
                  <span>New chat. Nothing above is sent again, so it costs nothing more.</span>
                </p>
              </div>
            ) : (
              turn
            );
          })}
          {current.length === 0 && (
            <Empty
              modelId={modelId}
              canCheat={wallet >= BOND}
              disabled={!!live || budget.state !== "active"}
              onAsk={(prompt) => ask(prompt)}
              onCheat={() => ask(scripts[1].prompt, { tamper: true, modelId: CHECKABLE })}
              onRunOut={budget.demo || wallet < TINY ? null : runOut}
              runOutCap={TINY}
            />
          )}
        </div>

        <div className="nx-chat-foot" ref={foot}>
          {away && (
            <button type="button" className="nx-chat-jump" onClick={follow}>
              <Icon name="arrowDown" size={15} />
              {live ? "Follow the reply" : "Go to the end"}
            </button>
          )}
          <div className="nx-chat-write">
            <Composer
              ref={composer}
              draft={draft}
              modelId={modelId}
              live={live}
              blocked={blocked}
              armed={armed}
              hasEarlier={current.length > 0}
              onDraft={(text) => keep({ draft: text })}
              onModel={(id) => {
                keep({ modelId: id });
                if (model(id).tier === "relay") setArmed(false);
              }}
              onSend={() => {
                if (ask(draft)) keep({ draft: "" });
              }}
              onStop={() => live && stopReply(live.id)}
              onArm={setArmed}
              onFresh={fresh}
            />
            <CostPreview
              modelId={modelId}
              prompt={draft}
              context={context}
              maxOutput={maxOutput}
              left={left}
              onMaxOutput={(tokens) => keep({ limit: tokens })}
              onFresh={canFreshen ? fresh : undefined}
              fix={fix}
              blocked={isSaid ? "" : reason}
            />
          </div>
          <div className="nx-chat-tally">
            {live && current.length === 1 ? null : (
              <p>
                <Fine units={live ? spent - live.cost.total : spent} />
                <small>{live ? "before this reply" : "this chat"}</small>
              </p>
            )}
            {current.length > 0 && !live && (
              <button type="button" className="sc-text-action" onClick={fresh}>
                <Icon name="compose" size={15} />
                New chat
              </button>
            )}
          </div>
        </div>
      </div>

      {open && isWide && (
        <Inspector onClose={closeReceipt}>
          <Receipt key={open.id} reply={open} onShare={() => setSharing(open.id)} />
        </Inspector>
      )}
      {open && !isWide && (
        <Sheet title="Receipt" icon="voucher" onClose={closeReceipt}>
          <Receipt key={open.id} reply={open} onShare={() => setSharing(open.id)} />
        </Sheet>
      )}
      {sharing && <ShareReceipt replyId={sharing} onClose={() => setSharing(null)} />}
      <p className="sr-only" role="status">
        {last && !isLive(last) ? ending(last) : ""}
      </p>
    </div>
  );
}

function ending(reply: Reply) {
  const cost = `${written(reply).toLocaleString("en-US")} tokens, ${usd(reply.cost.total)}.`;
  if (reply.cost.total === 0) return "Stopped. Nothing charged.";
  if (reply.phase === "stopped") return `Stopped. ${cost}`;
  if (reply.phase === "capped") return `The budget ran out. ${cost}`;
  if (hitLimit(reply)) return `The reply reached your limit. ${cost}`;
  return `Reply finished. ${cost}`;
}

/** The receipt stays beside the conversation on a wide screen, so you can read both. */
function Inspector({ onClose, children }: { onClose: () => void; children: React.ReactNode }) {
  const panel = useRef<HTMLElement>(null);
  const close = useStable(onClose);
  useLayoutEffect(() => {
    const from = document.activeElement as HTMLElement | null;
    panel.current!.querySelector<HTMLElement>("h2")!.focus({ preventScroll: true });
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (document.querySelector("dialog:modal, [popover]:popover-open")) return;
      close();
    };
    addEventListener("keydown", onKey);
    return () => {
      removeEventListener("keydown", onKey);
      from?.focus({ preventScroll: true });
    };
  }, [close]);
  return (
    <aside className="nx-chat-side" ref={panel} aria-labelledby="nx-chat-side-title">
      <div className="nx-chat-panel">
        <header>
          <h2 id="nx-chat-side-title" tabIndex={-1}>
            <Icon name="voucher" size={19} />
            Receipt
          </h2>
          <button
            type="button"
            className="sc-icon-button"
            aria-label="Close receipt"
            onClick={onClose}
          >
            <Icon name="close" />
          </button>
        </header>
        <div className="nx-chat-scroll">{children}</div>
      </div>
    </aside>
  );
}
