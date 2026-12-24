// A scripted run to build and test the page with. It is NOT part of the product: only a development
// server can load it, and a test makes sure that no build contains it.
//
// /swarm/?rehearsal=room&ready&ask=Why&lie=number
//   rehearsal  room, crowd, home, four, alone, pocket, phone, earn, offline, watch, few, empty or broken
//   ready      nothing has to load first
//   tale       a tiny model tells something until the other one is here, after so many seconds
//   asleep     the devices here can hold no other model than the tiny one
//   ask        a question to start with
//   lie        number, layer, copy or silent: somebody lies in the first answer
//   liar       which star does it, counted from 0 in the order of the layers
//   at         at which word
//   index, row which number is wrong, and how many the row has
//   time       the seconds that a silent star has to show its work
//   end        what comes then instead of silence. answers: it shows its work. late: somebody else has
//              caught it before
//   drop       somebody leaves in the first answer
//   join       a new device comes after so many seconds
//   twin       the star whose work it does again until it has a slice of its own, counted from 0
//   grow       a bigger model comes after so many seconds
//   nap        a device of this browser freezes after so many seconds, and soon comes back
//   card       this computer has a graphics card that works. It is found a second later
//   lobby      so many devices of strangers wait to help
//   shut       no other device can reach this one, after so many seconds
//   funded     it takes so many seconds until the money of these devices is on Stellar
//   lost       the connection to Stellar is lost after so many seconds
//   staking    this device needs so many seconds to put its stake into the contract
//   wait       a device that waits in the lobby is needed after so many seconds
//   tap        the screen only stays on after a tap
//   due        a device's money can be collected so many seconds after its owner has asked for it
//   stall      the connection is lost for so many seconds while the slices load
//   speed      words per second
//   ahead      loads the next model in advance, in so many seconds
// Those about dares are in `rehearsalOfDares.ts`.

import { chain, createSwarm, newest } from "../state";
import type { Catch, Device, Lie, Model, Share, State, Swarm, Turn } from "../state";
import { rehearseDares } from "./rehearsalOfDares";

const TINY = { name: "Tiny stories", size: 260_032, layers: 5, row: 64 };
const MODELS = [
  { name: "SmolLM2 360M", size: 361_821_120, layers: 32, row: 960 },
  { name: "MiniCPM5 1B", size: 1_080_632_832, layers: 24, row: 1536 },
];
/** How many numbers a device can hold. */
const HOLDS = { phone: 125e6, tablet: 125e6, laptop: 180e6, computer: 240e6 };
/** The most slices that a model is cut into. */
const MOST = 8;
const ROOM = "x7GkQ2vT9bLmZ0aWcR4yHs8uNf1JdEoPi6KtXq3BnVg";
const LIE_AT = 14;
/** Until it is clear who is wrong, both have to show their work. */
const DOUBT = 3000;
/** The contract needs a few ledgers of about five seconds each. */
const RULING = 10_000;
const LEDGER = 5000;

const ANSWERS: [RegExp, string][] = [
  [
    /dark/i,
    "The sky is dark at night because the part of the Earth you are standing on has turned away from the Sun. During the day, sunlight hits the air and scatters in every direction, so the whole sky glows. At night there is no sunlight to scatter, and you look straight through the air into space. Most of space is empty, and the light of the stars is very faint by the time it gets here. That is why you see small points of light on black, and not a bright sky.",
  ],
  [
    /lighthouse/i,
    "There was once a lighthouse that nobody needed any more. Ships found their way by satellite, and the keeper had gone home. Still, every evening the lamp came on by itself. One night a storm took out the power along the whole coast. Screens went black, and three boats were lost in the dark. Then someone saw it: one slow beam, turning.\n\nThey followed it in, one after the other. In the morning they climbed the stairs to say thank you. There was no one there, only a lamp, still warm.",
  ],
  [
    /./,
    "That depends on where you look from. If you stand close, you see every detail and miss the shape. If you stand far away, you see the shape and miss the details. So move around a little, look twice, and then decide for yourself.",
  ],
];

