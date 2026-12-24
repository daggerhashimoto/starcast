/** Why two devices could not be connected, in words that a page can show as they are. */

const REASONS = {
  silent: "The other device did not answer. It has probably left, or it is busy.",
  gone: "The other device left before the connection was ready.",
  slow: "This took too long. Please try again.",
  hidden:
    "This network hides your device from others. VPNs and some mobile networks do that. Turn the VPN off or use another network.",
  "other hidden":
    "The other device is on a network that hides it. VPNs and some mobile networks do that. It has to turn the VPN off or use another network.",
  closed: "This network does not allow direct connections between devices. Please use another network.",
  "other closed":
    "The other device is on a network that does not allow direct connections. It has to use another network.",
  apart:
    "The networks of the two devices do not let them connect directly. If both are in the same place, allow the browser to find devices in your network, or use another network.",
  stranger: "Somebody else answered in the name of this device, so the connection was dropped.",
  post: "The message that opens the connection could not be posted. Please try again.",
  browser: "This browser cannot connect to other devices. Please use a new version of Chrome, Edge, Safari or Firefox.",
  insecure: "This page can only connect to other devices when its address starts with https.",
} as const;

export type Reason = keyof typeof REASONS;

/** There is no connection. The message can be shown to people. */
export class NoLink extends Error {
  readonly reason: Reason;

  constructor(reason: Reason, cause?: unknown) {
    super(REASONS[reason], { cause });
    this.name = "NoLink";
    this.reason = reason;
  }
}

/** Says in plain words why there is no connection, whatever was thrown. */
export function whyNot(error: unknown): string {
  if (error instanceof NoLink) return error.message;
  const name = error instanceof DOMException ? error.name : "";
  if (name === "AbortError") return "The connection was cancelled.";
  if (name === "TimeoutError") return REASONS.slow;
  return "Something went wrong while connecting. Please try again.";
}
