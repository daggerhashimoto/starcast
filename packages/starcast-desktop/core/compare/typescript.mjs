/** The TypeScript half: compiles `starcast-protocol` as it is now and gives each operation of `examples/compare.rs`. */

import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import { existsSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { fileURLToPath } from "node:url";

const protocol = fileURLToPath(new URL("../../../starcast-protocol/", import.meta.url));
const build = fileURLToPath(new URL(".build/", import.meta.url));

mkdirSync(build, { recursive: true });
if (!existsSync(`${build}node_modules`)) symlinkSync(`${protocol}node_modules`, `${build}node_modules`);
const tsc = [`${protocol}node_modules/typescript/bin/tsc`, "-p", `${protocol}tsconfig.json`, "--outDir", `${build}src`];
const { status } = spawnSync(process.execPath, [...tsc, "--declaration", "false"], { stdio: "inherit" });
if (status !== 0) process.exit(1);
writeFileSync(`${build}package.json`, `{"type":"module"}`);

/** While this is set, it makes the random bytes of the TypeScript, which the Rust then gets as well. */
export const randomness = { source: null };
const { randomBytes, generateKeyPairSync, createPrivateKey } = crypto;
crypto.randomBytes = (length) => (randomness.source ? randomness.source(length) : randomBytes(length));
crypto.generateKeyPairSync = (type, options) => {
  if (!randomness.source) return generateKeyPairSync(type, options);
  const prefix = Buffer.from("302e020100300506032b656e04220420", "hex");
  return { privateKey: createPrivateKey({ key: Buffer.concat([prefix, randomness.source(32)]), format: "der", type: "pkcs8" }) };
};
syncBuiltinESMExports();

const load = (name) => import(new URL(`.build/src/${name}.js`, import.meta.url));
export const P = Object.assign(
  {},
  ...(await Promise.all(
    ["bytes", "validate", "keys", "wire", "metering", "net_guard", "manifest", "receipt", "messages", "e2ee", "sse"]
      .concat("tunnel", "discovery", "seller_connection", "buyer_channel")
      .map(load),
  )),
);

const bytes = (hex) => Uint8Array.from(Buffer.from(hex, "hex"));
const { bytesToHex: hex } = P;
const json = JSON.parse;

export function errorJson(err) {
  if (err instanceof SyntaxError) return ["Syntax", ""];
  if (err instanceof P.ManifestError) {
    const reasons = { invalid: "Invalid", bad_signature: "BadSignature", expired: "Expired", from_the_future: "FromTheFuture" };
    // Only JSON that is no JSON at all has a message of the parser, and that cannot get here.
    return [`Manifest${reasons[err.reason]}`, err.message];
  }
  const kinds = { ValidationError: "Validation", TypeError: "Type", RangeError: "Range", WrongDomainError: "WrongDomain" };
  Object.assign(kinds, { E2eeError: "E2ee", ReceiptError: "Receipt", Error: "Stream" });
  // The Rust keeps messages as UTF-8, where half a character becomes what it would on any wire.
  return [kinds[err.name] ?? err.name, err.message.toWellFormed()];
}

export function outcomeJson(err) {
  if (!(err instanceof P.SellerResponseError)) return errorJson(err);
  const { status, code, message, retryable, details } = err;
  return { status, code, message, retryable, details };
}

export const decode = async function* (chunks) {
  for (const chunk of chunks) yield bytes(chunk);
};

function readTurn([reqKey, resKey, hashKey, errKey, channelIdHex, requestId, sellerEd25519Pk]) {
  const keys = { reqKey: bytes(reqKey), resKey: bytes(resKey), hashKey: bytes(hashKey), errKey: bytes(errKey) };
  return { keys, context: { channelIdHex, requestId, sellerEd25519Pk } };
}

const wire = (fromJson, toJson, preimage, verify) => (passphrase, contract, text, pk) => {
  const domain = P.createWireDomain(passphrase, contract);
  const auth = fromJson(domain, json(text));
  return [toJson(domain, auth), hex(preimage(domain, auth)), verify(pk, domain, auth)];
};

async function withFetch(reply, status, run) {
  const real = globalThis.fetch;
  let url = "";
  globalThis.fetch = async (input) => {
    url = String(input);
    return new Response(reply, { status });
  };
  try {
    return await run(() => url);
  } finally {
    globalThis.fetch = real;
  }
}

const connection = (status, headers, chunks) =>
  new P.SellerConnection({ request: async () => ({ status, headers, body: P.decodeUtf8(decode(chunks)) }) });

export const operations = {
  parse: json,
  /** Reads something that was signed, and signs it anew with this key. */
  resign: (kind, seed, text) => {
    const signer = P.Ed25519Signer.fromSeedHex(seed);
    const [read, sign] = {
      manifest: [(value) => P.verifyManifest(value, { nowUnix: value.issued_at_unix }), P.signManifest],
      receipt: [P.readReceipt, P.signReceipt],
      auth: [P.readRequestAuth, P.signRequestAuth],
      hello: [(value) => P.parseNodeFrame(JSON.stringify(value)), P.signHello],
    }[kind];
    const { sig: _sig, ...message } = read(json(text));
    return sign(signer, message);
  },
  canonical: (text) => P.canonicalJson(json(text)),
  sha256: (text) => P.sha256Hex(text),
  string: (text, max) => P.readString(json(text), "x", Number(max)),
  hex: (text) => P.readHex(json(text), "x", 32),
  decimal: (text, max) => P.readDecimal(json(text), "x", BigInt(max)).toString(),
  integer: (text, min, max) => P.readInteger(json(text), "x", Number(min), Number(max)),
  finite: (text, max) => P.readFinite(json(text), "x", 0, Number(max)),
  header: (value) => P.decodeHeaderJson(value, "x"),
  to_header: (text) => P.encodeHeaderJson(json(text)),
  base_url: (raw, allowLocal) => P.readBaseUrl(raw, "x", { allowLocal: allowLocal === "true" }),
  classify: (host) => P.classifyHost(host),
  address: (text) => {
    const address = P.readAddress(json(text), "x");
    return [address, hex(P.addrXdrHash(address))];
  },
  secret: (text) => {
    try {
      return P.Ed25519Signer.fromStellarSecret(text).publicKeyHex;
    } catch {
      return null;
    }
  },
  sign: (seed, message) => {
    const signer = P.Ed25519Signer.fromSeedHex(seed);
    return [signer.publicKeyHex, signer.signHex(bytes(message))];
  },
  verify: (pk, message, signature) => P.verifyEd25519(pk, bytes(message), signature),
  channel_id: (pk, seller, salt) => P.computeChannelId(pk, seller, bytes(salt)),
  reserve: wire(P.reserveAuthFromJson, P.reserveAuthToJson, P.buildReserveAuthPreimage, P.verifyReserveAuth),
  topup: wire(P.topUpAuthFromJson, P.topUpAuthToJson, P.buildTopUpAuthPreimage, P.verifyTopUpAuth),
  voucher: wire(P.spendingAuthFromJson, P.spendingAuthToJson, P.buildSpendingAuthPreimage, P.verifySpendingAuth),
  pricing: (text) => {
    const pricing = P.readPricing(json(text));
    return [pricing, P.pricingHashHex(pricing)];
  },
  usage: (text) => {
    const usage = P.readUsage(json(text));
    return [usage, P.usageHashHex(usage)];
  },
  cost: (usageText, pricingText, inputTokens, outputTokens, nusd, bodyBytes, maxOutput) => {
    const usage = P.readUsage(json(usageText));
    const pricing = P.readPricing(json(pricingText));
    const limits = { inputTokens: Number(inputTokens), outputTokens: Number(outputTokens), nusd: BigInt(nusd) };
    const billed = P.limitUsage(usage, pricing, limits);
    const cost = P.turnNanodollars(usage, pricing);
    const ceiling = P.turnCeilingNanodollars(Number(bodyBytes), Number(maxOutput), pricing);
    return [cost.toString(), P.nanodollarsToStroopsCeil(cost).toString(), billed, ceiling.toString()];
  },
  manifest: (text, now, allowLocal) =>
    P.verifyManifest(json(text), { nowUnix: Number(now), allowLocalEndpoints: allowLocal === "true" }),
  offering: (text) => P.readOffering(json(text)),
  offerings: (text, now, allowLocal) => {
    json(text);
    return withFetch(text, 200, async () => {
      const options = { allowLocalEndpoints: allowLocal === "true", now: () => Number(now) * 1000 };
      const adapter = new P.DirectoryDiscoveryAdapter("https://d.example//", options);
      return (await adapter.query({})).map((candidate) => [candidate, adapter.dial(candidate).transport.baseUrl]);
    });
  },
  filter: (model, tier, maxOutput, minQuality, sort, limit) =>
    withFetch('{"offerings":[]}', 200, async (url) => {
      const number = (text) => (text === "" ? undefined : Number(text));
      await new P.DirectoryDiscoveryAdapter("https://d.example").query({
        model: model || undefined,
        tier: tier || undefined,
        max_output_nusd: number(maxOutput),
        min_quality: number(minQuality),
        sort: sort || undefined,
        limit: number(limit),
      });
      return url().slice("https://d.example".length);
    }),
  directory_refusal: (status, body) =>
    withFetch(body, Number(status), async () => {
      const err = await new P.DirectoryDiscoveryAdapter("https://d.example").query({}).catch((err) => err);
      return [err.code, err.message];
    }),
  request: (text) => P.readInferRequest(json(text)),
  event: async (text) => {
    json(text);
    const line = [Buffer.from(text).toString("hex")];
    const events = await connection(200, { "content-type": P.NDJSON_CONTENT_TYPE }, line).infer({ headers: {}, body: "" });
    return (await events.next()).value;
  },
  hash: (key, ...events) => {
    const hasher = new P.ResponseHasher(key ? bytes(key) : undefined);
    for (const text of events) {
      const event = P.readPluginEvent(json(text));
      if (event.type === "delta") hasher.add(event);
    }
    return hasher.digestHex();
  },
  auth: (text, pk) => {
    const auth = P.readRequestAuth(json(text));
    return [auth, P.verifyRequestAuth(pk, auth)];
  },
  receipt: (text) => {
    const receipt = P.readReceipt(json(text));
    return [receipt, P.receiptHashHex(receipt), P.verifyReceipt(receipt)];
  },
  e2ee_header: (value) => P.readE2eeHeader(value),
  x25519: (privateKey, peer) => {
    const pair = P.x25519KeyPairFromPrivateHex(privateKey);
    try {
      return [pair.publicKeyHex, hex(pair.deriveSharedSecret(peer))];
    } catch (err) {
      return [pair.publicKeyHex, errorJson(err)];
    }
  },
  derive: (shared, buyerPkHex, sellerPkHex, channelIdHex, requestId) => {
    const keys = P.deriveE2eeKeys({ sharedSecret: bytes(shared), buyerPkHex, sellerPkHex, channelIdHex, requestId });
    return [keys.reqKey, keys.resKey, keys.hashKey, keys.errKey].map(hex);
  },
  encrypt_request: (...args) => {
    const { keys, context } = readTurn(args);
    return P.encryptInferRequest(keys.reqKey, context, args[7]);
  },
  decrypt_request: (...args) => {
    const { keys, context } = readTurn(args);
    return P.decryptInferRequest(keys.reqKey, context, args[7]);
  },
  encrypt_events: (...args) => {
    const { keys, context } = readTurn(args);
    const encryptor = new P.E2eeResponseEncryptor(keys.resKey, context);
    return args.slice(7).map((text) => encryptor.encrypt(json(text)));
  },
  decrypt_events: (...args) => {
    const { keys, context } = readTurn(args);
    const decryptor = new P.E2eeResponseDecryptor(keys.resKey, context);
    return args.slice(7).map((text) => {
      try {
        return decryptor.decrypt(json(text));
      } catch (err) {
        return errorJson(err);
      }
    });
  },
  encrypt_error: (...args) => {
    const { keys, context } = readTurn(args);
    const [code, nonce, details, padBlock] = args.slice(7);
    return P.encryptErrorDetails(keys.errKey, context, code, json(details), bytes(nonce), Number(padBlock));
  },
  decrypt_error: (...args) => {
    const { keys, context } = readTurn(args);
    return P.decryptErrorDetails(keys.errKey, context, args[7], json(args[8]));
  },
  refusal: async (status, body, ...turn) => {
    const e2ee = turn[0] ? { headers: { [P.E2EE_HEADER]: "x" }, e2ee: readTurn(turn) } : { headers: {} };
    const err = await connection(Number(status), {}, [body]).close({ ...e2ee, body: "" }).catch((err) => err);
    if (err instanceof P.SellerResponseError) return outcomeJson(err);
    throw err;
  },
  stream: async (contentType, endMarker, ...chunks) => {
    const values = [];
    try {
      const stream = P.readJsonStream(P.decodeUtf8(decode(chunks)), contentType, endMarker || undefined);
      for await (const value of stream) values.push(value);
    } catch (err) {
      values.push(errorJson(err));
    }
    return values;
  },
  format: (text, contentType) => P.formatStreamEvent(json(text), contentType),
  node_frame: (text) => {
    const frame = P.parseNodeFrame(text);
    return [JSON.stringify(frame), ...(frame.type === "hello" ? [P.verifyHello(frame)] : [])];
  },
  directory_frame: (text) => JSON.stringify(P.parseDirectoryFrame(text)),
};
