/**
 * Client-Side Secret & PII Guard for Open Tier GPU Hosts & Tier B Relays (`docs/SPEC.md`).
 *
 * On-chain prompts never touch Stellar (only 32-byte hashes do), but on Open Tier
 * commodity GPUs (Colab L4, RTX 4090, etc.) the GPU host observes plaintext prompts in VRAM.
 * This scanner inspects prompts locally BEFORE transmission and warns or blocks unless
 * `--allow-sensitive` is passed.
 */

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
