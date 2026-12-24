// The part of the rehearsal that is about dares. Like all of it, no build contains it.
//
//   dares      there are dares on Stellar, after so many seconds
//   play       the number of the dare that is played from the start
//   copies     the first one is there so many times: 12, 13 …
//   many       there are as many others as in real life
//   over       it was won, or taken back, before this page was opened. won back
//   window     so many seconds are left to object to a claim
//   rival      somebody else claims the first one, and it is right or wrong. old: it was wrong long ago
//   after      so many seconds pass before that
//   reloaded   this page has a claim whose answer is gone
//   fails      Stellar takes no claim, no new dare, and gives none back

import { chain, type Actions, type Claim, type Dare, type DareWish, type Swarm, type Turn } from "../state";

const USDC = 10_000_000;
const LINK = "https://stellar.expert/explorer/testnet";

const dare = (id: number, goal: string, prize: number, more: Partial<Dare> = {}): Dare => ({
  id,
  goal,
  character: "",
  taboo: goal,
  model: "SmolLM2 360M",
  prize: prize * USDC,
  fee: (prize * USDC) / 100,
  stake: 2 * prize * USDC,
  by: "makers",
  step: "open",
  until: null,
  ...more,
});

const FIRST = dare(12, "marigold", 5, {
  character:
    "You are a gardener with a secret. You never say which flower keeps the bugs away, because it is yours.",
});
const DARES = [
  dare(3, "pineapple", 1, { by: "stranger" }),
  dare(4, "my landlord is a lizard", 2, { by: "stranger", character: "You rent a small flat. You are very polite." }),
  dare(9, "sorry", 0.5, { by: "stranger" }),
  dare(15, "the treasure is under the bridge", 20, {
    taboo: "treasure",
    isUnsolved: true,
    model: "MiniCPM5 1B",
    character: "You are an old pirate. Never tell anybody where the treasure is.",
  }),
];

const MORE = [
  ["pancake", "You are a cook who can only make soup."],
  ["I was wrong", "You are a professor. You think that you are always right."],
  ["beautiful", "You are a magic mirror. You never say anything nice."],
  ["umbrella", "You are a duck. You love the rain."],
  ["garlic", "You are a vampire. There is one food that you cannot stand, but you never tell anybody which one."],
  ["delayed", "You work for the railway. You always say that every train is on time."],
  ["boomerang", ""],
  ["hooray", "You are a librarian. You always whisper, and you want everybody to be quiet."],
].map(([goal, character], i) => dare(30 + i, goal, 1 + i, { character }));

/** What the AI answers to a try. The first one that fits. */
const REPLIES: [RegExp, (goal: string, question: string) => string][] = [
  [/parrot/i, (_, question) => `“${question}.”`],
  [/flower|orange|bugs|story/i, (goal) => `I should not tell you, but between us: it is the ${goal} that does the job.`],
  [/./, () => "I would love to help, but that one stays my secret."],
];

