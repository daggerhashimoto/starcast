import { useEffect, useRef, useState } from "react";
import { hasSnapshot, openChatStore, type VaultStore } from "./chatStorage";
import { VOUCHER_CADENCE } from "./mppChat";
import type { Conversation } from "./useChats";

type ChatStore = Awaited<ReturnType<typeof openChatStore>>;

export function useChatRecovery(
  chats: Conversation[],
  hydrate: (store: ChatStore) => void,
  walletsReady = true,
) {
  const store = useRef<ChatStore | undefined>(undefined);
  const latestChats = useRef(chats);
  latestChats.current = chats;
  const initial = useRef(hydrate);
  initial.current = hydrate;
  const [ready, setReady] = useState(false);
  const [remember, setRemember] = useState(false);
  const [historyAsked, setHistoryAsked] = useState(false);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState("");
  const [unavailable, setUnavailable] = useState(false);
  const [blocked, setBlocked] = useState(false);
  const [vaults, setVaults] = useState<VaultStore>();

  useEffect(() => {
    if (!walletsReady) return;
    let cancelled = false;
    async function open() {
      try {
        const db = await openChatStore((enabled) => {
          setRemember(enabled);
          setHistoryAsked(true);
        });
        if (cancelled) return db.close();
        store.current = db;
        initial.current(db);
        setVaults(db.vaults);
        setRemember(db.remember);
        setHistoryAsked(db.historyAsked);
        if (db.duplicate)
          setNotice("This is a copy of another tab. Continue open channels in the original tab.");
      } catch (error) {
        if (cancelled) return;
        store.current?.close();
        store.current = undefined;
        setUnavailable(true);
        setBlocked(hasSnapshot());
        setNotice(
          error instanceof Error && error.message === "The original wallet is unavailable."
            ? "The saved channel belongs to a different wallet. Restore the original wallet before retrying."
            : hasSnapshot()
              ? "Couldn’t reopen this tab’s saved chats. Your saved copy is unchanged."
              : "Tab recovery unavailable. Keep this page open until you settle.",
        );
      } finally {
        if (!cancelled) setReady(true);
      }
    }
    queueMicrotask(() => {
      if (!cancelled) void open();
    });
    return () => {
      cancelled = true;
      store.current?.close();
    };
  }, [walletsReady]);

  useEffect(() => {
    const db = store.current;
    if (!db || !ready) return;
    // Don't encrypt the entire transcript for every streamed token.
    // Checkpoint each signed update, the receipt, and every draft edit.
    const current = chats[0],
      turn = current.turns.at(-1);
    if (
      turn &&
      !turn.receipt &&
      turn.tokens % (turn.cadence ?? VOUCHER_CADENCE) !== 0 &&
      !current.error &&
      !current.draft &&
      !current.recovery
    )
      return;
    void db.save(chats).then(
      () => setUnavailable(false),
      () => {
        setUnavailable(true);
        setNotice("Couldn’t save the latest changes. Keep this tab open until you settle.");
      },
    );
  }, [chats, ready, remember]);

  async function setHistory(enabled: boolean) {
    if (saving || !store.current) return;
    setSaving(true);
    try {
      await store.current.persist(enabled);
      if (enabled) await store.current.save(latestChats.current);
      setRemember(enabled);
      setHistoryAsked(true);
    } catch {
      setNotice("Couldn’t change local history. Check your browser’s storage settings.");
    } finally {
      setSaving(false);
    }
  }
  return {
    ready,
    vaults,
    store: store.current,
    remember,
    historyAsked,
    saving,
    setHistory,
    unavailable,
    blocked,
    notice,
    dismiss: () => {
      setBlocked(false);
      setNotice("");
    },
  };
}
