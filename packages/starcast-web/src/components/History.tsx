import { useId, useState } from "react";
import type { ChatThread, V2ChatHook } from "../hooks/index.js";
import { amount, plural } from "./format.js";
import { RELAY_LABEL } from "./relayWords.js";
import { billedMessages } from "./Receipts.js";
import { isRelayId } from "../lib/free_relay.js";
import { Icon } from "./StarcastIcon.js";
import { Money, SearchField } from "./ui.js";

interface HistoryProps {
  chat: V2ChatHook;
  newChat: () => void;
  onSelect: (id: string) => void;
  /** Only where the list can be folded away. */
  collapse?: () => void;
}

function summary(thread: ChatThread) {
  const isFree = isRelayId(thread.offeringId);
  const model = isFree ? thread.messages.at(-1)?.model ?? "" : thread.offeringId?.slice(thread.offeringId.indexOf("/") + 1) ?? thread.messages.at(-1)?.model ?? "";
  return {
    /** Without the organization in front, which rarely fits. */
    model: model.slice(model.lastIndexOf("/") + 1),
    isFree,
    turns: thread.messages.filter(message => message.role === "user").length,
    spent: billedMessages(thread.messages).reduce((sum, message) => sum + message.receipt.turnCostUsdc, 0),
  };
}

export function History({ chat, newChat, onSelect, collapse }: HistoryProps) {
  const [deleting, setDeleting] = useState<string>();
  const [query, setQuery] = useState("");
  const listId = useId();
  const term = query.trim().toLowerCase();
  const threads = chat.chats.filter(thread => !term || thread.title.toLowerCase().includes(term) ||
    thread.messages.some(message => message.text.toLowerCase().includes(term)));
  // Use local calendar days, including the shorter and longer days when the clocks change.
  const date = new Date();
  const today = date.setHours(0, 0, 0, 0);
  const yesterday = date.setDate(date.getDate() - 1);
  const week = date.setDate(date.getDate() - 6);
  const period = (updated: number) => updated >= today ? "Today" : updated >= yesterday ? "Yesterday" :
    updated >= week ? "Previous 7 days" : "Older";
  return (
    <div className="history">
      <div className="history-top">
        <button type="button" className="new-chat" onClick={() => { setQuery(""); setDeleting(undefined); newChat(); }}>
          <Icon name="compose" size={17} />New chat
        </button>
        {collapse && (
          <button type="button" className="icon-btn" aria-label="Collapse sidebar" title="Collapse sidebar" onClick={collapse}>
            <Icon name="sidebar" size={17} />
          </button>
        )}
      </div>
      {chat.chats.length > 0 && (
        <SearchField className="thread-search" label="Search chats" value={query}
          onChange={value => { setQuery(value); setDeleting(undefined); }} />
      )}
      <div className="threads">
        {chat.chats.length === 0 ? (
          <p className="no-threads">Start a chat to see it here.</p>
        ) : threads.length === 0 ? <p className="no-match">No chats match “{query.trim()}”.</p> : (
          <ul aria-label="Chats">
            {threads.map((thread, index) => {
              const { model, isFree, turns, spent } = summary(thread);
              const details = `${listId}-details-${index}`;
              const previous = threads[index - 1];
              let heading = "";
              if (term && !previous) heading = plural(threads.length, "result");
              if (!term && (!previous || period(previous.updatedAt) !== period(thread.updatedAt))) heading = period(thread.updatedAt);
              return (
                <li key={thread.id}>
                  {heading && <h3 className="history-period">{heading}</h3>}
                  <div className="thread-row">
                    {deleting === thread.id ? (
                      <div className="delete-chat">
                        <span className="truncate" title={thread.title}>Delete this chat?</span>
                        <button type="button" className="icon-btn" aria-label="Cancel deletion"
                          onClick={() => setDeleting(undefined)}><Icon name="close" size={14} /></button>
                        <button type="button" className="icon-btn danger" aria-label="Confirm chat deletion"
                          onClick={() => { chat.deleteChat(thread.id); setDeleting(undefined); }}><Icon name="check" size={15} /></button>
                      </div>
                    ) : (
                      <>
                        <button type="button" className="thread truncate" aria-current={chat.activeChatId === thread.id}
                          dir="auto" title={thread.title} aria-describedby={details} onClick={() => { setDeleting(undefined); onSelect(thread.id); }}>
                          {chat.streamingChatId === thread.id && <span className="dot busy" />}{thread.title}
                        </button>
                        <span className="thread-stats" id={details}>
                          <span className="truncate" title={isFree ? RELAY_LABEL : model}>
                            {isFree ? RELAY_LABEL : model}</span>
                          <span>{plural(turns, "prompt")}</span>
                          {spent > 0 && <span><Money value={amount(spent)} /> USDC</span>}
                        </span>
                        <button type="button" className="icon-btn delete-thread" aria-label={`Delete ${thread.title}`}
                          onClick={() => setDeleting(thread.id)}><Icon name="remove" size={14} /></button>
                      </>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </div>
  );
}
