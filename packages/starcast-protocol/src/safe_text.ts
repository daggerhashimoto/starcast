/** Text for a terminal: without secret keys, and with paths that can be pasted into a shell. */

import { StrKey } from "@stellar/stellar-sdk";

/**
 * A Stellar secret key as a word of its own, or pasted more than once in a row. Upper or lower case, as
 * URLs change it, and also right after a colour code, which ends in a letter.
 */
const SECRET_KEY = /(?<=^|[^A-Z0-9]|\x1b\[[\d;]*m)(?:S[A-Z2-7]{55})+(?![A-Z0-9])/gi;
/** Every place in a longer word where a key may start. They can overlap. */
const MAYBE_KEY = /S(?=([A-D][A-Z2-7]{54}))/gi;

/**
 * Takes the secret keys out of any text. Those that a program was not asked for, such as one pasted in
 * place of an amount, would otherwise end up in the terminal's history and in logs.
 */
export function redactSecrets(text: string): string {
  let safe = text.replace(SECRET_KEY, "S…");
  for (const [first, rest] of safe.matchAll(MAYBE_KEY)) {
    const key = `${first}${rest}`;
    // With letters or digits around it, only the checksum tells a key from an address or a hash.
    if (StrKey.isValidEd25519SecretSeed(key.toUpperCase())) safe = safe.replaceAll(key, "S…");
  }
  return safe;
}

/** `value` as one word of a shell command, for the commands that are printed to be copied. */
export const shellQuote = (value: string) =>
  /^[\w.:/@%+=,-]+$/.test(value) ? value : `'${value.replaceAll("'", `'\\''`)}'`;
