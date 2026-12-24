/**
 * Frames of the seller's outbound WebSocket to a directory (`/v1/tunnel`), one JSON object each.
 *
 *   directory -> node   challenge, welcome, request, cancel
 *   node -> directory   hello, response_head, response_chunk, response_end, response_error
 *
 * The directory opens with `challenge`. The node answers with a signed `hello` within 10 seconds,
 * and requests may flow once `welcome` arrives. Many requests share the socket, told apart by `id`.
 */

import { canonicalJson, sha256 } from "./bytes.js";
import { type Ed25519Signer, verifyEd25519 } from "./keys.js";
import { SELLER_OPS, type SellerOp } from "./messages.js";
import {
  ValidationError,
  readHex,
  readInteger,
  readOneOf,
  readRecord,
  readString,
  readText,
} from "./validate.js";

export const TUNNEL_TAG = "STARCAST_V2_TUN1";
export const TUNNEL_PATH = "/v1/tunnel";

/**
 * Largest frames. A WebSocket closes on a larger one, which would cut off every other request in
 * the tunnel, so the sender must check. JSON can make a body of control characters six times longer.
 */
export const MAX_DIRECTORY_FRAME_BYTES = 40 * 1024 * 1024;
export const MAX_NODE_FRAME_BYTES = 9 * 1024 * 1024;

/** Close codes. After `REPLACED` or `UNAUTHORIZED` a node must not reconnect by itself. */
export const TUNNEL_CLOSE = {
  UNAUTHORIZED: 4401,
  REPLACED: 4409,
  PROTOCOL_ERROR: 4400,
} as const;

export interface ChallengeFrame {
  type: "challenge";
  nonce: string;
}

export interface HelloFrame {
  type: "hello";
  seller_ed25519_pk: string;
  /** The nonce of this socket's challenge. */
  nonce: string;
  /**
   * Host and port the node dialled. The directory refuses any other name, so a hostile directory
   * cannot pass a node's hello on to a real one.
   */
  audience: string;
  issued_at_unix: number;
  /** Ed25519 over `"STARCAST_V2_TUN1" || SHA-256(canonicalJson(hello without "sig"))`. */
  sig: string;
}

export interface WelcomeFrame {
  type: "welcome";
  tunnel_id: string;
  max_streams: number;
  ping_interval_ms: number;
}

export interface RequestFrame {
  type: "request";
  id: number;
  op: SellerOp;
  headers: Record<string, string>;
  body: string;
}

export interface CancelFrame {
  type: "cancel";
  id: number;
}

export interface ResponseHeadFrame {
  type: "response_head";
  id: number;
  status: number;
  headers: Record<string, string>;
}

export interface ResponseChunkFrame {
  type: "response_chunk";
  id: number;
  data: string;
}

export interface ResponseEndFrame {
  type: "response_end";
  id: number;
}

/** The node could not finish a response it had started. */
export interface ResponseErrorFrame {
  type: "response_error";
  id: number;
  message: string;
}

export type DirectoryFrame = ChallengeFrame | WelcomeFrame | RequestFrame | CancelFrame;
export type NodeFrame =
  | HelloFrame
  | ResponseHeadFrame
  | ResponseChunkFrame
  | ResponseEndFrame
  | ResponseErrorFrame;

function helloSigningBytes(hello: Omit<HelloFrame, "sig">): Uint8Array {
  const { sig: _sig, ...unsigned } = hello as HelloFrame;
  return Buffer.concat([Buffer.from(TUNNEL_TAG, "ascii"), sha256(canonicalJson(unsigned))]);
}

export function signHello(signer: Ed25519Signer, hello: Omit<HelloFrame, "sig">): HelloFrame {
  return { ...hello, sig: signer.signHex(helloSigningBytes(hello)) };
}

export function verifyHello(hello: HelloFrame): boolean {
  return verifyEd25519(hello.seller_ed25519_pk, helloSigningBytes(hello), hello.sig);
}

function readStringMap(value: unknown, label: string): Record<string, string> {
  const raw = readRecord(value, label);
  return Object.fromEntries(
    Object.entries(raw).map(([name, v]) => [name.toLowerCase(), readText(v, `${label}.${name}`)]),
  );
}

function parseFrame(text: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new ValidationError("A tunnel frame must be JSON");
  }
  return readRecord(parsed, "frame");
}

const readFrameId = (value: unknown) => readInteger(value, "frame.id", 1);

export function parseNodeFrame(text: string): NodeFrame {
  const raw = parseFrame(text);
  switch (raw.type) {
    case "hello":
      return {
        type: "hello",
        seller_ed25519_pk: readHex(raw.seller_ed25519_pk, "hello.seller_ed25519_pk", 32),
        nonce: readHex(raw.nonce, "hello.nonce", 32),
        audience: readString(raw.audience, "hello.audience"),
        issued_at_unix: readInteger(raw.issued_at_unix, "hello.issued_at_unix"),
        sig: readHex(raw.sig, "hello.sig", 64),
      };
    case "response_head":
      return {
        type: "response_head",
        id: readFrameId(raw.id),
        status: readInteger(raw.status, "response_head.status", 200, 599),
        headers: readStringMap(raw.headers, "response_head.headers"),
      };
    case "response_chunk":
      return {
        type: "response_chunk",
        id: readFrameId(raw.id),
        data: readText(raw.data, "response_chunk.data"),
      };
    case "response_end":
      return { type: "response_end", id: readFrameId(raw.id) };
    case "response_error":
      return {
        type: "response_error",
        id: readFrameId(raw.id),
        message: readText(raw.message, "response_error.message"),
      };
    default:
      throw new ValidationError("Unknown tunnel frame from the node");
  }
}

export function parseDirectoryFrame(text: string): DirectoryFrame {
  const raw = parseFrame(text);
  switch (raw.type) {
    case "challenge":
      return { type: "challenge", nonce: readHex(raw.nonce, "challenge.nonce", 32) };
    case "welcome":
      return {
        type: "welcome",
        tunnel_id: readString(raw.tunnel_id, "welcome.tunnel_id"),
        max_streams: readInteger(raw.max_streams, "welcome.max_streams", 1),
        ping_interval_ms: readInteger(raw.ping_interval_ms, "welcome.ping_interval_ms", 1),
      };
    case "request":
      return {
        type: "request",
        id: readFrameId(raw.id),
        op: readOneOf(raw.op, "request.op", SELLER_OPS),
        headers: readStringMap(raw.headers, "request.headers"),
        body: readText(raw.body, "request.body"),
      };
    case "cancel":
      return { type: "cancel", id: readFrameId(raw.id) };
    default:
      throw new ValidationError("Unknown tunnel frame from the directory");
  }
}
