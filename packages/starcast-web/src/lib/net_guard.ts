/** Which hosts a URL chosen by someone else may point to. The same rules as the seller node's. */

import { ValidationError } from "./validate.js";

const METADATA_HOSTS = new Set([
  "metadata",
  "metadata.google.internal",
  "metadata.goog",
  "metadata.azure.com",
]);

type Range = readonly [address: string, prefix: number];

/** Cloud metadata services and link-local, multicast and unspecified ranges. Never a real server. */
const FORBIDDEN_V4: readonly Range[] = [
  ["169.254.0.0", 16],
  ["100.100.100.200", 32],
  ["0.0.0.0", 32],
  ["224.0.0.0", 4],
];
const FORBIDDEN_V6: readonly Range[] = [
  ["fd00:ec2::254", 128],
  ["fe80::", 10],
  ["ff00::", 8],
  ["::", 128],
];
const LOCAL_V4: readonly Range[] = [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["172.16.0.0", 12],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["240.0.0.0", 4],
];
const LOCAL_V6: readonly Range[] = [
  ["::1", 128],
  ["fc00::", 7],
];

function parseV4(host: string): bigint | null {
  const parts = host.split(".");
  if (parts.length !== 4 || !parts.every((part) => /^(0|[1-9]\d{0,2})$/.test(part) && Number(part) < 256)) {
    return null;
  }
  return parts.reduce((value, part) => (value << 8n) | BigInt(part), 0n);
}

function parseV6(host: string): bigint | null {
  if (!host.includes(":")) return null;
  const halves = host.split("::");
  if (halves.length > 2) return null;
  const groups = halves.map((half) => (half === "" ? [] : half.split(":")));
  const last = groups.at(-1)!;
  const embedded = last.at(-1)?.includes(".") ? parseV4(last.pop()!) : undefined;
  if (embedded === null) return null;
  if (embedded !== undefined) last.push((embedded >> 16n).toString(16), (embedded & 0xffffn).toString(16));
  const [head = [], tail = []] = groups;
  const missing = 8 - head.length - tail.length;
  if (halves.length === 2 ? missing < 1 : missing !== 0) return null;
  const all = halves.length === 2 ? [...head, ...Array<string>(missing).fill("0"), ...tail] : head;
  if (!all.every((group) => /^[0-9a-f]{1,4}$/.test(group))) return null;
  return all.reduce((value, group) => (value << 16n) | BigInt(`0x${group}`), 0n);
}

function isIn(ranges: readonly Range[], address: bigint, bits: 32 | 128): boolean {
  const parse = bits === 32 ? parseV4 : parseV6;
  return ranges.some(([base, prefix]) => {
    const shift = BigInt(bits - prefix);
    return address >> shift === parse(base)! >> shift;
  });
}

export type HostKind = "public" | "local" | "forbidden";

export function classifyHost(hostname: string): HostKind {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  const v6 = parseV6(host);
  // `::ffff:a.b.c.d` reaches the IPv4 host.
  const v4 = v6 !== null && v6 >> 32n === 0xffffn ? v6 & 0xffff_ffffn : parseV4(host);
  if (v4 !== null) {
    if (isIn(FORBIDDEN_V4, v4, 32)) return "forbidden";
    return isIn(LOCAL_V4, v4, 32) ? "local" : "public";
  }
  if (v6 !== null) {
    if (isIn(FORBIDDEN_V6, v6, 128)) return "forbidden";
    return isIn(LOCAL_V6, v6, 128) ? "local" : "public";
  }
  if (METADATA_HOSTS.has(host) || host.endsWith(".internal")) return "forbidden";
  if (host === "localhost" || /\.(localhost|local|lan|home\.arpa)$/.test(host) || !host.includes(".")) {
    return "local";
  }
  return "public";
}

/** Checks a base URL and returns it without a trailing slash. Public hosts need https. */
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
  if (kind === "forbidden") throw new ValidationError(`${label} points to a metadata or link-local host`);
  if (kind === "local" && !options.allowLocal) {
    throw new ValidationError(`${label} points to a local or private host`);
  }
  if (kind === "public" && url.protocol !== "https:") throw new ValidationError(`${label} must use https`);
  return url.href.replace(/\/+$/, "");
}
