/**
 * What a browser has to know to reach another one, in about a hundred bytes.
 *
 * Browsers describe themselves in a page of text (SDP). Only a few things in it differ from one
 * connection to the next: a name and a password for the first knock, the fingerprint of the
 * certificate that encrypts the connection, and the addresses where the device might be reached. So
 * only these are sent, and the other side writes the text again.
 */
import { join } from "../engine.ts";
import { hex } from "../protocol.ts";
import { NoLink } from "./why.ts";

export interface Address {
  /** In the device's own network, or as others see it from outside. */
  from: "inside" | "outside";
  /** An IP address, or a name like `1f4712db-….local` that only devices in the same network can look up. */
  host: string;
  port: number;
}

/**
 * How well a device can be reached. `hidden`: its network shows it under a new port to everybody, so
 * nobody can be told where to find it. `closed`: nobody outside can be asked for its address at all.
 */
export type Network = "open" | "hidden" | "closed";

export interface Description {
  name: string;
  password: string;
  /** SHA-256 of the certificate. */
  fingerprint: Uint8Array;
  network: Network;
  addresses: Address[];
}

const NETWORKS = ["open", "hidden", "closed"] as const;
const FROM = ["inside", "outside"] as const;
const MOST_ADDRESSES = 10;
/** Each one makes the code finer. */
const MOST_SHOWN = 2;
/** Only letters that cannot end a line, because they go into text that the browser reads. */
const NAME = /^[A-Za-z0-9+/]{4,255}$/;
const PASSWORD = /^[A-Za-z0-9+/]{22,255}$/;
const LOCAL_NAME = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}\.local$/i;
/** Addresses that mean nothing outside the device's own network. */
const PRIVATE =
  /^(10|127|169\.254|192\.168|172\.(1[6-9]|2\d|3[01])|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7]))\.|^(f[c-f]|::)|\.local$/i;

const text = new TextEncoder();
const untext = new TextDecoder();
const unhex = (digits: string) => Uint8Array.from(digits.match(/../g) ?? [], (pair) => parseInt(pair, 16));

/** Reads a browser's description of itself. */
export function read(sdp: string): Description {
  const line = (name: string) => new RegExp(`^a=${name}:(.*)$`, "m").exec(sdp)?.[1].trim() ?? "";
  const [name, password] = [line("ice-ufrag"), line("ice-pwd")];
  const [method, print = ""] = line("fingerprint").split(" ");
  const fingerprint = unhex(print.replaceAll(":", ""));
  const isKnown = method.toLowerCase() === "sha-256" && line("mid") === "0" && line("sctp-port") === "5000";
  if (!isKnown || fingerprint.length !== 32 || !NAME.test(name) || !PASSWORD.test(password)) {
    throw new NoLink("browser", new Error("The browser describes itself in an unknown way."));
  }
  const places = [...sdp.matchAll(/^a=candidate:\S+ 1 udp (\d+) (\S+) (\d+) typ (host|srflx)(.*)$/gim)]
    .map(([, priority, host, port, type, rest]) => ({ priority: +priority, host, port: +port, type, rest }))
    .filter(({ host }) => packHost(host))
    .sort((a, b) => b.priority - a.priority);
  const addresses = places
    .slice(0, MOST_ADDRESSES)
    .map(({ host, port, type }): Address => ({ from: type === "host" ? "inside" : "outside", host, port }));
  return { name, password, fingerprint, network: networkOf(places), addresses };
}

/** Two servers were asked where they see this device. If their answers differ, it is hidden. */
function networkOf(places: { host: string; port: number; type: string; rest: string }[]): Network {
  if (places.some(({ type, host }) => type === "host" && !PRIVATE.test(host))) return "open";
  const seen = new Map<string, Set<string>>();
  for (const { host, port, type, rest } of places) {
    if (type !== "srflx") continue;
    const socket = `${host.includes(":")} ${/raddr \S+ rport \d+/.exec(rest)?.[0]}`;
    seen.set(socket, (seen.get(socket) ?? new Set()).add(`${host} ${port}`));
  }
  if (seen.size === 0) return "closed";
  return [...seen.values()].some(({ size }) => size === 1) ? "open" : "hidden";
}

/** The text for the browser on the other side, without the addresses. */
export function write({ name, password, fingerprint }: Description, startsEncryption: boolean): string {
  const lines = [
    "v=0",
    "o=- 1 1 IN IP4 127.0.0.1",
    "s=-",
    "t=0 0",
    "a=group:BUNDLE 0",
    "m=application 9 UDP/DTLS/SCTP webrtc-datachannel",
    "c=IN IP4 0.0.0.0",
    `a=ice-ufrag:${name}`,
    `a=ice-pwd:${password}`,
    "a=ice-options:trickle",
    `a=fingerprint:sha-256 ${hex(fingerprint).toUpperCase().match(/../g)!.join(":")}`,
    `a=setup:${startsEncryption ? "active" : "passive"}`,
    "a=mid:0",
    "a=sctp-port:5000",
    "a=max-message-size:262144",
  ];
  return lines.map((line) => `${line}\r\n`).join("");
}

