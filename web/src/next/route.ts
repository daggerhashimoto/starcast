import { useMemo, useSyncExternalStore } from "react";

// Everything sits after the #, so a shared receipt never reaches a server.
export type Route =
  | { name: "home" }
  | { name: "budgets" }
  | { name: "race" }
  | { name: "pricing" }
  | { name: "chat"; budgetId: string }
  | { name: "receipt"; data: string };

export const paths = {
  home: "#/",
  budgets: "#/budgets",
  race: "#/race",
  pricing: "#/pricing",
  chat: (budgetId = "chat") => (budgetId === "chat" ? "#/chat" : `#/chat/${budgetId}`),
  receipt: (data: string) => `#/receipt/${data}`,
};

function parse(hash: string): Route {
  const [name, rest] = hash.replace(/^#\/?/, "").split("/");
  if (name === "budgets" || name === "race" || name === "pricing") return { name };
  if (name === "chat") return { name, budgetId: rest || "chat" };
  if (name === "receipt" && rest) return { name, data: rest };
  return { name: "home" };
}
const subscribe = (listener: () => void) => {
  addEventListener("hashchange", listener);
  return () => removeEventListener("hashchange", listener);
};
export function useRoute(): Route {
  const hash = useSyncExternalStore(subscribe, () => location.hash);
  return useMemo(() => parse(hash), [hash]);
}
export const go = (path: string) => void (location.hash = path);
