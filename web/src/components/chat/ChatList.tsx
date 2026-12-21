import { useMemo, useState } from "react";
import {
  channelBalance,
  chatCost,
  chatTitle,
  paidFromVault,
  type ChatController,
  type Conversation,
} from "../../lib/useChats";
import { formatStroopsToXlm as xlm, truncateId } from "../../config/contracts";
import { describeOnChainModel } from "../../config/models";
import type { WalletState } from "../../types/soroban";
import { PanelLink } from "../Controls";
import { Icon, Star } from "../Icon";
import type { Navigation } from "./navigation";
import { findMessage, matchLabel, SearchExcerpt, type Match } from "./search";
import { shortcut } from "./Commands";

function isOpen(chat: Conversation) {
  return !!chat.channel && !chat.settlement?.result && !chat.expiredRefund;
}

function chatStatus(c: Conversation) {
  if (!c.channel) {
    if (paidFromVault(c)) return `Vault · ${xlm(chatCost(c))} XLM`;
    if (c.draft) return "Draft";
    if (c.context.length) return c.source ? "Branch" : "Saved conversation";
    return "Empty";
  }
  const prefix = `#${c.channel.channelId} · `;
  if (c.expiredRefund) return prefix + "Refunded";
  if (c.settlement) return prefix + (c.settlement.result ? "Settled" : "Closing");
  return prefix + xlm(channelBalance(c)) + " XLM left";
}

function ChatDetails({
  conversation: c,
  match,
  compact,
  opening,
}: {
  conversation: Conversation;
  match?: Match;
  compact: boolean;
  opening: boolean;
}) {
  const { channel } = c;
  const earlier = !!match && match.index < c.context.length;
  return (
    <small className={compact ? "sr-only" : isOpen(c) ? "sc-mint" : ""}>
      {match && match.index >= 0 && (
        <span className="sc-mint">
          {earlier ? "Earlier " : ""}
          {match.field === "prompt" ? "Prompt " : "Reply "}
          {match.index + 1 - (earlier ? 0 : c.context.length)}
        </span>
      )}
      <span>{opening ? "Opening…" : chatStatus(c)}</span>
      {channel && (
        <span className="sc-chat-model">
          {
            describeOnChainModel(channel.model, {
              unverifiedRelay: channel.unverifiedRelay,
              bedrockModelId: channel.bedrockModelId,
              region: channel.bedrockRegion,
            }).shortName
          }
        </span>
      )}
      {paidFromVault(c) && (
        <span className="sc-chat-model">{c.turns.at(-1)?.modelLabel}</span>
      )}
    </small>
  );
}

function SidebarWallet({ wallet, nav }: { wallet: WalletState; nav: Navigation }) {
  return (
    <div className="sc-account">
      <button
        className="sc-account-wallet"
        aria-label="Wallet menu"
        aria-expanded={nav.panel === "wallet"}
        onClick={() => nav.show(nav.panel === "wallet" ? null : "wallet")}
      >
        <span>
          <Icon
            name={wallet.busy ? "loading" : "wallet"}
            className={wallet.busy ? "sc-spin" : ""}
            size={18}
          />
        </span>
        {wallet.mode === "session"
          ? "Session wallet"
          : wallet.address
            ? truncateId(wallet.address, 4, 4)
            : "Connect wallet"}
        <Icon name="down" size={16} />
      </button>
      <button
        className="sc-network"
        title="Provider and contract settings"
        onClick={() => nav.show(nav.panel === "config" ? null : "config")}
      >
        <i className={wallet.networkMatch ? "sc-led" : "sc-led is-warning"} />
        {wallet.networkMatch ? "Stellar Testnet" : "Wrong network"}
      </button>
    </div>
  );
}

