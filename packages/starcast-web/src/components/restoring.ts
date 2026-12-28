import { useEffect, useState } from "react";
import { CHAT_PREFIX } from "../lib/chat_history.js";
import { browserStorage } from "../lib/storage.js";
import { DEMO_STATE_ITEM } from "../lib/wallet_controller.js";

/** Reading takes some frames. If it takes this long, something is wrong, and then the page shows what it has. */
const PATIENCE_MS = 600;

function stored() {
  try {
    return { chats: browserStorage.keys(CHAT_PREFIX).length > 0, wallet: browserStorage.getItem(DEMO_STATE_ITEM) !== null };
  } catch {
    return { chats: false, wallet: false };
  }
}

/**
 * True while a page load still opens the chats or the wallet that this browser keeps. Until then the page
 * cannot tell a first visit from a later one, and would show the wrong one of the two for a moment.
 */
export function useRestoring(hasChats: boolean, hasWallet: boolean): boolean {
  const [expected] = useState(stored);
  const [isOver, setIsOver] = useState(false);
  const isDone = isOver || ((hasChats || !expected.chats) && (hasWallet || !expected.wallet));
  useEffect(() => {
    if (isDone) {
      setIsOver(true);
      return;
    }
    const timer = setTimeout(() => setIsOver(true), PATIENCE_MS);
    return () => clearTimeout(timer);
  }, [isDone]);
  return !isDone;
}