const TALES = [
  "Once upon a time, there was a little star named Pip. Pip was very small and very shiny. One day, Pip saw a big dark cloud. \"Hello, cloud!\" said Pip. The cloud was sad. It had lost its rain. \"I can help you look,\" said Pip. They looked in the sea. They looked behind the moon. Then the cloud laughed so much that it began to rain. Pip was happy, and a little wet.",
  "Once there was a cat who wanted to be a boat. She sat in the pond all day. \"I am a boat,\" said the cat. A frog jumped on her back. \"Where do we go?\" asked the frog. The cat thought and thought. \"Home,\" she said. So they went home, and they had soup.",
];
/** Slow enough to read along, in words per second. */
const TELLS = 8;

const pieces = (text: string) => text.match(/\n+| ?\S+/g)!;
const pause = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

let seed = 42;
function chance(): number {
  seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
  return seed / 4294967296;
}
function hex(bytes: number): string {
  return Array.from({ length: bytes * 2 }, () => Math.floor(chance() * 16).toString(16)).join("");
}
/** A key whose device gets the star of that number. */
const key = (star: number) => star.toString(16).padStart(8, "0") + hex(28);

/** Numbers that look like a real row: most are small, and neighbours have nothing to do with each other. */
function row(): Int16Array {
  return Int16Array.from({ length: 64 }, () => {
    const big = chance() < 0.08 ? 5 : 1;
    return (chance() + chance() + chance() - 1.5) * 900 * big;
  });
}

function device(star: number, kind: Device["kind"], stake: number, more: Partial<Device> = {}): Device {
  return {
    id: key(star),
    kind,
    here: false,
    job: "run",
    checks: [],
    step: "connecting",
    layers: null,
    bytes: 0,
    loaded: 0,
    words: 0,
    earned: 0,
    stake,
    checked: 0,
    canLie: false,
    ...more,
  };
}

/**
 * Cuts the model into slices. Everybody who runs one checks the next device, unless a spare does. With a
 * graphics card, that one checks all the others and has only a small slice of its own.
 */
function share(devices: readonly Device[], layers: number): Device[] {
  const run = devices.filter((d) => d.job === "run" && d.step !== "gone" && d.step !== "caught");
  const parts = run.map((d) => (d.hasCard ? 0.4 : 1));
  const sum = (n: number) => parts.slice(0, n).reduce((all, one) => all + one, 0);
  const checked = devices.filter((d) => d.job === "check").flatMap((d) => d.checks);
  const card = run.find((d) => d.hasCard);
  return devices.map((d) => {
    const i = run.indexOf(d);
    if (i < 0) return d;
    const cut = (n: number) => Math.round((sum(n) * layers) / sum(run.length));
    const slice = [cut(i), cut(i + 1)] as const;
    const next = run[(i + 1) % run.length];
    const others = d === card ? run : card && next !== card ? [] : [next];
    const checks = others.filter((o) => o !== d && !checked.includes(o.id)).map((o) => o.id);
    return { ...d, layers: slice, checks, canLie: d.here && run.length > 1, bytes: (slice[1] - slice[0]) * 11_300_000 };
  });
}

const newcomer = (star: number, kind: Device["kind"], more: Partial<Device> = {}) =>
  device(star, kind, 900_000, { job: "spare", bytes: 52_000_000, ...more });
const card = (more: Partial<Device> = {}) => newcomer(8, "computer", { here: true, hasCard: true, stake: 10_000_000, ...more });

