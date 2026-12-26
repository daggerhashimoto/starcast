/**
 * Text for a terminal: without secret keys, and with paths that can be pasted into a shell.
 * `packages/starcast-protocol/src/safe_text.ts` holds the same for the node.
 */

/**
 * A Stellar secret key in any text. Those that a program was not asked for, such as one pasted in place
 * of an amount, would otherwise end up in the terminal's history and in logs. Upper or lower case, as
 * URLs change it, and also right after a colour code, which ends in a letter.
 */
const SECRET_KEY = /(?<=^|[^A-Z0-9]|\x1b\[[\d;]*m)S[A-Z2-7]{55}(?![A-Z0-9])/gi;

export const redactSecrets = (text: string) => text.replace(SECRET_KEY, "S…");

/** `value` as one word of a shell command, for the commands that are printed to be copied. */
export const shellQuote = (value: string) =>
  /^[\w.:/@%+=,-]+$/.test(value) ? value : `'${value.replaceAll("'", `'\\''`)}'`;

/** How an error names an option that is not known. What does not look like a name is not repeated. */
export const optionText = (name: string, unnamed = "such option") =>
  /^[a-z][a-z0-9-]{0,39}$/.test(name) ? `option --${name}` : unnamed;
