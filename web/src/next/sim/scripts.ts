// No model runs in the simulation. These replies are written by hand, and every page says so.
export interface Script {
  /** Short label for a suggestion button. */
  label: string;
  prompt: string;
  reply: string;
  thinking: number;
}

export const scripts: Script[] = [
  {
    label: "Follow my money",
    prompt: "What happens to my money while you answer?",
    thinking: 180,
    reply:
      "It leaves in very small steps.\n\nYou put a budget in once. As I write, your browser signs a running total: so many tokens, so many dollars. Each new signature replaces the last one, so only one number ever matters.\n\n**If you stop me,** the total stops too. You pay for the words you got.\n\n**If the budget runs out,** I stop mid-sentence. There is no overdraft and no bill later.\n\n**When you’re done,** take back whatever is left.",
  },
  {
    label: "Explain an eclipse",
    prompt: "Explain a solar eclipse to a ten-year-old.",
    thinking: 140,
    reply:
      "Hold your thumb up in front of a lamp. If your thumb is close to your eye, it can hide the whole lamp, even though the lamp is much bigger.\n\nA solar eclipse is the same trick. The Moon is small, but it is close to us. The Sun is huge, but it is far away. By luck, they look almost the same size in the sky.\n\nSometimes the Moon passes exactly between us and the Sun. Its shadow lands on part of the Earth, and for a few minutes the day goes dark there.\n\n**Never look straight at the Sun without eclipse glasses,** even when most of it is covered.",
  },
  {
    label: "Split a bill",
    prompt: "Write a function that splits a bill without losing a cent.",
    thinking: 320,
    reply:
      "Work in cents, then hand out the remainder one cent at a time.\n\n```ts\nfunction splitBill(totalCents: number, people: number): number[] {\n  const share = Math.floor(totalCents / people);\n  const extra = totalCents % people;\n  return Array.from({ length: people }, (_, i) => share + (i < extra ? 1 : 0));\n}\n```\n\n`splitBill(1000, 3)` returns `[334, 333, 333]`, which adds up to exactly 1000.\n\nIf you divide dollars as decimals instead, everyone pays 3.33 and a cent goes missing.",
  },
  {
    label: "Compare two plans",
    prompt: "I use AI about ten minutes a day. Subscription or pay as you go?",
    thinking: 210,
    reply:
      "Compare a quiet month with a busy one.\n\n| | Subscription | Pay as you go |\n| --- | --- | --- |\n| Quiet month | Same price | Close to nothing |\n| Busy month | Same price, until a limit | Goes up with use |\n| Stopping | Cancel in time | Just stop |\n\nTen minutes a day is light use, so paying per message is probably cheaper. If you start running long coding sessions every day, a flat plan can win.\n\nTry a week and look at the total. That beats guessing.",
  },
];

const custom =
  "This is a simulation, so no model has read your message. The words are scripted, but the money around them behaves the way it would live.\n\nWatch the cost under this reply. It grew with each token, your browser signed the total as it went, and it stopped when I did.\n\nYou can stop a reply halfway, open its receipt, or make the provider cheat and challenge it.";

export function scriptFor(prompt: string): Pick<Script, "reply" | "thinking"> {
  const wanted = prompt.trim().toLowerCase();
  const known = scripts.find((s) => s.prompt.toLowerCase() === wanted);
  return known ?? { reply: custom, thinking: 120 };
}

export const tokenize = (text: string) => text.match(/\s*\S{1,5}|\s+$/g) ?? [];

export interface Job {
  task: string;
  fresh: number;
  /** The part of the prompt an agent resends each time. */
  context: number;
  output: number;
}
/** What the example agents say they are doing. */
export const agentWork: Record<"coding" | "research" | "support", Job[]> = {
  coding: [
    { task: "Reading the failing test", fresh: 2400, context: 18000, output: 420 },
    { task: "Editing the parser", fresh: 1800, context: 31000, output: 1650 },
    { task: "Running the test suite", fresh: 3200, context: 38000, output: 380 },
    { task: "Writing the commit message", fresh: 900, context: 44000, output: 160 },
  ],
  research: [
    { task: "Reading six sources", fresh: 9000, context: 6000, output: 520 },
    { task: "Comparing the claims", fresh: 1200, context: 21000, output: 900 },
    { task: "Drafting the summary", fresh: 700, context: 26000, output: 1400 },
  ],
  support: [
    { task: "Answering a refund question", fresh: 600, context: 4200, output: 210 },
    { task: "Sorting new messages", fresh: 1500, context: 4200, output: 120 },
    { task: "Looking up an order", fresh: 420, context: 4200, output: 90 },
  ],
};