function crew(scene: string): Device[] {
  if (scene === "alone") return [device(0, "laptop", 0, { here: true })];
  if (scene === "pocket") return [device(0, "phone", 0, { here: true })];
  if (scene === "crowd") {
    const kinds = ["phone", "laptop", "tablet", "phone", "computer"] as const;
    const all = Array.from({ length: 18 }, (_, i) =>
      device(i * 3, kinds[i % 5], 400_000 * (1 + (i % 7)), { here: i === 0 }),
    );
    return all.map((d, i) => (i < MOST ? d : { ...d, job: "check", checks: [all[i % MOST].id], bytes: 40_000_000 }));
  }
  if (scene === "four") {
    const all = [0, 2, 5, 11].map((star) => device(star, "laptop", 10_000_000, { here: star < 5 }));
    return all.map((d, i) => (i < 3 ? d : { ...d, job: "check", checks: [all[2].id], bytes: 40_000_000 }));
  }
  // A computer starts with three devices of its own.
  if (scene === "home") return [0, 3, 5].map((star) => device(star, "computer", 10_000_000, { here: true }));
  return [
    device(0, "laptop", 3_900_000, { here: scene !== "phone" && scene !== "earn" }),
    device(1, "phone", 1_200_000),
    device(2, "laptop", 4_000_000),
    // This page has a second star of its own. Only these lie when somebody asks for it.
    device(3, scene === "phone" || scene === "earn" ? "phone" : "laptop", 800_000, { here: true }),
    device(5, "computer", 5_100_000),
    device(7, "tablet", 2_600_000),
    device(11, "laptop", 2_000_000, { job: "spare" }),
  ];
}

/**
 * A page that came to help knows its own device and nobody else's. The chat is none of its business. It
 * hears about its slice when it has said hello.
 */
function ownPart({ devices, model, me, stellar, lobby, payout }: State): Partial<State> {
  const own = devices
    .filter((d) => d.here)
    .map((d) => (d.step === "connecting" || d.step === "waiting" ? { ...d, layers: null, checks: [], bytes: 0 } : d));
  return { devices: own, model, me, stellar, lobby, payout, invited: true };
}

