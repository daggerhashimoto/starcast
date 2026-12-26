/**
 * How well `text` answers `query`, or null if it does not. Every word has to be found. A word at the
 * start of another counts most, then one inside of it, then its letters in order: `obsv` finds "Observatory".
 */
export function fuzzyScore(query: string, text: string): number | null {
  const haystack = text.toLowerCase();
  let score = 0;
  for (const word of query.toLowerCase().split(/\s+/).filter(Boolean)) {
    const at = haystack.indexOf(word);
    if (at >= 0) {
      const startsWord = at === 0 || /[^a-z0-9]/.test(haystack[at - 1]!);
      score += (startsWord ? 100 : 60) - Math.min(at, 40) / 2;
      continue;
    }
    if (word.length < 3) return null;
    const spread = lettersInOrder(word, haystack);
    if (spread === null) return null;
    score += 30 - spread;
  }
  return score;
}

/** Letters skipped on the way within a single word, as letters strewn over a sentence mean nothing. */
function lettersInOrder(word: string, haystack: string): number | null {
  let best: number | null = null;
  for (const candidate of haystack.split(/[^a-z0-9]+/)) {
    if (candidate[0] !== word[0]) continue;
    let at = -1;
    for (const letter of word) {
      at = candidate.indexOf(letter, at + 1);
      if (at < 0) break;
    }
    if (at >= 0 && (best === null || at + 1 - word.length < best)) best = at + 1 - word.length;
  }
  return best !== null && best <= 20 ? best : null;
}
