/** The newest lines of the proxy and the seller node. They are kept in memory only. */

import { redactSecrets } from "@starcast/protocol";
import type { LogLine, LogSource } from "../shared/contract.js";

const MAX_LINES = 1_000;
const MAX_LINE_LENGTH = 2_000;

export class Logs {
  readonly #lines: Record<LogSource, LogLine[]> = { proxy: [], seller: [] };

  constructor(private readonly onLine: (line: LogLine) => void) {}

  add(source: LogSource, text: string): void {
    const line = { source, at: Date.now(), text: redactSecrets(text).slice(0, MAX_LINE_LENGTH) };
    const lines = this.#lines[source];
    lines.push(line);
    if (lines.length > MAX_LINES) lines.shift();
    this.onLine(line);
  }

  read(source: LogSource): LogLine[] {
    return [...this.#lines[source]];
  }
}
