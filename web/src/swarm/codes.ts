/**
 * The code that a page shows to phones. It says more than the link: how to reach this device inside its own
 * network, and the secret of a gift. So the first phone that scans it is in after a single post. Then the
 * next code takes its place, and the old one lets others in like the link does.
 */
import type { Chain } from "./chain/chain.ts";
import { SECRET, fillGift, hasGifts } from "./gift.ts";
import type { Shown } from "./link/meet.ts";
import { type Room, inviteLink } from "./link/room.ts";
import { Attempt } from "./link/rtc.ts";

/** Somebody may have scanned the code just before it was hidden. It works for so long after that, in ms. */
const STAYS = 120_000;

export class Codes {
  readonly #chain: Chain;
  readonly #room: Room;
  readonly #base: string;
  readonly #onchange: (code: string | null) => void;
  /** What the code shows. */
  #shown: Shown | null = null;
  /** The secret in it. It stays the same until a phone has come with it. */
  #gift: Uint8Array | null = null;
  #isVisible = false;
  #isBusy = false;
  #timer: ReturnType<typeof setTimeout> | undefined;

  /** `onchange` gets the text of the code, or null while there is none for a moment. `base` is the address of the page. */
  constructor(chain: Chain, room: Room, base: string, onchange: (code: string | null) => void) {
    this.#chain = chain;
    this.#room = room;
    this.#base = base;
    this.#onchange = onchange;
    onchange(inviteLink(room, base));
  }

  /** The code comes into view, or is gone. */
  show(on: boolean): void {
    this.#isVisible = on;
    clearTimeout(this.#timer);
    if (!on) this.#timer = setTimeout(() => this.#forget(), STAYS);
    else if (hasGifts(this.#chain) && !this.#shown && !this.#isBusy) {
      this.#onchange(null);
      void this.#renew();
    }
  }

  /** Gives away the connection that a code has shown, once. See `HostOptions.takeShown`. */
  take(name: string): Shown | null {
    const shown = this.#shown;
    if (shown?.description.name !== name) return null;
    this.#shown = this.#gift = null;
    if (this.#isVisible) void this.#renew();
    return shown;
  }

  async #renew(): Promise<void> {
    this.#isBusy = true;
    let attempt: Attempt | null = null;
    try {
      attempt = new Attempt();
      const description = await attempt.describe();
      const gift = (this.#gift ??= this.#fill());
      this.#shown = { attempt, description };
      this.#onchange(inviteLink(this.#room, this.#base, { gift, shown: description }));
    } catch (error) {
      attempt?.close();
      console.warn("The code only says what the link does:", error);
      this.#onchange(inviteLink(this.#room, this.#base));
    } finally {
      this.#isBusy = false;
    }
  }

  /** A new gift. The code does not wait for it, because a phone also gets in without one. */
  #fill(): Uint8Array {
    const secret = crypto.getRandomValues(new Uint8Array(SECRET));
    fillGift(this.#chain, secret).catch((error: unknown) => {
      console.warn("There is no gift in the code:", error);
      if (this.#gift === secret) this.#gift = null;
    });
    return secret;
  }

  #forget(): void {
    this.#shown?.attempt.close();
    this.#shown = null;
  }
}
