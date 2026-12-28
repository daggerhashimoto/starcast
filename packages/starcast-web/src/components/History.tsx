import { useState } from "react";
import type { ChatThread, V2ChatHook } from "../hooks/index.js";
import { amount, plural } from "./format.js";
import { billedMessages } from "./Receipts.js";
import { isRelayId } from "../lib/free_relay.js";
import { Icon } from "./StarcastIcon.js";
import { Money } from "./ui.js";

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
  const term = query.trim().toLowerCase();
  const threads = chat.chats.filter(thread => !term || thread.title.toLowerCase().includes(term) ||
    thread.messages.some(message => message.text.toLowerCase().includes(term)));
  return (
    <div className="history">
      <div className="history-top">
        <button type="button" className="new-chat" onClick={newChat}><Icon name="compose" size={17} />New chat</button>
        {collapse && (
          <button type="button" className="icon-btn" aria-label="Collapse sidebar" title="Collapse sidebar" onClick={collapse}>
            <Icon name="sidebar" size={17} />
          </button>
        )}
      </div>
      {chat.chats.length > 0 && (
        <label className="input-shell thread-search">
          <Icon name="search" size={14} />
          <input type="search" aria-label="Search chats" placeholder="Search chats" value={query}
            onChange={event => setQuery(event.target.value)} />
        </label>
      )}
      <div className="threads">
        {chat.chats.length === 0 ? (
          <p className="no-threads">Your conversations will appear here.</p>
        ) : threads.length === 0 ? <p className="no-match">No chats match “{query.trim()}”.</p> : (
          <ul aria-label="Chats">
            {threads.map(thread => {
              const { model, isFree, turns, spent } = summary(thread);
              return (
                <li key={thread.id} className={chat.activeChatId === thread.id ? "selected" : ""}>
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
                      <button type="button" className="thread" aria-current={chat.activeChatId === thread.id}
                        aria-label={thread.title} onClick={() => onSelect(thread.id)}>
                        <strong className="truncate">
                          {chat.streamingChatId === thread.id && <span className="dot busy" />}{thread.title}
                        </strong>
                        <span className="thread-stats">
                          <span className="truncate">{isFree ? "Free relay" : model}</span>
                          <span>{plural(turns, "turn")}</span>
                          {spent > 0 && <span title={`${amount(spent)} USDC`}><Money value={spent.toFixed(spent < 0.01 ? 6 : 4)} /> USDC</span>}
                        </span>
                      </button>
                      <button type="button" className="icon-btn delete-thread" aria-label={`Delete ${thread.title}`}
                        onClick={() => setDeleting(thread.id)}><Icon name="remove" size={14} /></button>
                    </>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </div>
  );
}
