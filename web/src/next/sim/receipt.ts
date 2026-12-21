import { sha256, verifySignature, voucherPayload } from "./crypto";
import { costOf } from "./money";
import { models } from "./models";
import type { ReceiptData, Reply } from "./types";

/** null until the last signature is in. The chat text stays out unless asked for. */
export function receiptOf(
  reply: Reply,
  include: { prompt?: boolean; text?: boolean } = {},
): ReceiptData | null {
  const voucher = reply.vouchers.at(-1);
  const { state } = reply.proof;
  if (!voucher || !reply.publicKey || state === "pending" || state === "challenged") return null;
  const { input, output, cached } = models.find((m) => m.id === reply.modelId)!;
  return {
    v: 1,
    sim: true,
    id: reply.id,
    at: reply.endedAt ?? reply.startedAt,
    modelId: reply.modelId,
    rates: { input, output, cached },
    usage: reply.usage,
    budget: reply.budgetId,
    publicKey: reply.publicKey,
    voucher,
    proof: reply.proof,
    ...(include.prompt && { prompt: reply.prompt }),
    ...(include.text && { text: reply.text }),
  };
}

async function pipe(bytes: Uint8Array<ArrayBuffer>, through: ReadableWritablePair) {
  return new Uint8Array(
    await new Response(new Blob([bytes]).stream().pipeThrough(through)).arrayBuffer(),
  );
}

/** The whole receipt goes in the link, after the #, so no server ever sees it. */
export async function encodeReceipt(data: ReceiptData) {
  const bytes = await pipe(
    new TextEncoder().encode(JSON.stringify(data)),
    new CompressionStream("deflate-raw"),
  );
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

const whole = (n: unknown): n is number => Number.isSafeInteger(n) && (n as number) >= 0;
const hex = (s: unknown, length: number) =>
  typeof s === "string" && s.length === length && /^[0-9a-f]+$/.test(s);

/** A link can hold anything, so check every field before a page uses it. null means unreadable. */
export async function decodeReceipt(encoded: string): Promise<ReceiptData | null> {
  try {
    if (encoded.length > 60_000 || !/^[\w-]+$/.test(encoded)) return null;
    const raw = atob(encoded.replace(/-/g, "+").replace(/_/g, "/"));
    const bytes = await pipe(
      Uint8Array.from(raw, (c) => c.charCodeAt(0)),
      new DecompressionStream("deflate-raw"),
    );
    if (bytes.length > 200_000) return null;
    const d = JSON.parse(new TextDecoder().decode(bytes)) as ReceiptData;
    const { usage: u, voucher: v, rates: r, proof: p } = d;
    const rate = (n: unknown) => typeof n === "number" && n >= 0 && n < 10_000;
    const valid =
      d.v === 1 &&
      d.sim === true &&
      /^[\w-]{1,40}$/.test(d.id) &&
      /^[\w-]{1,40}$/.test(d.budget) &&
      whole(d.at) &&
      models.some((m) => m.id === d.modelId) &&
      [u.input, u.cached, u.thinking, u.output].every(whole) &&
      rate(r.input) &&
      rate(r.output) &&
      (r.cached === null || rate(r.cached)) &&
      hex(d.publicKey, 64) &&
      [v.seq, v.tokens, v.amount].every(whole) &&
      hex(v.root, 64) &&
      hex(v.responseHash, 64) &&
      (v.sig === null || hex(v.sig, 128)) &&
      [d.prompt, d.text].every((t) => t === undefined || typeof t === "string") &&
      validProof(p);
    return valid ? d : null;
  } catch {
    return null;
  }
}

function validProof(p: ReceiptData["proof"]) {
  if (p.state === "signed") return true;
  if (p.state === "open") return whole(p.until);
  if (p.state !== "refunded" && p.state !== "upheld") return false;
  const rounds =
    p.rounds.length <= 12 &&
    p.rounds.every((r) => [r.lo, r.hi, r.mid].every(whole) && typeof r.agree === "boolean");
  if (p.state === "upheld") return rounds && whole(p.bond);
  const m = p.mismatch;
  return (
    rounds &&
    [p.refund, p.stake, p.bond, m.layer, m.row, m.termCount].every(whole) &&
    [m.claimed, m.computed].every(Number.isSafeInteger) &&
    m.terms.length <= 8 &&
    m.terms.every((t) => Number.isSafeInteger(t.w) && Number.isSafeInteger(t.x))
  );
}

export interface ReceiptChecks {
  /** Nothing the signature covers was changed after signing. It does not say who signed. */
  signature: boolean;
  /** The amount equals the tokens times the prices shown. */
  amount: boolean;
  /** The reply text matches the signed hash. null when the text was left out. */
  text: boolean | null;
}
/** Runs in the reader's browser. */
export async function checkReceipt(d: ReceiptData): Promise<ReceiptChecks> {
  const { sig, ...voucher } = d.voucher;
  const rates = models.find((m) => m.id === d.modelId)!;
  const cost = costOf({ ...rates, ...d.rates }, d.usage).total;
  const tokens = d.usage.input + d.usage.cached + d.usage.thinking + d.usage.output;
  return {
    signature:
      !!sig && (await verifySignature(voucherPayload(d.budget, d.id, voucher), sig, d.publicKey)),
    amount: cost === voucher.amount && tokens === voucher.tokens,
    text: d.text === undefined ? null : (await sha256(d.text.trim())) === voucher.responseHash,
  };
}
