/**
 * Closing the app in order: the page settles its chats while the proxy and the seller node finish and
 * settle, and only then does the app end. A second attempt to quit does not cut this short.
 */

import type { QuitState } from "../shared/contract.js";
import type { Handlers } from "../shared/modules.js";

/** The page gives up on a seller after 30 seconds, and a stopped reply can take a moment before that. */
const CHAT_MS = 40_000;

export interface QuitterOptions {
  emit: (state: QuitState) => void;
  /** Whether there is a page that can settle. */
  hasPage: () => boolean;
  uses: (owner: "buyer" | "seller") => boolean;
  stopServices: () => Promise<void>;
  /** Really ends the app. */
  exit: (reason: "quit" | "update") => void;
  chatMs?: number;
}

export class Quitter {
  readonly handlers: Handlers<"quit"> = {
    "quit.state": async () => this.#state,
    "quit.chatSettled": async () => this.#chatSettled?.(),
  };
  #state: QuitState = { status: "idle" };
  #chatSettled: (() => void) | undefined;

  constructor(private readonly options: QuitterOptions) {}

  get isQuitting(): boolean {
    return this.#state.status !== "idle";
  }

  async quit(reason: "quit" | "update"): Promise<void> {
    if (this.isQuitting) return;
    const { emit, hasPage, uses, stopServices, exit, chatMs = CHAT_MS } = this.options;
    const page = hasPage();
    const state = {
      status: "settling" as const,
      reason,
      chat: page,
      proxy: uses("buyer"),
      seller: uses("seller"),
      closesAt: Date.now() + chatMs,
    };
    const chat = new Promise<void>((resolve) => {
      if (!page) return resolve();
      const timer = setTimeout(resolve, chatMs);
      this.#chatSettled = () => {
        clearTimeout(timer);
        resolve();
      };
    });
    this.#state = state;
    emit(state);
    // The services have no time limit here: they have their own, and one that is killed loses vouchers.
    await Promise.all([chat, stopServices().catch(() => {})]);
    exit(reason);
  }
}
