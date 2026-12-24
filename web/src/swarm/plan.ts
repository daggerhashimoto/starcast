/** Spreads a model over the devices that are there. */

/** What a device can do. */
export interface Hand {
  id: string;
  /** Bytes of the model that it can hold. */
  room: number;
  /** Bytes of the model that it can work through in a second. */
  speed: number;
  /** Seconds that a message takes there and back. */
  way?: number;
  /** It belongs to the person who asks, so its work can do without a check. */
  isOwn?: boolean;
}

/** How big the parts of a model are, in bytes. */
export interface Parts {
  layers: readonly number[];
  /** What only the first slice needs: a row for every word. It takes room, but hardly any work. */
  first: number;
  /** What only the last slice needs, to name the next word. */
  last: number;
}

export interface Plan {
  /** Where the model is cut: 0, the first layer of every other slice, and the number of layers. */
  cuts: number[];
  /** The devices of every slice. The first one leads, the others run the same work to check it. */
  seats: string[][];
  /** What one word takes, until it is there and until it is checked. */
  seconds: number;
}

/** A part of a model: bytes to hold, and bytes to work through for every word. */
interface Slice {
  bytes: number;
  work: number;
}

/** More slices than this would only make the way of a word longer. */
const MOST = 8;
/** So many seconds for a word are quick enough. */
const QUICK = 0.15;
/** A model that needs longer than this for a word is too slow to be of use, in seconds. */
export const SLOW = 0.4;
/** Whoever needs longer than this for a single layer would hold up everybody else, in seconds. */
const LAYER = QUICK / 5;

/**
 * The plan with the most slices that is quick, or else the quickest one. `null` if the devices cannot
 * hold the model, or if nobody could check what a stranger does.
 *
 * Strangers lead the slices if there are more devices than slices, and somebody's own devices check them.
 */
export function plan(parts: Parts, hands: readonly Hand[]): Plan | null {
  const layer = Math.max(...parts.layers);
  const useful = hands.filter(({ room, speed }) => room >= layer && speed * LAYER >= layer);
  const room = useful.reduce((sum, { room }) => sum + room, 0);
  if (room < slice(parts, 0, parts.layers.length).bytes) return null;
  const bySpeed = [...useful].sort((a, b) => b.speed - a.speed);
  const byRoom = [...useful].sort((a, b) => b.room - a.room);
  const strangersFirst = [...bySpeed].sort((a, b) => Number(!!a.isOwn) - Number(!!b.isOwn));
  const tried = new Set<string>();
  let best: Plan | null = null;
  for (let count = Math.min(MOST, useful.length, parts.layers.length); count > 0; count--) {
    for (const order of [strangersFirst, bySpeed, byRoom]) {
      const chosen = bySpeed.filter((hand) => order.indexOf(hand) < count);
      const names = String(chosen.map(({ id }) => id));
      if (tried.has(names)) continue;
      tried.add(names);
      const found = spread(parts, chosen, useful);
      if (found && found.seconds <= QUICK) return found;
      if (found && !(best && best.seconds <= found.seconds)) best = found;
    }
  }
  if (best && best.seconds <= SLOW) return best;
  // Nobody checks a device that does everything alone, so it only does if the others would take too long.
  const single = alone(parts, bySpeed, hands);
  return single && !(best && best.seconds <= single.seconds) ? single : best;
}

/**
 * The quickest device that can do everything without a check. That may only be a stranger if the person
 * asking has no device.
 */
function alone(parts: Parts, bySpeed: readonly Hand[], hands: readonly Hand[]): Plan | null {
  const all = slice(parts, 0, parts.layers.length);
  const hasOwn = hands.some(({ isOwn }) => isOwn);
  const hand = bySpeed.find(({ room, isOwn }) => room >= all.bytes && (isOwn || !hasOwn));
  if (!hand) return null;
  return { cuts: [0, parts.layers.length], seats: [[hand.id]], seconds: all.work / hand.speed + (hand.way ?? 0) };
}

/** Who runs which slice, and how long that takes each of them for a word. Devices go by their places in `hands`. */
class Crew {
  readonly seats: number[][];
  readonly #hands: readonly Hand[];
  readonly #slices: readonly Slice[];
  readonly #free: number[];
  readonly #busy: number[];
  /** The places that were given before, by slice. Nobody has to leave those. */
  readonly #given: number[];

  constructor(hands: readonly Hand[], slices: readonly Slice[], seats: readonly (readonly number[])[]) {
    this.#hands = hands;
    this.#slices = slices;
    this.seats = slices.map(() => []);
    this.#free = hands.map(({ room }) => room);
    this.#busy = hands.map(() => 0);
    seats.forEach((hands, i) => hands.forEach((hand) => this.seat(i, hand)));
    this.#given = this.seats.map(({ length }) => length);
  }

  seat(i: number, hand: number): void {
    this.seats[i].push(hand);
    this.#free[hand] -= this.#slices[i].bytes;
    this.#busy[hand] = this.#with(hand, i);
  }

