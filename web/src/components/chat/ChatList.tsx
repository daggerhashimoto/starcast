import { useMemo, useState } from "react";
import {
  channelBalance,
  chatCost,
  chatMoney,
  chatTitle,
  paidFromVault,
  type ChatController,
  type Conversation,
} from "../../lib/useChats";
import { formatUsdcMeter as usdc } from "../../config/contracts";
import { describeOnChainModel } from "../../config/models";
import { PanelLink } from "../Controls";
import { Icon } from "../Icon";
import type { Navigation } from "./navigation";
import { findMessage, matchLabel, SearchExcerpt } from "./search";
import { commandKeys } from "./Commands";

export function ChatList({ chat, nav }: { chat: ChatController; nav: Navigation }) {
  const [query, setQuery] = useState(nav.match?.query ?? nav.historyQuery);
  const [actions, setActions] = useState<number | null>(null);
  const [editing, setEditing] = useState<number | null>(null);
  const [name, setName] = useState("");
  const [removing, setRemoving] = useState<number | null>(null);
  const search = query.trim();
  const results = useMemo(
    () => new Map(search ? chat.chats.map((c) => [c.id, findMessage(c, search)] as const) : []),
    [chat.chats, search],
  );
  const leftIn = (c: Conversation) => {
    const money = chatMoney(c.channel, chat.appConfig);
    return `${money.meter(channelBalance(c))} ${money.unit} left`;
  };
  const filtered = search ? chat.chats.filter((c) => results.get(c.id)) : chat.chats;
  const openChats = filtered.filter((c) => c.channel && !c.settlement?.result && !c.expiredRefund);
  const others = filtered.filter((c) => !c.channel || c.settlement?.result || c.expiredRefund);
  const single = filtered.length === 1 ? results.get(filtered[0].id) : undefined;
  return (
    <aside className="sc-chats" aria-label="Conversation history">
      {nav.togglePin && (
        <button className="sc-text-action sc-pin" onClick={nav.togglePin}>
          <Icon name="sidebar" size={16} /> {nav.pinned ? "Collapse sidebar" : "Pin sidebar"}
        </button>
      )}
      <div className="sc-split">
        <label className="sc-search">
          <Icon name="search" size={16} />
          <input
            type="search"
            placeholder="Search chats"
            aria-label="Search chats"
            value={query}
            onChange={(e) => {
              setActions(null);
              setEditing(null);
              setRemoving(null);
              setQuery(e.target.value);
            }}
            onKeyDown={(e) => {
              if (
                e.key === "Enter" &&
                !e.nativeEvent.isComposing &&
                filtered.length &&
                !chat.busy
              ) {
                const first = openChats[0] ?? others[0];
                nav.selectChat(first.id, results.get(first.id));
              }
            }}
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
      {filtered.length === 0 && (
        <p role="status" className="sc-small">
          No matching chats.
        </p>
      )}
      {(search ? [[...openChats, ...others]] : [openChats, others]).map(
        (items, i) =>
          items.length > 0 && (
            <section key={i} className={search ? "sc-history is-filtered" : "sc-history"}>
              {search ? (
                <h3 className="sc-split" role="status">
                  {items.length} matching {items.length === 1 ? "chat" : "chats"}
                  {single && <span className="sc-small">{matchLabel[single.field]}</span>}
                </h3>
              ) : (
                <h3>{i === 0 ? "Open channels" : "Other chats"}</h3>
              )}
              {!search && i === 0 && (
                <p>
                  Settle {chat.unsettled === 1 ? "your channel" : "all open channels"} before you
                  close this tab. Other tabs cannot use these vouchers.
                </p>
              )}
              {items.map((c) => {
                const match = results.get(c.id);
                const current = c.id === chat.current.id,
                  open = c.channel && !c.settlement?.result && !c.expiredRefund;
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
                            nav.selectChat(c.id, match);
                          }}
                        >
                          <span className="sc-chat-title">{chatTitle(c)}</span>
                          {match && <Icon name="send" size={15} className="sc-result-arrow" />}
                          {match && <SearchExcerpt chat={c} match={match} />}
                          <small className={open ? "sc-mint" : ""}>
                            {match && match.index >= 0 && (
                              <span className="sc-mint">
                                {match.index < c.context.length ? "Earlier " : ""}
                                {match.field === "prompt" ? "Prompt " : "Reply "}
                                {match.index +
                                  1 -
                                  (match.index < c.context.length ? 0 : c.context.length)}
                              </span>
                            )}
                            <span>
                              {c.channel
                                ? `#${c.channel.channelId} · ${open ? (c.settlement ? "Closing" : leftIn(c)) : c.expiredRefund ? "Refunded" : "Settled"}`
                                : paidFromVault(c)
                                  ? `Vault · ${usdc(chatCost(c))} USDC`
                                  : c.draft
                                  ? "Draft"
                                  : c.context.length
                                    ? c.source
                                      ? "Branch"
                                      : "Saved conversation"
                                    : "Empty"}
                            </span>
                            {c.channel && (
                              <span className="sc-chat-model">
                                {
                                  describeOnChainModel(c.channel.model, {
                                    unverifiedRelay: c.channel.unverifiedRelay,
                                    bedrockModelId: c.channel.bedrockModelId,
                                    region: c.channel.bedrockRegion,
                                  }).shortName
                                }
                              </span>
                            )}
                            {paidFromVault(c) && (
                              <span className="sc-chat-model">{c.turns.at(-1)?.modelLabel}</span>
                            )}
                          </small>
                        </button>
                        {!match && (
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
                        )}
                      </>
                    )}
                  </div>
                );
              })}
            </section>
          ),
      )}
      {!chat.unsettled && (
        <button className="sc-text-action sc-storage-link" onClick={() => nav.show("privacy")}>
          <Icon name="guard" size={15} />
          {chat.storage.unavailable
            ? "In memory only"
            : chat.storage.remember
              ? "Local history on"
              : "Kept in this tab"}
          <Icon name="down" className="sc-next" size={12} />
        </button>
      )}
      <div className="sc-settings-links">
        <PanelLink
          icon="commands"
          detail={<kbd className="sc-desktop-only">{commandKeys}</kbd>}
          onClick={() => nav.show("commands")}
        >
          Commands
        </PanelLink>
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
