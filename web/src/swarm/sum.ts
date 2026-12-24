/** What a device has done for others in all its visits. The browser keeps it, because its worker starts from nothing. */

export interface Sum {
  words: number;
  /** Units. */
  earned: number;
}

const placeOf = (id: string) => `starcast.swarm.sum.${id}`;

export function readSum(id: string): Sum {
  try {
    const { words, earned } = JSON.parse(localStorage.getItem(placeOf(id)) ?? "{}");
    return { words: Number(words) || 0, earned: Number(earned) || 0 };
  } catch {
    return { words: 0, earned: 0 };
  }
}

export function keepSum(id: string, { words, earned }: Sum): void {
  try {
    localStorage.setItem(placeOf(id), JSON.stringify({ words, earned }));
  } catch {
    // Without storage, it counts from the last time the page was loaded.
  }
}
