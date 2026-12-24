/** Reversible secret masking. Secrets are put together here so that no scanner takes them for real. */

import assert from "node:assert/strict";
import { test } from "node:test";
import { Keypair } from "@stellar/stellar-sdk";
import {
  SecretMasker,
  SecretMaskingError,
  scanForMaskableSecrets,
  scanPromptForSecrets,
} from "../privacy.js";

const OPENAI_KEY = ["sk", "proj", "abcDEF1234567890abcDEF12"].join("-");
const GITHUB_TOKEN = `ghp_${"a1B2c3D4e5".repeat(4)}`;
const SEED = Keypair.random().secret();
const PEM_BODY = `${"MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7/abc+def\n".repeat(6)}Qm9i==`;
const PEM = `-----BEGIN PRIVATE KEY-----\n${PEM_BODY}\n-----END PRIVATE KEY-----`;
const PLACEHOLDER = /^SC_SECRET_\d{2,}_[0-9a-f]{8}$/;

test("each kind of secret is replaced and restored exactly", () => {
  const masker = new SecretMasker();
  const aws = "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY".slice(0, 40);
  const secrets = [
    OPENAI_KEY,
    GITHUB_TOKEN,
    SEED,
    PEM,
    `AKIA${"ABCD1234EFGH5678"}`,
    `hf_${"q".repeat(34)}`,
    "123-45-6789",
    "4242 4242 4242 4242",
  ];
  const text = `${secrets.map((s, i) => `item ${i}: ${s}\n`).join("")}aws_secret_access_key = ${aws}\n`;
  const masked = masker.mask(text);
  for (const secret of [...secrets, aws]) assert.ok(!masked.includes(secret), secret.slice(0, 6));
  assert.equal(masker.masked.length, secrets.length + 1);
  for (const { placeholder } of masker.masked) assert.match(placeholder, PLACEHOLDER);
  assert.equal(masker.restore(masked), text);
  assert.ok(scanForMaskableSecrets(masked).safe);
});

test("placeholders are stable in a session, and tell nothing across sessions", () => {
  const masker = new SecretMasker();
  const first = masker.mask(`key ${OPENAI_KEY}`);
  masker.mask(`other ${GITHUB_TOKEN}`);
  assert.equal(masker.mask(`key ${OPENAI_KEY}`), first);
  assert.equal(masker.masked.length, 2);
  assert.match(first, /^key SC_SECRET_01_/);
  assert.notEqual(new SecretMasker().mask(`key ${OPENAI_KEY}`), first);
});

test("text without secrets, and email addresses, stay as they are", () => {
  const masker = new SecretMasker();
  const code = 'if (text.includes("-----BEGIN PRIVATE KEY-----")) warn("alice@example.com");';
  assert.equal(masker.mask(code), code);
  const pair = '["-----BEGIN PRIVATE KEY-----", "-----END PRIVATE KEY-----"]';
  assert.equal(masker.mask(pair), pair);
  // The v1 guard still reports both.
  assert.equal(scanPromptForSecrets(code).safe, false);
});

test("a private key is masked whole, also numbered, cut off or as a string literal", () => {
  const numbered = PEM.split("\n").map((line, i) => `${String(i + 1).padStart(6)}\u2192${line}`).join("\n");
  const cutOff = PEM.slice(0, 200);
  const literal = PEM.split("\n").map((line) => JSON.stringify(`${line}\n`)).join("\n  ");
  for (const text of [numbered, `${cutOff}\n[cut]`, literal, JSON.stringify({ key: PEM })]) {
    const masker = new SecretMasker();
    const masked = masker.mask(text);
    assert.ok(!masked.includes("MIIEvQ"), masked);
    assert.equal(masker.masked.length, 1);
  }
});

test("a header and a footer far apart do not hide the text between them", () => {
  const prose = `Look for -----BEGIN PRIVATE KEY----- first. Then read (carefully!) what ${"x".repeat(30)} says.`;
  const masker = new SecretMasker();
  assert.equal(masker.mask(`${prose} The end is -----END PRIVATE KEY-----.`).includes("carefully"), true);
});

