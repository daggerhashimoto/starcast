import type { Match } from "./search";

export type MainView = "stream" | "benchmarks" | "archive" | "record" | "settlement";
export type Panel =
  | "wallet"
  | "vault"
  | "config"
  | "activity"
  | "history"
  | "commands"
  | "orbit"
  | "model"
  | "channel"
  | "vouchers"
  | "receipt"
  | "dispute"
  | "settings"
  | "privacy"
  | "settle"
  | "topup";
export interface Navigation {
  go: (view: MainView) => void;
  panel: Panel | null;
  receiptStream?: string;
  inspect: (streamId: string, panel?: "receipt" | "vouchers") => void;
  recordFrom: "activity" | "benchmarks" | "stream";
  backFromRecord: () => void;
  show: (panel: Panel | null) => void;
  newChat: () => void;
  selectChat: (id: number, match?: Match) => void;
  match?: Match;
  historyQuery: string;
  returnToResults: () => void;
  clearMatch: () => void;
  searchChats: () => void;
  mobileChat: boolean;
  pinned: boolean;
  togglePin?: () => void;
  settle: () => void;
  cooperativeSettle: () => void;
}
