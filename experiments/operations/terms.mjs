/** Research-only messages. Do not sign these with a Stellar wallet or accept them on v2. */
import { createHash, createPublicKey, randomBytes, sign, verify } from "node:crypto";

export const CAPABILITY = Object.freeze({
  scheme: "starcast-offline-operation/1",
  network: "stellar-testnet",
  passphrase: "Test SDF Network ; September 2015",
  asset: "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA",
  processor: "local-document-fixture",
  operation: "document.statistics/1",
  unit: "document",
  max_pages: 8,
  max_bytes_per_page: 4096,
  fixed_stroops: "1250",
  max_hold_stroops: "5000",
  quote_seconds: 60,
  completion_seconds: 300,
});

export function requireThat(value, message) {
  if (!value) throw new Error(message);
}

function exact(item, names) {
  requireThat(item && Object.getPrototypeOf(item) === Object.prototype &&
    Object.keys(item).length === names.length && names.every(name => Object.hasOwn(item, name)),
  "Unexpected message shape");
}

function canonical(value) {
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  if (value && typeof value === "object") return "{" + Object.keys(value).sort()
    .map(key => JSON.stringify(key) + ":" + canonical(value[key])).join(",") + "}";
  requireThat(typeof value === "string" || Number.isSafeInteger(value), "Unsupported message field");
  return JSON.stringify(value);
}

export const digest = value => createHash("sha256").update(canonical(value), "utf8").digest("hex");
const label = (purpose, value) => Buffer.from(CAPABILITY.scheme + "/" + purpose + "\n" + canonical(value));
const hex = value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const ledgerId = value => typeof value === "string" && /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value);
const second = n => Number.isSafeInteger(n) && n > 0 && n < 10_000_000_000;
const amount = s => typeof s === "string" && /^[1-9]\d{0,3}$/.test(s);

export function identity(key) {
  requireThat(key.asymmetricKeyType === "ed25519", "Expected ephemeral Ed25519 key");
  return (key.type === "private" ? createPublicKey(key) : key).export({ format: "jwk" }).x;
}

function parseIdentity(id) {
  requireThat(typeof id === "string" && /^[\w-]{43}$/.test(id), "Invalid experiment identity");
  const key = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: id }, format: "jwk" });
  requireThat(identity(key) === id, "Noncanonical experiment identity");
  return key;
}

function envelope(purpose, fields, key) {
  return { fields, signature: sign(null, label(purpose, fields), key).toString("hex") };
}

function authentic(purpose, message, signer) {
  exact(message, ["fields", "signature"]);
  requireThat(typeof message.signature === "string" && /^[a-f0-9]{128}$/.test(message.signature) &&
    verify(null, label(purpose, message.fields), parseIdentity(signer), Buffer.from(message.signature, "hex")),
  "Invalid " + purpose + " signature");
}

/** This is the entire operation policy. There is no URL, model, generic headers or credentials field. */
export function validateDocument(document) {
  exact(document, ["operation", "pages"]);
  const { operation, pages } = document;
  requireThat(operation === CAPABILITY.operation && Array.isArray(pages) && pages.length >= 1 &&
    pages.length <= CAPABILITY.max_pages && Object.keys(pages).length === pages.length, "Unsupported operation or page count");
  for (const page of pages) requireThat(typeof page === "string" && page.length && page.isWellFormed() &&
    Buffer.byteLength(page) <= CAPABILITY.max_bytes_per_page, "Invalid UTF-8 page or page too large");
  return digest(document);
}

const jobId = (ledger, seller, buyer, nonce) => digest([CAPABILITY.scheme, ledger, seller, buyer, nonce]);

export function offer({ ledger, sellerKey, buyer, document, now, nonce = randomBytes(32).toString("hex") }) {
  const seller = identity(sellerKey);
  parseIdentity(buyer);
  requireThat(ledgerId(ledger) && seller !== buyer && hex(nonce) && second(now), "Invalid quote parameters");
  return envelope("quote", {
    ...CAPABILITY, ledger, seller, buyer, nonce, job_id: jobId(ledger, seller, buyer, nonce),
    request_hash: validateDocument(document), page_count: document.pages.length, issued_at: now,
    expires_at: now + CAPABILITY.quote_seconds, complete_by: now + CAPABILITY.completion_seconds,
  }, sellerKey);
}

