/**
 * A private room. One device shows a link or a QR code, and whoever opens it is connected to that device.
 *
 * The link holds the key of the room's door, behind the `#`, which browsers never send anywhere. Only
 * who has the link can call, and only the device that made the room can answer. Even others who were
 * invited cannot read these calls or answer them.
 */
import { join } from "../engine.ts";
import { type Board } from "./board.ts";
import { type Description, discreet, pack, unpack } from "./describe.ts";
import { type HostOptions, type Me, type Options, type Peer, answerCalls, call } from "./meet.ts";
import { type KeyPair, addressOf, newKeyPair } from "./secrets.ts";

export interface Room {
  /** 32 bytes that name the room in public. They do not give the invitation away. */
  readonly id: Uint8Array;
  readonly door: KeyPair;
}

/**
 * What a code can hold besides the invitation, so that the first phone that sees it is in at once. Whoever
 * comes later with the same code gets in like everybody who has the link.
 */
export interface Ticket {
  /** 16 random bytes. What they are good for is up to the page. */
  readonly gift: Uint8Array;
  /** How to reach the device that shows the code, for others in the same network. See `HostOptions.takeShown`. */
  readonly shown: Description;
}

export interface Invite {
  /** The `id` of the room. */
  readonly id: Uint8Array;
  readonly door: Uint8Array;
  readonly ticket?: Ticket;
}

const GIFT = 16;
const toCode = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
const fromCode = (code: string) =>
  Uint8Array.from(atob(code.replaceAll("-", "+").replaceAll("_", "/")), (letter) => letter.charCodeAt(0));

/** A room lasts as long as the page that made it. */
export async function createRoom(): Promise<Room> {
  const door = await newKeyPair();
  return { id: await addressOf(door.key), door };
}

/** `base` is the address of the page. A link with a ticket is for a code, not for sending it to several people. */
export function inviteLink({ door }: Room, base: string, ticket?: Ticket): string {
  const link = `${base.split("#")[0]}#${toCode(door.key)}`;
  return ticket ? `${link}.${toCode(join(ticket.gift, pack(discreet(ticket.shown))))}` : link;
}

/** Null if there is no invitation in the link. */
export async function readInvite(link: string): Promise<Invite | null> {
  const [, code, more] = /#([\w-]{43})(?:\.([\w-]+))?$/.exec(link) ?? [];
  if (!code) return null;
  const door = fromCode(code);
  const ticket = more === undefined ? null : readTicket(more);
  return { id: await addressOf(door), door, ...(ticket && { ticket }) };
}

/** Null if it makes no sense. The invitation is good without it. */
function readTicket(code: string): Ticket | null {
  // No text in base64 has one letter more than a multiple of four.
  if (code.length % 4 === 1) return null;
  const bytes = fromCode(code);
  const shown = unpack(bytes.slice(GIFT));
  return shown && { gift: bytes.slice(0, GIFT), shown };
}

/** Lets in everybody who has the link, until `signal` ends or the loop over them is left. */
export function hostRoom(board: Board, me: Me, room: Room, options?: HostOptions): AsyncGenerator<Peer, void> {
  return answerCalls(board, me, room.door, options);
}

/** Connects to the device that made the room. */
export function joinRoom(board: Board, me: Me, { door, ticket }: Invite, options?: Options): Promise<Peer> {
  return call(board, me, door, { ...options, shown: ticket?.shown });
}
