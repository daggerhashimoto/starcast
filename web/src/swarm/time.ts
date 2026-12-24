/** How long everybody has. The contract counts in ledgers, and one ledger takes about five seconds. */

export interface Time {
  /** The newest ledger. */
  ledger(): number;
  /** Ledgers before an answer is final, and before money leaves the contract. */
  window: number;
  /** Ledgers for each step of a dispute. */
  turn: number;
}

/** For so many ledgers after its last signature a device can be made to show its work. Then it may go. */
const CALL = 60;
/** Turns until everybody has heard of the last accusation. */
const ECHO = 4;
/** Seconds that a ledger takes. */
const LEDGER = 5;
/** Bringing in weights from the browser's cache and checking them takes so many times as long as hashing them. */
const CHECKING = 3;

/**
 * The last ledger at which a device that signs now can be accused of staying silent. An answer to a contract
 * only counts after everybody had a `window` to look at it, so the device has to explain it for longer.
 */
export const answersUntil = ({ ledger, window }: Time, isAnswer: boolean) => ledger() + CALL + (isAnswer ? window : 0);

/** The least that the person asking takes. Some see a new ledger later than others. */
export const leastUntil = (time: Time, isAnswer: boolean) => answersUntil(time, isAnswer) - CALL / 2;

/** Whether nobody will ask any more about something that was signed with this `until`. */
export const isPast = ({ ledger, turn }: Time, until: number) => ledger() > until + ECHO * turn;

/**
 * MB of weights that a device can answer for. If somebody accuses it, it brings them in once more and takes one
 * position through them. That must not take longer than a quarter of a turn, because a phone may have to wake up
 * first. `hashing` is in MB per second.
 */
export const answerable = ({ turn }: Time, hashing: number) => ((hashing / CHECKING) * turn * LEDGER) / 4;
