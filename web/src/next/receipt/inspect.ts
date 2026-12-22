import {
  BOND,
  checkReceipt,
  costOf,
  LAYERS,
  model,
  STAKE,
  WINDOW_MS,
  type ReceiptData,
  type Units,
} from "../sim";
import { createSigner, sha256, voucherPayload, ZERO } from "../sim/crypto";
import { bisect, computeTrace } from "../sim/trace";

export interface Inspection {
  /** null when this browser has no Ed25519, so it can't say either way. */
  signature: boolean | null;
  amount: boolean;
  text: boolean | null;
  /** What the link says happened agrees with the fingerprint that was signed. */
  outcome: boolean;
  /** What the tokens and prices on the receipt really come to. */
  worth: Units;
  /** Fingerprints that shape the edges of the two halves. They are the same when the receipt fits. */
  cut: string;
  other: string;
  ms: number;
}

/**
 * The signature covers the token count, the amount, the reply and the provider's layers, but not
 * the outcome written next to them. Someone could change "upheld" to "refunded" and the signature
 * would still pass, so work the layers out again and see whether they lead to what was signed.
 */
async function outcomeFits({ modelId, proof, voucher, at }: ReceiptData) {
  if (model(modelId).tier === "relay") return proof.state === "signed" && voucher.root === ZERO;
  switch (proof.state) {
    case "open": {
      const late = proof.until - at - WINDOW_MS;
      return voucher.root !== ZERO && late >= 0 && late < WINDOW_MS / 2;
    }
    case "upheld": {
      const trace = await computeTrace(voucher.responseHash, null);
      return trace.root === voucher.root && proof.bond === BOND && same(bisect(trace).rounds, proof.rounds);
    }
    case "refunded": {
      const { mismatch: m, refund, stake, bond } = proof;
      if (m.layer >= LAYERS || refund !== voucher.amount || stake !== STAKE || bond !== BOND)
        return false;
      const trace = await computeTrace(voucher.responseHash, { layer: m.layer });
      return (
        trace.root === voucher.root && same(trace.mismatch, m) && same(bisect(trace).rounds, proof.rounds)
      );
    }
    default:
      return false;
  }
}

/** Compares by value and ignores key order, because a link can list the fields in any order. */
function same(a: unknown, b: unknown): boolean {
  if (typeof a !== "object" || typeof b !== "object" || !a || !b) return a === b;
  const keys = Object.keys(a);
  return (
    keys.length === Object.keys(b).length &&
    keys.every((k) => same((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]))
  );
}

/** The fingerprint of everything the signature covers. */
export function cutOf({ budget, id, voucher }: ReceiptData) {
  const { sig: _, ...signed } = voucher;
  return sha256(voucherPayload(budget, id, signed));
}

export async function inspect(d: ReceiptData): Promise<Inspection> {
  const started = performance.now();
  const { sig, ...signed } = d.voucher;
  const worth = costOf({ ...model(d.modelId), ...d.rates }, d.usage).total;
  const cut = await cutOf(d);
  const outcome = await outcomeFits(d).catch(() => false);
  let checks: Pick<Inspection, "signature" | "amount" | "text">;
  try {
    checks = await checkReceipt(d);
  } catch {
    // Either the key is nonsense or this browser can't read the signature. Find out which.
    const able = (await createSigner()) !== null;
    checks = {
      signature: able ? false : null,
      amount:
        worth === signed.amount &&
        d.usage.input + d.usage.cached + d.usage.thinking + d.usage.output === signed.tokens,
      text: d.text === undefined ? null : (await sha256(d.text.trim())) === signed.responseHash,
    };
  }
  const { signature, amount, text } = checks;
  const fits = signature !== false && amount && text !== false && outcome;
  return {
    signature,
    amount,
    text,
    outcome,
    worth,
    cut,
    other: fits ? cut : await sha256(cut + (sig ?? "")),
    ms: performance.now() - started,
  };
}
export const verdictOf = ({ signature, amount, text, outcome }: Inspection) =>
  signature === false || !amount || text === false || !outcome
    ? "bad"
    : signature === null
      ? "unknown"
      : "good";
