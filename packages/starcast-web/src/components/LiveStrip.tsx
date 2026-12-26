import { useRef } from "react";
import { LockKeyhole, LockKeyholeOpen } from "lucide-react";
import type { ChatMessage, V2ChatHook } from "../hooks/index.js";
import { seconds, useNow } from "./clock.js";
import { number, plural, rate } from "./format.js";
import { billedMessages } from "./Receipts.js";

/** About right for English and code. The receipt has the exact count. */
const CHARS_PER_TOKEN = 4;

function LiveTurn({ message }: { message: ChatMessage }) {
  const now = useNow(100);
  const firstPiece = useRef<number | null>(null);
  const tokens = Math.round((message.text.length + message.reasoning.length) / CHARS_PER_TOKEN);
  if (tokens > 0) firstPiece.current ??= now;
  const elapsed = firstPiece.current === null ? 0 : (now - firstPiece.current) / 1000;
  return (
    <>
      <span className="dot live" />
      <span title="Since you sent the message">{seconds(now - message.createdAt)}</span>
      <span title="Estimated from the length of the reply so far">
        {elapsed >= 0.5 ? `≈ ${number(Math.round(tokens / elapsed))} tok/s` : tokens ? "first tokens" : "waiting for the GPU"}
      </span>
    </>
  );
}

/** How this chat is protected and what is going on in it, under the model's name. */
export function LiveStrip({ chat }: { chat: V2ChatHook }) {
  const streaming = chat.isStreaming && chat.streamingChatId === chat.activeChatId ? chat.messages.at(-1) : undefined;
  const pricing = chat.selectedOffering?.offering.pricing_nusd;
  const Lock = chat.e2eeActive ? LockKeyhole : LockKeyholeOpen;
  const tokens = billedMessages(chat.messages)
    .reduce((sum, { receipt }) => sum + Object.values(receipt.usage).reduce((a, b) => a + b, 0), 0);
  const turns = chat.messages.filter(message => message.role === "user").length;
  return (
    <div className="live-strip mono">
      <span className={chat.e2eeActive ? "positive" : "warning"}>
        <Lock size={12} />{chat.e2eeActive ? "X25519 + AES-256-GCM" : chat.requireE2ee ? "Encryption required" : "Plaintext"}
      </span>
      {pricing && <span className="strip-price" title="The seller’s signed price per 1M tokens">{rate(pricing.input)} in, {rate(pricing.output)} out</span>}
      <span className="strip-live">
        {streaming ? <LiveTurn key={streaming.id} message={streaming} /> :
          <><span className="strip-turns">{plural(turns, "turn")}</span><span>{plural(tokens, "token")} billed</span></>}
      </span>
    </div>
  );
}
