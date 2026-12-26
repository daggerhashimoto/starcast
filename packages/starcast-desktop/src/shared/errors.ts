import type { DesktopErrorCode, DesktopFailure } from "./contract.js";

/** The one error whose message reaches the page. Any other is replaced by a general one. */
export class DesktopError extends Error {
  override readonly name = "DesktopError";

  constructor(
    readonly code: DesktopErrorCode,
    message: string,
  ) {
    super(message);
  }

  toFailure(): DesktopFailure {
    return { code: this.code, message: this.message };
  }
}

export function notAvailable(what: string): never {
  throw new DesktopError("not_available", `${what} is not available in this version yet.`);
}
