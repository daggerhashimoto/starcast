export type MainView = "stream" | "benchmarks" | "archive" | "record" | "settlement";
export type Panel =
  | "wallet"
  | "config"
  | "activity"
  | "history"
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
  selectChat: (id: number) => void;
  settle: () => void;
}
