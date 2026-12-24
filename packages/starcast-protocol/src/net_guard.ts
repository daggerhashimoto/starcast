/** Which hosts a URL chosen by someone else may point to. */

import { BlockList, isIP } from "node:net";
import { ValidationError } from "./validate.js";

const METADATA_HOSTS = new Set([
  "metadata",
  "metadata.google.internal",
  "metadata.goog",
  "metadata.azure.com",
]);

/** Cloud metadata services and link-local, multicast and unspecified ranges. Never a real server. */
const FORBIDDEN = new BlockList();
FORBIDDEN.addSubnet("169.254.0.0", 16, "ipv4");
FORBIDDEN.addAddress("100.100.100.200", "ipv4");
FORBIDDEN.addAddress("0.0.0.0", "ipv4");
FORBIDDEN.addSubnet("224.0.0.0", 4, "ipv4");
FORBIDDEN.addAddress("fd00:ec2::254", "ipv6");
FORBIDDEN.addSubnet("fe80::", 10, "ipv6");
FORBIDDEN.addSubnet("ff00::", 8, "ipv6");
FORBIDDEN.addAddress("::", "ipv6");

const LOCAL = new BlockList();
LOCAL.addSubnet("0.0.0.0", 8, "ipv4");
LOCAL.addSubnet("10.0.0.0", 8, "ipv4");
LOCAL.addSubnet("100.64.0.0", 10, "ipv4");
LOCAL.addSubnet("127.0.0.0", 8, "ipv4");
LOCAL.addSubnet("172.16.0.0", 12, "ipv4");
LOCAL.addSubnet("192.168.0.0", 16, "ipv4");
LOCAL.addSubnet("198.18.0.0", 15, "ipv4");
LOCAL.addSubnet("240.0.0.0", 4, "ipv4");
LOCAL.addAddress("::1", "ipv6");
LOCAL.addSubnet("fc00::", 7, "ipv6");

export type HostKind = "public" | "local" | "forbidden";

export function classifyHost(hostname: string): HostKind {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  const version = isIP(host);
  if (version !== 0) {
    const family = version === 4 ? "ipv4" : "ipv6";
    if (FORBIDDEN.check(host, family)) return "forbidden";
    return LOCAL.check(host, family) ? "local" : "public";
  }
  if (METADATA_HOSTS.has(host) || host.endsWith(".internal")) return "forbidden";
  if (host === "localhost" || /\.(localhost|local|lan|home\.arpa)$/.test(host) || !host.includes(".")) {
    return "local";
  }
  return "public";
}

/**
 * Checks a base URL and returns it without a trailing slash. Public hosts need https, so a name
 * that resolves to a private address still fails, because nothing there has its certificate.
 */
export function readBaseUrl(raw: string, label: string, options: { allowLocal: boolean }): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ValidationError(`${label} is not a valid URL`);
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new ValidationError(`${label} must be an http or https URL`);
  }
  if (url.username || url.password) throw new ValidationError(`${label} must not hold credentials`);
  if (url.search || url.hash) throw new ValidationError(`${label} must not have a query or fragment`);
  const kind = classifyHost(url.hostname);
  if (kind === "forbidden") {
    throw new ValidationError(`${label} points to a metadata or link-local host`);
  }
  if (kind === "local" && !options.allowLocal) {
    throw new ValidationError(`${label} points to a local or private host`);
  }
  if (kind === "public" && url.protocol !== "https:") {
    throw new ValidationError(`${label} must use https`);
  }
  return url.href.replace(/\/+$/, "");
}