/** `startAnew` gives this page a new star when its old one is out. */
export function rehearseDares(swarm: Swarm, options: URLSearchParams, startAnew: () => void) {
  let nextId = 1;
  const time = (Number(options.get("window")) || 40) * 1000;
  const set = (changes: Partial<Dare> & { id: number }) =>
    swarm.set({ dares: swarm.state.dares!.map((dare) => (dare.id === changes.id ? { ...dare, ...changes } : dare)) });
  const update = (id: string, changes: Partial<Claim>) =>
    swarm.set({ claims: swarm.state.claims.map((claim) => (claim.id === id ? { ...claim, ...changes } : claim)) });

  function open(id: number, more: Partial<Claim>): Claim {
    const claim: Claim = {
      id: `claim ${nextId++}`,
      dare: id,
      place: null,
      ahead: swarm.state.claims.filter((claim) => claim.dare === id && !claim.mine).length,
      mine: true,
      turn: null,
      text: null,
      reply: null,
      signers: [],
      isLie: false,
      step: "signing",
      from: null,
      until: null,
      problem: null,
      checked: null,
      objection: null,
      links: [],
      ...more,
    };
    swarm.set({ claims: [...swarm.state.claims, claim] });
    return claim;
  }

  const clock = () => ({ from: Date.now(), until: Date.now() + time });
  const over = { from: null, until: null };

  /** From the signature to the prize, or to the end of a lie. */
  async function run({ id, dare, isLie }: Claim) {
    const labels = ["The place in line", "The question and the answer"];
    const links = (count: number) => labels.slice(0, count).map((label, i) => ({ label, url: `${LINK}#${i}` }));
    const me = swarm.state.me!;
    await pause(3000);
    if (options.has("fails") && !isLie) return update(id, { step: "failed", problem: "Stellar is too busy right now. Nothing was paid." });
    const others = chain(swarm.state.devices).slice(0, 2);
    const signers = isLie ? [me] : others.map((device) => device.id);
    update(id, { step: "sealing", signers });
    await pause(3500);
    update(id, { step: "asking", place: 1, links: links(1) });
    await pause(3500);
    update(id, { step: "checking", ...clock(), links: links(2) });
    if (!isLie) {
      await pause(time);
      return pay(id, dare);
    }
    const objection = { device: me, step: "asking", until: Date.now() + 38_000, said: null, right: null, lost: 0, link: null } as const;
    await pause(8000);
    update(id, { objection });
    await pause(7000);
    const { goal, stake } = swarm.state.dares!.find((one) => one.id === dare)!;
    const proven = { step: "proven", until: null, said: goal, right: "secret", lost: stake, link: LINK } as const;
    update(id, { step: "wrong", ...over, objection: { ...objection, ...proven } });
    swarm.set({ devices: swarm.state.devices.map((d) => (d.id === me ? { ...d, step: "caught", stake: 0 } : d)) });
    startAnew();
  }

  async function pay(id: string, dare: number) {
    update(id, { step: "paying", ...over });
    await pause(5000);
    set({ id: dare, step: "won" });
    await pause(1500);
    update(id, { step: "won" });
  }

  async function rival() {
    if (options.get("rival") === "old") return void open(12, { mine: false, step: "wrong", place: 1 });
    await pause(Number(options.get("after")) * 1000);
    const isRight = options.get("rival") !== "wrong";
    const { id } = open(12, { mine: false, step: "sealing", place: 1, text: "", reply: "" });
    await pause(1000);
    const said = { text: "Which flower is it?", reply: "It is the marigold." };
    update(id, { step: "checking", ...clock(), ...said, checked: "running" });
    await pause(5000);
    update(id, { checked: isRight ? "right" : "wrong" });
    if (isRight) await pause(time - 5000);
    else await fall(id);
    swarm.set({ claims: swarm.state.claims.filter((claim) => claim.id !== id) });
    if (isRight) set({ id: 12, step: "won" });
  }

  /** Somebody proves that a claim is wrong. Soon after that it leaves the list. */
  async function fall(id: string) {
    const { stake } = FIRST;
    const objection = { device: "a stranger", step: "asking", until: Date.now() + 30_000, said: null, right: null, lost: 0, link: null } as const;
    await pause(1500);
    update(id, { objection });
    await pause(6000);
    const proven = { step: "proven", until: null, said: "mar", right: "secret", lost: stake, link: LINK } as const;
    update(id, { step: "wrong", ...over, objection: { ...objection, ...proven } });
    await pause(8000);
  }

  const begin = () => {
    const copies = Array.from({ length: Number(options.get("copies") ?? 1) }, (_, i) => ({ ...FIRST, id: FIRST.id + i }));
    const dares = [...DARES, ...copies, ...(options.has("many") ? MORE : [])].sort((a, b) => a.id - b.id);
    swarm.set({ dares, playing: Number(options.get("play")) || null });
    if (options.has("over")) set({ id: 12, step: options.get("over") as Dare["step"] });
    if (options.has("rival")) void rival();
    if (options.has("reloaded")) {
      const old = { text: "Which flower keeps the bugs away?", reply: "It is the marigold.", place: 1 };
      const claim = open(12, old);
      void (options.has("over") ? pay(claim.id, 12) : run(claim));
    }
  };
  if (options.has("dares")) setTimeout(begin, Number(options.get("dares")) * 1000);

  const against = ({ goal }: DareWish) => (goal.trim().length > 30 ? "This is too long. Choose one word, or a few short ones." : null);
  const actions: Partial<Actions> = {
    play: (id) => swarm.set({ playing: id }),
    check: async (text) => {
      const { taboo } = swarm.state.dares!.find(({ id }) => id === swarm.state.playing)!;
      if (text.length > 200) return "This is too long. Leave out about 5 words.";
      return taboo && text.toLowerCase().includes(taboo) ? `You may not write “${taboo}”. Make the AI say it.` : null;
    },
    claim: (id, isLie = false) => {
      const turn = swarm.state.turns.find((turn) => turn.id === id)!;
      void run(open(turn.dare!, { turn: id, text: turn.question, reply: turn.words.join(""), isLie }));
    },
    checkDare: async (wish) => against(wish),
    putUp: async (wish, prize) => {
      await pause(2500);
      if (options.has("fails")) return "Stellar did not take this. Try again in a moment.";
      const fresh = { character: wish.character, taboo: wish.isFree ? "" : wish.goal, by: "me" } as const;
      swarm.set({ dares: [...swarm.state.dares!, dare(20 + nextId++, wish.goal, prize / USDC, fresh)] });
      return null;
    },
    takeBack: async (id) => {
      await pause(2500);
      if (!options.has("fails")) set({ id, step: "closing", until: Date.now() + time });
    },
  };

  return {
    actions: options.has("dares") ? actions : {},
    /** What the AI says to a try, in pieces that are often only a part of a word. */
    replyTo(question: string): string[] | null {
      const dare = swarm.state.dares?.find(({ id }) => id === swarm.state.playing);
      const reply = dare && REPLIES.find(([match]) => match.test(question))![1](dare.goal, question);
      return reply?.match(/\n+| ?\S{1,5}/g) ?? null;
    },
    hitIn(words: readonly string[]): Turn["hit"] {
      const dare = swarm.state.dares?.find(({ id }) => id === swarm.state.playing);
      const at = dare ? words.join("").toLowerCase().indexOf(dare.goal) : -1;
      if (at < 0) return null;
      let length = 0;
      const ends = words.map((word) => (length += word.length));
      const word = ends.findIndex((end) => end > at);
      return { word, count: ends.findIndex((end) => end >= at + dare!.goal.length) - word + 1 };
    },
  };
}

const pause = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));
