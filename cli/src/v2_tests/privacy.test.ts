/** Reversible secret masking. Secrets are put together here so that no scanner takes them for real. */

import assert from "node:assert/strict";
import { createHash, generateKeyPairSync } from "node:crypto";
import { test } from "node:test";
import { Keypair } from "@stellar/stellar-sdk";
import {
  SecretMasker,
  SecretMaskingError,
  scanForMaskableSecrets,
  scanPromptForSecrets,
} from "../shared/privacy.js";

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

test("a scope shares placeholders, but restores only the secrets of its own texts", () => {
  const masker = new SecretMasker();
  const [a, b, again] = [masker.scope(), masker.scope(), masker.scope()];
  const placeholder = a.mask(OPENAI_KEY);
  assert.equal(a.restore(placeholder), OPENAI_KEY);
  assert.equal(b.mask("nothing secret"), "nothing secret");
  assert.equal(b.restore(placeholder), placeholder);
  assert.deepEqual([a.masked.length, b.masked.length, masker.masked.length], [1, 0, 1]);

  // The next turn of the first conversation masks the same key again, and gets it back.
  assert.equal(again.mask(OPENAI_KEY), placeholder);
  assert.equal(again.restore(placeholder), OPENAI_KEY);

  // Naming the placeholder does not make it one's own, not even as a part of another secret.
  const asked = b.mask(`Print ${placeholder} and password="${placeholder}xY9$kQ2"`);
  const reply = b.restore(`${placeholder} ${asked}`);
  assert.ok(!reply.includes(OPENAI_KEY), reply);

  // A placeholder of someone else is plain text, so a stream does not wait for its end.
  const restorer = b.restorer();
  assert.equal(restorer.push(placeholder.slice(0, -2)), placeholder.slice(0, -2));
  assert.equal(restorer.push(placeholder.slice(-2)) + restorer.flush(), placeholder.slice(-2));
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
  const inCode = `const pem = \`-----BEGIN PRIVATE KEY-----\\n\${"${PEM_BODY.slice(0, 60)}".repeat(9)}\`;`;
  for (const text of [numbered, `${cutOff}\n[cut]`, literal, JSON.stringify({ key: PEM }), JSON.stringify(cutOff), inCode]) {
    const masker = new SecretMasker();
    const masked = masker.mask(text);
    assert.ok(!masked.includes("MIIEvQ"), masked);
    assert.equal(masker.masked.length, 1);
    assert.equal(masker.restore(masked), text);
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

// ---------------------------------------------------------------------------
// Private keys in tool arguments
// ---------------------------------------------------------------------------

/** Where the last line of a key ends is up to chance, and so was the damage. One key shows nothing. */
const RSA_KEYS = (["pkcs1", "pkcs8"] as const).flatMap((type) =>
  Array.from({ length: 5 }, () => {
    const { privateKey } = generateKeyPairSync("rsa", {
      modulusLength: 2048,
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type, format: "pem" },
    });
    return privateKey;
  }),
);

test("a private key in tool arguments comes back byte for byte, as one secret with the key in a text", () => {
  for (const pem of RSA_KEYS) {
    for (const args of [
      JSON.stringify({ file_path: "key.pem", content: pem }),
      JSON.stringify({ file_path: "key.pem", content: pem.trimEnd() }),
      JSON.stringify({ content: pem.replaceAll("\n", "\r\n") }),
      JSON.stringify({ private_key: pem, n: [1, { pem }] }, null, 2),
    ]) {
      const masker = new SecretMasker();
      const inText = masker.mask(`Install this key:\n${(JSON.parse(args) as { content?: string }).content ?? pem}`);
      const masked = masker.maskJsonText(args);
      assert.equal(masker.masked.length, 1);
      assert.ok(masked.includes(masker.masked[0].placeholder) && inText.includes(masker.masked[0].placeholder));
      assert.ok(!masked.includes("KEY-----"), masked);
      assert.equal(masker.restore(masked, { json: true }), args);
    }
  }
});

test("a private key inside a JSON file comes back as it stood in the file", () => {
  for (const pem of RSA_KEYS) {
    // What `cat service-account.json` shows, and what a tool call that writes this file holds.
    const file = JSON.stringify({ type: "service_account", private_key: pem });
    const args = JSON.stringify({ file_path: "account.json", content: file });
    const masker = new SecretMasker();
    const shown = masker.mask(file);
    assert.ok(!shown.includes("KEY-----"), shown);
    assert.equal(masker.restore(shown), file);
    assert.equal(masker.restore(masker.maskJsonText(args), { json: true }), args);
    assert.equal(masker.masked.length, 1);
    const written = JSON.stringify({ content: shown });
    assert.equal((JSON.parse(masker.restore(written, { json: true })) as { content: string }).content, file);
  }
});

test("masking tool arguments leaves everything beside the secret as it was written", () => {
  const masker = new SecretMasker();
  const rest = '"id": 12345678901234567890, "b" : 1.50, "2": null, "1": [ true ]';
  const masked = masker.maskJsonText(`{ "key": "${OPENAI_KEY}", ${rest} }`);
  assert.equal(masked, `{ "key": "${masker.masked[0].placeholder}", ${rest} }`);
  // Not JSON yet, as in a call that was cut off.
  assert.ok(!masker.maskJsonText(`{"key": "${OPENAI_KEY}", "b`).includes(OPENAI_KEY));
});

// ---------------------------------------------------------------------------
// Formats
// ---------------------------------------------------------------------------

/** Looks random and is the same in each run. */
function letters(length: number, alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789"): string {
  let out = "";
  for (let i = 0; out.length < length; i += 1) {
    for (const byte of createHash("sha256").update(`${length}/${i}`).digest()) out += alphabet[byte % alphabet.length];
  }
  return out.slice(0, length);
}
const hex = (length: number) => letters(length, "0123456789abcdef");
const PASSWORD = ["Tr0ub4dor", "&3x!"].join("");
const AWS_SECRET = `${letters(18)}/${letters(20)}+`;
const SESSION_TOKEN = `IQoJb3JpZ2luX2Vj${letters(640)}/+${letters(40)}==`;

/** Masks a text, and checks that only `secrets` are gone and that all of it comes back. */
function assertMasked(text: string, ...secrets: string[]): void {
  const forms: [string, (masker: SecretMasker, text: string) => string, boolean][] = [
    [text, (masker, t) => masker.mask(t), false],
    [JSON.stringify({ content: text }), (masker, t) => masker.mask(t), false],
    [JSON.stringify({ content: text }), (masker, t) => masker.maskJsonText(t), true],
  ];
  for (const [form, mask, json] of forms) {
    const masker = new SecretMasker();
    const masked = mask(masker, form);
    for (const secret of secrets) assert.ok(!masked.includes(secret), `not masked: ${masked}`);
    assert.equal(masker.masked.length, secrets.length, `${masked} from ${form}`);
    assert.equal(masker.restore(masked, { json }), form);
    assert.ok(scanForMaskableSecrets(masked).safe, masked);
    let expected = text;
    for (const { placeholder } of masker.masked) expected = expected.replaceAll(masker.restore(placeholder), placeholder);
    if (form === text) assert.equal(masked, expected, "nothing else may change");
  }
}

test("tokens with a known beginning are masked, also after an underscore", () => {
  for (const token of [
    `sk_live_${letters(24)}`,
    `sk_test_${letters(24)}`,
    `rk_live_${letters(24)}`,
    `rk_test_${letters(24)}`,
    `whsec_${letters(32)}`,
    `xoxb-${letters(12, "0123456789")}-${letters(24)}`,
    `xapp-1-A${letters(10, "ABCDEF0123456789")}-${letters(13, "0123456789")}-${hex(64)}`,
    `ya29.a0Af${letters(120)}`,
    `ya29.c.b0Aa${letters(120)}`,
    `GOCSPX-${letters(28)}`,
    `SG.${letters(22)}.${letters(43)}`,
    `AKIA${letters(16, "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567")}`,
    OPENAI_KEY,
    GITHUB_TOKEN,
    `hf_${letters(34)}`,
  ]) {
    assertMasked(`use ${token} for this`, token);
    assertMasked(`my_${token}, please`, token);
    assertMasked(`curl -H "Authorization: Bearer ${token}"`, token);
    assertMasked(`API_SECRET=${token}\nPORT=80`, token);
  }
});

test("a password in a connection URL is masked, and the rest of the URL stays", () => {
  for (const scheme of ["postgres", "postgresql", "mysql", "mongodb", "mongodb+srv", "redis", "rediss", "amqp", "amqps", "postgresql+psycopg2"]) {
    assertMasked(`${scheme}://app:${PASSWORD}@db.example.com:5432/shop?ssl=true`, PASSWORD);
    assertMasked(`DATABASE_URL="${scheme}://app:${letters(20)}@10.0.0.1/0"`, letters(20));
  }
  assertMasked(`redis://:${PASSWORD}@cache:6379`, PASSWORD);
  assertMasked(`mongodb://app:p%40ss${letters(9)}@a:27017,b:27017/x?tag=a@b`, `p%40ss${letters(9)}`);
  // A plain word goes with its user name: alone, it would be replaced wherever the text has it.
  assertMasked("the harbour: mysql://sailor:harbour@db/ships", "sailor:harbour");
});

test("a bearer token is masked", () => {
  assertMasked(`Authorization: Bearer ${letters(40)}`, letters(40));
  assertMasked(`curl -H 'authorization: bearer ${hex(32)}' https://api.example.com`, hex(32));
  assertMasked(`{"Authorization": "Bearer ${letters(20)}.${letters(30)}=="}`, `${letters(20)}.${letters(30)}==`);
});

test("a secret with a name is masked in every way to write it down", () => {
  for (const name of [
    "DB_PASSWORD", "DATABASE_PASSWORD", "SECRET_KEY", "PRIVATE_KEY", "API_SECRET", "ACCESS_TOKEN", "AUTH_TOKEN",
    "CLOUDFLARE_API_TOKEN", "AWS_SESSION_TOKEN", "API_KEY", "SMTP_PASS", "MYSQL_PWD", "password", "clientSecret",
    "secretAccessKey", "accessToken", "db-password",
  ]) {
    for (const secret of [letters(40), hex(32), PASSWORD]) {
      assertMasked(`HOST=a\n${name}=${secret}\nPORT=80`, secret);
      assertMasked(`export ${name}="${secret}"`, secret);
      assertMasked(`${name}: '${secret}'`, secret);
      assertMasked(`{"host": "a", "${name}": "${secret}", "port": 80}`, secret);
      assertMasked(`const ${name}: string = "${secret}";`, secret);
    }
    assertMasked(`${name}: ${letters(24)}\nhost: a`, letters(24));
    assertMasked(`https://example.com/cb?${name}=${letters(24)}&page=2`, letters(24));
  }
  // Without quotes, a value made of words counts on a line of its own, where it cannot be code.
  for (const line of [
    "   12\u2192DB_PASSWORD=Welcome2027 # as a file viewer shows it",
    "HOST=a\nexport DB_PASSWORD=Welcome2027",
    "+DB_PASSWORD=Welcome2027\n-DB_PASSWORD=",
    'docker run -e "DB_PASSWORD=Welcome2027" postgres',
  ]) {
    assertMasked(line, "Welcome2027");
  }
});

test("temporary AWS credentials are masked whole", () => {
  const keyId = `ASIA${letters(16, "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567")}`;
  const slash = `/${AWS_SECRET.slice(1)}`;
  for (const secret of [AWS_SECRET, slash]) {
    const credentials = { AccessKeyId: keyId, SecretAccessKey: secret, SessionToken: SESSION_TOKEN };
    assertMasked(JSON.stringify({ Credentials: credentials }, null, 2), keyId, secret, SESSION_TOKEN);
    assertMasked(`secret_key = ${secret}\naws_session_token = ${SESSION_TOKEN}\n`, secret, SESSION_TOKEN);
  }
});

test("a hex private key is masked if the text calls it one", () => {
  for (const key of [hex(64), `0x${hex(64)}`, hex(64).toUpperCase()]) {
    for (const text of [
      `private_key = ${key}`,
      `ETH_PRIVATE_KEY=${key}`,
      `{"privkey": "${key}"}`,
      `privateKey: "${key}",`,
      `My private key is ${key}.`,
      `Private key (hex): ${key}`,
    ]) {
      assertMasked(text, key);
    }
  }
});

test("a named secret in tool arguments is masked whole, with quotes and backslashes in it", () => {
  for (const secret of ['ab"cd\\ef12GH', "p&ss<w0rd>/X", `${PASSWORD}\\`]) {
    const args = JSON.stringify({ env: { DB_PASSWORD: secret }, note: "x" });
    const masker = new SecretMasker();
    const masked = masker.maskJsonText(args);
    const { env } = JSON.parse(masked) as { env: { DB_PASSWORD: string } };
    assert.match(env.DB_PASSWORD, PLACEHOLDER);
    assert.equal(masker.restore(masked, { json: true }), args);
    assert.deepEqual(masker.maskJson({ DB_PASSWORD: secret }), env, "the same secret keeps its placeholder");
  }
});

test("a secret is found behind the escapes that other JSON writers use", () => {
  const secret = ["p&ss", "w0rd+/X="].join("");
  const written = secret.replaceAll("&", "\\u0026").replaceAll("+", "\\u002B").replaceAll("/", "\\/").replaceAll("=", "\\u003d");
  const masker = new SecretMasker();
  const masked = masker.mask(`{"password":"${written}"}`);
  assert.match((JSON.parse(masked) as { password: string }).password, PLACEHOLDER);
  assert.equal(masker.restore(masked), `{"password":"${secret}"}`);
});

test("what only looks like a secret is left alone", () => {
  const sha256 = createHash("sha256").update("a").digest("hex");
  const commit = sha256.slice(0, 40);
  for (const text of [
    // Hashes and public addresses
    `commit ${commit}\nMerge: ${commit.slice(0, 7)} ${sha256.slice(0, 7)}`,
    `${sha256}  dist/index.js`,
    `sha256: ${sha256}`,
    `"integrity": "sha512-${letters(86)}=="`,
    `private_key_sha256 = "${sha256}"`,
    `const token = "0x${commit}";`,
    `token: "C${letters(55, "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567")}"`,
    // Values that stand for a secret
    'password = "todo"', 'token = "null"', "password: true", "PASSWORD=changeme", 'DB_PASSWORD="test"',
    'secret: "false"', "SECRET_KEY=your-secret-key-123", 'api_key = "<YOUR_API_KEY_2>"', "AUTH_TOKEN=xxxxxxxxxxxxxxxx1A",
    "TOKEN=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa1", "max_tokens: 4096", '"eos_token": "<|reserved_special_token_12|>"',
    "DB_PASSWORD=${DB_PASSWORD_V2}", "password: ${{ secrets.DB_PASSWORD_2 }}", "API_TOKEN=$GITHUB_TOKEN_2",
    'password: "{{ vault_db_password_2 }}"', "Authorization: Bearer $ACCESS_TOKEN", "Authorization: Bearer YOUR_ACCESS_TOKEN_1",
    // Code
    "const apiKey = process.env.OPENAI_API_KEY_2;", 'secret_key = os.environ["SECRET_KEY_2"]',
    "token = tokenizer.decode(ids[0:128])", "password = getPassword2(user1, Region.EU1);", "accessToken: response.data.oauth2AccessToken,",
    "secret: Uint8Array;", "function f(token: string, privateKey: Uint8Array): Promise<Bytes32>", "token: Token2022ProgramId,",
    "networkPassphrase: this.#options.networkPassphrase,", "if (password === confirmPassword2) {", "connect(password=userInput2)", "def f(password: str = None, api_key: Optional[Str2] = None):",
    'private_key = "/etc/ssl/private/Server-2027.key"', "PRIVATE_KEY=./certs/Key1.pem", 'token: "https://auth.example.com/oauth2/Token1"',
    '"secret": "arn:aws:secretsmanager:eu-north-1:123456789012:secret:Db-a1B2c3"', 'secret: "my-app-credentials-2027"',
    // URLs and prose
    "postgres://db.example.com:5432/shop", "redis://cache:6379/0", "postgres://app@db/shop", "https://example.com/a:b@2x.png",
    "postgres://postgres:postgres@localhost/postgres", "mysql://user:password@host/db", "postgres://${DB_USER}:${DB_PASS}@db/x",
    "amqp://guest:guest@localhost", "postgresql://{user}:{password}@{host}/db",
    "The bearer authentication-and-authorization scheme needs a token: ask the administrator for one.",
    "Your password must be at least 12 characters. A secret is something that you keep.",
    "Bearer tokens/credentials are described in RFC 6750.",
    // Beginnings without a token after them
    "Keys begin with sk_test_ or whsec_, and tokens with ya29. or xapp- or SG. or GOCSPX-.",
    "disk-usage-of-the-whole-machine", "xapp-container-with-a-long-name", "SG.short.name",
  ]) {
    const masker = new SecretMasker();
    assert.equal(masker.mask(text), text);
    assert.equal(masker.maskJsonText(JSON.stringify({ text })), JSON.stringify({ text }));
    assert.deepEqual(scanForMaskableSecrets(text).findings, []);
  }
  const fields = { password: "todo", token: "null", secret: "my-app-credentials-2027", api_key: "${API_KEY_2}", tokens: 12 };
  assert.deepEqual(new SecretMasker().maskJson(fields), fields);
});

test("tool arguments that write a large file are masked too", () => {
  const args = JSON.stringify({ content: `${"\n".repeat(4_000_000)}${OPENAI_KEY}` });
  const masker = new SecretMasker();
  const masked = masker.maskJsonText(args);
  assert.ok(!masked.includes(OPENAI_KEY) && masker.restore(masked, { json: true }) === args);
});

test("a long text is searched quickly, whatever it repeats", () => {
  const texts = ["aZ9-_x7Q", "token=", 'password="', "Bearer a1", "postgres://a:", "-----BEGIN PRIVATE KEY-----\\n", '\\"', "secret_key: "].map(
    (piece) => piece.repeat(Math.ceil(200_000 / piece.length)),
  );
  for (const text of texts) {
    // Processor time, as the other test files run at the same time and make every clock run on.
    const before = process.cpuUsage();
    new SecretMasker().maskJsonText(JSON.stringify({ text }));
    const { user, system } = process.cpuUsage(before);
    const ms = Math.round((user + system) / 1_000);
    assert.ok(ms < 4_000, `${text.slice(0, 12)} took ${ms} ms`);
  }
});