  /** Takes the last device of a slice out again. */
  #unseat(i: number): number {
    const hand = this.seats[i].pop()!;
    this.#free[hand] += this.#slices[i].bytes;
    // Added up anew, because taking something away again can leave a tiny rest.
    this.#busy[hand] = 0;
    this.seats.forEach((seats, n) => seats.includes(hand) && (this.#busy[hand] = this.#with(hand, n)));
    return hand;
  }

  /**
   * Finds a device for a slice, if need be by giving to somebody else what it has already. Three devices
   * that lead a slice each and check another one only fit in a ring.
   */
  #place(i: number): boolean {
    const hand = this.#find(i);
    if (hand !== null) this.seat(i, hand);
    return hand !== null || this.seats.some((seats, other) => other !== i && seats.length > this.#given[other] && this.#swap(i, other));
  }

  #swap(i: number, other: number): boolean {
    const hand = this.#unseat(other);
    if (this.#free[hand] >= this.#slices[i].bytes && !this.seats[i].includes(hand)) {
      this.seat(i, hand);
      const next = this.#find(other);
      if (next !== null) this.seat(other, next);
      if (next !== null) return true;
      this.#unseat(i);
    }
    this.seat(other, hand);
    return false;
  }

  /** Seconds that a device would work for every word if it got slice `i` as well. */
  #with(hand: number, i: number): number {
    return this.#busy[hand] + this.#slices[i].work / this.#hands[hand].speed;
  }

  /** Seconds until all of these devices are done with a word. */
  busy(hands: readonly number[] = this.#hands.map((_, hand) => hand)): number {
    return hands.reduce((most, hand) => Math.max(most, this.#busy[hand]), 0);
  }

  /** The least room that one of these devices has left. */
  room(hands: readonly number[] = this.#hands.map((_, hand) => hand)): number {
    return hands.reduce((least, hand) => Math.min(least, this.#free[hand]), Infinity);
  }

  /** Whether everybody has room for what it holds. */
  get fits(): boolean {
    return this.#free.every((free) => free >= 0);
  }

  /** How many slices only strangers run. */
  get strange(): number {
    return this.seats.filter((hands) => !hands.some((hand) => this.#hands[hand].isOwn)).length;
  }

  /** What one word takes: until it went through all slices, and until two devices are done with each of them. */
  get seconds(): number {
    let [first, second] = [0, 0];
    this.seats.forEach((hands, i) => {
      const quickest = hands.map((hand) => {
        const { speed, way = 0 } = this.#hands[hand];
        return this.#slices[i].work / speed + way;
      });
      const busy = hands.map((hand) => this.#busy[hand]).sort((a, b) => a - b);
      first += Math.min(...quickest);
      second = Math.max(second, busy[1] ?? busy[0]);
    });
    return Math.max(first, second);
  }

  /**
   * Whoever has the least to do of those who have room for a slice and do not run it yet. Nobody knows who
   * strangers are, and two of them can be one person. So somebody's own device is better, if there is none.
   */
  #find(i: number, most = Infinity): number | null {
    const wantsOwn = !this.seats[i].some((hand) => this.#hands[hand].isOwn);
    let best: { hand: number; isOwn: boolean; busy: number } | null = null;
    for (let hand = 0; hand < this.#hands.length; hand++) {
      if (this.#free[hand] < this.#slices[i].bytes || this.seats[i].includes(hand)) continue;
      const [isOwn, busy] = [!!this.#hands[hand].isOwn, this.#with(hand, i)];
      if (busy > most) continue;
      const isBetter = !best || (wantsOwn && isOwn !== best.isOwn ? isOwn : busy < best.busy);
      if (isBetter) best = { hand, isOwn, busy };
    }
    return best && best.hand;
  }

  /**
   * Whether a slice needs another device. Two should run it, but one is enough if it belongs to the person
   * asking. If all of them do, they check each other as well, because that is what a swarm is about.
   */
  #needsMore(i: number): boolean {
    const hands = this.seats[i];
    if (hands.length !== 1) return hands.length === 0;
    const isOwn = (hand: number) => this.#hands[hand].isOwn;
    return !isOwn(hands[0]) || this.seats.every(([lead]) => lead === undefined || isOwn(lead));
  }

  /** Finds devices for all slices that need more, the biggest first. False if nobody has room for one. */
  hire(): boolean {
    const order = this.#slices.map((_, i) => i).sort((a, b) => this.#slices[b].bytes - this.#slices[a].bytes);
    for (const count of [0, 1]) {
      for (const i of order) {
        if (this.seats[i].length !== count || !this.#needsMore(i)) continue;
        if (!this.#place(i)) return false;
      }
    }
    return true;
  }

  /** Gives work to whoever has time for it. Nobody has to wait for that. */
  use(): void {
    const { seconds } = this;
    const fewest = () => this.#slices.map((_, i) => i).sort((a, b) => this.seats[a].length - this.seats[b].length);
    for (const i of fewest()) {
      const hand = this.seats[i].length < 2 ? this.#find(i, seconds) : null;
      if (hand !== null) this.seat(i, hand);
    }
    for (let hand = 0; hand < this.#hands.length; hand++) {
      if (this.#busy[hand] > 0) continue;
      // The first two to sign for a word are enough, so a third one may be slow.
      const i = fewest().find((i) => {
        const isQuick = this.seats[i].length > 1 || this.#with(hand, i) <= seconds;
        return isQuick && this.#slices[i].bytes <= this.#free[hand];
      });
      if (i !== undefined) this.seat(i, hand);
    }
  }
}

/**
 * Has these devices lead a slice each. The others, and they too, check what somebody else does. Whoever is
 * quick gets more to do, unless there is so little room that this leaves no place for some of the layers.
 */
const spread = (parts: Parts, chosen: readonly Hand[], hands: readonly Hand[]): Plan | null =>
  fill(parts, chosen, hands, (crew, seats) => crew.busy(seats)) ??
  fill(parts, chosen, hands, (crew, seats) => -crew.room(seats));

/** `load` says how much there is on these devices, or on the one that has the most. */
function fill(
  parts: Parts,
  chosen: readonly Hand[],
  hands: readonly Hand[],
  load: (crew: Crew, seats?: readonly number[]) => number,
): Plan | null {
  const layer = Math.max(...parts.layers);
  const leads = inLine(parts, chosen);
  if (!leads) return null;
  const size = (i: number, layers: number): Slice => {
    const work = layers * layer + (i === leads.length - 1 ? parts.last : 0);
    return { work, bytes: work + (i === 0 ? parts.first : 0) };
  };
  const places = leads.map((lead) => [hands.indexOf(lead)]);
  const hire = (counts: readonly number[]) => {
    const crew = new Crew(hands, counts.map((layers, i) => size(i, layers)), places);
    return crew.fits && crew.hire() ? crew : null;
  };
  // Everybody starts with one layer. Each of the others goes where it does the least harm.
  let counts = leads.map(() => 1);
  let crew = hire(counts);
  for (let left = parts.layers.length - leads.length; crew && left > 0; left--) {
    let best: { counts: number[]; crew: Crew; harm: number[] } | null = null;
    for (let i = 0; i < leads.length; i++) {
      const more = counts.map((layers, n) => (n === i ? layers + 1 : layers));
      const crew = hire(more);
      if (!crew) continue;
      // Slices that only strangers run, the load of everybody, and of those who run this slice.
      const harm = [crew.strange, load(crew), load(crew, crew.seats[i])];
      if (!best || isLess(harm, best.harm)) best = { counts: more, crew, harm };
    }
    crew = best?.crew ?? null;
    counts = best?.counts ?? counts;
  }
  if (!crew) return null;
  crew.use();
  const cuts = [0];
  for (const layers of counts) cuts.push(cuts.at(-1)! + layers);
  return { cuts, seats: crew.seats.map((all) => all.map((hand) => hands[hand].id)), seconds: crew.seconds };
}

/** Compares two lists by their first numbers that are not the same. */
function isLess(a: readonly number[], b: readonly number[]): boolean {
  const i = a.findIndex((one, i) => one !== b[i]);
  return i >= 0 && a[i] < b[i];
}

/** The devices in the order of their slices. The last slice has the most work, and the first one needs a lot of room. */
function inLine({ first, last }: Parts, hands: readonly Hand[]): Hand[] | null {
  if (hands.length === 1) return [...hands];
  const end = hands.filter(({ room }) => room > last).sort((a, b) => b.speed - a.speed)[0];
  const others = hands.filter((hand) => hand !== end).sort((a, b) => b.room - a.room);
  return end && others[0].room > first ? [...others, end] : null;
}

/**
 * Finds work for devices that have time, in a model that is spread already: every slice should have two of
 * them. Returns the new ones for every slice.
 */
export function mend(parts: Parts, cuts: readonly number[], seats: readonly string[][], hands: readonly Hand[]): string[][] {
  const slices = seats.map((_, i) => slice(parts, cuts[i], cuts[i + 1]));
  const before = seats.map((ids) => ids.map((id) => hands.findIndex((hand) => hand.id === id)).filter((hand) => hand >= 0));
  const crew = new Crew(hands, slices, before);
  crew.hire();
  crew.use();
  return crew.seats.map((all, i) => all.slice(before[i].length).map((hand) => hands[hand].id));
}

/** What layers `lo` to `hi` need. */
export function slice(parts: Parts, lo: number, hi: number): Slice {
  const layers = parts.layers.slice(lo, hi).reduce((sum, bytes) => sum + bytes, 0);
  const work = layers + (hi === parts.layers.length ? parts.last : 0);
  return { work, bytes: work + (lo === 0 ? parts.first : 0) };
}

/** How many more devices like `one` it takes. `null` if no number is enough. */
export function missing(parts: Parts, hands: readonly Hand[], one: Omit<Hand, "id">): number | null {
  for (let more = 0; more <= 32; more++) {
    const others = Array.from({ length: more }, (_, i): Hand => ({ ...one, id: `more ${i}` }));
    if (plan(parts, [...hands, ...others])) return more;
  }
  return null;
}
