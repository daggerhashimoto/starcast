import { useState } from "react";
import { Check, History as HistoryIcon, LockKeyhole, LockKeyholeOpen, MessageSquare, Plus, Trash2, Vault, X } from "lucide-react";
import type { V2ChatHook, VaultHook } from "../hooks/index.js";
import { amount } from "./format.js";
import { Toggle } from "./ui.js";

interface HistoryProps {
  chat: V2ChatHook;
  vault: VaultHook;
  openVault: () => void;
  newChat: () => void;
  onSelect: (id: string) => void;
}

export function History({ chat, vault, openVault, newChat, onSelect }: HistoryProps) {
  const [deleting, setDeleting] = useState<string>();
  const Privacy = chat.requireE2ee ? LockKeyhole : LockKeyholeOpen;
  return (
    <div className="history">
      <button type="button" className="btn new-chat" onClick={newChat}><Plus size={17} />New chat</button>
      <div className="history-label"><HistoryIcon size={14} />Recent chats</div>
      <div className="threads">
        {chat.chats.length === 0 ? (
          <p>Your conversations will appear here.</p>
        ) : (
          <ul aria-label="Chats">
            {chat.chats.map(thread => (
              <li key={thread.id} className={chat.activeChatId === thread.id ? "selected" : ""}>
                {deleting === thread.id ? (
                  <div className="delete-chat">
                    <span className="truncate" title={thread.title}>Delete chat?</span>
                    <button type="button" className="icon-btn" aria-label="Cancel deletion"
                      onClick={() => setDeleting(undefined)}><X size={15} /></button>
                    <button type="button" className="icon-btn danger" aria-label="Confirm chat deletion"
                      onClick={() => { chat.deleteChat(thread.id); setDeleting(undefined); }}><Check size={16} /></button>
                  </div>
                ) : (
                  <>
                    <button type="button" className="thread" aria-current={chat.activeChatId === thread.id}
                      aria-label={thread.title} onClick={() => onSelect(thread.id)}>
                      {chat.streamingChatId === thread.id ? <span className="dot live" aria-label="Streaming" /> :
                        <MessageSquare size={14} />}
                      <span>
                        <strong className="truncate">{thread.title}</strong>
                        <small className="truncate">
                          {thread.offeringId?.slice(thread.offeringId.indexOf("/") + 1) ?? thread.messages.at(-1)?.model}
                        </small>
                      </span>
                    </button>
                    <button type="button" className="icon-btn delete-thread" aria-label={`Delete ${thread.title}`}
                      onClick={() => setDeleting(thread.id)}><Trash2 size={14} /></button>
                  </>
                )}
              </li>
            ))}
          </ul>
        )}
      </div>
      <div className="history-foot">
        <div className="privacy-switch">
          <Privacy size={16} className={chat.e2eeActive ? "positive" : ""} />
          <span>
            <strong>Require E2EE</strong>
            <small>{!chat.selectedOffering ? "No model selected" : !chat.selectedOffering.isReachable ? "Seller unreachable" :
              chat.e2eeActive ? "Encryption active" : chat.requireE2ee ? "Plaintext blocked" : "Plaintext allowed"}</small>
          </span>
          <Toggle checked={chat.requireE2ee} label="Require E2EE" onChange={chat.setRequireE2ee} />
        </div>
        <button type="button" className="vault-shortcut" onClick={openVault} aria-haspopup="dialog">
          <Vault size={17} />Vault
          {vault.availableUsdc !== null && <span>{amount(vault.availableUsdc)} USDC</span>}
        </button>
      </div>
    </div>
  );
}
