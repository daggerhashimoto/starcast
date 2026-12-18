import { useState } from "react";
import { channelBalance, chatTitle, type ChatController } from "../../lib/useChats";
import { formatStroopsToXlm as xlm } from "../../config/contracts";
import { PanelLink } from "../Controls";
import { Icon } from "../Icon";
import type { Navigation } from "./navigation";

export function ChatList({ chat, nav }: { chat: ChatController; nav: Navigation }) {
  const [query, setQuery] = useState("");
  const [actions, setActions] = useState<number | null>(null);
  const [editing, setEditing] = useState<number | null>(null);
  const [name, setName] = useState("");
  const [removing, setRemoving] = useState<number | null>(null);
  const search = query.toLocaleLowerCase().trim();
  const matches = (text: string) => text.toLocaleLowerCase().includes(search);
  const filtered = search
    ? chat.chats.filter(
        (c) =>
          matches(chatTitle(c)) ||
          matches(c.draft) ||
          c.turns.some((turn) => matches(turn.prompt) || matches(turn.answer)),
      )
    : chat.chats;
  const openChats = filtered.filter((c) => c.channel && !c.settlement?.result);
  const others = filtered.filter((c) => !c.channel || c.settlement?.result);
  return (
    <aside className="sc-chats" aria-label="Conversation history">
      <div className="sc-split">
        <label className="sc-search">
          <Icon name="search" size={16} />
          <input
            type="search"
            placeholder="Search chats"
            aria-label="Search chats"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </label>
        <button
          className="sc-button"
          aria-label="New chat"
          title="New chat (⌘ Shift O or Ctrl Shift O)"
          onClick={nav.newChat}
          disabled={chat.busy}
        >
          <Icon name="compose" size={17} />
          New
        </button>
      </div>
      {filtered.length === 0 && <p className="sc-small">No matching chats.</p>}
      {[openChats, others].map(
        (items, i) =>
          items.length > 0 && (
            <section key={i} className="sc-history">
              <h3>{i === 0 ? "Open channels" : "Other chats"}</h3>
              {i === 0 && (
                <p>
                  Settle {chat.unsettled === 1 ? "your channel" : "all open channels"} before you
                  leave. Reloading clears your chats and payment vouchers.
                </p>
              )}
              {items.map((c) => {
                const current = c.id === chat.current.id,
                  open = c.channel && !c.settlement?.result;
                return (
                  <div key={c.id} className={`sc-conversation${current ? " is-selected" : ""}`}>
                    {editing === c.id ? (
                      <form
                        onSubmit={(e) => {
                          e.preventDefault();
                          chat.renameChat(c.id, name);
                          setEditing(null);
                        }}
                      >
                        <input
                          autoFocus
                          value={name}
                          maxLength={80}
                          aria-label="Conversation title"
                          onChange={(e) => setName(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === "Escape") {
                              e.preventDefault();
                              setEditing(null);
                            }
                          }}
                        />
                        <button className="sc-icon-button" aria-label="Save name">
                          <Icon name="check" size={15} />
                        </button>
                        <button
                          type="button"
                          className="sc-icon-button"
                          aria-label="Cancel rename"
                          onClick={() => setEditing(null)}
                        >
                          <Icon name="close" size={15} />
                        </button>
                      </form>
                    ) : removing === c.id ? (
                      <div className="sc-row sc-delete-chat">
                        <button
                          disabled={chat.busy}
                          className="sc-text-action sc-danger"
                          onClick={() => {
                            chat.removeChat(c.id);
                            setRemoving(null);
                          }}
                        >
                          Delete chat?
                        </button>
                        <button className="sc-text-action" onClick={() => setRemoving(null)}>
                          Cancel
                        </button>
                      </div>
                    ) : (
                      <>
                        <button
                          className="sc-conversation-name"
                          title={chatTitle(c)}
                          disabled={chat.busy && !current}
                          aria-current={current ? "true" : undefined}
                          onClick={() => {
                            setQuery("");
                            nav.selectChat(c.id);
                          }}
                        >
                          <span>{chatTitle(c)}</span>
                          <small className={open ? "sc-mint" : ""}>
                            {c.channel
                              ? `#${c.channel.channelId} · ${open ? (c.settlement ? "Closing" : xlm(channelBalance(c)) + " XLM left") : "Settled"}`
                              : c.draft
                                ? "Draft"
                                : "Empty"}
                          </small>
                        </button>
                        <div className="sc-conversation-actions">
                          <button
                            className="sc-icon-button"
                            aria-label="Chat actions"
                            aria-expanded={actions === c.id}
                            onClick={() => setActions(actions === c.id ? null : c.id)}
                          >
                            <Icon name={actions === c.id ? "close" : "more"} size={17} />
                          </button>
                          {actions === c.id && (
                            <>
                              <button
                                aria-label="Rename chat"
                                className="sc-icon-button"
                                onClick={() => {
                                  setActions(null);
                                  setName(chatTitle(c));
                                  setEditing(c.id);
                                }}
                              >
                                <Icon name="edit" size={14} />
                              </button>
                              {!open && (
                                <button
                                  disabled={chat.busy}
                                  aria-label="Delete chat"
                                  className="sc-icon-button"
                                  onClick={() => {
                                    setActions(null);
                                    setRemoving(c.id);
                                  }}
                                >
                                  <Icon name="remove" size={14} />
                                </button>
                              )}
                            </>
                          )}
                        </div>
                      </>
                    )}
                  </div>
                );
              })}
            </section>
          ),
      )}
      {!chat.unsettled && <p className="sc-small">Chats and drafts in this tab clear on reload.</p>}
      <div className="sc-settings-links">
        <PanelLink icon="ledger" onClick={() => nav.show("activity")}>
          Activity
        </PanelLink>
        <PanelLink icon="benchmarks" onClick={() => nav.go("benchmarks")}>
          Benchmarks
        </PanelLink>
        <PanelLink icon="tune" onClick={() => nav.show("settings")}>
          Settings
        </PanelLink>
      </div>
    </aside>
  );
}
