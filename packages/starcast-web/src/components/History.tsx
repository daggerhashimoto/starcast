import { useState } from "react";
import type { ChatThread, V2ChatHook, VaultHook } from "../hooks/index.js";
import { amount, plural } from "./format.js";
import { billedMessages } from "./Receipts.js";
import { Icon, Star } from "./StarcastIcon.js";
import { Money, Toggle } from "./ui.js";

interface HistoryProps {
  chat: V2ChatHook;
  vault: VaultHook;
  openVault: () => void;
  newChat: () => void;
  onSelect: (id: string) => void;
  /** Only where the list can fold to a rail. */
  collapse?: () => void;
}

function summary(thread: ChatThread) {
  const model = thread.offeringId?.slice(thread.offeringId.indexOf("/") + 1) ?? thread.messages.at(-1)?.model ?? "";
  return {
    /** Without the organization in front, which rarely fits. */
    model: model.slice(model.lastIndexOf("/") + 1),
    turns: thread.messages.filter(message => message.role === "user").length,
    spent: billedMessages(thread.messages).reduce((sum, message) => sum + message.receipt.turnCostUsdc, 0),
  };
}

export function History({ chat, vault, openVault, newChat, onSelect, collapse }: HistoryProps) {
  const [deleting, setDeleting] = useState<string>();
  const [query, setQuery] = useState("");
  const term = query.trim().toLowerCase();
  const threads = chat.chats.filter(thread => !term || thread.title.toLowerCase().includes(term) ||
    thread.messages.some(message => message.text.toLowerCase().includes(term)));
  return (
    <div className="history">
      <div className="history-top">
        <button type="button" className="btn new-chat" onClick={newChat}><Icon name="compose" size={17} />New chat</button>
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
          <div className="no-threads">
            <Star size={26} />
            <p>Your conversations will appear here.</p>
            <p>Each one shows its model, turns and what it cost.</p>
          </div>
        ) : threads.length === 0 ? <p className="no-match">No chats match “{query.trim()}”.</p> : (
          <ul aria-label="Chats">
            {threads.map(thread => {
              const { model, turns, spent } = summary(thread);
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
                          {chat.streamingChatId === thread.id && <span className="dot live" />}{thread.title}
                        </strong>
                        <span className="thread-model truncate">{model}</span>
                        <span className="thread-stats mono">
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
      <div className="history-foot">
        <div className="privacy-switch">
          <Icon name={chat.requireE2ee ? "guard" : "exposed"} size={17} className={chat.e2eeActive ? "positive" : ""} />
          <span>
            <strong>Require E2EE</strong>
            <small>{!chat.selectedOffering ? "No model selected" : !chat.selectedOffering.isReachable ? "Seller unreachable" :
              chat.e2eeActive ? "Encryption active" : chat.requireE2ee ? "Plaintext blocked" : "Plaintext allowed"}</small>
          </span>
          <Toggle checked={chat.requireE2ee} label="Require E2EE" onChange={chat.setRequireE2ee} />
        </div>
        <button type="button" className="vault-shortcut" onClick={openVault} aria-haspopup="dialog">
          <Icon name="wallet" size={17} />Vault
          {vault.availableUsdc !== null && <span className="mono">{amount(vault.availableUsdc)} USDC</span>}
        </button>
      </div>
    </div>
  );
}

/** The folded sidebar. */
export function HistoryRail({ chat, newChat, openVault, expand }: {
  chat: V2ChatHook; newChat: () => void; openVault: () => void; expand: () => void;
}) {
  return (
    <div className="history-rail">
      <button type="button" className="icon-btn" aria-label="Expand sidebar" title="Expand sidebar" onClick={expand}>
        <Icon name="sidebar" size={17} />
      </button>
      <button type="button" className="icon-btn" aria-label="New chat" title="New chat" onClick={newChat}><Icon name="compose" size={17} /></button>
      <button type="button" className={`icon-btn ${chat.e2eeActive ? "positive" : ""}`} role="switch" aria-label="Require E2EE"
        aria-checked={chat.requireE2ee} title={`Require E2EE: ${chat.requireE2ee ? "on" : "off"}`}
        onClick={() => chat.setRequireE2ee(!chat.requireE2ee)}><Icon name={chat.requireE2ee ? "guard" : "exposed"} size={17} /></button>
      <button type="button" className="icon-btn" aria-label="Vault" title="Vault" aria-haspopup="dialog" onClick={openVault}>
        <Icon name="wallet" size={17} />
      </button>
    </div>
  );
}
