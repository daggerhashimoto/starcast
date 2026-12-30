/**
 * Text for a terminal: without secret keys, and with paths that can be pasted into a shell.
 * `packages/starcast-protocol/src/safe_text.ts` holds the same for the node.
 */

import * as path from "node:path";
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
  let safe = text.replace(SECRET_KEY, "S…").replace(/sc(?:t_[a-f0-9]{24}_|[mih]_)[a-f0-9]{64}/g, "sc…");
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

/**
 * How to start this program again, for the commands that are printed: `starcast` if it was started by that
 * name and a shell finds it, or else `node` with its file, as in a checkout of the repository.
 */
export function programCommand(
  script = process.argv[1],
  cwd = process.cwd(),
  searchPath = process.env.PATH ?? "",
): string {
  if (!script) return "starcast";
  const dir = path.dirname(script);
  const isOnPath = searchPath.split(path.delimiter).some((entry) => path.isAbsolute(entry) && path.resolve(entry) === dir);
  // npm puts its `.bin` folders on the PATH only for what it runs itself.
  if (path.basename(script) === "starcast" && isOnPath && path.basename(dir) !== ".bin") return "starcast";
  const nearby = path.relative(cwd, script);
  return `node ${shellQuote(/^[\w@]/.test(nearby) ? nearby : script)}`;
}

/** How an error names an option that is not known. What does not look like a name is not repeated. */
export const optionText = (name: string, unnamed = "such option") =>
  /^[a-z][a-z0-9-]{0,39}$/.test(name) ? `option --${name}` : unnamed;
