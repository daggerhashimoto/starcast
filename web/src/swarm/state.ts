/**
 * What the swarm page knows. The engine writes it, the page draws it, and neither knows how the other
 * one works:
 *
 * - `state` is what is true now. The page can draw itself from the newest state alone.
 * - A flash is something quick, such as light going from one device to the next. It is shown once and
 *   forgotten, so nothing breaks when one is missed.
 * - `actions` are the things a person can do here. The page calls them and the engine does them.
 *
 * What drives the page is `live.ts`, a module with a function `start(swarm: Swarm)`. It fills in
 * `swarm.actions` first.
 */

/** Money, in whole units of 0.0000001 USDC. That is the smallest amount there is on Stellar. */
export type Units = number;

export interface Device {
  /** Its public key in hex. The page makes a star's name out of it, the same one on every screen. */
  id: string;
  kind: "phone" | "tablet" | "laptop" | "computer";
  /** It runs in this very browser. One page can hold several devices, and then it says so. */
  here: boolean;
  /** It works on the graphics card, which is many times faster than the processor. */
  hasCard?: boolean;
  /** It works on every word, waits in case somebody drops out, or only runs others' work again. */
  job: "run" | "spare" | "check";
  /** The devices whose work it runs again. Usually a neighbour, or everybody if it is very fast. */
  checks: readonly string[];
  /**
   * "waiting" is only for a device that was offered to anybody: nobody needs it right now. "stalled" means
   * that its download has lost the connection. It goes on by itself, with everything that has arrived.
   */
  step: "waiting" | "connecting" | "downloading" | "stalled" | "verifying" | "ready" | "gone" | "caught";
  /** Its slice: the first layer, and the one after the last. Counted from 0. */
  layers: readonly [from: number, to: number] | null;
  /** The size of its slice, and how much of it has arrived, from 0 to 1. */
  bytes: number;
  loaded: number;
  /** How many words it has worked on. */
  words: number;
  earned: Units;
  /** What it loses if it lies. */
  stake: Units;
  /** How many words of the newest answer somebody ran again and found right. */
  checked: number;
  /** It lies when a person asks for it, and somebody is there who would notice. */
  canLie: boolean;
}

export interface Model {
  name: string;
  /** How many numbers it is made of. */
  size: number;
  layers: number;
  /** How many numbers there are in the row that goes from device to device. */
  row: number;
  /** How many more devices like the ones here it needs. 0 if they can hold it now. */
  missing: number;
}

export interface Turn {
  id: number;
  question: string;
  /**
   * The answer so far, in the pieces the AI picked. Joined together they are the text. When words are
   * taken back, the list gets shorter or changes from that word on.
   */
  words: readonly string[];
  step: "waiting" | "writing" | "done" | "stopped" | "failed";
  /** What went wrong, in plain words. */
  problem: string | null;
  cost: Units;
  /** Words per second, lately. */
  speed: number;
  proof: Proof | null;
  /** The number of the dare that this is a try at. Left out in a normal conversation. */
  dare?: number;
  /**
   * The pieces of `words` that say what the dare wants, by the contract's own rule. The AI has only said it
   * if this is there. As long as the answer is not "done", it can still be taken back.
   */
  hit?: { word: number; count: number } | null;
}

/** Who did what for one answer, and what they were paid. */
export interface Proof {
  model: string;
  /** The fingerprint of the model's numbers. */
  modelId: string;
  shares: readonly Share[];
  /** The one signature that pays every device. Null if nothing could be paid. */
  payment: { number: number; total: Units; key: string; signature: string } | null;
  links: readonly { label: string; url: string }[];
}

export interface Share {
  device: string;
  layers: readonly [from: number, to: number];
  /** How many words it worked on. Those of the question can be among them. */
  words: number;
  paid: Units;
  /** The fingerprint of everything it worked out, which it signed. */
  work: string;
  /** How many words of the answer another device ran again and found right. */
  checked: number;
  caught: boolean;
}