export function ChatList({
  chat,
  nav,
  wallet,
  docked = false,
}: {
  chat: ChatController;
  nav: Navigation;
  wallet: WalletState;
  docked?: boolean;
}) {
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
  // A first send stays in the same row while the provider opens the channel.
  const opening =
    chat.pendingPrompt && !chat.fromVault && !chat.current.channel
      ? chat.current.id
      : null;
  const openChats: Conversation[] = [];
  const drafts: Conversation[] = [];
  const others: Conversation[] = [];
  for (const c of chat.chats) {
    if (search && !results.get(c.id)) continue;
    const unsent = !c.channel && !c.turns.length && !c.context.length;
    if (isOpen(c) || c.id === opening) openChats.push(c);
    else if (unsent && !c.draft.trim() && !c.name) continue;
    else if (!search && unsent && c.draft.trim()) drafts.push(c);
    else others.push(c);
  }
  const matches = search ? [...openChats, ...others] : [];
  const single = matches.length === 1 ? results.get(matches[0].id) : undefined;
  const first = openChats[0] ?? drafts[0] ?? others[0];
  const groups = search
    ? [{ id: "matches", title: "Search results", items: matches }]
    : [
        {
          id: "open",
          title:
            opening === null
              ? "Open channels"
              : openChats.length === 1
                ? "Opening channel"
                : "Channels",
          items: openChats,
        },
        { id: "drafts", title: "Drafts", items: drafts },
        { id: "other", title: openChats.length ? "Other chats" : "Chats", items: others },
      ];
  return (
    <aside className="sc-chats sc-chat-nav" aria-label="Conversation history">
      {docked && (
        <div className="sc-sidebar-top">
          <button
            className="sc-brand"
            onClick={nav.newChat}
            disabled={chat.busy}
            aria-label="Starcast home"
          >
            <Star size={28} />
            Starcast
          </button>
          <button
            className="sc-icon-button sc-sidebar-toggle"
            aria-label="Collapse sidebar"
            title="Collapse sidebar"
            onClick={nav.togglePin}
          >
            <Icon name="sidebar" size={19} />
          </button>
        </div>
      )}
      <div className="sc-sidebar-tools">
        <button
          className="sc-button sc-start-chat"
          aria-label={docked ? "Start new chat" : "New chat"}
          title="New chat (⌘ Shift O or Ctrl Shift O)"
          onClick={nav.newChat}
          disabled={chat.busy}
        >
          <Icon name="compose" size={17} />
          New chat
          <kbd aria-hidden="true">{shortcut("O", true)}</kbd>
        </button>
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
              if (e.key === "Escape" && query) {
                e.preventDefault();
                setQuery("");
                return;
              }
              if (e.key === "Enter" && !e.nativeEvent.isComposing && first && !chat.busy) {
                nav.selectChat(first.id, results.get(first.id));
              }
            }}
          />
          {!query && <kbd aria-hidden="true">{shortcut("K")}</kbd>}
        </label>
        <button
          aria-label="Orbit menu"
          aria-haspopup="dialog"
          aria-expanded={nav.panel === "orbit"}
          onClick={() => nav.show(nav.panel === "orbit" ? null : "orbit")}
        >
          <Icon name="orbit" size={18} />
          Orbit
        </button>
        {!docked && nav.togglePin && (
          <button onClick={nav.togglePin}>
            <Icon name="sidebar" size={16} /> {nav.pinned ? "Collapse sidebar" : "Pin sidebar"}
          </button>
        )}
      </div>
      <div className="sc-chat-scroll">
        {!first && (
          <p role="status" className="sc-small">
            {search ? "No matching chats." : "No chats yet."}
          </p>
        )}
        {groups.map(
          ({ id, title, items }) =>
            items.length > 0 && (
              <section key={id} className={search ? "sc-history is-filtered" : "sc-history"}>
                {search ? (
                  <h3 className="sc-split" role="status">
                    {items.length} matching {items.length === 1 ? "chat" : "chats"}
                    {single && <span className="sc-small">{matchLabel[single.field]}</span>}
                  </h3>
                ) : (
                  <h3>{title}</h3>
                )}
                {items.map((c) => {
                  const match = results.get(c.id);
                  const current = c.id === chat.current.id;
                  const open = isOpen(c);
                  const label = chatTitle(c);
                  const compact =
                    id === "drafts" || (id === "open" && openChats.length === 1 && !c.settlement);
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
                            title={label}
                            disabled={chat.busy && !current}
                            aria-current={current ? "true" : undefined}
                            onClick={() => {
                              setActions(null);
                              setRemoving(null);
                              setEditing(null);
                              nav.selectChat(c.id, match);
                            }}
                          >
                            <span className="sc-chat-title" dir="auto">
                              {label}
                            </span>
                            {match && <Icon name="send" size={15} className="sc-result-arrow" />}
                            {match && <SearchExcerpt chat={c} match={match} />}
                            <ChatDetails
                              conversation={c}
                              compact={compact}
                              opening={c.id === opening}
                              match={match}
                            />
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
                                      setName(label);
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
                {id === "open" && (
                  <p className="sc-reminder" title="Other tabs cannot use these vouchers.">
                    {opening !== null && openChats.length === 1
                      ? "Keep this tab open."
                      : `${openChats.length === 1 ? "Settle" : "Settle all channels"} before closing this tab.`}
                  </p>
                )}
              </section>
            ),
        )}
        {!chat.unsettled && opening === null && (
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
      </div>
      <div className="sc-settings-links">
        <PanelLink
          icon="commands"
          detail={<kbd aria-hidden="true">{shortcut("K", true)}</kbd>}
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
      <SidebarWallet wallet={wallet} nav={nav} />
    </aside>
  );
}
