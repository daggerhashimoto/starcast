/** What a model is told along with a question. Small models give much better answers with a little help. */
import type { KnownModel } from "./models/catalog.ts";
import type { Message } from "./models/tokenizer.ts";

/** A question that has its answer. */
export interface Exchange {
  question: string;
  answer: string;
  /** The answer as the same model wrote it. */
  tokens?: readonly number[];
}

/** How the models are asked to talk. The tiny one only goes on with a story. */
const MANNERS: Record<KnownModel["chat"], string | null> = {
  story: null,
  smollm2: "You are a helpful assistant. Give short, correct answers.",
  minicpm5: "You are a helpful assistant. Give short, correct answers.",
};

/**
 * What the makers could not teach their models, and which questions it is for. It only goes along with
 * these: models of this size would bring up the dollar in answers about the weather, too.
 */
const NOTES: readonly { about: RegExp; note(model: KnownModel): string }[] = [
  {
    about:
      /\b(who|what) are you\b|\bare you (an? |chat|gpt|human|real|alive|open|star)|\byour (name|maker|creator|model)\b|\b(made|built|created|trained|runs?|pays?) you\b|\bdo you (work|run)\b|\bstarcast\b|\bqui[ée]n eres\b|\bwer bist du\b|\bqui (es-tu|[êe]tes-vous)\b|\bchi sei\b|\bquem [ée] você\b|你是谁|あなたは誰/iu,
    note: ({ name, maker }) =>
      `You are Starcast, an AI that runs in the browsers of many people at once, without a central server. You are not a person. Your model is ${name}, made by ${maker}. The devices check each other and are paid in USDC on Stellar.`,
  },
  {
    about: /\bstellar\b|\bxlm\b|\blumens?\b/iu,
    note: () => "Stellar is a public blockchain for fast and cheap payments. Its own coin is the lumen (XLM).",
  },
  {
    about: /\busdc\b|\bstable ?coins?\b/iu,
    note: () => "USDC is a digital dollar, a stablecoin made by Circle. One USDC is worth one US dollar.",
  },
  {
    about: /\bsoroban\b/iu,
    note: () => "Soroban is the name of the smart contracts on Stellar. They are written in Rust.",
  },
];

/**
 * The conversation as the model reads it. A note stays where it is, in front of its question, so what the
 * devices have read before is still right when the next question comes.
 */
export function messagesFor(model: KnownModel, before: readonly Exchange[], question: string): Message[] {
  const manner = MANNERS[model.chat];
  const ask = (content: string): Message[] => {
    const notes = manner === null ? [] : NOTES.filter(({ about }) => about.test(content)).map(({ note }) => note(model));
    const help: Message[] = notes.length > 0 ? [{ role: "system", content: notes.join(" ") }] : [];
    return [...help, { role: "user", content }];
  };
  return [
    ...(manner === null ? [] : [{ role: "system", content: manner } as const]),
    ...before.flatMap(({ question, answer, tokens }) => [
      ...ask(question),
      { role: "assistant", content: answer, tokens } as const,
    ]),
    ...ask(question),
  ];
}
