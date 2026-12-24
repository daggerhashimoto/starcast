/**
 * Client-Side Secret & PII Guard for Open Tier GPU Hosts & Tier B Relays (`docs/SPEC.md`).
 *
 * On-chain prompts never touch Stellar (only 32-byte hashes do), but on Open Tier
 * commodity GPUs (Colab L4, RTX 4090, etc.) the GPU host observes plaintext prompts in VRAM.
 * This scanner inspects prompts locally BEFORE transmission and warns or blocks unless
 * `--allow-sensitive` is passed.
 */

import { createHmac, randomBytes } from "node:crypto";
import { StrKey } from "@stellar/stellar-sdk";

export type PrivacySeverity = "HIGH" | "MEDIUM";

export interface PrivacyFinding {
  kind: string;
  severity: PrivacySeverity;
  preview: string;
  reason: string;
}

export interface PrivacyScanResult {
  safe: boolean;
  hasHighSeverity: boolean;
  findings: PrivacyFinding[];
}

function redactSecret(match: string): string {
  const clean = match.replace(/\s+/g, " ").trim();
  if (clean.length <= 10) {
    return `${clean.slice(0, 2)}***${clean.slice(-2)}`;
  }
  return `${clean.slice(0, 4)}...${clean.slice(-4)} (${clean.length} chars)`;
}

function passesLuhn(digits: string): boolean {
  let sum = 0;
  let shouldDouble = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let digit = digits.charCodeAt(i) - 48;
    if (digit < 0 || digit > 9) return false;
    if (shouldDouble) {
      digit *= 2;
      if (digit > 9) digit -= 9;
    }
    sum += digit;
    shouldDouble = !shouldDouble;
  }
  return sum % 10 === 0;
}

interface PatternRule {
  kind: string;
  severity: PrivacySeverity;
  regex: RegExp;
  reason: string;
  validate?: (match: string) => boolean;
}

