/** What the swarm's contract knows about a claim: the question, the answer, and whether that still stands. */
import type { Chain } from "../chain/chain.ts";
import { hex } from "../protocol.ts";

export interface Case {
  question: bigint;
  /** The fingerprint of the model, in hex. */
  model: string;
  /** In tokens: all that the AI read, and what the devices say that it answered. */
  prompt: readonly number[];
  reply: readonly number[];
  /** The devices that signed this, by their ids. */
  signers: readonly string[];
  /** The ledger at which the answer came. */
  from: number;
  /** The first device behind it that was proven wrong, or that did not explain itself. Null as long as it stands. */
  fallen: string | null;
  /**
   * The first ledger at which nothing can change any more: nobody can prove it wrong, or it has fallen and
   * nobody can bring a better one.
   */
  until: number;
  /** The contract that asked has heard how it ended. */
  isOver: boolean;
}

export async function readCase(chain: Chain, question: bigint): Promise<Case> {
  const [asked, answer, session] = await Promise.all([
    chain.question(question),
    chain.answerTo(question),
    chain.session(question),
  ]);
  if (!asked || !answer || !session) throw new Error("The contract does not know this question.");
  const devices = await chain.devices(answer.shares.map(({ device }) => device));
  const fell = answer.shares.flatMap(({ device, final_from }) => {
    const [id, record] = [hex(device), devices.get(hex(device))];
    return !answer.paid && record?.caught && record.caught_at < final_from ? [{ id, at: record.caught_at }] : [];
  });
  const [first] = fell.sort((a, b) => a.at - b.at);
  return {
    question,
    model: hex(session.model!),
    prompt: asked.prompt,
    reply: answer.tokens,
    signers: [...new Set(answer.shares.map(({ device }) => hex(device)))],
    from: answer.posted,
    fallen: first?.id ?? null,
    until: first
      ? Math.max(session.refund_from ?? 0, first.at + chain.setup.window)
      : Math.max(...answer.shares.map(({ final_from }) => final_from)),
    isOver: answer.told,
  };
}