/** The lines for the addresses, the best one first. */
export function writeAddresses({ addresses }: Description): RTCIceCandidateInit[] {
  return addresses.map(({ from, host, port }, i) => {
    const [type, rank] = from === "inside" ? ["host", 126] : ["srflx raddr 0.0.0.0 rport 0", 100];
    const priority = rank * 2 ** 24 + (65535 - i) * 2 ** 8 + 255;
    return { candidate: `candidate:${i} 1 udp ${priority} ${host} ${port} typ ${type}`, sdpMid: "0" };
  });
}

export function pack({ name, password, fingerprint, network, addresses }: Description): Uint8Array {
  const short = (value: string) => join(Uint8Array.of(value.length), text.encode(value));
  const places = addresses.map(({ from, host, port }) => {
    const [kind, bytes] = packHost(host)!;
    return join(Uint8Array.of(4 * FROM.indexOf(from) + kind, port >> 8, port & 255), bytes);
  });
  return join(Uint8Array.of(NETWORKS.indexOf(network)), short(name), short(password), fingerprint, ...places);
}

/** Whether an address says nothing about where the device is. */
const isDiscreet = ({ from, host }: Address) => from === "inside" && PRIVATE.test(host);

/** What may stand in a code that everybody can photograph: only addresses that mean nothing outside the own network. */
export function discreet(description: Description): Description {
  return { ...description, addresses: description.addresses.filter(isDiscreet).slice(0, MOST_SHOWN) };
}

/** Whether two devices seem to be in the same network, because the outside sees both at the same address. */
export function areNear(one: Description, other: Description): boolean {
  const homes = ({ addresses }: Description) => {
    const seen = addresses.filter((address) => !isDiscreet(address));
    // All devices of a home share the first half of an IPv6 address.
    return seen.map(({ host }) => hex(packHost(host)![1].slice(0, 8)));
  };
  const known = new Set(homes(one));
  return homes(other).some((home) => known.has(home));
}

/** Null if the bytes make no sense. They come from a stranger. */
export function unpack(bytes: Uint8Array): Description | null {
  let at = 0;
  const take = (length: number) => bytes.slice(at, (at += length));
  const [network] = take(1);
  const name = untext.decode(take(take(1)[0]));
  const password = untext.decode(take(take(1)[0]));
  const fingerprint = take(32);
  const addresses: Address[] = [];
  while (at < bytes.length) {
    const [kind, high, low] = take(3);
    const host = unpackHost(kind & 3, take(LENGTHS[kind & 3]));
    const [from, port] = [FROM[kind >> 2], 256 * high + low];
    if (!from || !host || !(port > 0)) return null;
    addresses.push({ from, host, port });
  }
  const isWhole = at === bytes.length && fingerprint.length === 32 && addresses.length <= MOST_ADDRESSES;
  if (!isWhole || !NETWORKS[network] || !NAME.test(name) || !PASSWORD.test(password)) return null;
  return { name, password, fingerprint, network: NETWORKS[network], addresses };
}

/** Bytes of an IPv4 address, an IPv6 address and a `.local` name. */
const LENGTHS = [4, 16, 16, 0];

function packHost(host: string): [kind: number, bytes: Uint8Array] | null {
  if (/^\d+(\.\d+){3}$/.test(host)) return [0, Uint8Array.from(host.split("."), Number)];
  if (LOCAL_NAME.test(host)) return [2, unhex(host.slice(0, -6).replaceAll("-", ""))];
  if (!/^[0-9a-f:]+$/i.test(host)) return null;
  const [head, tail] = host.split("::").map((part) => (part ? part.split(":") : []));
  const zeros = tail ? new Array<string>(Math.max(0, 8 - head.length - tail.length)).fill("0") : [];
  const groups = [...head, ...zeros, ...(tail ?? [])];
  return groups.length === 8 ? [1, unhex(groups.map((group) => group.padStart(4, "0")).join(""))] : null;
}

function unpackHost(kind: number, bytes: Uint8Array): string | null {
  if (bytes.length === 0 || bytes.length !== LENGTHS[kind]) return null;
  if (kind === 0) return bytes.join(".");
  const digits = hex(bytes);
  if (kind === 1) return digits.match(/..../g)!.map((group) => group.replace(/^0+(?=.)/, "")).join(":");
  return `${digits.replace(/^(.{8})(.{4})(.{4})(.{4})/, "$1-$2-$3-$4-")}.local`;
}
