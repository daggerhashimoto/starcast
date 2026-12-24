/**
 * Which tokens could be a part of a word, and how to write a text without them.
 *
 * A player can go around our page and send any tokens to the contract, for example "mar", "ig" and "old".
 * Together they are the word itself, so some tokens have to be forbidden. This finds a few that are enough.
 *
 * Pick one letter of the word. In every way to write the word, one token has this letter, and whatever else
 * that token has must match the letters around it. So it is enough to forbid all tokens that match the word
 * around this one letter. For the "g" of "marigold" these are "ig", "go" or "gold", but not " big" or " good".
 *
 * That is only true if no letter can be put together from two tokens. Rare characters are cut into bytes, so
 * tokens that start inside of a character are forbidden in every dare.
 */
import type { KnownModel } from "../models/catalog.ts";
import type { Tokenizer } from "../models/tokenizer.ts";

/** A model and its words. */
export interface Speaker {
  model: KnownModel;
  tokenizer: Tokenizer;
}

/** The first and the last token that stand for text. The others are control tokens. */
const PLAIN: Record<KnownModel["chat"], readonly [first: number, last: number]> = {
  story: [3, 511],
  smollm2: [17, 49151],
  minicpm5: [22, 130071],
};

/** What stands in place of a character of which a part is missing. */
const BROKEN = "\ufffd";

// ---------------------------------------------------------------- letters

/** Stands for a small L and a big i, which look the same in most fonts. */
const STROKE = "ı";

/**
 * Letters that people take for a Latin one. Accents and wide, round or bold letters are not in here, because
 * Unicode knows what they are made of. A small letter can look like another one than its capital.
 */
const ALIKE = new Map(
  Object.entries({
    a: "аАαΑɑ",
    b: "ЬьВвΒβБ",
    c: "сСϲ¢",
    d: "đĐðÐԁ",
    e: "еЕΕҽ",
    g: "ɡ",
    h: "НһҺΗ",
    i: "і¡",
    [STROKE]: "IlІιΙıɪł|ǀ│।\u0627\u05d5",
    j: "јЈ",
    k: "кКκΚ",
    l: "Ł",
    m: "мМΜ",
    n: "ηΝŋпո",
    o: "оОοΟσøØθө०〇\u0647\u0629\u06d5",
    p: "рРρΡþ",
    q: "ԛ",
    r: "гɾ",
    s: "ѕЅ",
    t: "тТτΤ",
    u: "υսμ",
    v: "νѵ",
    w: "шШωԝ",
    x: "хХχΧ×",
    y: "уУγΥү¥丫",
    z: "Ζ",
    ae: "æÆ",
    oe: "œŒ",
    oo: "∞",
    [`${STROKE}o`]: "Юю",
    [`b${STROKE}`]: "Ыы",
  }).flatMap(([letter, others]) => Array.from(others, (other) => [other, letter] as const)),
);

/** Stands for everything between words: anything but a letter or a digit. */
const EDGE = " ";

const folded = new Map<string, string>();

/** A character as the letters that people read. It is nothing if they do not see it. */
function foldOne(character: string): string {
  let known = folded.get(character);
  if (known === undefined) {
    const looks = Array.from(character.normalize("NFKD"), (part) => ALIKE.get(part) ?? part.toUpperCase().toLowerCase());
    const seen = looks.join("").replace(/[\p{M}\p{Default_Ignorable_Code_Point}]|(?!\s)\p{Cc}/gu, "");
    known = seen.replace(/[^\p{L}\p{N}]/gu, EDGE);
    folded.set(character, known);
  }
  return known;
}

/**
 * The letters and digits of a text, without everything that does not change how it is read: capitals, accents,
 * and letters of other alphabets that look the same.
 *
 * Every character is looked at on its own, so the letters of a text are those of its tokens in a row.
 */
function fold(text: string): string {
  let all = "";
  for (const character of text) all += foldOne(character);
  return all;
}

/** A word to look for: what people take for its first letter, small or big, then for its second, and so on. */
type Word = readonly string[];

function wordOf(typed: string): Word {
  const [small, big] = [fold(typed.toLowerCase()), fold(typed.toUpperCase())];
  return Array.from({ length: small.length }, (_, i) => {
    const looks = small.length === big.length ? small[i] + big[i] : small[i];
    // A digit can stand for a letter. The other way round, nobody could write "I" if the goal is "10".
    return looks + (looks.includes(STROKE) ? "1" : "") + (looks.includes("o") ? "0" : "");
  });
}