const RULES: PatternRule[] = [
  {
    kind: "Stellar Secret Seed (S...)",
    severity: "HIGH",
    regex: /\bS[A-Z2-7]{55}\b/g,
    reason: "Stellar Ed25519 secret seed grants full control over funds.",
    validate: (m) => {
      // Flag both valid StrKey seeds and synthetic 56-char S-prefixed base32 seeds
      if (StrKey.isValidEd25519SecretSeed(m)) return true;
      return /^S[A-Z2-7]{55}$/.test(m);
    },
  },
  {
    kind: "PEM Private Key Block",
    severity: "HIGH",
    regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/g,
    reason: "Private cryptographic key material detected.",
  },
  {
    kind: "API Secret Key (sk-... / Stripe / Anthropic / OpenAI)",
    severity: "HIGH",
    regex: /\b(?:sk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{16,}|(?:sk|rk)_live_[A-Za-z0-9]{16,})\b/g,
    reason: "API secret token detected.",
  },
  {
    kind: "GitHub Access Token",
    severity: "HIGH",
    regex: /\b(?:ghp_[A-Za-z0-9]{20,}|gho_[A-Za-z0-9]{20,}|ghu_[A-Za-z0-9]{20,}|ghs_[A-Za-z0-9]{20,}|ghr_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g,
    reason: "GitHub personal/OAuth access token detected.",
  },
  {
    kind: "AWS Access Key ID",
    severity: "HIGH",
    regex: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
    reason: "AWS IAM access key identifier detected.",
  },
  {
    kind: "Slack / Google Cloud Token",
    severity: "HIGH",
    regex: /\b(?:xox[baprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{35})\b/g,
    reason: "Cloud or workspace API credential detected.",
  },
  {
    kind: "JWT Bearer Token",
    severity: "HIGH",
    regex: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
    reason: "JSON Web Token credential detected.",
  },
  {
    kind: "US Social Security Number (SSN)",
    severity: "HIGH",
    regex: /\b(?!000|666|9\d\d)\d{3}-(?!00)\d{2}-(?!0000)\d{4}\b/g,
    reason: "Potential US Social Security Number PII detected.",
  },
  {
    kind: "Payment Card Number",
    severity: "HIGH",
    regex: /\b(?:\d[ -]?){13,19}\b/g,
    reason: "Potential Luhn-valid payment card number detected.",
    validate: (m) => {
      const digits = m.replace(/[^0-9]/g, "");
      if (digits.length < 13 || digits.length > 19) return false;
      // Only flag standard Visa/Mastercard/Amex/Discover prefixes to avoid false positives on hashes/timestamps
      if (!/^(?:4\d{12}(?:\d{3})?|5[1-5]\d{14}|3[47]\d{13}|6(?:011|5\d{2})\d{12})$/.test(digits)) {
        return false;
      }
      return passesLuhn(digits);
    },
  },
  {
    kind: "Email Address (PII)",
    severity: "MEDIUM",
    // 64 is the longest valid local part. Unbounded, this is quadratic on long base64url blobs.
    regex: /\b[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g,
    reason: "Personal email address detected.",
  },
];

const JSON_ESCAPES: Record<string, string> = { b: "\b", f: "\f", n: "\n", r: "\r", t: "\t" };

/**
 * The text as written, then with each layer of JSON string escaping removed. Tool arguments, tool
 * schemas and many tool results are JSON, where the `n` of an escaped newline touches the next
 * word and hides a secret from the `\b` in the rules. Unescaping instead of `JSON.parse` also covers
 * truncated arguments and JSON inside other text.
 */
function unescapedLayers(text: string): string[] {
  const layers = [text];
  for (let depth = 0; depth < 4; depth += 1) {
    const next = layers[depth].replace(
      /\\(?:u([0-9a-fA-F]{4})|(["\\/bfnrt]))/g,
      (_match, hex: string | undefined, ch: string) =>
        hex ? String.fromCharCode(parseInt(hex, 16)) : (JSON_ESCAPES[ch] ?? ch),
    );
    if (next === layers[depth]) break;
    layers.push(next);
  }
  return layers;
}

/** Scan a prompt locally for leaked secrets or sensitive PII prior to Open Tier transmission. */
export function scanPromptForSecrets(prompt: string): PrivacyScanResult {
  const findings: PrivacyFinding[] = [];
  const seen = new Set<string>();

  for (const text of unescapedLayers(prompt)) {
    for (const rule of RULES) {
      rule.regex.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = rule.regex.exec(text)) !== null) {
        const raw = m[0];
        if (rule.validate && !rule.validate(raw)) {
          continue;
        }
        const dedupeKey = `${rule.kind}:${raw}`;
        if (seen.has(dedupeKey)) continue;
        seen.add(dedupeKey);
        findings.push({
          kind: rule.kind,
          severity: rule.severity,
          preview: redactSecret(raw),
          reason: rule.reason,
        });
      }
    }
  }

  return {
    safe: findings.length === 0,
    hasHighSeverity: findings.some((f) => f.severity === "HIGH"),
    findings,
  };
}

/** Format a clear terminal privacy warning with redacted previews. */
export function formatPrivacyWarning(
  scan: PrivacyScanResult,
  privacyTier: string = "OPEN_TIER",
): string {
  const isRelay = privacyTier === "UNVERIFIED_RELAY";
  const lines: string[] = [];
  lines.push(
    isRelay
      ? "PRIVACY GUARD WARNING [UNVERIFIED_RELAY HOST]"
      : "PRIVACY GUARD WARNING [OPEN_TIER GPU HOST]",
  );
  lines.push(
    isRelay
      ? "  On-chain: hashes only (zero prompts touch Stellar). Relay: plaintext prompts are forwarded to an external API provider."
      : "  On-chain: hashes only (zero prompts touch Stellar). Host VRAM: plaintext on commodity GPU.",
  );
  lines.push(`  Detected ${scan.findings.length} potentially sensitive item(s) in your prompt:`);
  for (const finding of scan.findings) {
    lines.push(`    - [${finding.severity}] ${finding.kind}: ${finding.preview}`);
    lines.push(`      ${finding.reason}`);
  }
  lines.push(
    isRelay
      ? "  Remove secrets before sending to an external relay host, or pass --allow-sensitive to override."
      : "  Remove secrets before sending to an untrusted Open Tier host, or pass --allow-sensitive to override.",
  );
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Reversible masking (v2 proxy)
// ---------------------------------------------------------------------------

/**
 * What happens to a secret in an outgoing prompt. `mask` replaces it with a placeholder and puts it
 * back into the reply, `block` refuses the request, and `off` sends the prompt as it is.
 */
export type SecretMode = "mask" | "block" | "off";
export const SECRET_MODES: readonly SecretMode[] = ["mask", "block", "off"];

const PEM_KIND = "PEM Private Key Block";
const MAX_PEM_CHARS = 16_384;

/**
 * `RULES` finds a private key by its first line, which is enough to block it. Masking must cover
 * the key itself, with its last line if that is there. A header without any key data, as in source
 * code that looks for one, is no secret.
 */
const PEM_BLOCK: PatternRule = {
  kind: PEM_KIND,
  severity: "HIGH",
  regex: new RegExp(
    "-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----" +
      // Key data, header lines, and what a file viewer or a string literal adds around them.
      `(?:[A-Za-z0-9+/=\\s:,|\u2192"'-]{0,${MAX_PEM_CHARS}}?-----END [A-Z0-9 ]*PRIVATE KEY-----` +
      // A key that was cut off: only lines that are long enough to be key data.
      "|(?:[^A-Za-z0-9+/=-]{0,12}(?:\\d{1,6}[^A-Za-z0-9+/=-]{1,4})?[A-Za-z0-9+/=]{20,})+)",
    "g",
  ),
  reason: "Private cryptographic key material detected.",
  validate: (m) => /[A-Za-z0-9+/=]{20,}/.test(m),
};

/** Formats that the v1 guard does not know. Its verdicts stay as they are. */
const EXTRA_RULES: PatternRule[] = [
  {
    kind: "AWS Secret Access Key",
    severity: "HIGH",
    regex: /(?<=aws_?secret_?(?:access_?)?key["']?\s{0,4}[=:]\s{0,4}["']?)[A-Za-z0-9+/]{40}(?![A-Za-z0-9+/=])/gi,
    reason: "AWS IAM secret access key detected.",
  },
  {
    kind: "Package or Model Registry Token",
    severity: "HIGH",
    regex: /\b(?:npm_[A-Za-z0-9]{36}|hf_[A-Za-z0-9]{30,}|glpat-[A-Za-z0-9_-]{20,})\b/g,
    reason: "npm, Hugging Face or GitLab token detected.",
  },
];

const SECRET_RULES: PatternRule[] = [
  PEM_BLOCK,
  ...RULES.filter((rule) => rule.severity === "HIGH" && rule.kind !== PEM_KIND),
  ...EXTRA_RULES,
];

interface FoundSecret {
  kind: string;
  value: string;
  reason: string;
}

/** Every secret in a text, longest first, so that none is cut in two by a shorter one inside it. */
function findSecrets(text: string): FoundSecret[] {
  const found = new Map<string, FoundSecret>();
  for (const layer of unescapedLayers(text)) {
    for (const rule of SECRET_RULES) {
      for (const match of layer.matchAll(rule.regex)) {
        const value = match[0];
        if (found.has(value) || (rule.validate && !rule.validate(value))) continue;
        found.set(value, { kind: rule.kind, value, reason: rule.reason });
      }
    }
  }
  return [...found.values()].sort((a, b) => b.value.length - a.value.length);
}

/** Like `scanPromptForSecrets`, for the v2 rules: secrets only, no email addresses. */
export function scanForMaskableSecrets(text: string): PrivacyScanResult {
  const findings = findSecrets(text).map(
    (secret): PrivacyFinding => ({
      kind: secret.kind,
      severity: "HIGH",
      preview: secret.kind === PEM_KIND ? "-----BEGIN ... PRIVATE KEY-----" : redactSecret(secret.value),
      reason: secret.reason,
    }),
  );
  return { safe: findings.length === 0, hasHighSeverity: findings.length > 0, findings };
}

/** Matches a secret however often the text around it was JSON-escaped. */
function anyEscaping(value: string): RegExp {
  const pattern = value.replace(/[\n\r\t"/]|[.*+?^${}()|[\]\\]/g, (ch) => {
    switch (ch) {
      case "\n":
        return "(?:\\n|\\\\+n|\\\\+u000[aA])";
      case "\r":
        return "(?:\\r|\\\\+r|\\\\+u000[dD])";
      case "\t":
        return "(?:\\t|\\\\+t|\\\\+u0009)";
      case '"':
      case "/":
        return `\\\\*${ch}`;
      default:
        return `\\${ch}`;
    }
  });
  return new RegExp(pattern, "g");
}

const PLACEHOLDER_HEAD = "SC_SECRET_";
const PLACEHOLDER = /SC_SECRET_\d{2,}_[0-9a-f]{8}/g;
const MAX_MASK_ROUNDS = 5;

/** A secret was found that could not be replaced for certain. The text must not be sent. */
export class SecretMaskingError extends Error {
  constructor(readonly kind: string) {
    super(`A secret (${kind}) could not be masked safely. Remove it from the prompt.`);
    this.name = "SecretMaskingError";
  }
}

export interface MaskedSecret {
  placeholder: string;
  kind: string;
}

export interface RestoreOptions {
  /** The text is JSON source, such as tool arguments, so a secret goes in escaped. */
  json?: boolean;
  /** Told about each secret that is put back. */
  onRestore?: (secret: MaskedSecret) => void;
}

/**
 * Swaps secrets for placeholders such as `SC_SECRET_01_9f2ab7c4` and back. The same secret gets the
 * same placeholder for as long as the masker lives, so a conversation that is sent again and again
 * stays byte for byte the same and prompt caching keeps working. The hash in a placeholder is keyed
 * with a random session key: a seller cannot test a guessed secret against it.
 */
export class SecretMasker {
  readonly #key: Uint8Array;
  readonly #bySecret = new Map<string, string>();
  readonly #byPlaceholder = new Map<string, { kind: string; value: string }>();

  constructor(options: { sessionKey?: Uint8Array } = {}) {
    this.#key = options.sessionKey ?? randomBytes(32);
  }

  /** What was masked so far, without the secrets. */
  get masked(): MaskedSecret[] {
    return [...this.#byPlaceholder].map(([placeholder, { kind }]) => ({ placeholder, kind }));
  }

  /** Replaces every secret in a text. Throws rather than returning a text that still holds one. */
  mask(text: string): string {
    let out = text;
    for (let round = 0; ; round += 1) {
      const secrets = findSecrets(out);
      if (secrets.length === 0) return out;
      if (round === MAX_MASK_ROUNDS) throw new SecretMaskingError(secrets[0].kind);
      for (const secret of secrets) {
        out = out.replace(anyEscaping(secret.value), () => this.#placeholderFor(secret));
      }
    }
  }

  /** Masks JSON source and keeps it valid JSON, even where a secret stood as a bare number. */
  maskJsonText(text: string): string {
    const masked = this.mask(text);
    if (masked === text || isJson(masked) || !isJson(text)) return masked;
    return JSON.stringify(this.maskJson(JSON.parse(text)));
  }

  /** Masks every string, number and key of a JSON value. */
  maskJson<T>(value: T): T {
    return this.#maskValue(value) as T;
  }

  restore(text: string, options: RestoreOptions = {}): string {
    if (this.#byPlaceholder.size === 0) return text;
    return text.replace(PLACEHOLDER, (placeholder) => {
      const secret = this.#byPlaceholder.get(placeholder);
      if (!secret) return placeholder;
      options.onRestore?.({ placeholder, kind: secret.kind });
      return options.json ? JSON.stringify(secret.value).slice(1, -1) : secret.value;
    });
  }

  /** Restores a text that arrives in pieces. Use one for each block of a reply. */
  restorer(options: RestoreOptions = {}): StreamRestorer {
    return new StreamRestorer(this, options);
  }

  /** The length of the longest end of `text` that a next piece could turn into a placeholder. */
  pendingTail(text: string): number {
    if (this.#byPlaceholder.size === 0) return 0;
    // A placeholder has two S, both in its fixed head, so an unfinished one starts at one of the
    // last two in the text.
    const last = text.lastIndexOf("S");
    const before = last > 0 ? text.lastIndexOf("S", last - 1) : -1;
    for (const start of [before, last]) {
      if (start === -1) continue;
      const tail = text.slice(start);
      for (const placeholder of this.#byPlaceholder.keys()) {
        if (placeholder.length > tail.length && placeholder.startsWith(tail)) return tail.length;
      }
    }
    return 0;
  }

  #placeholderFor(secret: FoundSecret): string {
    // A secret may enclose one that was masked a moment ago.
    const value = this.restore(secret.value);
    const known = this.#bySecret.get(value);
    if (known) return known;
    const hash = createHmac("sha256", this.#key).update(value).digest("hex").slice(0, 8);
    const number = String(this.#bySecret.size + 1).padStart(2, "0");
    const placeholder = `${PLACEHOLDER_HEAD}${number}_${hash}`;
    this.#bySecret.set(value, placeholder);
    this.#byPlaceholder.set(placeholder, { kind: secret.kind, value });
    return placeholder;
  }

  #maskValue(value: unknown): unknown {
    if (typeof value === "string") return this.mask(value);
    if (typeof value === "number") {
      const text = String(value);
      const masked = this.mask(text);
      return masked === text ? value : masked;
    }
    if (Array.isArray(value)) return value.map((entry) => this.#maskValue(entry));
    if (typeof value === "object" && value !== null) {
      return Object.fromEntries(
        Object.entries(value).map(([key, entry]) => [this.mask(key), this.#maskValue(entry)]),
      );
    }
    return value;
  }
}

function isJson(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

/** Holds back the end of each piece while it could still become a placeholder. */
export class StreamRestorer {
  #held = "";

  constructor(
    private readonly masker: SecretMasker,
    private readonly options: RestoreOptions,
  ) {}

  push(piece: string): string {
    const text = this.#held + piece;
    const cut = text.length - this.masker.pendingTail(text);
    this.#held = text.slice(cut);
    return this.masker.restore(text.slice(0, cut), this.options);
  }

  /** The rest, once no more pieces come. */
  flush(): string {
    const rest = this.#held;
    this.#held = "";
    return this.masker.restore(rest, this.options);
  }
}