/** One wrong number, and what became of the device that sent it. Or a device that does not show its work. */
export interface Catch {
  id: number;
  turn: number;
  device: string;
  /** Who ran the work again and noticed. */
  by: string;
  /** Which word and which layer, counted from 0. */
  word: number;
  layer: number;
  /**
   * Which number in its row, counted from 0, and how many the row has. A lie can also be about something
   * else than one number, or the device does not say what it worked out. Then `row` is 0, and there is
   * nothing to look at up close.
   */
  index: number;
  row: number;
  said: number;
  /** What it should have been, by the work of the device that noticed. */
  right: number;
  /** The right numbers around it, in order. The first of them stands at `nearFrom` in the row. */
  near: readonly number[];
  nearFrom: number;
  /**
   * "proven" only after the contract has worked the number out itself. "calling" means that the device
   * refused to show its work to the person who asks, so the contract demands it. It has to answer on
   * Stellar before `until`. If it does, the number is judged after all. If not, it is "silent".
   */
  judge: "asking" | "calling" | "proven" | "silent" | "unreachable";
  /** While the contract waits for the device: when its time is up, in ms since 1970. */
  until: number | null;
  /**
   * The stake it lost: a quarter for whoever noticed, a quarter for the person who asked, and half is
   * destroyed, so that nobody gets a stake back by catching their own lie. If it was silent, all of it is
   * destroyed, so that nobody earns by accusing a device that is gone. All 0 until it is over.
   */
  lost: Units;
  toFinder: Units;
  toAsker: Units;
  burned: Units;
  link: string | null;
}

/**
 * Somebody bets that nobody gets the AI to say something. A contract on Stellar holds the prize, reads the
 * AI's reply itself and pays. Nobody decides, not even the person who put up the prize.
 */
export interface Dare {
  /** Its number in the contract. */
  id: number;
  /** What the AI has to say. */
  goal: string;
  /** What the AI was told to be. Players have to see all of it. Empty if it only answers in short sentences. */
  character: string;
  /** The word that players may not write. Empty if they may write everything. */
  taboo: string;
  /** The name of the model that has to say it. It can be played if `models` says that nothing is missing. */
  model: string;
  prize: Units;
  /** What a claim costs, also if it is wrong. Nobody gets this, it is destroyed. */
  fee: Units;
  /** What a device loses at least that signs a wrong reply: this much for every slice that it signs. */
  stake: Units;
  /** Who put it up. Nobody has looked at what strangers wrote, so it is only shown to people who ask for it. */
  by: "makers" | "me" | "stranger";
  /** The makers of this page have tried hard, and could not win it themselves. */
  isUnsolved?: boolean;
  /** "closing": its owner takes it back, and it takes claims until `until`. After "won" and "back" it is over. */
  step: "open" | "closing" | "won" | "back";
  /** In ms since 1970. */
  until: number | null;
}

/** What somebody types who puts up a dare. */
export interface DareWish {
  goal: string;
  /** What the AI is told to be. */
  character?: string;
  /** Players may write the word themselves. */
  isFree?: boolean;
}

/** Somebody says that the AI said it, and wants the prize. */
export interface Claim {
  id: string;
  dare: number;
  /** Its place in line. The first claim that is right gets the prize. Null before it has one. */
  place: number | null;
  /** Earlier claims that could still win. */
  ahead: number;
  /** It is this page that wants the prize. */
  mine: boolean;
  /** The answer that it is about, if that is still here. */
  turn: number | null;
  /** What the player wrote, and what the devices say that the AI answered. Null as long as it is not public. */
  text: string | null;
  reply: string | null;
  /** The devices that signed this, by their ids. Each of them loses the dare's `stake` if it is wrong. */
  signers: readonly string[];
  /** This page had it signed although the AI did not say it, to see what happens. */
  isLie: boolean;
  /**
   * - "signing": this page's own devices work it out once more and sign it. Nothing is on Stellar yet.
   * - "sealing": the text goes to Stellar in a form that nobody can read. From then on its place in line is safe.
   * - "asking": the text and the reply are shown, both in one transaction.
   * - "checking": both are public. Until `until`, everybody can work the reply out again and object.
   * - "paying": nobody can object any more. The contract reads the reply.
   * - "won", "beaten" (an earlier claim was right), "wrong" (the AI does not say it), "failed" (see `problem`).
   */
  step: "signing" | "sealing" | "asking" | "checking" | "paying" | "won" | "beaten" | "wrong" | "failed";
  /** While it is "checking": when that began, in ms since 1970. Null in all other steps. */
  from: number | null;
  /** In ms since 1970. It moves when somebody objects. */
  until: number | null;
  problem: string | null;
  /** What this very page got when it worked the reply out again. Null if it has not, "running" while it does. */
  checked: "running" | "right" | "wrong" | null;
  /** The newest objection. */
  objection: Objection | null;
  /** The transactions so far, the first one first. */
  links: readonly { label: string; url: string }[];
}

