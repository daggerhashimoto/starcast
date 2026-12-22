/** 1 unit = $0.0000001, the same unit the contracts use. Always an integer. */
export type Units = number;

export interface Model {
  id: string;
  name: string;
  maker: string;
  /** checkable: open weights, so a reply can be disputed. relay: resold, so it can't be. */
  tier: "checkable" | "relay";
  /** What Starcast charges, in dollars per 1M tokens. */
  input: number;
  output: number;
  cached: number | null;
  /** The lower cached price starts at this many tokens. null = there isn't one. */
  cacheMin: number | null;
  context: number;
  maxOutput: number;
  /** Tokens per second from a real run. null = nobody has measured it, so never show a number. */
  speed: number | null;
  thinks: boolean;
  layers: number | null;
}

export interface Usage {
  input: number;
  cached: number;
  thinking: number;
  output: number;
}
export interface Cost extends Usage {
  /** Rounded up to a whole unit. The parts are fractional, for display only. */
  total: Units;
}

export type Phase = "reading" | "thinking" | "writing" | "done" | "stopped" | "capped";

export interface Round {
  lo: number;
  hi: number;
  mid: number;
  agree: boolean;
}
export interface Mismatch {
  layer: number;
  row: number;
  claimed: number;
  computed: number;
  /** The first few real products of the row sum, to show the arithmetic. */
  terms: { w: number; x: number }[];
  termCount: number;
}
export type Proof =
  /** Still being written, or stopped before the first token so there is nothing to sign. */
  | { state: "pending" }
  /** You signed what you paid. A relay reply never gets further than this. */
  | { state: "signed" }
  /** The provider committed to its layers. Nobody has checked it, but you can. */
  | { state: "open"; until: number }
  | { state: "challenged"; lo: number; hi: number; rounds: Round[] }
  /**
   * The provider was wrong. `refund` is what the reply cost you, `stake` is the provider's own
   * deposit, which goes to you, and `bond` is your deposit coming back.
   */
  | {
      state: "refunded";
      rounds: Round[];
      mismatch: Mismatch;
      refund: Units;
      stake: Units;
      bond: Units;
    }
  /** You challenged and the provider was right, so it keeps your deposit. */
  | { state: "upheld"; rounds: Round[]; bond: Units };

export interface Voucher {
  seq: number;
  tokens: number;
  amount: Units;
  root: string;
  responseHash: string;
  /** Ed25519 over `voucherPayload`. null if this browser can't sign. */
  sig: string | null;
}

export interface Tamper {
  layer: number;
}

export interface Reply {
  id: string;
  budgetId: string;
  modelId: string;
  prompt: string;
  text: string;
  phase: Phase;
  usage: Usage;
  cost: Cost;
  startedAt: number;
  firstTokenAt: number | null;
  endedAt: number | null;
  maxOutput: number;
  vouchers: Voucher[];
  /** One commitment per layer, as the provider published them. */
  layers: string[];
  proof: Proof;
  tampered: boolean;
  publicKey: string | null;
}

export interface Point {
  t: number;
  spent: Units;
}
export interface Budget {
  id: string;
  name: string;
  kind: "you" | "agent";
  cap: Units;
  spent: Units;
  state: "active" | "stopped" | "capped";
  modelId: string;
  /** What the agent is doing now, in a few words. */
  task: string | null;
  requests: number;
  history: Point[];
  createdAt: number;
  publicKey: string | null;
  /** Made by a demo on another page. Left out of `budgetOrder`, so the control room skips it. */
  demo: boolean;
}

export interface Entry {
  id: string;
  at: number;
  kind: "fund" | "raise" | "withdraw" | "challenge" | "refund" | "award" | "forfeit";
  budgetId: string;
  /** Always positive. `kind` says which way it went. */
  amount: Units;
  replyId?: string;
}

export interface SimState {
  budgets: Record<string, Budget>;
  budgetOrder: string[];
  replies: Record<string, Reply>;
  /** Newest first. */
  entries: Entry[];
  /** Test dollars outside any budget. */
  wallet: Units;
}

export interface ReceiptData {
  v: 1;
  sim: true;
  id: string;
  at: number;
  modelId: string;
  /** Prices when the reply was made, in dollars per 1M tokens. */
  rates: { input: number; output: number; cached: number | null };
  usage: Usage;
  budget: string;
  publicKey: string;
  voucher: Voucher;
  proof: Proof;
  /** Left out unless the person sharing chooses to include them. */
  prompt?: string;
  text?: string;
}
