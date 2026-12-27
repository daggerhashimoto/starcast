/** Reads secrets from files that nobody else can read. */

import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import { shellQuote } from "./safe_text.js";

/**
 * The text of a file that only its owner can read. What is checked is the file that was opened, and not
 * its name, which could stand for another file a moment later.
 */
export function readPrivateFile(path: string): string {
  // Without O_NONBLOCK, a pipe would be waited for until somebody writes to it.
  const file = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(file);
    if (!stat.isFile()) throw new Error(`${path} is not a file`);
    if ((stat.mode & 0o077) !== 0) {
      throw new Error(`${path} can be read by other users; run: chmod 600 ${shellQuote(path)}`);
    }
    return readFileSync(file, "utf8");
  } finally {
    closeSync(file);
  }
}
