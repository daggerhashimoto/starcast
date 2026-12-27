/** All chats as a JSON file for the user to keep. */

import type { ChatThread } from "./chat.js";

const iso = (ms: number) => new Date(ms).toISOString();

/**
 * Names each field that goes in, so that nothing gets into the file because somebody added it to a
 * chat later. No chat has a key in it to begin with.
 */
export function exportChats(threads: readonly ChatThread[], now = Date.now()): string {
  const chats = threads.map(({ title, createdAt, updatedAt, messages }) => ({
    title,
    created_at: iso(createdAt),
    updated_at: iso(updatedAt),
    messages: messages.map((m) => ({
      role: m.role,
      model: m.model,
      created_at: iso(m.createdAt),
      status: m.status,
      sent_as: m.encrypted ? "end_to_end_encrypted" : "not_end_to_end_encrypted",
      text: m.text,
      ...(m.reasoning ? { reasoning: m.reasoning } : {}),
      ...(m.error ? { error: m.error.message } : {}),
      ...(m.attachments ? {
        attachments: m.attachments.map(({ name, kind, text, pages, blankPages }) => ({
          name, kind, characters: text.length, ...(pages ? { pages } : {}), ...(blankPages ? { blank_pages: [...blankPages] } : {}),
        })),
      } : {}),
      ...(m.sources ? { sources: m.sources.map(({ index, title: name, url }) => ({ index, title: name, url })) } : {}),
      ...(m.relay ? { free_relay: { tokens: m.relay.tokens, response_sha256: m.relay.responseHash } } : {}),
      ...(m.receipt ? {
        receipt: {
          cost_usdc: m.receipt.turnCostUsdc,
          usage: { ...m.receipt.usage },
          receipt_sha256: m.receipt.receiptHash,
          seller_address: m.receipt.sellerAddress,
          channel_id: m.receipt.channelId,
        },
      } : {}),
    })),
  }));
  return JSON.stringify({ format: "starcast-chats", version: 1, exported_at: iso(now), chats }, null, 2);
}