function validateQuote(quote, seller, ledger) {
  const q = quote.fields;
  exact(q, [...Object.keys(CAPABILITY), "ledger", "seller", "buyer", "nonce", "job_id", "request_hash", "page_count",
    "issued_at", "expires_at", "complete_by"]);
  requireThat(Object.entries(CAPABILITY).every(([k, v]) => q[k] === v), "Unsupported capability or Testnet domain");
  requireThat(ledgerId(ledger) && q.ledger === ledger, "Wrong settlement ledger");
  requireThat(q.seller === seller && q.buyer !== seller && hex(q.nonce) && q.job_id === jobId(ledger, seller, q.buyer, q.nonce) &&
    hex(q.request_hash) && Number.isInteger(q.page_count) && q.page_count >= 1 && q.page_count <= q.max_pages &&
    second(q.issued_at) && q.expires_at === q.issued_at + q.quote_seconds &&
    q.complete_by === q.issued_at + q.completion_seconds, "Invalid quote terms");
  authentic("quote", quote, seller);
  return q;
}

export function checkTime(q, now) {
  requireThat(second(now) && now >= q.issued_at && now < q.expires_at, "Quote outside its admission window");
}

export function checkDocument(q, document) {
  requireThat(validateDocument(document) === q.request_hash && document.pages.length === q.page_count,
    "Document does not match quote");
}

function checkCap(q, hold, cap) {
  requireThat(amount(hold) && amount(cap) && BigInt(hold) >= BigInt(q.fixed_stroops) &&
    BigInt(hold) <= BigInt(cap) && BigInt(cap) <= BigInt(q.max_hold_stroops), "Underpayment or hold outside authorized cap");
}

/** Client verifies trusted seller, processor, asset, operation, payload, price and expiry before signing. */
export function authorize({ buyerKey, ledger, seller, document, quote, now, cap, hold = CAPABILITY.fixed_stroops }) {
  const q = validateQuote(quote, seller, ledger);
  requireThat(q.buyer === identity(buyerKey), "Wrong buyer");
  checkTime(q, now);
  checkDocument(q, document);
  checkCap(q, hold, cap);
  return {
    quote,
    authorization: envelope("purchase", { quote_hash: digest(quote), hold_stroops: hold, max_stroops: cap }, buyerKey),
  };
}

/** Admission rechecks the clock. Replay and recovery still verify all historical signatures. */
export function verifyOrder(order, seller, ledger) {
  exact(order, ["quote", "authorization"]);
  const q = validateQuote(order.quote, seller, ledger);
  const auth = order.authorization.fields;
  exact(auth, ["quote_hash", "hold_stroops", "max_stroops"]);
  requireThat(auth.quote_hash === digest(order.quote), "Authorization bound to another quote");
  checkCap(q, auth.hold_stroops, auth.max_stroops);
  authentic("purchase", order.authorization, q.buyer);
  return q;
}

export function ticket(action, order, buyerKey, now) {
  requireThat(["status", "cancel"].includes(action) && second(now), "Invalid access request");
  return envelope(action, { job_id: order.quote.fields.job_id, order_hash: digest(order), issued_at: now }, buyerKey);
}

export function checkTicket(action, request, order, now) {
  const { fields } = request;
  exact(fields, ["job_id", "order_hash", "issued_at"]);
  requireThat(fields.job_id === order.quote.fields.job_id && fields.order_hash === digest(order) &&
    second(fields.issued_at) && now >= fields.issued_at && now - fields.issued_at < 60, "Expired or mismatched access request");
  authentic(action, request, order.quote.fields.buyer);
}

export function validateResult(q, result) {
  exact(result, ["request_hash", "statistics"]);
  requireThat(result.request_hash === q.request_hash && Array.isArray(result.statistics) &&
    result.statistics.length === q.page_count, "Unbound result");
  for (const row of result.statistics) {
    exact(row, ["characters", "words", "lines"]);
    requireThat(Object.values(row).every(Number.isSafeInteger) &&
      row.characters > 0 && row.characters <= q.max_bytes_per_page &&
      row.words >= 0 && row.words <= row.characters && row.lines > 0 && row.lines <= row.characters + 1,
    "Invalid document statistics");
  }
}
