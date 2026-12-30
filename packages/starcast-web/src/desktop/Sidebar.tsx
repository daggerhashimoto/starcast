import { memo, type RefObject, useDeferredValue, useEffect, useMemo, useState } from "react";
import type { ChatThread } from "../lib/chat.js";
import { byDay, untilTomorrow } from "./days.js";
import { shortcut } from "./host.js";
import { Ic } from "./icons.js";
import { Tool, arrowsThrough } from "./parts.js";

interface SidebarProps {
  chats: ChatThread[];
  activeId: string | null;
  replyingId: string | null;
  search: RefObject<HTMLInputElement | null>;
  purse: RefObject<HTMLButtonElement | null>;
  /** Null until it was read. */
  balance: string | null;
  /** The balance needs a look. */
  hasTrouble: boolean;
  isPurseOpen: boolean;
  onHide: () => void;
  onNew: () => void;
  onOpen: (id: string) => void;
  onDelete: (id: string) => void;
  onPurse: () => void;
}

export const Sidebar = memo(function Sidebar(props: SidebarProps) {
  const { chats, activeId, replyingId, search, purse, balance, hasTrouble } = props;
  const [query, setQuery] = useState("");
  const wanted = useDeferredValue(query.trim().toLowerCase());
  const now = useToday();
  const days = useMemo(() => byDay(chats.filter((chat) => isFound(chat, wanted)), now), [chats, wanted, now]);
  const onArrows = arrowsThrough(".find input, .item");

  return (
    <aside className="side" aria-label="Sidebar">
      <header className="bar side-top" data-tauri-drag-region>
        <Tool icon="sidebar" label="Hide sidebar" hint={shortcut("⌃⌘S")} onClick={props.onHide} />
        <Tool icon="compose" label="New chat" hint={shortcut("⌘N")} onClick={props.onNew} />
      </header>
      <div className="chats" onKeyDown={onArrows}>
        <label className="find">
          <Ic name="search" size={13} />
          <input ref={search} type="search" placeholder="Search" aria-label="Search chats" value={query} spellCheck={false}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape" && query) {
                event.preventDefault();
                setQuery("");
              } else if (event.key === "Enter" && !event.nativeEvent.isComposing && wanted && days[0]) {
                props.onOpen(days[0].chats[0]!.id);
              }
            }} />
        </label>
        <nav className="list" aria-label="Chats">
          {days.map(({ day, chats: ofDay }) => (
            <section key={day} aria-label={day}>
              <h2 className="label">{day}</h2>
              {ofDay.map((chat) => (
                <button type="button" className="item" key={chat.id} aria-current={chat.id === activeId}
                  onClick={() => props.onOpen(chat.id)}
                  onKeyDown={(event) => {
                    if (event.key === "Backspace" || event.key === "Delete") props.onDelete(chat.id);
                  }}>
                  <span dir="auto">{chat.title}</span>
                  {chat.id === replyingId && <span className="state">Replying</span>}
                </button>
              ))}
            </section>
          ))}
          {days.length === 0 && wanted && <p className="label" role="status">No chats found</p>}
        </nav>
      </div>
      <button ref={purse} type="button" className="purse" aria-haspopup="dialog" aria-expanded={props.isPurseOpen} onClick={props.onPurse}>
        <Ic name="wallet" />
        <b className="num">{balance ?? "–"} USDC</b>
        {hasTrouble ? <span className="warn">Needs attention</span> : <span className="muted">Testnet</span>}
      </button>
    </aside>
  );
});

function isFound(chat: ChatThread, wanted: string): boolean {
  if (wanted === "" || chat.title.toLowerCase().includes(wanted)) return true;
  return chat.messages.some(({ text }) => text.toLowerCase().includes(wanted));
}

/** The time when today began to be shown. It changes at midnight. */
function useToday(): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setTimeout(() => setNow(Date.now()), untilTomorrow(now) + 1_000);
    const onShow = () => {
      if (new Date().toDateString() !== new Date(now).toDateString()) setNow(Date.now());
    };
    // Timers stand still while the computer sleeps.
    document.addEventListener("visibilitychange", onShow);
    window.addEventListener("focus", onShow);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", onShow);
      window.removeEventListener("focus", onShow);
    };
  }, [now]);
  return now;
}