test("JSON arguments are masked behind escapes and stay valid JSON", () => {
  const masker = new SecretMasker();
  const args = JSON.stringify({
    content: `line\n${OPENAI_KEY}\n${PEM}\n`,
    nested: JSON.stringify({ token: `\n${GITHUB_TOKEN}`, pem: PEM }),
    card: 4242424242424242,
    [`x ${SEED}`]: true,
  });
  const masked = masker.maskJsonText(args);
  for (const secret of [OPENAI_KEY, GITHUB_TOKEN, SEED, "MIIEvQ", "4242424242424242"]) {
    assert.ok(!masked.includes(secret), secret.slice(0, 6));
  }
  const parsed = JSON.parse(masked) as { card: string; content: string };
  assert.match(parsed.card, PLACEHOLDER);
  assert.equal(masker.restore(parsed.content), `line\n${OPENAI_KEY}\n${PEM}\n`);
  assert.equal((JSON.parse(masker.restore(masked, { json: true })) as typeof parsed).content, `line\n${OPENAI_KEY}\n${PEM}\n`);

  const clean = '{ "a" : 1.50 }';
  assert.equal(masker.maskJsonText(clean), clean);
});

test("a secret written in a way that cannot be replaced stops the request", () => {
  const escaped = [...OPENAI_KEY].map((c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
  assert.throws(() => new SecretMasker().mask(`"${escaped.join("")}"`), SecretMaskingError);
});

test("a secret inside a longer one is restored too", () => {
  const masker = new SecretMasker();
  const jwt = ["eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiIxMjM0NTYifQ", "c2lnbmF0dXJlLWJ5dGVz"].join(".");
  const text = `Bearer sk-${jwt} and ${jwt}`;
  const masked = masker.mask(text);
  assert.ok(!masked.includes("eyJ"));
  assert.equal(masker.restore(masked), text);
});

test("placeholders are restored wherever a stream cuts them", () => {
  const masker = new SecretMasker();
  const reply = masker.mask(`Use ${OPENAI_KEY}, SC_ or ${GITHUB_TOKEN}${SEED}. S`);
  const want = masker.restore(reply);
  assert.ok(want.includes(OPENAI_KEY) && want.includes(SEED));
  for (let size = 1; size <= reply.length; size += 1) {
    const restorer = masker.restorer();
    let out = "";
    for (let i = 0; i < reply.length; i += size) out += restorer.push(reply.slice(i, i + size));
    assert.equal(out + restorer.flush(), want, `pieces of ${size}`);
  }
});

test("a stream is only held back while a placeholder is possible", () => {
  const masker = new SecretMasker();
  const placeholder = masker.mask(OPENAI_KEY);
  const restorer = masker.restorer();
  assert.equal(restorer.push("Simple text"), "Simple text");
  assert.equal(restorer.push(" and SC"), " and ");
  assert.equal(restorer.push("OPE"), "SCOPE");
  assert.equal(restorer.push(`${placeholder} SC_S`), `${OPENAI_KEY} `);
  assert.equal(restorer.push("ECRET_99_00000000 "), "SC_SECRET_99_00000000 ");
  assert.equal(restorer.push(placeholder.slice(0, 15)), "");
  assert.equal(restorer.flush(), placeholder.slice(0, 15));
  // Nothing was masked, so nothing can come back.
  assert.equal(new SecretMasker().restorer().push("ends in S"), "ends in S");
});

test("a secret goes back into JSON arguments escaped, and each one is reported", () => {
  const masker = new SecretMasker();
  const placeholder = masker.mask(PEM);
  const seen: string[] = [];
  const restorer = masker.restorer({ json: true, onRestore: ({ kind }) => seen.push(kind) });
  const source = JSON.stringify({ file_path: "key.pem", content: `${placeholder}\n` });
  let out = "";
  for (const ch of source) out += restorer.push(ch);
  out += restorer.flush();
  assert.deepEqual(JSON.parse(out), { file_path: "key.pem", content: `${PEM}\n` });
  assert.deepEqual(seen, ["PEM Private Key Block"]);
});
