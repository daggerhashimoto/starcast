import { useLayoutEffect, useRef, type RefObject } from "react";
import { chatTitle, type Conversation } from "../../lib/useChats";
import { scanPromptForSecrets } from "../../lib/mpp";

export interface Match {
  uid: string;
  query: string;
  index: number;
  field: "prompt" | "answer" | "draft" | "title";
}

const find = (text: string, query: string) => text.toLowerCase().indexOf(query.toLowerCase());
export const matchLabel = {
  answer: "In a reply",
  prompt: "In a message",
  draft: "In a draft",
  title: "In the title",
};

function excerpt(text: string, field: Match["field"]) {
  if (field !== "answer") return text;
  return text
    .replace(/^\s*(?:```[\w-]*|#+ |[-*] |\d+\. )/gm, " ")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\*\*|~~|`/g, "")
    .replace(/\s+/g, " ");
}

function promptLabel(
  turn: Pick<Conversation["turns"][number], "prompt" | "displayPrompt" | "attachments">,
) {
  if (turn.displayPrompt?.trim()) return turn.displayPrompt;
  if (turn.attachments?.length) return turn.attachments.map((f) => f.name).join(", ");
  return turn.prompt;
}

export function findMessage(chat: Conversation, query: string): Match | undefined {
  const base = { uid: chat.uid, query };
  const messages = [...chat.context, ...chat.turns];
  for (let index = 0; index < messages.length; index++) {
    for (const field of ["prompt", "answer"] as const) {
      if (field === "prompt" && chat.turns[index - chat.context.length]?.action) continue;
      const raw = messages[index][field];
      const shown = field === "prompt" ? promptLabel(messages[index]) : raw;
      if (find(excerpt(shown, field), query) >= 0 && !scanPromptForSecrets(raw).length)
        return { ...base, index, field };
    }
  }
  if (find(chat.draft, query) >= 0 && !scanPromptForSecrets(chat.draft).length)
    return { ...base, index: -1, field: "draft" };
  if (find(chatTitle(chat), query) >= 0) return { ...base, index: -1, field: "title" };
}

/** The words around a match, cut between words so the result reads as a sentence. */
function around(text: string, pos: number, end: number) {
  let from = Math.max(0, pos - 32);
  if (from > 0) from = Math.min(pos, text.indexOf(" ", from) + 1 || pos);
  let to = Math.min(text.length, end + 68);
  if (to < text.length) to = Math.max(end, text.lastIndexOf(" ", to));
  return {
    before: (from > 0 ? "…" : "") + text.slice(from, pos),
    after: text.slice(end, to) + (to < text.length ? "…" : ""),
  };
}

export function SearchExcerpt({ chat, match }: { chat: Conversation; match: Match }) {
  const { field, index, query } = match;
  if (field === "title") return null;
  const entry = [...chat.context, ...chat.turns][index];
  const text =
    field === "draft"
      ? chat.draft
      : excerpt(field === "prompt" ? promptLabel(entry) : entry.answer, field);
  const pos = find(text, query);
  const end = pos + query.length;
  const { before, after } = around(text, pos, end);
  return (
    <span className="sc-excerpt">
      {before}
      <mark>{text.slice(pos, end)}</mark>
      {after}
    </span>
  );
}

/** A chat found by its name: the title itself is the result. */
export function SearchTitle({ title, query }: { title: string; query: string }) {
  const pos = find(title, query);
  if (pos < 0) return title;
  return (
    <>
      {title.slice(0, pos)}
      <mark>{title.slice(pos, pos + query.length)}</mark>
      {title.slice(pos + query.length)}
    </>
  );
}

// Use a DOM range so a match can cross emphasis, links and highlighted code
// without rewriting React's markdown tree.
function locate(root: HTMLElement, query: string) {
  const nodes: Text[] = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let node: Node | null;
  while ((node = walker.nextNode())) nodes.push(node as Text);
  const content = nodes.map((n) => n.data).join("");
  const pos = find(content, query);
  if (pos < 0) return;
  const range = new Range();
  let offset = 0;
  for (const n of nodes) {
    const stop = offset + n.length;
    if (offset <= pos && pos < stop) range.setStart(n, pos - offset);
    if (pos + query.length <= stop) {
      range.setEnd(n, pos + query.length - offset);
      return range;
    }
    offset = stop;
  }
}

export function useSearchJump(
  match: Match | undefined,
  ref: RefObject<HTMLDivElement | null>,
  onJump?: () => void,
) {
  const onJumpRef = useRef(onJump);
  onJumpRef.current = onJump;
  useLayoutEffect(() => {
    const log = ref.current;
    if (!log || !match || match.index < 0) return;
    const article = log.querySelectorAll<HTMLElement>("article")[match.index];
    if (!article) return;
    onJumpRef.current?.();
    let located = false;
    let opening = true;
    const select = () => {
      const block = article.querySelector<HTMLElement>(
        match.field === "prompt" ? ".sc-user-bubble, .sc-user-static, .sc-user > p" : ".sc-prose",
      );
      if (!block) return;
      const range = locate(block, match.query);
      if (range && window.Highlight && CSS.highlights) {
        block.classList.remove("sc-match-block");
        CSS.highlights.set("starcast-match", new Highlight(range));
      } else block.classList.add("sc-match-block");
      // A hit can be inside a separately scrolling code block or wide table.
      // Reveal the inner line before centering it in the transcript.
      const inner = range?.startContainer.parentElement?.closest<HTMLElement>("pre,.sc-table-wrap");
      if (inner && range) {
        const hit = range.getBoundingClientRect();
        const box = inner.getBoundingClientRect();
        if (hit.top < box.top || hit.bottom > box.bottom)
          inner.scrollTop += hit.top - box.top - inner.clientHeight / 2;
        if (hit.left < box.left || hit.right > box.right)
          inner.scrollLeft += hit.left - box.left - inner.clientWidth / 3;
      }
      const y = (range ?? block).getBoundingClientRect().top - log.getBoundingClientRect().top;
      log.scrollTop += y - log.clientHeight * 0.38;
      located = true;
    };
    // Markdown and syntax highlighting load independently. Either can replace
    // the text nodes that belonged to the previous range.
    const observer = new MutationObserver(() => {
      select();
      if (!opening && located) observer.disconnect();
    });
    select();
    observer.observe(article, { childList: true, subtree: true });
    // The inline inspector can still be sliding out when a result opens.
    const resize = new ResizeObserver(select);
    resize.observe(log);
    const release = () => {
      opening = false;
      resize.disconnect();
      if (located) observer.disconnect();
    };
    log.addEventListener("wheel", release);
    log.addEventListener("touchstart", release);
    const timer = window.setTimeout(release, 520);
    return () => {
      clearTimeout(timer);
      resize.disconnect();
      observer.disconnect();
      log.removeEventListener("wheel", release);
      log.removeEventListener("touchstart", release);
      CSS.highlights?.delete("starcast-match");
      article.querySelector(".sc-match-block")?.classList.remove("sc-match-block");
    };
  }, [match, ref]);
}