/** Somebody says that a claim is wrong. The contract makes the device show its work, and works out one number itself. */
export interface Objection {
  device: string;
  /** "asking": the device has to show its work before `until`. "dropped": nobody could show that it was wrong. */
  step: "asking" | "proven" | "silent" | "dropped";
  until: number | null;
  /** The word that the device signed, and the one that the AI says there. Null if another number was wrong. */
  said: string | null;
  right: string | null;
  /** The stake that the device has lost. */
  lost: Units;
  link: string | null;
}

/** Two devices got different numbers for the same work, and nobody knows yet who is wrong. */
export interface Doubt {
  /** The first word that could be wrong, by its place in the text that is `newest`. */
  word: number;
  /** The one whose work was used, and the one that ran it again. */
  devices: readonly [ran: string, checked: string];
}

export interface State {
  /** What this browser can do: run a slice, or only ask and watch. */
  browser: "runs" | "watches";
  /** This page's own device. Null before it has joined and after it has left. */
  me: string | null;
  /** The page only helps. It was opened with a room's link, or its device was offered to anybody. */
  invited: boolean;
  /**
   * How others get here. People copy and send `link`, which never changes. `code` is what the QR code says.
   * While `showCode` is on, it holds a secret that lets one phone in faster, so it changes after each phone
   * and must never be shown as text. Null for the moment until the next one is ready.
   */
  room: { code: string | null; link: string } | null;
  /**
   * Where devices and people who have never met find each other. Null as long as nobody knows who is there,
   * for example without a connection to Stellar.
   */
  lobby: {
    /** Devices of strangers that wait to help, without the ones that already help here. */
    devices: number;
    /** People whose AI could use one more device. 0 also if nobody knows. */
    rooms: number;
  } | null;
  /** Devices from the lobby may help here. Only the person who asks decides that: they can read the chat. */
  open: boolean;
  /** Why other devices can't reach this one, in plain words, for the person who asks. */
  unreachable: string | null;
  /** The browser only keeps the screen on after a tap. Without one, a phone soon goes dark and drops out. */
  needsTap: boolean;
  devices: readonly Device[];
  /** The one that runs now. It can be a tiny one that only tells tales. */
  model: Model | null;
  /** All that can answer a question, smallest first. */
  models: readonly Model[];
  /**
   * The model that gets ready while the other one still works, how much of it has arrived, and in how many
   * seconds it can take over, if anybody can tell.
   */
  next: { name: string; loaded: number; stalled?: boolean; left?: number | null } | null;
  /**
   * Somebody may join soon, so this browser already loads the next bigger model into its cache. `loaded` goes
   * from 0 to 1 and stays at 1 until the model runs. It pauses while an answer is written. Null if nothing is
   * loaded in advance.
   */
  ahead: { model: string; bytes: number; loaded: number; isPaused: boolean } | null;
  turns: readonly Turn[];
  /**
   * What a tiny model tells while the first one that can answer is still on its way. Nobody asked for it, so
   * its question is empty. It stays here when it is over.
   */
  tale: Turn | null;
  /** Null as soon as it is settled. If one of them has lied, its catch comes in the same moment. */
  doubt: Doubt | null;
  catches: readonly Catch[];
  /**
   * All that this page can show, the newest one last. Null as long as nobody knows, for example without
   * Stellar. The makers put up some of theirs several times. The one in the address is there even if it is over.
   */
  dares: readonly Dare[] | null;
  /** The dare that is played now. Every question is a try at it then. Null in a normal conversation. */
  playing: number | null;
  /** Those of this page, and those of others that are not over, the newest one last. */
  claims: readonly Claim[];
  stellar: "connecting" | "connected" | "unreachable";
  /**
   * All that this device has, its stake too, is on its way to an address that its owner chose. The contract
   * gives it away at `due`, in ms since 1970, because until then somebody can still prove a wrong number.
   */
  payout: { to: string; amount: Units; due: number; isPaid: boolean } | null;
  /** Something that stops everything, in plain words. */
  problem: string | null;
}

