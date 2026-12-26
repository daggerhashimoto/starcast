/** Answers the page's calls. Nothing reaches a module before the sender and the message were checked. */

import type { IpcMain, IpcMainInvokeEvent, WebContents } from "electron";
import { redactSecrets } from "@starcast/protocol";
import { CALL_CHANNEL, EVENT_CHANNEL } from "../shared/channels.js";
import {
  CALLS,
  type CallName,
  type CallReply,
  type DesktopFailure,
  EVENTS,
  type EventData,
  type EventName,
  isCallName,
} from "../shared/contract.js";
import { DesktopError } from "../shared/errors.js";
import type { Handlers } from "../shared/modules.js";
import { APP_ORIGIN } from "../shared/origin.js";
import { type Schema, SchemaError } from "../shared/schema.js";

export type AllHandlers = Handlers<"app" | "wallet" | "proxy" | "seller" | "logs" | "quit" | "updates">;

export function answerCalls(ipc: IpcMain, page: () => WebContents | null, handlers: AllHandlers): void {
  ipc.handle(CALL_CHANNEL, async (event, name: unknown, params: unknown): Promise<CallReply<CallName>> => {
    if (!isFromPage(event, page())) return failed("refused", "Only the app's own page may ask.");
    if (!isCallName(name)) return failed("bad_request", "There is no such call.");
    return answer(name, params, handlers);
  });
}

function isFromPage(event: IpcMainInvokeEvent, page: WebContents | null): boolean {
  const frame = event.senderFrame;
  // The frame is gone if the page navigated away in the meantime.
  return page !== null && event.sender === page && frame !== null && frame === page.mainFrame && frame.origin === APP_ORIGIN;
}

export async function answer<N extends CallName>(name: N, params: unknown, handlers: AllHandlers): Promise<CallReply<N>> {
  try {
    const { params: readParams, result: readResult } = CALLS[name] as unknown as Record<string, Schema<unknown>>;
    const handler = handlers[name] as (params: unknown) => Promise<unknown>;
    const value = await handler(readParams!(params, "params"));
    // A result that breaks the contract is our own bug, and better found here than in the page.
    return { ok: true, value: readResult!(value, "result") } as CallReply<N>;
  } catch (err) {
    if (err instanceof DesktopError) return { ok: false, error: safe(err.toFailure()) };
    if (err instanceof SchemaError) return failed("bad_request", `${name}: ${err.message}`);
    console.error(redactSecrets(`${name} failed: ${err instanceof Error ? err.message : String(err)}`));
    return failed("failed", "Something went wrong in the app. Try again.");
  }
}

export function sendEvent<N extends EventName>(page: WebContents | null, name: N, data: EventData<N>): void {
  if (!page || page.isDestroyed()) return;
  const read = EVENTS[name] as Schema<unknown>;
  page.send(EVENT_CHANNEL, name, read(data, name));
}

const safe = ({ code, message }: DesktopFailure): DesktopFailure => ({
  code,
  message: redactSecrets(message).slice(0, 500),
});
const failed = (code: DesktopFailure["code"], message: string) => ({ ok: false as const, error: { code, message } });
