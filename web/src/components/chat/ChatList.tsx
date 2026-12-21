import { useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  channelBalance,
  chatCost,
  chatMoney,
  chatTitle,
  hasOpenChannel,
  paidFromVault,
  type ChatController,
  type Conversation,
} from "../../lib/useChats";
import { formatUsdcMeter as usdc } from "../../config/contracts";
import { describeOnChainModel } from "../../config/models";
import type { ContractConfig, WalletState } from "../../types/soroban";
import { PanelLink } from "../Controls";
import { Icon, Star } from "../Icon";
import type { Navigation } from "./navigation";
import { findMessage, matchLabel, SearchExcerpt, type Match } from "./search";
import { shortcut } from "./Commands";
import { NetworkButton, WalletButton } from "./WalletControls";
import { useBackLayer } from "./useBackLayer";

function chatStatus(c: Conversation, config: ContractConfig) {
  if (!c.channel) {
    if (paidFromVault(c)) return `Vault · ${usdc(chatCost(c))} USDC`;
    if (c.draft) return "Draft";
    if (c.context.length) return c.source ? "Branch" : "Saved conversation";
    return "Empty";
  }
  const prefix = `#${c.channel.channelId} · `;
  if (c.expiredRefund) return prefix + "Refunded";
  if (c.settlement) return prefix + (c.settlement.result ? "Settled" : "Closing");
  const money = chatMoney(c.channel, config);
  return `${prefix}${money.meter(channelBalance(c))} ${money.unit} left`;
}

function ChatDetails({
  conversation: c,
  config,
  match,
  compact,
  opening,
}: {
  conversation: Conversation;
  config: ContractConfig;
  match?: Match;
  compact: boolean;
  opening: boolean;
}) {
  const { channel } = c;
  const earlier = !!match && match.index < c.context.length;
  return (
    <small className={compact ? "sr-only" : hasOpenChannel(c) ? "sc-mint" : ""}>
      {match && match.index >= 0 && (
        <span className="sc-mint">
          {earlier ? "Earlier " : ""}
          {match.field === "prompt" ? "Prompt " : "Reply "}
          {match.index + 1 - (earlier ? 0 : c.context.length)}
        </span>
      )}
      <span>{opening ? "Opening…" : chatStatus(c, config)}</span>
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
      {paidFromVault(c) && <span className="sc-chat-model">{c.turns.at(-1)?.modelLabel}</span>}
    </small>
  );
}

type RowMode = "actions" | "rename" | "delete";