/** Whether some letters are those of a word that begins at place `at`, as far as both reach. */
function matches(letters: string, word: Word, at: number): boolean {
  const end = Math.min(word.length, letters.length - at);
  for (let i = Math.max(0, -at); i < end; i++) if (!word[i].includes(letters[at + i])) return false;
  return true;
}

/** How often people can read a word in a text, alone or in a longer word. */
export function timesIn(typed: string, text: string): number {
  const [word, letters] = [wordOf(typed), fold(text)];
  let times = 0;
  for (let at = 0; at <= letters.length - word.length; at++) if (matches(letters, word, at)) times++;
  return times;
}

export const isIn = (typed: string, text: string): boolean => timesIn(typed, text) > 0;

/**
 * Whether a word only looks like another one, because of a big i in it ("marigoId"), a digit ("g0ld"), or
 * letters of another alphabet. The AI would not say it, and nobody could see why.
 */
export function isDisguised(word: string): boolean {
  const isForeign = /[^\p{Script=Latin}\p{Script=Common}\p{Script=Inherited}]/u.test(word);
  const looksLatin = /\p{Script=Latin}/u.test(word) || /^[a-zı\d]+$/.test(fold(word));
  return /\p{Ll}I|\p{L}[01](?!\d)/u.test(word) || (isForeign && looksLatin);
}

/** What can stand at the end of a word that is still the same: nothing, or a plural. */
export const endingsOf = (typed: string): string[] => (/([sxzo]|[cs]h)$/i.test(typed) ? ["", "s", "es"] : ["", "s"]);

// ---------------------------------------------------------------- tokens

export interface Vocabulary {
  first: number;
  last: number;
  /** What every token says, and null if players may never use it. */
  texts: readonly (string | null)[];
  /** The same, folded. */
  letters: readonly string[];
  /** The token for a text. */
  tokens: ReadonlyMap<string, number>;
  /** Length of the longest text in there. */
  longest: number;
}

const known = new WeakMap<Tokenizer, Vocabulary>();

/** Reads all tokens of a model. That takes a moment, but only the first time. */
export function vocabularyOf({ model, tokenizer }: Speaker): Vocabulary {
  let vocabulary = known.get(tokenizer);
  if (!vocabulary) {
    const [first, last] = PLAIN[model.chat];
    const decoder = tokenizer.decoder();
    const texts: (string | null)[] = Array.from({ length: first }, () => null);
    const tokens = new Map<string, number>();
    for (let token = first; token <= last; token++) {
      const [whole, rest] = [decoder.push(token), decoder.end()];
      const text = whole + rest;
      // Half a character at the end does no harm. Without a token for the other half it stays broken.
      texts.push(text === "" || whole.startsWith(BROKEN) ? null : text);
      if (!text.includes(BROKEN)) tokens.set(text, token);
    }
    const letters = texts.map((text) => fold(text ?? ""));
    let longest = 0;
    for (const text of tokens.keys()) longest = Math.max(longest, text.length);
    vocabulary = { first, last, texts, letters, tokens, longest };
    known.set(tokenizer, vocabulary);
  }
  return vocabulary;
}

/**
 * For every letter of one word of a goal the tokens that match the word around it.
 *
 * Nobody can hide a word in a longer one, such as "marigoldy". But a short word is in too many others: with
 * "hat" as the goal nobody could write "that". So a token that has all of a longer word stays allowed then,
 * unless it could be a part of the whole goal. Some people write "hotdog" for "hot dog".
 */