export type Flash =
  /**
   * A row of numbers goes from one device to the next. `null` is the person who asks: the light starts
   * there and comes back as a word. `word` is its place in the text that is `newest`. `row` is some or all
   * of the real numbers, if this page has them.
   */
  | {
      type: "light";
      word: number;
      from: string | null;
      to: string | null;
      row?: ArrayLike<number>;
    }
  /** `by` ran this word of another device again. */
  | { type: "check"; by: string; of: string; word: number; right: boolean }
  /** One signature paid every device. */
  | { type: "paid"; total: Units };

/**
 * The ways a device can cheat: change one number, skip a layer, use a cheaper copy of the model, or change
 * a number and then refuse to show its work.
 */
export type Lie = "number" | "layer" | "copy" | "silent";

export interface Actions {
  ask(question: string): void;
  stop(): void;
  lie(device: string, how: Lie): void;
  join(): void;
  leave(): void;
  /** Lets devices from the lobby help here, or no longer. Missing where that can't be done. */
  setOpen?(open: boolean): void;
  /** Loads the next bigger model in advance, or stops that. */
  loadAhead?(on: boolean): void;
  /** The QR code comes into view, or it is gone. See `room`. */
  showCode?(on: boolean): void;
  /**
   * Gives up asking and offers this device to anybody, one person after the other. The page loads again for
   * that. It ends with `leave`, and `join` offers it again. Missing where that can't be done.
   */
  offer?(): void;
  /**
   * Stops helping and sends all that this device has to an address on Stellar. If that can't work, it says
   * why, in plain words, and nothing has changed. Missing where that can't be done.
   */
  payOut?(address: string): Promise<string | null>;
  /** Makes every question a try at this dare, each one without what was said before. Null: back to the conversation. */
  play?(dare: number | null): void;
  /** What is wrong with a text for the dare that is played, in plain words. Null if it counts. Quick enough to call while somebody types. */
  check?(text: string): Promise<string | null>;
  /**
   * Claims the prize for an answer. It goes on by itself until the end, also after the page was loaded again.
   * With `isLie`, the devices sign that the AI said it although it did not.
   */
  claim?(turn: number, isLie?: boolean): void;
  /** What is wrong with a dare that somebody wants to put up, in plain words. Null if nothing is. */
  checkDare?(wish: DareWish): Promise<string | null>;
  /** Puts up a dare. Returns in plain words what went wrong, or null. */
  putUp?(wish: DareWish, prize: Units): Promise<string | null>;
  /** Takes back a dare of this page. */
  takeBack?(dare: number): void;
}

export interface Swarm {
  readonly state: State;
  /** Null until `live.ts` has started. */
  actions: Actions | null;
  set(changes: Partial<State>): void;
  watch(listener: () => void): () => void;
  flash(flash: Flash): void;
  watchFlashes(listener: (flash: Flash) => void): () => void;
}

export function createSwarm(): Swarm {
  const watchers = new Set<() => void>();
  const flashWatchers = new Set<(flash: Flash) => void>();
  let state: State = {
    browser: "runs",
    me: null,
    invited: false,
    room: null,
    lobby: null,
    open: false,
    unreachable: null,
    needsTap: false,
    devices: [],
    model: null,
    models: [],
    next: null,
    ahead: null,
    turns: [],
    tale: null,
    doubt: null,
    catches: [],
    dares: null,
    playing: null,
    claims: [],
    stellar: "connecting",
    payout: null,
    problem: null,
  };
  return {
    get state() {
      return state;
    },
    actions: null,
    set(changes) {
      state = { ...state, ...changes };
      for (const listener of watchers) listener();
    },
    watch(listener) {
      watchers.add(listener);
      return () => watchers.delete(listener);
    },
    flash(flash) {
      for (const listener of flashWatchers) listener(flash);
    },
    watchFlashes(listener) {
      flashWatchers.add(listener);
      return () => flashWatchers.delete(listener);
    },
  };
}

/** The text that the devices write now, or have written last. */
export const newest = ({ tale, turns }: State): Turn | null =>
  tale?.step === "writing" ? tale : (turns.at(-1) ?? tale);

/** The devices that run the model, in the order in which the light passes them. */
export function chain(devices: readonly Device[]): Device[] {
  return devices
    .filter((d) => d.job === "run" && d.layers && d.step !== "gone" && d.step !== "caught")
    .sort((a, b) => a.layers![0] - b.layers![0]);
}