function ChatRow({
  chat,
  nav,
  conversation: c,
  compact,
  opening,
  match,
}: {
  chat: ChatController;
  nav: Navigation;
  conversation: Conversation;
  compact: boolean;
  opening: boolean;
  match?: Match;
}) {
  const current = c.id === chat.current.id;
  const label = chatTitle(c);
  const titleId = useId();
  const row = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const [mode, setMode] = useState<RowMode | null>(null);
  const [name, setName] = useState("");
  function cancel() {
    setMode(null);
    requestAnimationFrame(() => trigger.current?.focus({ preventScroll: true }));
  }
  useBackLayer(!!mode, cancel, 5);

  useLayoutEffect(() => {
    const el = row.current;
    if (!mode || !el) return;
    if (mode === "rename") {
      const input = el.querySelector("input");
      input?.focus({ preventScroll: true });
      input?.select();
    } else if (mode === "delete") {
      el.querySelector<HTMLButtonElement>(".sc-cancel")?.focus({ preventScroll: true });
    }
    el.scrollIntoView({ block: "nearest" });
    // The software keyboard can resize the drawer after the title gets focus.
    const sidebar = el.closest(".sc-chat-nav");
    const resize = new ResizeObserver(() => {
      if (el.contains(document.activeElement)) el.scrollIntoView({ block: "nearest" });
    });
    if (sidebar) resize.observe(sidebar);

    // Collapsing a row on pointerdown would move the next chat out from under the pointer.
    function dismiss(event: Event) {
      if (
        event.type === "focusin" &&
        !(event.target instanceof Element && event.target.matches(":focus-visible"))
      )
        return;
      if (event.target instanceof Node && !el?.contains(event.target)) setMode(null);
    }
    document.addEventListener("click", dismiss, true);
    document.addEventListener("focusin", dismiss);
    return () => {
      resize.disconnect();
      document.removeEventListener("click", dismiss, true);
      document.removeEventListener("focusin", dismiss);
    };
  }, [mode]);

  return (
    <div
      ref={row}
      className={`sc-conversation${current ? " is-selected" : ""}`}
      onKeyDown={(event) => {
        if (event.key === "Escape" && mode && !event.nativeEvent.isComposing) {
          event.preventDefault();
          event.stopPropagation();
          cancel();
        }
      }}
    >
      {mode === "rename" ? (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            if (!name.trim()) return;
            chat.renameChat(c.id, name);
            cancel();
          }}
        >
          <input
            value={name}
            maxLength={80}
            aria-label="Conversation title"
            autoComplete="off"
            onChange={(event) => setName(event.target.value)}
          />
          <div className="sc-row-tools">
            <button type="button" aria-label="Cancel rename" onClick={cancel}>
              Cancel
            </button>
            <button
              type="submit"
              aria-label="Save name"
              className="sc-mint"
              disabled={!name.trim()}
            >
              <Icon name="check" size={15} /> Save
            </button>
          </div>
        </form>
      ) : (
        <>
          <button
            className="sc-conversation-name"
            title={label}
            disabled={chat.busy && !current}
            aria-current={current ? "true" : undefined}
            onClick={() => {
              setMode(null);
              nav.selectChat(c.id, match);
            }}
          >
            <span id={titleId} className="sc-chat-title" dir="auto">
              {label}
            </span>
            {match && <Icon name="send" size={15} className="sc-result-arrow" />}
            {match && <SearchExcerpt chat={c} match={match} />}
            <ChatDetails
              conversation={c}
              config={chat.appConfig}
              compact={compact}
              opening={opening}
              match={match}
            />
          </button>
          {!match && (
            <button
              ref={trigger}
              className="sc-icon-button sc-conversation-actions"
              aria-label="Chat actions"
              aria-describedby={titleId}
              title={mode ? "Close actions" : "Chat actions"}
              aria-expanded={!!mode}
              onClick={(event) => {
                event.currentTarget.focus({ preventScroll: true });
                setMode(mode ? null : "actions");
              }}
            >
              <Icon name={mode ? "close" : "more"} size={17} />
            </button>
          )}
          {mode === "actions" && (
            <div className="sc-row-tools">
              <button
                aria-label="Rename chat"
                onClick={() => {
                  setName(label);
                  setMode("rename");
                }}
              >
                <Icon name="edit" size={15} /> Rename
              </button>
              {!hasOpenChannel(c) && !opening && (
                <button
                  disabled={chat.busy}
                  aria-label="Delete chat"
                  className="sc-danger"
                  onClick={() => setMode("delete")}
                >
                  <Icon name="remove" size={15} /> Delete
                </button>
              )}
            </div>
          )}
          {mode === "delete" && (
            <div className="sc-delete-chat">
              <p>Delete this chat?</p>
              <div className="sc-row-tools">
                <button className="sc-cancel" onClick={cancel}>
                  Cancel
                </button>
                <button
                  className="sc-danger"
                  aria-label="Confirm delete"
                  aria-describedby={titleId}
                  disabled={chat.busy || hasOpenChannel(c) || opening}
                  onClick={() => {
                    const sidebar = row.current?.closest("aside");
                    const chats = Array.from(
                      sidebar?.querySelectorAll<HTMLButtonElement>(".sc-conversation-name") ?? [],
                    );
                    const index = chats.findIndex((item) => row.current?.contains(item));
                    const next =
                      chats[index + 1] ??
                      chats[index - 1] ??
                      sidebar?.querySelector<HTMLButtonElement>(".sc-start-chat");
                    chat.removeChat(c.id);
                    next?.focus();
                  }}
                >
                  Delete
                </button>
              </div>
            </div>
          )}
        </>
      )}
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
  const field = useRef<HTMLInputElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const Heading = docked ? "h2" : "h3";
  const search = query.trim();
  useLayoutEffect(() => {
    if (scroller.current) scroller.current.scrollTop = 0;
  }, [search]);
  function clearSearch() {
    setQuery("");
    nav.clearMatch();
    field.current?.focus();
  }
  const results = useMemo(
    () => new Map(search ? chat.chats.map((c) => [c.id, findMessage(c, search)] as const) : []),
    [chat.chats, search],
  );
  // A first send stays in the same row while the provider opens the channel.
  const opening =
    chat.pendingPrompt && !chat.fromVault && !chat.current.channel ? chat.current.id : null;
  const openChats: Conversation[] = [];
  const drafts: Conversation[] = [];
  const others: Conversation[] = [];
  for (const c of chat.chats) {
    if (search && !results.get(c.id)) continue;
    const unsent = !c.channel && !c.turns.length && !c.context.length;
    if (hasOpenChannel(c) || c.id === opening) openChats.push(c);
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
            className="sc-button sc-skip-chat"
            onClick={() => {
              const input = document.querySelector<HTMLTextAreaElement>(".sc-chat-foot textarea");
              const log = document.querySelector<HTMLElement>(".sc-live .sc-thread");
              (input ?? log)?.focus({ preventScroll: true });
            }}
          >
            Skip to chat
          </button>
          <button
            className="sc-brand"
            onClick={nav.newChat}
            disabled={chat.busy}
            aria-label="Starcast home"
          >
            <Star size={28} />
            <span>Starcast</span>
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
          aria-keyshortcuts="Meta+Shift+O Control+Shift+O"
          onClick={nav.newChat}
          disabled={chat.busy}
        >
          <Icon name="compose" size={17} />
          New chat
          <kbd aria-hidden="true" data-keys={shortcut("O", true)} />
        </button>
        <div className="sc-search">
          <label>
            <Icon name="search" size={16} />
            <input
              type="search"
              ref={field}
              placeholder="Search chats"
              aria-label="Search chats"
              aria-keyshortcuts="Meta+K Control+K"
              autoComplete="off"
              value={query}
              onChange={(event) => {
                setQuery(event.target.value);
                if (nav.match) nav.clearMatch();
              }}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing) return;
                if (event.key === "Escape" && query) {
                  event.preventDefault();
                  clearSearch();
                } else if (event.key === "ArrowDown" && first) {
                  event.preventDefault();
                  scroller.current
                    ?.querySelector<HTMLButtonElement>(".sc-conversation-name:enabled")
                    ?.focus();
                } else if (event.key === "Enter" && first && !chat.busy) {
                  event.preventDefault();
                  nav.selectChat(first.id, results.get(first.id));
                }
              }}
            />
            {!query && <kbd aria-hidden="true">{shortcut("K")}</kbd>}
          </label>
          {query && (
            <button className="sc-icon-button" aria-label="Clear search" onClick={clearSearch}>
              <Icon name="close" size={15} />
            </button>
          )}
        </div>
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
      <div
        className="sc-chat-scroll"
        ref={scroller}
        onKeyDown={(event) => {
          if (
            !(event.target instanceof HTMLButtonElement) ||
            !event.target.classList.contains("sc-conversation-name")
          )
            return;
          if (event.key === "Escape" && query) {
            event.preventDefault();
            clearSearch();
            return;
          }
          if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
          event.preventDefault();
          const rows = Array.from(
            event.currentTarget.querySelectorAll<HTMLButtonElement>(
              ".sc-conversation-name:enabled",
            ),
          );
          const index = rows.indexOf(event.target);
          if (event.key === "ArrowUp" && index === 0) field.current?.focus();
          else if (event.key === "Home") rows[0]?.focus();
          else if (event.key === "End") rows.at(-1)?.focus();
          else rows[index + (event.key === "ArrowDown" ? 1 : -1)]?.focus();
        }}
      >
        {!first && (
          <div role="status" className="sc-empty-chats">
            <strong>{search ? "No matching chats." : "No chats yet"}</strong>
            <p>
              {search
                ? "Try a different word from a title, draft or reply."
                : "Start a chat or write a draft to see it here."}
            </p>
          </div>
        )}
        {groups.map(
          ({ id, title, items }) =>
            items.length > 0 && (
              <section key={id} className={search ? "sc-history is-filtered" : "sc-history"}>
                {search ? (
                  <div className="sc-split sc-history-label" role="status">
                    {items.length} matching {items.length === 1 ? "chat" : "chats"}
                    {single && <span className="sc-small">{matchLabel[single.field]}</span>}
                  </div>
                ) : (
                  <Heading className="sc-history-label">{title}</Heading>
                )}
                {items.map((c) => (
                  <ChatRow
                    key={c.id}
                    conversation={c}
                    chat={chat}
                    nav={nav}
                    match={results.get(c.id)}
                    opening={c.id === opening}
                    compact={
                      id === "drafts" || (id === "open" && openChats.length === 1 && !c.settlement)
                    }
                  />
                ))}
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
        <PanelLink
          icon="ledger"
          expanded={nav.panel === "activity"}
          onClick={() => nav.show(nav.panel === "activity" ? null : "activity")}
        >
          Activity
        </PanelLink>
        <PanelLink icon="benchmarks" onClick={() => nav.go("benchmarks")}>
          Benchmarks
        </PanelLink>
        <PanelLink
          icon="tune"
          expanded={nav.panel === "settings"}
          onClick={() => nav.show(nav.panel === "settings" ? null : "settings")}
        >
          Settings
        </PanelLink>
      </div>
      <div className="sc-account">
        <WalletButton wallet={wallet} nav={nav} sidebar />
        <NetworkButton wallet={wallet} nav={nav} sidebar />
      </div>
    </aside>
  );
}
