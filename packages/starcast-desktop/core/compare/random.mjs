/** Random choices that are the same in every run. */

/** Mulberry32. */
export function makeRandom(seed) {
  let state = seed;
  const next = () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
  const below = (n) => Math.floor(next() * n);
  const bytes = (length) => Buffer.from(Array.from({ length }, () => below(256)));
  const pick = (items) => items[below(items.length)];
  return {
    below,
    bytes,
    pick,
    chance: (p) => next() < p,
    hex: (length) => bytes(length).toString("hex"),
    /** Mostly small, sometimes close to `max`. */
    integer: (max) => pick([0, 1, below(100), below(5_000), below(max), max, max - 1]),
    text: () => Array.from({ length: below(9) }, () => pick(CHARACTERS)).join(""),
  };
}

const CHARACTERS = [..."abcXYZ019 _-./:{}[]\"\\'"].concat(
  ["\n", "\r", "\t", "\b", "\f", "\0", "\x1f", "\x7f", "\x85", "\xa0", "\u2028", "\u2029", "\ufeff", "\ufffd", "\uffff"],
  ["é", "e\u0301", "ß", "İ", "ı", "Σ", "ς", "ﬁ", "中", "😀", "👩‍🚀", "\u{10ffff}", "\ud800", "\udc00", "\ud83d"],
);

const RAW = "@raw@";
/** Stands for JSON text that `JSON.stringify` would not write, such as `1.0`. */
export const raw = (text) => `${RAW}${text}${RAW}`;
export const toText = (value) =>
  JSON.stringify(value).replace(new RegExp(`"${RAW}(.*?)${RAW}"`, "g"), (_, text) => text.replace(/\\(.)/g, "$1"));

/** What a field may hold that it should not. */
const ODD = [null, true, false, 0, 1, -1, 2, "", "0", "1", "a", "auto", "text", [], {}, [null], { a: 1 }, 1.5, 2 ** 53, 2 ** 53 - 1]
  .concat(["1.0", "1e0", "10e-1", "-0", "-0.0", "0.0", "1e400", "-1e400", "1e-400", "9007199254740993", "4294967296"].map(raw))
  .concat(["2.0000000000000001", "1E+2", "123456789012345678901234567890", "0.1", "5e-324", "1.7976931348623157e308"].map(raw))
  .concat(["01", "-1", "+1", " 1", "1 ", "1.0", "1e3", "0x1", "٣", "18446744073709551615", "18446744073709551616"])
  .concat(["170141183460469231731687303715884105727", "170141183460469231731687303715884105728", "9".repeat(39), "9".repeat(40)])
  .concat(["\ud800", "a\udc00", "\ufeff", "é", "A".repeat(64), "0".repeat(64), "f".repeat(64), "f".repeat(128), "x".repeat(300)]);

const paths = (value, path = []) => {
  if (typeof value !== "object" || value === null) return [path];
  return [path, ...Object.keys(value).flatMap((key) => paths(value[key], [...path, key]))];
};

/** Breaks a JSON value in one or two places, or leaves it alone, and returns its text. */
export function damage(random, value) {
  let copy = structuredClone(value);
  for (let i = random.pick([0, 1, 1, 1, 2]); i > 0; i--) {
    const path = random.pick(paths(copy));
    const key = path.pop();
    if (key === undefined) {
      if (random.chance(0.1)) copy = random.pick(ODD);
      continue;
    }
    const parent = path.reduce((at, step) => at[step], copy);
    const old = parent[key];
    const change = random.below(9);
    if (change === 0 && Array.isArray(parent)) parent.splice(key, 1);
    else if (change === 0) delete parent[key];
    else if (change === 1 && !Array.isArray(parent)) parent[random.pick(["zz", "10", "2", "__proto__x", key.toUpperCase()])] = old;
    else if (change === 2 && Array.isArray(parent)) parent.push(old);
    else if (change === 3 && typeof old === "string" && !old.startsWith(RAW)) parent[key] = changeText(random, old);
    else if (change === 4 && Number.isSafeInteger(old)) parent[key] = random.pick([old + 1, -old, String(old), old + 0.5, raw(`${old}.0`), raw(`${old}e0`)]);
    else if (change === 5) parent[key] = random.text();
    else parent[key] = random.pick(ODD);
  }
  const text = toText(copy);
  // Of two members with one name the later one counts, but in the place of the first.
  if (random.chance(0.05) && text.startsWith("{") && text !== "{}") {
    const name = random.pick(Object.keys(copy));
    return `${text.slice(0, -1)},${toText(name)}:${toText(random.pick(ODD))}}`;
  }
  if (random.chance(0.03)) return ` \n\t${text.replace(/,/g, " ,\r")} `.replace(/[\r\n]/g, " ");
  return text;
}

export function changeText(random, text) {
  if (text === "") return random.text();
  const at = random.below(text.length);
  const other = random.pick([...'0123456789abcdefABCDEF+/=-_ .:"', "é", "\u212a"]);
  return random.pick([
    text.slice(0, at) + other + text.slice(at + 1),
    text.slice(0, at) + other + text.slice(at),
    text.slice(0, at) + text.slice(at + 1),
    text.toUpperCase(),
    `${text}=`,
    ` ${text}`,
    `${text}\n`,
  ]);
}

export const chunksOf = (random, bytes) => {
  const chunks = [];
  for (let at = 0; at < bytes.length; ) {
    const length = random.pick([1, 2, 7, 64, 1_000, bytes.length]);
    chunks.push(Buffer.from(bytes.subarray(at, at + length)).toString("hex"));
    at += length;
  }
  return chunks;
};