function tokensAround({ first, last, texts, letters }: Vocabulary, words: readonly string[], chosen: number): number[][] {
  const word = wordOf(words[chosen]);
  const around: number[][] = word.map(() => []);
  const endings = endingsOf(words[chosen]);
  const goal = wordOf(words.join(""));
  const start = wordOf(words.slice(0, chosen).join("")).length;
  const isOther = (own: string, at: number) => {
    const end = at + word.length;
    if (word.length > 3 || at < 1 || end > own.length) return false;
    const isAlone = own[at - 1] === EDGE && endings.includes(own.slice(end).split(EDGE)[0]);
    return !isAlone && !(words.length > 1 && matches(own, goal, at - start));
  };
  for (let token = first; token <= last; token++) {
    if (texts[token] === null) continue;
    const own = letters[token];
    for (let at = 1 - word.length; at < own.length; at++) {
      if (!matches(own, word, at) || isOther(own, at)) continue;
      const end = Math.min(word.length, own.length - at);
      for (let i = Math.max(0, -at); i < end; i++) if (around[i].at(-1) !== token) around[i].push(token);
    }
  }
  return around;
}

/** A word, and the tokens that nobody may use so that it cannot be written. */
export interface Ban {
  word: string;
  tokens: readonly number[];
}

/** All ways to make one word of a goal impossible: one for each of its letters. */
export function bansFor(vocabulary: Vocabulary, words: readonly string[]): Ban[] {
  return words.flatMap((word, i) => tokensAround(vocabulary, words, i).map((tokens) => ({ word, tokens })));
}

/** Most gaps between the allowed tokens. The contract keeps all of them, 28 bytes each, and has 64 KB for a dare. */
const GAPS = 1900;

/** The ban that gets least in the way of players. Null if every one of them is too long for the contract. */
export function mildest(vocabulary: Vocabulary, bans: readonly Ban[]): Ban | null {
  let best: Ban | null = null;
  let least = Infinity;
  for (const ban of bans) {
    const gaps = ban.tokens.filter((token, i) => ban.tokens[i - 1] !== token - 1).length;
    // Of two that are nearly as good, the shorter one is cheaper to keep.
    const price = gaps > GAPS ? Infinity : priceOf(vocabulary, ban.tokens) + gaps * 3e-6;
    if (price < least) [best, least] = [ban, price];
  }
  return best;
}

/**
 * How many texts players lose without some tokens. After the 256 bytes a model has its tokens in the order in
 * which it learned them, the most common ones first. What hurts is a common word that cannot be put together
 * from other tokens either. All numbers in here were chosen with 10,000 sentences and 234 words.
 */
function priceOf(vocabulary: Vocabulary, tokens: readonly number[]): number {
  const banned = new Set(tokens);
  const isAllowed = (token: number) => !banned.has(token);
  let price = 0;
  for (const token of tokens) {
    const rank = token - vocabulary.first - 256;
    const isWord = /^( [^ ]|\d$)/.test(vocabulary.letters[token]);
    const isLost = isWord && !spell(vocabulary, isAllowed, vocabulary.texts[token] ?? "");
    price += (isLost ? 1 : 0.01) / ((rank < 0 ? 250 : rank) + 30);
  }
  return price;
}

export type Range = readonly [first: number, last: number];

/** What is left for players: the first and the last token of every range between the forbidden ones. */
export function rangesWithout({ first, last, texts }: Vocabulary, tokens: readonly number[]): Range[] {
  const banned = new Set(tokens);
  const ranges: [number, number][] = [];
  for (let token = first; token <= last; token++) {
    if (texts[token] === null || banned.has(token)) continue;
    const range = ranges.at(-1);
    if (range?.[1] === token - 1) range[1] = token;
    else ranges.push([token, token]);
  }
  return ranges;
}

/** Writes a text with as few tokens as possible, without the forbidden ones. Null if there is no way. */
export function spell(vocabulary: Vocabulary, isAllowed: (token: number) => boolean, text: string): number[] | null {
  /** The best way to write the text up to a place: how many tokens it takes, and the last of them. */
  const ways: { count: number; token: number; from: number }[] = [{ count: 0, token: -1, from: 0 }];
  for (let to = 1; to <= text.length; to++) {
    for (let from = Math.max(0, to - vocabulary.longest); from < to; from++) {
      const count = (ways[from]?.count ?? Infinity) + 1;
      if (count >= (ways[to]?.count ?? Infinity)) continue;
      const token = vocabulary.tokens.get(text.slice(from, to));
      if (token !== undefined && isAllowed(token)) ways[to] = { count, token, from };
    }
  }
  if (!ways[text.length]) return null;
  const tokens: number[] = [];
  for (let at = text.length; at > 0; at = ways[at].from) tokens.unshift(ways[at].token);
  return tokens;
}
