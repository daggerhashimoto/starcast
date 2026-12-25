import { useEffect, useRef, useState } from "react";
import type { Keypair } from "@stellar/stellar-sdk";
import type { MppInfoResponse, MppRelayModelInfo } from "../types/soroban";
import {
  dayEnd,
  fetchFreeQuota,
  freeOffer,
  parseFreeQuota,
  parseWebSearchInfo,
  signFreeProof,
  utcDay,
  type FreeMode,
  type FreeQuota,
} from "./freeTier";

/** The relays this browser lets count replies by its key. It holds their addresses and no key. */
const UNLOCKED = "starcast.free_unlocked.v1";

function readUnlocked(): string[] {
  try {
    const urls: unknown = JSON.parse(localStorage.getItem(UNLOCKED) ?? "[]");
    return Array.isArray(urls) ? urls.filter((url) => typeof url === "string") : [];
  } catch {
    return [];
  }
}

/**
 * Whom this relay counts free replies for, and today's free replies on one of its models. `tier` is
 * undefined when the relay lists none for the model, or when this chat has paid (`on` is false).
 */
export function useFreeTier({
  workerUrl,
  info,
  model,
  on,
  ready,
  trusted,
  wallet,
  getKey,
}: {
  workerUrl: string;
  info: MppInfoResponse | null;
  model: MppRelayModelInfo | undefined;
  on: boolean;
  /** The browser's keys have loaded. */
  ready: boolean;
  /** False while settings from a link wait for approval: no key signs for them. */
  trusted: boolean;
  /** The wallet in use, so that another one asks afresh. */
  wallet: string;
  getKey: () => Keypair;
}) {
  const [unlocked, setUnlocked] = useState(readUnlocked);
  const [answer, setAnswer] = useState<{ key: string; quota: FreeQuota }>();
  const [round, setRound] = useState(0);
  /** How many counts came with a reply. One that was asked for before that is out of date. */
  const counted = useRef(0);
  const offer = on ? freeOffer(info, model) : undefined;
  const mode: FreeMode = ready && trusted && unlocked.includes(workerUrl) ? "wallet" : "guest";
  const keyFor = (who: FreeMode) => [workerUrl, model?.id, who, wallet].join("#");
  const key = keyFor(mode);
  const quota = answer?.key === key ? answer.quota : undefined;
  // Either clock can be the one that is behind: this tab may have slept through midnight.
  const today = () => (quota && quota.day > utcDay() ? quota.day : utcDay());
  const prove = (who: FreeMode) => (who === "wallet" ? signFreeProof(getKey(), today()) : {});

  const asks = !!offer && ready;
  useEffect(() => {
    if (!asks) return;
    const leaving = new AbortController();
    const before = counted.current;
    void fetchFreeQuota(workerUrl, model!.id, prove(mode), leaving.signal).then(
      (quota) =>
        !leaving.signal.aborted && before === counted.current && setAnswer({ key, quota }),
      // Without a count the relay still decides when the message arrives.
      () => undefined,
    );
    return () => leaving.abort();
  }, [asks, key, round]);
  useEffect(() => {
    if (!asks || !quota) return;
    const wait = Math.max(60_000, dayEnd(quota.day) + 1_000 - Date.now());
    const timer = window.setTimeout(() => setRound((n) => n + 1), wait);
    return () => window.clearTimeout(timer);
  }, [asks, quota, round]);

  if (!offer) return { mode, tier: undefined };
  const webSearch = parseWebSearchInfo(info);
  const closed = quota?.closed ?? info?.free_tier?.global_cap_reached === true;
  const guestsBarred = !offer.guest.replies || info?.free_tier?.turnstile_required === true;
  const more =
    mode === "guest" &&
    !closed &&
    offer.wallet.replies > (guestsBarred ? 0 : offer.guest.replies) &&
    quota?.left.wallet !== 0
      ? offer.wallet.replies
      : 0;
  const tier = {
    mode,
    /** The relay sells no replies, so there is nothing to pay for once these are used up. */
    only: info?.free_tier?.only === true,
    limit: offer[mode],
    /** Undefined until the relay has said. */
    left: closed ? 0 : quota?.left[mode],
    /** Opt-in web search metadata when the relay enables search for free replies. */
    webSearch,
    /** Remaining free web searches today (undefined until quota is fetched or when search is off). */
    searchLeft: webSearch ? (closed ? 0 : quota?.searchLeft?.[mode]) : undefined,
    searchLimit: webSearch ? quota?.searchLimit?.[mode] : undefined,
    resetsAt: dayEnd(today()),
    /** Replies a day once the relay may count by this browser's key, when that would help. */
    more,
    /** Why the next message can't be free. */
    blocked: closed
      ? ("closed" as const)
      : mode === "guest" && guestsBarred
        ? ("guests" as const)
        : quota?.left[mode] === 0
          ? ("used" as const)
          : undefined,
    prove: () => prove(mode),
    /** Takes the count that comes with a reply or a refusal. */
    note(value: unknown) {
      const next = parseFreeQuota(value);
      if (next?.mode === mode) {
        counted.current++;
        setAnswer({ key, quota: next });
      }
      return next;
    },
    /** The public key a relay sees after `unlock`. */
    address: () => getKey().publicKey(),
    async unlock() {
      const next = await fetchFreeQuota(workerUrl, model!.id, prove("wallet"));
      if (next.mode !== "wallet") throw new Error("The relay didn’t accept this browser’s key.");
      const urls = [...readUnlocked().filter((url) => url !== workerUrl), workerUrl];
      try {
        localStorage.setItem(UNLOCKED, JSON.stringify(urls));
      } catch {
        /* It stays unlocked in this tab. */
      }
      setUnlocked(urls);
      setAnswer({ key: keyFor("wallet"), quota: next });
    },
  };
  return { mode, tier };
}
export type FreeTier = NonNullable<ReturnType<typeof useFreeTier>["tier"]>;