export async function start(page: Swarm, options: URLSearchParams) {
  const began = Date.now();
  const scene = options.get("rehearsal") || "room";
  const helps = scene === "phone" || scene === "earn";
  const swarm = helps ? createSwarm() : page;
  if (helps) swarm.watch(() => page.set(ownPart(swarm.state)));
  const speed = Number(options.get("speed")) || (scene === "home" ? 60 : 18);
  const real = MODELS[scene === "crowd" ? 1 : 0];
  const isAsleep = options.has("asleep");
  let base = options.has("tale") || isAsleep ? TINY : real;
  const larger = () => MODELS[MODELS.indexOf(base) + 1];
  let nextId = 1;
  let answering = 0;
  let showsCode = false;
  let lie: { id: string; how: Lie; at: number } | null = null;
  let drop = options.has("drop") ? LIE_AT : -1;
  /** One signature pays for all answers so far. */
  let promised = 0;
  /** Until there is money, nobody has anything at stake, and nobody could judge a lie. */
  let isFunded = scene !== "offline" && !options.has("funded");
  const dares = rehearseDares(swarm, options, () => startAnew());

  const all = () => swarm.state.devices;
  const setDevices = (all: readonly Device[]) => {
    const devices = isFunded ? all : all.map((d) => ({ ...d, stake: 0, canLie: false }));
    swarm.set({ devices, models: models(devices) });
  };
  const change = (id: string, changes: Partial<Device>) =>
    setDevices(all().map((d) => (d.id === id ? { ...d, ...changes } : d)));
  /** A turn, or the tale. */
  const turn = (id: number) => [...swarm.state.turns, swarm.state.tale].find((t) => t?.id === id)!;
  const changeTurn = (id: number, changes: Partial<Turn>) => {
    const { turns, tale } = swarm.state;
    if (tale?.id === id) swarm.set({ tale: { ...tale, ...changes } });
    else swarm.set({ turns: turns.map((t) => (t.id === id ? { ...t, ...changes } : t)) });
  };
  const blank = (question: string): Turn =>
    ({ id: nextId++, question, words: [], step: "waiting", problem: null, cost: 0, speed: 0, proof: null });

  /** How many more phones each model needs. */
  function models(devices: readonly Device[]): Model[] {
    const room = chain(devices).reduce((sum, { kind }) => sum + HOLDS[kind], 0);
    const missing = ({ size }: { size: number }) => Math.max(0, Math.ceil((size - room) / HOLDS.phone));
    return MODELS.map((m) => ({ ...m, missing: (m === real && !isAsleep) || m === base ? 0 : missing(m) }));
  }

  async function load(id: string, seconds: number) {
    await pause(500);
    const { bytes } = all().find((d) => d.id === id)!;
    // A page that only helps does not know at first how large its slice is.
    change(id, { step: "downloading", bytes: helps ? 0 : bytes });
    for (let i = 1; i <= 30; i++) {
      await pause((seconds * 1000 * (0.4 + chance() * 1.2)) / 30);
      change(id, { loaded: i / 30, bytes });
      if (i !== 12 || !options.has("stall")) continue;
      change(id, { step: "stalled" });
      await pause(Number(options.get("stall")) * 1000);
      change(id, { step: "downloading" });
    }
    change(id, { step: "verifying" });
    await pause(900);
    change(id, { step: "ready" });
  }

  async function answer(question: string) {
    const { playing } = swarm.state;
    const fresh = { ...blank(question), ...(playing && { dare: playing }) };
    const { id } = fresh;
    const mine = ++answering;
    const text = dares.replyTo(question) ?? pieces(ANSWERS.find(([match]) => match.test(question))![1]);
    const here = all().filter((d) => d.step !== "gone" && d.step !== "caught");
    swarm.set({ turns: [...swarm.state.turns, fresh], devices: here.map((d) => ({ ...d, checked: 0 })) });
    await pause(350);
    const { model } = swarm.state.dares?.find(({ id }) => id === playing) ?? {};
    const isHere = () => (model ? base.name === model : base !== TINY);
    while (!isHere() && mine === answering) await pause(100);
    const shares = await write(id, text, speed, () => mine === answering);
    if (turn(id).step === "waiting") return changeTurn(id, { step: "stopped" });
    if (turn(id).step !== "writing") return;
    const done = turn(id).words.length === text.length;
    changeTurn(id, { step: done ? "done" : "stopped", proof: proofOf(id, shares) });
  }

  /** The tiny model tells one tale after the other, until the real one is here. */
  async function tell(seconds: number) {
    const passed = () => (Date.now() - began) / 1000;
    const goesOn = () => (isAsleep ? base === TINY : passed() < seconds);
    const progress = setInterval(() => {
      const left = Math.max(0, seconds - passed());
      if (!isAsleep) swarm.set({ next: { name: real.name, loaded: 1 - left / seconds, left: Math.ceil(left) } });
    }, 200);
    for (const text of TALES) {
      if (!goesOn()) break;
      const tale: Turn = { ...blank(""), step: "writing" };
      swarm.set({ tale });
      const words = pieces(text);
      await write(tale.id, words, TELLS, (word) => goesOn() || !/[.!?]"?$/.test(words[word - 1]));
      changeTurn(tale.id, { step: "done" });
      await pause(1200);
    }
    while (goesOn()) await pause(100);
    clearInterval(progress);
    if (isAsleep) return;
    base = real;
    swarm.set({ next: null, model: { ...real, missing: 0 } });
    setDevices(share(all(), real.layers));
  }

  /** All devices write a text together. Returns what everybody has done for it. */
  async function write(id: number, pieces: string[], speed: number, goesOn: (word: number) => boolean) {
    const shares = new Map<string, Share>();
    let paid = 0;
    for (let word = 0; word < pieces.length && goesOn(word); word++) {
      while (!chain(all()).length || chain(all()).some((d) => d.step !== "ready")) await pause(100);
      const path = chain(all());
      const crew = all().filter((d) => d.step === "ready" && (path.includes(d) || d.checks.length > 0));
      if (word === drop) {
        drop = -1;
        // Nobody says goodbye. The others notice it after some seconds without an answer.
        await pause(4000);
        await leaves(path[2]);
        word--;
        continue;
      }
      send(word, path, crew);
      const pays = swarm.state.stellar === "connected";
      const cost = pays ? crew.flatMap(slicesOf).reduce((sum, [from, to]) => sum + to - from, 0) : 0;
      const words = [...turn(id).words.slice(0, word), pieces[word]];
      changeTurn(id, {
        step: "writing",
        words,
        ...(turn(id).dare && { hit: dares.hitIn(words) }),
        cost: turn(id).cost + (word >= paid ? cost : 0),
        speed: speed + Math.sin(word / 5) * 2,
      });
      if (word >= paid) count(crew, shares, pays);
      paid = Math.max(paid, word + 1);
      if (lie && word >= lie.at) {
        const { id: liar, how } = lie;
        lie = null;
        word = (await caught(id, word, liar, how)) - 1;
        // No signature will pay the liar for this answer.
        const theirs = [...shares.values()].filter((s) => s.device === liar);
        changeTurn(id, { cost: theirs.reduce((sum, s) => sum - s.paid, turn(id).cost) });
      }
      await pause(1000 / speed);
    }
    return shares;
  }

  function send(word: number, path: Device[], crew: Device[]) {
    swarm.flash({ type: "light", word, from: null, to: path[0].id });
    path.slice(1).forEach((d, i) => swarm.flash({ type: "light", word, from: path[i].id, to: d.id, row: row() }));
    swarm.flash({ type: "light", word, from: path.at(-1)!.id, to: null });
    for (const d of crew) for (const of of d.checks) swarm.flash({ type: "check", by: d.id, of, word, right: true });
  }

  /** What a device works on: its own slice, and the ones it checks. */
  function slicesOf(d: Device) {
    const others = all().filter((o) => d.checks.includes(o.id));
    return [d, ...others].map(({ layers }) => layers).filter((layers) => layers !== null);
  }

  /** Everybody has worked on one more word, and is paid for it. */
  function count(crew: Device[], shares: Map<string, Share>, pays: boolean) {
    if (pays) swarm.flash({ type: "paid", total: 0 });
    swarm.set({
      devices: all().map((d) => {
        if (!crew.includes(d)) return d;
        let units = 0;
        for (const layers of slicesOf(d)) {
          const id = `${d.id} ${layers}`;
          const old = shares.get(id) ?? { words: 0, paid: 0, checked: 0, work: hex(32) };
          const paid = pays ? layers[1] - layers[0] : 0;
          const twice = crew.filter((o) => slicesOf(o).some((other) => String(other) === String(layers))).length > 1;
          units += paid;
          shares.set(id, {
            device: d.id,
            layers,
            words: old.words + 1,
            paid: old.paid + paid,
            work: old.work,
            checked: old.checked + (twice ? 1 : 0),
            caught: false,
          });
        }
        const checked = shares.get(`${d.id} ${d.layers}`)?.checked ?? d.checked;
        return { ...d, words: d.words + 1, earned: d.earned + units, stake: d.stake + units, checked };
      }),
    });
  }

  async function leaves(device: Device) {
    change(device.id, { step: "gone" });
    await pause(700);
    replace(device);
    await pause(300);
  }

  /** Somebody without a slice takes it. If there is nobody, the others share all layers anew. */
  function replace(lost: Device) {
    const free = all().filter((d) => d.job !== "run" && d.step === "ready");
    const spare = free.find((d) => d.checks.includes(lost.id)) ?? free.find((d) => !d.checks.length);
    if (!spare) return setDevices(share(all(), base.layers));
    const devices = all().map((d) => {
      if (d === spare) return { ...d, job: "run" as const, layers: lost.layers, checks: lost.checks };
      return d.job === "run" ? { ...d, checks: d.checks.map((id) => (id === lost.id ? spare.id : id)) } : d;
    });
    setDevices(devices);
  }

  /** Somebody checks the work and gets another number. The words since then are taken back. */
  async function caught(turnId: number, word: number, liarId: string, how: Lie): Promise<number> {
    const liar = all().find((d) => d.id === liarId)!;
    const by = all().find((d) => d.checks.includes(liarId))!.id;
    const first = word - 1;
    swarm.set({ doubt: { word: first, devices: [liarId, by] } });
    await pause(DOUBT);
    if (how === "silent") {
      // Nobody can tell yet who was wrong. It only looks as if this device had left.
      change(liarId, { step: "gone" });
      void pursue(liar, turnId, first);
    } else {
      swarm.flash({ type: "check", by, of: liarId, word: first, right: false });
      const judge = swarm.state.stellar === "connected" ? "asking" : "unreachable";
      const id = find(liar, turnId, first, { by, judge, ...numbers(liar, how) });
      change(liarId, { step: "caught" });
      if (judge === "asking") setTimeout(() => rule(id, liar, "proven"), RULING);
    }
    changeTurn(turnId, { words: turn(turnId).words.slice(0, first) });
    await pause(120);
    replace(liar);
    if (liarId === swarm.state.me) startAnew();
    await pause(250);
    return first;
  }

  /** A page whose own star is out gets a new one. It stands by until the model is cut again. */
  function startAnew() {
    const { kind } = all().find((d) => d.id === swarm.state.me)!;
    const fresh = newcomer(20, kind, { here: true });
    setDevices([...all(), fresh]);
    swarm.set({ me: fresh.id });
    void load(fresh.id, 3);
  }

  /** This page does the work again. Then the contract calls the liar, and waits. */
  async function pursue(liar: Device, turnId: number, word: number) {
    await pause(600);
    const id = find(liar, turnId, word, { by: swarm.state.me!, judge: "calling" });
    change(liar.id, { step: "caught" });
    await pause(1200);
    const time = (Number(options.get("time")) || 30) * 1000;
    judge(id, { until: Date.now() + time });
    if (options.get("end") !== "answers") {
      await pause(time + LEDGER);
      return rule(id, options.get("end") === "late" ? { ...liar, stake: 0 } : liar, "silent");
    }
    // It shows its lists first, and then has the same time again for the row.
    await pause(time / 2);
    judge(id, { until: Date.now() + time });
    await pause(time / 2);
    judge(id, numbers(liar, "number"));
    rule(id, liar, "proven");
  }

  /** The wrong number, and those around it. */
  function numbers(liar: Device, how: Lie): Partial<Catch> {
    const row = Number(options.get("row") ?? (swarm.state.model!.row * 8) / 3);
    const index = Number(options.get("index") ?? 611);
    const nearFrom = Math.max(0, index - 10);
    const length = Math.max(0, Math.min(row, index + 11) - nearFrom);
    const near = Array.from({ length }, () => Math.round((chance() + chance() - 1) * 1900));
    if (row) near[index - nearFrom] = 1204;
    const said = how === "number" ? 1205 : how === "layer" ? -388 : 1187;
    return { layer: liar.layers![0] + 2, index, row, said, right: 1204, near, nearFrom };
  }

  function find(liar: Device, turn: number, word: number, known: Partial<Catch> & Pick<Catch, "by" | "judge">): number {
    const id = nextId++;
    const nothing = { layer: 0, index: 0, row: 0, said: 0, right: 0, near: [], nearFrom: 0 };
    const end = { until: null, lost: 0, toFinder: 0, toAsker: 0, burned: 0, link: null };
    const found = { id, turn, device: liar.id, word, ...nothing, ...end, ...known };
    swarm.set({ doubt: null, catches: [...swarm.state.catches, found] });
    return id;
  }

  const judge = (id: number, news: Partial<Catch>) =>
    swarm.set({ catches: swarm.state.catches.map((c) => (c.id === id ? { ...c, ...news } : c)) });

  function rule(id: number, { id: liar, stake }: Device, how: "proven" | "silent") {
    const { by } = swarm.state.catches.find((c) => c.id === id)!;
    const quarter = how === "proven" ? Math.floor(stake / 4) : 0;
    judge(id, {
      judge: how,
      until: null,
      lost: stake,
      toFinder: quarter,
      toAsker: quarter,
      burned: stake - 2 * quarter,
      link: "https://stellar.expert/explorer/testnet",
    });
    change(liar, { stake: 0 });
    const finder = all().find((d) => d.id === by);
    if (finder) change(finder.id, { earned: finder.earned + quarter, stake: finder.stake + quarter });
  }

  function proofOf(id: number, shares: Map<string, Share>): Turn["proof"] {
    const lies = swarm.state.catches.filter((c) => c.turn === id);
    const all = [...shares.values()].map((s) => ({ ...s, caught: lies.some((c) => c.device === s.device) }));
    promised += all.reduce((sum, { paid, caught }) => sum + (caught ? 0 : paid), 0);
    const pays = swarm.state.stellar === "connected";
    return {
      model: base.name,
      modelId: hex(32),
      shares: all,
      payment: pays ? { number: id * 40, total: promised, key: hex(32), signature: hex(64) } : null,
      links: [],
    };
  }

  /** While the QR code is in view, every device that comes gets one of its own. The old one stays until then. */
  async function newCode() {
    const { room } = swarm.state;
    if (!room || !showsCode) return;
    await pause(600);
    const secret = Array.from({ length: 150 }, () => ROOM[Math.floor(chance() * ROOM.length)]).join("");
    if (showsCode) swarm.set({ room: { ...room, code: `${room.link}.${secret}` } });
  }

  async function joins(next: Device) {
    void newCode();
    setDevices([...all().filter((d) => d.id !== next.id), next]);
    await load(next.id, 3);
    if (chain(all()).length === MOST) return;
    setDevices(share(all().map((d) => (d.id === next.id ? { ...d, job: "run" as const } : d)), base.layers));
  }

  /** Another model loads while the old one goes on, and takes its place after the answer. */
  async function becomes(model: typeof base) {
    for (let i = 0; i <= 60; i++) {
      swarm.set({ next: { name: model.name, loaded: i / 60 } });
      await pause(80);
    }
    while (swarm.state.turns.at(-1)?.step === "writing") await pause(50);
    base = model;
    swarm.set({ next: null, model: { ...base, missing: 0 }, devices: share(all(), base.layers) });
    setDevices(all());
  }

  /** The next model comes into the cache. It waits while an answer is written. */
  async function loadAhead(on: boolean) {
    const model = larger();
    if (!on || !model) return swarm.set({ ahead: null });
    swarm.set({ ahead: { model: model.name, bytes: model.size * 1.004, loaded: 0, isPaused: false } });
    while (swarm.state.ahead && swarm.state.ahead.loaded < 1) {
      await pause(200);
      const { ahead } = swarm.state;
      if (!ahead) return;
      const isPaused = swarm.state.turns.at(-1)?.step === "writing";
      const step = isPaused ? 0 : 0.2 / Number(options.get("ahead"));
      swarm.set({ ahead: { ...ahead, isPaused, loaded: Math.min(1, ahead.loaded + step) } });
    }
  }

  /** As many strangers' devices come in as the next model needs. */
  async function opens() {
    await pause(2000);
    const coming: Promise<void>[] = [];
    const needed = swarm.state.models.find((m) => m.size > base.size)?.missing ?? 0;
    while (coming.length < needed && swarm.state.open && swarm.state.lobby?.devices) {
      const { lobby } = swarm.state;
      swarm.set({ lobby: { ...lobby, devices: lobby.devices - 1 } });
      coming.push(joins(newcomer(17 + coming.length * 3, (["phone", "laptop", "computer"] as const)[coming.length % 3])));
      await pause(700);
    }
    await Promise.all(coming);
    if (coming.length) await becomes(larger());
  }

  page.actions = {
    ask: (question) => void answer(question),
    stop: () => void answering++,
    lie: (id, how) => {
      const text = newest(swarm.state);
      lie = { id, how, at: text?.step === "writing" ? text.words.length + 3 : LIE_AT };
    },
    join: () => {
      const me = device(3, "phone", 800_000, { here: true });
      setDevices(share([...all().filter((d) => d.step !== "gone"), me], base.layers));
      swarm.set({ me: me.id });
      void load(me.id, 4);
    },
    leave: () => {
      const mine = all().find((d) => d.id === swarm.state.me);
      if (!mine) return;
      swarm.set({ me: null });
      void leaves(mine);
    },
    payOut: async (to) => {
      await pause(900);
      if (!/^G[A-Z2-7]{55}$/.test(to)) return "That is not an address on Stellar. It starts with a G and has 56 characters.";
      const mine = all().find((d) => d.here)!;
      const wait = (Number(options.get("due")) || 3600) * 1000;
      const payout = { to, amount: mine.stake, due: Date.now() + wait, isPaid: false };
      swarm.set({ me: null, payout });
      if (mine.step !== "gone") void leaves(mine);
      setTimeout(() => swarm.set({ payout: { ...payout, isPaid: true } }), wait + LEDGER);
      return null;
    },
    setOpen: (open) => {
      swarm.set({ open });
      if (open) void opens();
    },
    offer: () => location.assign(`?${new URLSearchParams({ rehearsal: "earn", lobby: options.get("lobby") ?? "8" })}`),
    ...(options.has("ahead") && { loadAhead: (on: boolean) => void loadAhead(on) }),
    showCode: (on) => {
      const room = swarm.state.room!;
      showsCode = on;
      swarm.set({ room: { ...room, code: on ? null : room.link } });
      void newCode();
    },
    ...dares.actions,
    ...(options.has("dares") && {
      play: (id: number | null) => {
        dares.actions.play!(id);
        const wanted = MODELS.find(({ name }) => name === swarm.state.dares!.find((dare) => dare.id === id)?.model);
        if (wanted && wanted !== base) void becomes(wanted);
      },
    }),
  };

  if (scene === "empty") return;
  if (scene === "few")
    return swarm.set({ browser: "watches", models: MODELS.map((m, i) => ({ ...m, missing: 2 + i * 3 })) });
  if (scene === "broken") return swarm.set({ problem: "The other devices can’t be reached. Check your connection and reload the page." });

  const quick = options.has("ready");
  const hasCard = options.has("card");
  const devices = share([...crew(scene), ...(quick && hasCard ? [card({ job: "run" })] : [])], base.layers);
  const me = scene === "watch" ? null : (devices.find((d) => d.here)?.id ?? null);
  setDevices(
    devices.map((d) => (quick || (d.id !== me && scene !== "home") ? { ...d, step: "ready", loaded: 1 } : d)),
  );
  const link = `${location.origin}/swarm/#${ROOM}`;
  swarm.set({
    room: { code: link, link },
    model: { ...base, missing: 0 },
    me,
    browser: scene === "watch" ? "watches" : "runs",
    stellar: scene === "offline" ? "unreachable" : isFunded ? "connected" : "connecting",
    lobby: options.has("lobby") ? { devices: Number(options.get("lobby")), rooms: helps ? 2 : 0 } : null,
  });
  if (options.has("tap")) {
    page.set({ needsTap: true });
    addEventListener("pointerup", () => page.set({ needsTap: false }), { once: true });
  }
  if (options.has("staking")) {
    const { stake } = all().find((d) => d.id === me)!;
    change(me!, { step: "connecting", stake: 0 });
    await pause(Number(options.get("staking")) * 1000);
    change(me!, { stake });
  }
  if (scene === "earn") {
    change(me!, { step: "waiting" });
    setTimeout(() => void load(me!, 4), (Number(options.get("wait")) || 7) * 1000);
  } else if (!quick) for (const d of all()) if (d.step !== "ready") void load(d.id, 3 + chance() * 3);

  const later = (option: string, what: () => void) =>
    options.has(option) && setTimeout(what, Number(options.get(option)) * 1000);
  later("funded", () => {
    isFunded = true;
    swarm.set({ stellar: "connected" });
    setDevices(share(all().map((d) => ({ ...d, stake: 10_000_000 })), base.layers));
  });
  later("lost", () => swarm.set({ stellar: "unreachable", lobby: null }));
  later("shut", () =>
    swarm.set({ unreachable: "This network lets no other device in. Another Wi-Fi or no VPN may help." }),
  );
  later("join", () => {
    const twin = chain(all())[Number(options.get("twin"))];
    void joins(newcomer(22, "phone", { job: "check", checks: [twin.id] }));
  });
  later("grow", () => void becomes(larger()));
  later("nap", async () => {
    const mine = chain(all()).filter((d) => d.here).at(-1)!;
    await leaves(mine);
    await pause(3000);
    await joins({ ...mine, job: "spare", step: "connecting", layers: null, loaded: 0 });
  });

  const order = chain(all());
  const liar = order[Number(options.get("liar") ?? 3)] ?? order[0];
  const how = options.get("lie") as Lie | null;
  if (how) lie = { id: liar.id, how, at: Number(options.get("at") ?? LIE_AT) };
  const ask = options.get("ask");
  if (ask) setTimeout(() => void answer(ask), quick ? 900 : 0);
  if (hasCard && !quick) setTimeout(() => void joins(card()), 1000);
  if (base === TINY) {
    await pause(1200);
    await tell(Number(options.get("tale")));
  }
}
