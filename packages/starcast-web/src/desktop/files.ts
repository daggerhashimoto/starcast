/** What the user can save: a chat to read, and the receipts of its replies. */

import type { ChatMessage, ChatThread, TurnReceipt } from "../lib/chat.js";
import { modelName } from "./models.js";

export type BilledMessage = ChatMessage & { receipt: TurnReceipt };

export const billed = (messages: readonly ChatMessage[]): BilledMessage[] =>
  messages.filter((message): message is BilledMessage => message.receipt !== null);

export const lastReply = (messages: readonly ChatMessage[]): ChatMessage | undefined =>
  messages.filter(({ role }) => role === "assistant").at(-1);

/** A chat's title without what file systems do not take. */
export function fileName(title: string, ending: string): string {
  const safe = title.replace(/[\u0000-\u001f\u007f/\\:*?"<>|]/g, " ").replace(/\s+/g, " ").replace(/^[. ]+|[. …]+$/g, "");
  return `${[...safe].slice(0, 60).join("").trim() || "Chat"}${ending}`;
}

export function chatAsMarkdown(chat: ChatThread): string {
  const parts = chat.messages.flatMap(({ role, text, model }) =>
    text.trim() === "" ? [] : [`**${role === "user" ? "You" : modelName(model)}**\n\n${text.trim()}`],
  );
  return `# ${chat.title}\n\n${parts.join("\n\n")}\n`;
}

/** Everything that proves what was paid, and nothing of what was said. */
export function receiptsAsJson(chat: ChatThread): string {
  const receipts = billed(chat.messages).map(({ createdAt, model, encrypted, receipt }) => ({
    time: new Date(createdAt).toISOString(),
    model,
    seller: receipt.sellerAddress,
    channel: receipt.channelId,
    receipt_sha256: receipt.receiptHash,
    cost_usdc: receipt.turnCostUsdc.toFixed(9),
    tokens: receipt.usage,
    end_to_end_encrypted: encrypted,
  }));
  return `${JSON.stringify({ network: "stellar-testnet", receipts }, null, 2)}\n`;
}
