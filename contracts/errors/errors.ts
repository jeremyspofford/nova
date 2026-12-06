// The shared error taxonomy. Every port returns one of these, never a raw
// vendor error: a timeout is a NovaTimeoutError from every search adapter,
// whichever service is behind it (docs/architecture/14-repo-structure-and-contracts.md).
//
// The wire form (code, message, retryable, details) is defined by
// contracts/schemas/nova-error.schema.json so non-TypeScript services read
// the same errors. These classes add nothing a wire error cannot carry.
//
// No error here ever holds a raw vendor error, response body, header or
// secret. Adapters translate; they do not wrap.
//
// Details FAIL CLOSED. Each code names the detail keys it may carry and the
// type of each (ERROR_DETAIL_RULES); every other key is dropped when an error
// is built, when it is serialised (toWire()) and when one is received
// (fromWire()), whatever it holds. Pattern redaction (redactSecrets) can never
// recognise every credential or every piece of the owner's text, so it is not
// what keeps details clean: the allow-list is. Strings that are allowed still
// go through redactSecrets and a length cap, and the typed fields (namespace,
// issue paths, upstream service, capability) are read back from the cleaned
// details, so they are exactly as clean. Messages are free text and only
// pattern-redacted: adapters must never put credentials or content in them.

import { commonSchema, type ApprovalTier, type Namespace } from "../schemas/common.ts";
import type { NovaErrorCode, NovaErrorWire } from "../schemas/nova-error.ts";

export type { NovaErrorCode, NovaErrorWire };

/** Plain JSON, the only thing error details may hold. */
export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };
export type ErrorDetails = { [key: string]: JsonValue };

export interface NovaErrorOptions {
  /** Override the code's default retryability. */
  retryable?: boolean;
}

const MAX_MESSAGE = 2048;

const n = (v: unknown): number | undefined => (typeof v === "number" ? v : undefined);
const s = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);

/** One allowed detail value: returns the cleaned value, or undefined to drop it. */
export type DetailRule = (v: JsonValue) => JsonValue | undefined;

const cleanText = (v: string, max: number): string => redactSecrets(v.slice(0, max * 2)).slice(0, max);
const text = (max: number): DetailRule => (v) => (typeof v === "string" ? cleanText(v, max) : undefined);
/** A finite number >= 0 (milliseconds). */
const nonNegative: DetailRule = (v) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined);
/** A whole number >= 0 (cents, status codes). */
const count: DetailRule = (v) => (typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : undefined);
/**
 * An identifier of the shape the schemas give it, or nothing: a value that
 * does not match is dropped (not redacted and kept), and so is one redaction
 * would change (an identifier-shaped credential such as "sk-...").
 */
const id = (pattern: RegExp, max: number): DetailRule => (v) =>
  typeof v === "string" && v.length <= max && pattern.test(v) && redactSecrets(v) === v ? v : undefined;
const NAMESPACE = new RegExp(commonSchema.$defs.Namespace.pattern);
const IDENTIFIER = new RegExp(commonSchema.$defs.Identifier.pattern);
const CAPABILITY = new RegExp(commonSchema.$defs.CapabilityId.pattern);
const tier: DetailRule = (v) => (v === 0 || v === 1 || v === 2 || v === 3 ? v : undefined);
const oneOf = (...allowed: string[]): DetailRule => (v) => (typeof v === "string" && allowed.includes(v) ? v : undefined);
const record = (rules: Readonly<Record<string, DetailRule>>): DetailRule => (v) =>
  v !== null && typeof v === "object" && !Array.isArray(v) ? pick(v, rules) : undefined;
const list = (rule: DetailRule, max: number): DetailRule => (v) =>
  Array.isArray(v) ? v.slice(0, max).flatMap((item) => { const c = rule(item); return c === undefined ? [] : [c]; }) : undefined;

function pick(o: { [key: string]: JsonValue }, rules: Readonly<Record<string, DetailRule>>): ErrorDetails {
  const out: ErrorDetails = {};
  for (const [key, rule] of Object.entries(rules)) {
    if (!Object.hasOwn(o, key)) continue;
    const v = rule(o[key]!);
    if (v !== undefined) out[key] = v;
  }
  return out;
}

/**
 * The detail keys each code may carry, and what each may hold. Built from
 * what the error classes need; nothing else survives. Adding a key is a
 * contract change (minor bump of errors/errors).
 */
export const ERROR_DETAIL_RULES: { readonly [C in NovaErrorCode]: Readonly<Record<string, DetailRule>> } = {
  timeout: { timeoutMs: nonNegative },
  unavailable: {},
  "not-found": {},
  "permission-denied": {
    reason: oneOf("namespace", "approval-tier", "permission"),
    namespace: id(NAMESPACE, commonSchema.$defs.Namespace.maxLength),
    requiredTier: tier,
    heldTier: tier,
  },
  "budget-exceeded": { limitCents: count, spentCents: count },
  "invalid-input": { issues: list(record({ path: text(256), message: text(512) }), 50) },
  conflict: {},
  "rate-limited": { retryAfterMs: nonNegative },
  "upstream-error": { cause: record({ service: id(IDENTIFIER, commonSchema.$defs.Identifier.maxLength), status: count, summary: text(512) }) },
  "not-supported": { capability: id(CAPABILITY, commonSchema.$defs.CapabilityId.maxLength) },
};

/** The allowed detail keys of every code (ERROR_DETAIL_RULES without the rules). */
export const ERROR_DETAIL_KEYS: { readonly [C in NovaErrorCode]: readonly string[] } = Object.fromEntries(
  Object.entries(ERROR_DETAIL_RULES).map(([code, rules]) => [code, Object.keys(rules)]),
) as { [C in NovaErrorCode]: string[] };

/**
 * The details a `code` may carry, from untrusted input: generic sanitising
 * first (plain JSON, redaction, size caps, no prototype keys), then only the
 * code's allowed keys, each of its allowed type. An unknown code keeps nothing.
 */
export function allowedDetails(code: NovaErrorCode, details: unknown): ErrorDetails {
  const rules = Object.hasOwn(ERROR_DETAIL_RULES, code) ? ERROR_DETAIL_RULES[code] : undefined;
  if (rules === undefined) return {};
  return pick(sanitizeDetails(details), rules);
}

/** Base of the taxonomy. Construct a subclass, not this. */
export abstract class NovaError extends Error {
  abstract readonly code: NovaErrorCode;
  readonly retryable: boolean;
  readonly details: ErrorDetails;

  /** `details` are the code's typed fields; anything the code does not allow is dropped. */
  protected constructor(code: NovaErrorCode, message: string, retryable: boolean, details: ErrorDetails, options: NovaErrorOptions = {}) {
    super(cleanText(typeof message === "string" ? message : "", MAX_MESSAGE));
    this.retryable = typeof options.retryable === "boolean" ? options.retryable : retryable;
    this.details = allowedDetails(code, details);
  }

  override get name(): string {
    return this.constructor.name;
  }

  /** The wire form, safe to log, store, or send to another service. */
  toWire(): NovaErrorWire {
    // Cleaned again: `message` and `details` are writable and could have been
    // changed after construction.
    const message = typeof this.message === "string" ? cleanText(this.message, MAX_MESSAGE) : "";
    const wire: NovaErrorWire = { code: this.code, message, retryable: this.retryable };
    const details = allowedDetails(this.code, this.details);
    if (Object.keys(details).length > 0) wire.details = details;
    return wire;
  }

  toJSON(): NovaErrorWire {
    return this.toWire();
  }
}

/** The call did not finish in time. */
export class NovaTimeoutError extends NovaError {
  readonly code = "timeout";
  readonly timeoutMs: number;
  constructor(message: string, timeoutMs: number, options?: NovaErrorOptions) {
    super("timeout", message, true, { timeoutMs }, options);
    this.timeoutMs = n(this.details["timeoutMs"]) ?? 0;
  }
}

/** The service is down or unreachable right now. */
export class NovaUnavailableError extends NovaError {
  readonly code = "unavailable";
  constructor(message: string, options?: NovaErrorOptions) {
    super("unavailable", message, true, {}, options);
  }
}

/** The thing asked for does not exist (or the caller may not know it exists). */
export class NovaNotFoundError extends NovaError {
  readonly code = "not-found";
  constructor(message: string, options?: NovaErrorOptions) {
    super("not-found", message, false, {}, options);
  }
}

/** Why a permission check said no. */
export type PermissionDeniedReason = "namespace" | "approval-tier" | "permission";

export interface PermissionDeniedInfo {
  reason: PermissionDeniedReason;
  /** The namespace the caller tried to reach, for reason "namespace". */
  namespace?: Namespace;
  /** Tier the action needs, for reason "approval-tier". */
  requiredTier?: ApprovalTier;
  /** Tier the caller holds, for reason "approval-tier". */
  heldTier?: ApprovalTier;
}

/** The caller is outside its namespace, below the needed approval tier, or lacks a manifest permission. */
export class NovaPermissionDeniedError extends NovaError {
  readonly code = "permission-denied";
  readonly info: PermissionDeniedInfo;
  constructor(message: string, info: PermissionDeniedInfo, options?: NovaErrorOptions) {
    const details: ErrorDetails = { reason: info.reason };
    if (info.namespace !== undefined) details["namespace"] = info.namespace;
    if (info.requiredTier !== undefined) details["requiredTier"] = info.requiredTier;
    if (info.heldTier !== undefined) details["heldTier"] = info.heldTier;
    super("permission-denied", message, false, details, options);
    // Read back from the cleaned details, so the typed field is as clean.
    const d = this.details;
    const reason = s(d["reason"]);
    const safe: PermissionDeniedInfo = { reason: reason === "namespace" || reason === "approval-tier" ? reason : "permission" };
    const ns = s(d["namespace"]);
    const req = d["requiredTier"];
    const held = d["heldTier"];
    if (ns !== undefined) safe.namespace = ns;
    if (req === 0 || req === 1 || req === 2 || req === 3) safe.requiredTier = req;
    if (held === 0 || held === 1 || held === 2 || held === 3) safe.heldTier = held;
    this.info = safe;
  }
}

/** Spending would go past a budget cap. */
export class NovaBudgetExceededError extends NovaError {
  readonly code = "budget-exceeded";
  readonly limitCents: number;
  readonly spentCents: number;
  constructor(message: string, limitCents: number, spentCents: number, options?: NovaErrorOptions) {
    super("budget-exceeded", message, false, { limitCents, spentCents }, options);
    this.limitCents = n(this.details["limitCents"]) ?? 0;
    this.spentCents = n(this.details["spentCents"]) ?? 0;
  }
}

/** One problem with an input, located by JSON pointer. */
export interface InputIssue {
  /** JSON pointer into the input, "" for the whole input. */
  path: string;
  message: string;
}

/** The input is malformed or fails its schema. At most 50 issues are kept. */
export class NovaInvalidInputError extends NovaError {
  readonly code = "invalid-input";
  readonly issues: InputIssue[];
  constructor(message: string, issues: InputIssue[] = [], options?: NovaErrorOptions) {
    const raw = Array.isArray(issues) ? issues.map((i) => ({ path: i?.path, message: i?.message }) as { [key: string]: JsonValue }) : [];
    super("invalid-input", message, false, { issues: raw }, options);
    const kept = this.details["issues"];
    this.issues = (Array.isArray(kept) ? kept : []).map((i) => {
      const o = i !== null && typeof i === "object" && !Array.isArray(i) ? i : {};
      return { path: s(o["path"]) ?? "", message: s(o["message"]) ?? "" };
    });
  }
}

/** The change clashes with the current state (a version moved, a name is taken). */
export class NovaConflictError extends NovaError {
  readonly code = "conflict";
  constructor(message: string, options?: NovaErrorOptions) {
    super("conflict", message, false, {}, options);
  }
}

/** The service or provider is rate limiting; try again later. */
export class NovaRateLimitedError extends NovaError {
  readonly code = "rate-limited";
  readonly retryAfterMs: number | undefined;
  constructor(message: string, retryAfterMs?: number, options?: NovaErrorOptions) {
    super("rate-limited", message, true, retryAfterMs === undefined ? {} : { retryAfterMs }, options);
    this.retryAfterMs = n(this.details["retryAfterMs"]);
  }
}

/** What an adapter may say about a failed upstream call. Never the raw error. */
export interface UpstreamCause {
  /** The wrapped service, e.g. "searxng". */
  service: string;
  /** Upstream status code, if the protocol has one. */
  status?: number;
  /** A short summary the adapter wrote. Secrets are redacted again here as a backstop. */
  summary?: string;
}

/** The wrapped service failed in a way no other code describes. */
export class NovaUpstreamError extends NovaError {
  readonly code = "upstream-error";
  /** Named `upstream`, not `cause`: Error.cause conventionally holds a raw error, which this never does. */
  readonly upstream: UpstreamCause;
  constructor(message: string, cause: UpstreamCause, options?: NovaErrorOptions) {
    const raw: ErrorDetails = { service: cause?.service ?? "unknown" };
    if (cause?.status !== undefined) raw["status"] = cause.status;
    if (cause?.summary !== undefined) raw["summary"] = cause.summary;
    super("upstream-error", message, false, { cause: raw }, options);
    const c = this.details["cause"];
    const o = c !== null && typeof c === "object" && !Array.isArray(c) ? c : {};
    const safe: UpstreamCause = { service: s(o["service"]) ?? "unknown" };
    const st = n(o["status"]);
    const sum = s(o["summary"]);
    if (st !== undefined) safe.status = st;
    if (sum !== undefined) safe.summary = sum;
    // Keep the details in step with the typed field (service always present).
    this.details["cause"] = { ...safe };
    this.upstream = safe;
  }
}

/** An optional capability this implementation does not have (marked in its manifest). */
export class NovaNotSupportedError extends NovaError {
  readonly code = "not-supported";
  readonly capability: string;
  constructor(message: string, capability: string, options?: NovaErrorOptions) {
    super("not-supported", message, false, { capability }, options);
    this.capability = s(this.details["capability"]) ?? "unknown";
    this.details["capability"] = this.capability;
  }
}

export const REDACTED = "[redacted]";

// Text patterns, applied in this order. Each keeps the label and replaces only
// the credential, so a message stays readable.

/** A PEM or PGP private key block, or its start if the end was cut off. */
const PEM_PRIVATE_KEY = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|$)/g;

/**
 * An Authorization or Cookie header: the whole value goes, whatever the
 * scheme ("Token x", "Digest a=b, c=d", "sid=x; Path=/"), to the end of the line.
 */
const HEADER = /(?<![A-Za-z0-9])((?:proxy-)?authorization|(?:set-)?cookie)(\s*[:=]\s*)(?!\s*\[redacted\])[^\r\n]+/gi;

/**
 * Names of a secret in "name=value" / "name: value" text. The edges are
 * "not a letter or digit" rather than \b, because "_" is a word character and
 * \b would miss "client_secret=" and "AWS_SECRET_ACCESS_KEY=".
 */
const SECRET_NAME = [
  "(?:api|access|secret|private|priv|client|ssh|signing|encryption|master|account|shared[ _.-]?access)[ _.-]?key",
  "(?:access|refresh|id|auth|session|bearer|security|csrf|xsrf)[ _.-]?token",
  "client[ _.-]?secret",
  "token", "secret", "password", "passwd", "pwd", "passphrase", "passcode", "pass",
  "credentials?", "creds", "jwt", "sig", "shared[ _.-]?access[ _.-]?signature",
  "pin", "pin[ _.-]?code", "subscription[ _.-]?key",
].join("|");
/**
 * A password-like label followed by ":" or "=" and an unquoted value: the
 * value can be several words ("password=correct horse battery staple"), so
 * it goes to the end of the line. Quoted values are left to KEY_VALUE.
 */
const PASSWORD_LINE = /(?<![A-Za-z0-9])(password|passwd|passphrase|passcode|pwd)(\s*[:=][ \t]*)(?![ \t"'\\]|\[redacted\])[^\r\n]+/gi;
/**
 * name, separator (":", "=", or URL-encoded "=" / ":"), value. A quote
 * around the name or value may be JSON-escaped (`{\\"password\\":\\"x\\"}`).
 */
const KEY_VALUE = new RegExp(
  `(?<![A-Za-z0-9])(${SECRET_NAME})(?![A-Za-z0-9])(\\\\?["']?\\s*(?:[:=]|%3[dDaA])\\s*)(?!\\[redacted\\])(\\\\?"[^"]*"|'[^']*'|[^\\s&,;"'\\\\]+)`,
  "gi",
);
/**
 * A bare credential query parameter (`?key=...`, `&key=...`): Google's `key`,
 * OAuth's `code`, Firebase's `auth`.
 */
const QUERY_KEY = /([?&;](?:key|code|access_code|auth)=)(?!\[redacted\])[^&#\s"'<>]+/gi;
/**
 * "code=" after a space or at the start (`exchange failed for code=4/0AX...`):
 * an OAuth code quoted outside its URL. Only an opaque-looking value goes, so
 * "code=502" and "code=ENOENT" survive.
 */
const BARE_CODE = /(?<!\S)(code=)(?!\[redacted\])([^&#\s"'<>]+)/gi;
/** Webhook URLs whose path is the credential (Slack, Discord). */
const WEBHOOK = /((?:hooks\.slack\.com\/(?:services|workflows|triggers)|(?:discord|discordapp)\.com\/api\/webhooks)\/)(?!\[redacted\])[^\s"'<>]+/gi;
/** A Telegram bot token, bare or in a bot API path (`/bot123456:AA.../sendMessage`). */
const TELEGRAM = /(?<![A-Za-z0-9])(bot)?[0-9]{5,}:[A-Za-z0-9_-]{30,}/g;
/** "apikey X" / "api key X": names unambiguous enough to need no separator. */
const KEY_SPACE_VALUE = /(?<![A-Za-z0-9])(api[ _.-]?key)(\s+)(?!\[redacted\])([A-Za-z0-9._~+/=-]{4,})/gi;

/**
 * A secret word, then (after "is" / "was") a value with no separator:
 * "token 9f8e7d6c", "the token is 9f8e7d6c", "with password hunter2". Only an
 * opaque-looking value is taken (see opaque()), so "the token is expired"
 * and "password reset failed" survive.
 */
const WORD_VALUE = /(?<![A-Za-z0-9])(token|secret|password|passwd|passphrase|passcode|pwd)((?:\s+(?:is|was))?\s+)(?!\[redacted\])([A-Za-z0-9._~+/=-]+)/gi;
/** Looks like a credential rather than a word: has a digit (6+), mixed case (12+), or is long (24+). */
const opaque = (v: string): boolean =>
  (v.length >= 6 && /[0-9]/.test(v)) || (v.length >= 12 && /[a-z]/.test(v) && /[A-Z]/.test(v)) || v.length >= 24;

/**
 * "Bearer X" / "Bearer: X" / "Basic X". The credential must hold a digit or
 * be long, so "the bearer of bad news" and "basic training" survive.
 */
const SCHEME = /(?<![A-Za-z0-9])(bearer|basic)(\s*:\s*|\s+)((?=[A-Za-z0-9._~+/=-]*[0-9])[A-Za-z0-9._~+/=-]{4,}|[A-Za-z0-9._~+/=-]{16,})/gi;

/** Credentials recognisable by their prefix alone. */
const PREFIXED = [
  /(?<![A-Za-z0-9])(?:sk|pk|rk|ghp|gho|ghs|ghu|ghr|github_pat|xox[abpre])[-_][A-Za-z0-9_-]{10,}/g, // OpenAI/Anthropic/Stripe, GitHub, Slack
  /(?<![A-Za-z0-9])glpat-[A-Za-z0-9_-]{20,}/g, // GitLab
  /(?<![A-Za-z0-9])(?:AKIA|ASIA|ABIA|ACCA)[A-Z0-9]{16}(?![A-Za-z0-9])/g, // AWS access key id
  /(?<![A-Za-z0-9])AIza[0-9A-Za-z_-]{30,}/g, // Google API key
  /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, // JWT
  /(?<![A-Za-z0-9])(?:hf|npm)_[A-Za-z0-9]{30,}/g, // Hugging Face, npm
  /(?<![A-Za-z0-9])SG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}/g, // SendGrid
  /(?<![A-Za-z0-9])hv[sbr]\.[A-Za-z0-9_-]{20,}/g, // HashiCorp Vault
];

/**
 * user:password@ in a URL; the user may be empty (`redis://:pass@host`). The
 * password may hold "/" and "@" (unescaped, as people paste them), so it runs
 * to the last "@" within 256 characters (the bound keeps this linear). A
 * "host:port/path@..." is not a password: a value that starts with a port
 * number and "/" is left alone.
 */
const URL_PASSWORD = /(\/\/[^/\s:@]*):(?!\[redacted\]@)([^\s?#]{1,256})@/g;
const PORT_THEN_PATH = /^[0-9]{1,5}\//;

/**
 * Backstop redaction of obvious credentials in text: PEM/PGP private key
 * blocks, Authorization/Cookie headers, name=value secrets (also URL-encoded,
 * JSON-escaped and in query strings, including a bare `key=`, `auth=` or
 * `code=`, and an opaque `code=` after a space), PINs,
 * multi-word passwords (to the end of the line), bearer/basic credentials,
 * well-known token prefixes (AWS, Google, GitHub, GitLab, Slack, sk-/pk-,
 * Hugging Face, npm, SendGrid, Vault), JWTs, Telegram bot tokens, Slack and
 * Discord webhook URLs, Azure AccountKey / SAS values, and URL passwords
 * (also with an empty user). It is a pattern backstop and will never be
 * complete: adapters must not put secrets in messages at all, and error
 * details do not rely on it (they are an allow-list). Idempotent; every
 * pattern runs in linear time.
 */
export function redactSecrets(text: string): string {
  let out = text
    .replace(PEM_PRIVATE_KEY, REDACTED)
    .replace(HEADER, (_m, name: string, sep: string) => `${name}${sep}${REDACTED}`)
    .replace(WEBHOOK, `$1${REDACTED}`)
    .replace(TELEGRAM, (_m, bot: string | undefined) => `${bot ?? ""}${REDACTED}`)
    .replace(PASSWORD_LINE, (_m, name: string, sep: string) => `${name}${sep}${REDACTED}`)
    .replace(KEY_VALUE, (_m, name: string, sep: string) => `${name}${sep}${REDACTED}`)
    .replace(QUERY_KEY, `$1${REDACTED}`)
    .replace(BARE_CODE, (m, name: string, value: string) => (opaque(value) ? `${name}${REDACTED}` : m))
    .replace(KEY_SPACE_VALUE, (_m, name: string, sep: string) => `${name}${sep}${REDACTED}`)
    .replace(WORD_VALUE, (m, name: string, sep: string, value: string) => (opaque(value) ? `${name}${sep}${REDACTED}` : m))
    .replace(SCHEME, (_m, scheme: string, sep: string) => `${scheme}${sep}${REDACTED}`);
  for (const p of PREFIXED) out = out.replace(p, REDACTED);
  return out.replace(URL_PASSWORD, (m, user: string, pw: string) => (PORT_THEN_PATH.test(pw) ? m : `${user}:${REDACTED}@`));
}

/** "X-Api-Key" -> ["x", "api", "key"]; "privKey" -> ["priv", "key"]; "APIKey" -> ["api", "key"]. */
function keyWords(key: string): string[] {
  return key
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

/** A word that marks a secret wherever it appears in the key ("AWS_SECRET_ACCESS_KEY", "session_cookie"). */
const SECRET_WORD = new Set([
  "password", "passwords", "passwd", "pwd", "passphrase", "passcode", "secret", "secrets", "cookie", "cookies",
  "credential", "credentials", "creds", "cred", "authorization", "bearer",
  // Written as one word.
  "apikey", "apikeys", "privatekey", "privkey", "accesskey", "secretkey", "accesstoken", "refreshtoken",
  "idtoken", "authtoken", "sessiontoken", "clientsecret",
  "seedphrase", "recoverycode", "recoverycodes", "pincode", "mfacode", "connectionstring", "webhookurl", "passphrases",
]);
/** A word that marks a secret as the key's last word only: "sessionToken" yes, "tokenCount" no. */
const SECRET_LAST_WORD = new Set(["token", "auth", "session", "pass", "pin", "otp", "totp", "jwt", "dsn", "mnemonic", "mnemonics", "webhook"]);
/** "key" as the last word marks a secret after one of these: "api key", "ssh_key", "privKey". */
const KEY_QUALIFIER = new Set([
  "api", "access", "secret", "private", "priv", "client", "ssh", "signing", "encryption", "master", "account", "shared",
  "session", "auth", "subscription", "license", "licence",
]);
const CODE_QUALIFIER: ReadonlySet<string> = new Set(["pin", "mfa", "otp", "totp", "recovery", "backup", "verification", "auth", "security", "sms", "access"]);
/**
 * Two-word secrets: the last word (singular or plural) after one of its
 * qualifiers. "apiKeys", "pinCode", "recoveryCodes", "seedPhrase",
 * "webhookUrl", "connectionString", "accessTokens"; but not "keys",
 * "statusCode", "maxTokens".
 */
const QUALIFIED_LAST_WORD = new Map<string, ReadonlySet<string>>([
  ["key", KEY_QUALIFIER],
  ["keys", KEY_QUALIFIER],
  ["code", CODE_QUALIFIER],
  ["codes", CODE_QUALIFIER],
  ["phrase", new Set(["seed", "recovery", "secret", "pass", "mnemonic"])],
  ["url", new Set(["webhook", "hook", "callback"])],
  ["uri", new Set(["webhook", "hook"])],
  ["string", new Set(["connection", "conn"])],
  ["tokens", new Set(["access", "refresh", "id", "auth", "session", "bearer", "api"])],
]);
/** Trailing words that do not change what a key holds: "tokenValue" is a token. */
const VALUE_WORDS = new Set(["value", "values", "val"]);

/**
 * Keys whose values are never kept, whatever they hold. The key is split into
 * words (camelCase, "_", "-", ".", spaces) and matched by word, so "Api Key",
 * "x.api.key", "X-Auth" and "sessionToken" match, while "sessionId",
 * "maxTokens", "tokenCount" and "secretary" do not.
 */
export function isSecretKey(key: string): boolean {
  const words = keyWords(key);
  while (words.length > 1 && VALUE_WORDS.has(words.at(-1)!)) words.pop();
  const last = words.at(-1);
  if (last === undefined) return false;
  if (words.some((w) => SECRET_WORD.has(w))) return true;
  if (SECRET_LAST_WORD.has(last)) return true;
  const qualifiers = QUALIFIED_LAST_WORD.get(last);
  return qualifiers !== undefined && words.length > 1 && qualifiers.has(words.at(-2)!);
}
export const TRUNCATED = "[truncated]";

/** Size caps on error details, so an error cannot carry a payload. */
export const DETAILS_LIMITS = {
  /** Nesting below the top-level details object. */
  maxDepth: 6,
  /** Keys per object / items per array (one slot is the truncation marker). */
  maxEntries: 50,
  /** Values in the whole details tree. */
  maxNodes: 500,
  /** Characters per string. */
  maxString: 1024,
  /** Characters per key. */
  maxKey: 128,
} as const;

/**
 * Makes arbitrary error details safe to log, store and send: plain JSON only,
 * every string passed through redactSecrets, every value under a
 * secret-looking key replaced by "[redacted]", and depth, breadth, total size
 * and string length capped ("[truncated]" marks what was cut). Idempotent.
 * Anything that is not a plain object returns {}.
 */
export function sanitizeDetails(details: unknown): ErrorDetails {
  if (!isPlainRecord(details)) return {};
  const budget = { nodes: DETAILS_LIMITS.maxNodes };
  return sanitizeObject(details, 0, budget);
}

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

// Budget accounting is chosen so a second pass gives the same result:
// every value costs one node, except a truncation marker (and a container cut
// for depth, which becomes one), which costs nothing.

/** Keys that could reach a prototype if copied onto an object; never copied. */
const PROTO_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function sanitizeObject(o: Record<string, unknown>, depth: number, budget: { nodes: number }): ErrorDetails {
  const out: ErrorDetails = {};
  const keys = Object.keys(o);
  const room = keys.length > DETAILS_LIMITS.maxEntries ? DETAILS_LIMITS.maxEntries - 1 : keys.length;
  let kept = 0;
  for (const rawKey of keys) {
    if (rawKey === TRUNCATED) {
      out[TRUNCATED] = true;
      continue;
    }
    if (kept >= room || budget.nodes <= 0) {
      out[TRUNCATED] = true;
      break;
    }
    if (PROTO_KEYS.has(rawKey)) continue;
    const raw = o[rawKey];
    if (raw === undefined || typeof raw === "function" || typeof raw === "symbol") continue;
    const key = redactSecrets(rawKey).slice(0, DETAILS_LIMITS.maxKey);
    if (PROTO_KEYS.has(key)) continue;
    out[key] = isSecretKey(rawKey) || isSecretKey(key) ? spend(budget, REDACTED) : sanitizeValue(raw, depth + 1, budget);
    kept++;
  }
  return out;
}

function spend<T extends JsonValue>(budget: { nodes: number }, v: T): T {
  budget.nodes--;
  return v;
}

function sanitizeValue(v: unknown, depth: number, budget: { nodes: number }): JsonValue {
  if (v === TRUNCATED) return TRUNCATED;
  if (v === null || typeof v === "boolean") return spend(budget, v);
  if (typeof v === "number") return spend(budget, Number.isFinite(v) ? v : null);
  if (typeof v === "string") {
    return spend(budget, redactSecrets(v.slice(0, DETAILS_LIMITS.maxString * 2)).slice(0, DETAILS_LIMITS.maxString));
  }
  if (typeof v !== "object") return spend(budget, null); // bigint, function, undefined: not JSON
  if (depth > DETAILS_LIMITS.maxDepth) return TRUNCATED;
  budget.nodes--;
  if (Array.isArray(v)) {
    const room = v.length > DETAILS_LIMITS.maxEntries ? DETAILS_LIMITS.maxEntries - 1 : v.length;
    const out: JsonValue[] = [];
    for (let i = 0; i < v.length; i++) {
      if (i >= room || budget.nodes <= 0) {
        out.push(TRUNCATED);
        break;
      }
      out.push(sanitizeValue(v[i], depth + 1, budget));
    }
    return out;
  }
  return sanitizeObject(v as Record<string, unknown>, depth, budget);
}

/**
 * Rebuilds a typed error from its wire form (e.g. received from a Python
 * sidecar). The input is untrusted and may not match the schema: details are
 * cut to the code's allow-list before any field is read, a non-string message
 * becomes "", a non-boolean retryable falls back to the code's default, and
 * an unknown code becomes a NovaUpstreamError with no details (the other side
 * failed in a way this side has no code for), so the result is always a
 * NovaError.
 */
export function fromWire(wire: unknown): NovaError {
  const w: Record<string, unknown> = isPlainRecord(wire) ? wire : {};
  const message = s(w["message"]) ?? "";
  const opts: NovaErrorOptions = {};
  if (typeof w["retryable"] === "boolean") opts.retryable = w["retryable"];
  const code = w["code"];
  const known = typeof code === "string" && Object.hasOwn(ERROR_DETAIL_RULES, code);
  const d = known ? allowedDetails(code as NovaErrorCode, w["details"]) : {};
  switch (known ? (code as NovaErrorCode) : undefined) {
    case "timeout":
      return new NovaTimeoutError(message, n(d["timeoutMs"]) ?? 0, opts);
    case "unavailable":
      return new NovaUnavailableError(message, opts);
    case "not-found":
      return new NovaNotFoundError(message, opts);
    case "permission-denied": {
      const reason = s(d["reason"]);
      const info: PermissionDeniedInfo = {
        reason: reason === "namespace" || reason === "approval-tier" ? reason : "permission",
      };
      const ns = s(d["namespace"]);
      const req = d["requiredTier"];
      const held = d["heldTier"];
      if (ns !== undefined) info.namespace = ns;
      if (req === 0 || req === 1 || req === 2 || req === 3) info.requiredTier = req;
      if (held === 0 || held === 1 || held === 2 || held === 3) info.heldTier = held;
      return new NovaPermissionDeniedError(message, info, opts);
    }
    case "budget-exceeded":
      return new NovaBudgetExceededError(message, n(d["limitCents"]) ?? 0, n(d["spentCents"]) ?? 0, opts);
    case "invalid-input": {
      const raw = Array.isArray(d["issues"]) ? d["issues"] : [];
      const issues: InputIssue[] = raw.flatMap((i) =>
        i !== null && typeof i === "object" && !Array.isArray(i)
          ? [{ path: s(i["path"]) ?? "", message: s(i["message"]) ?? "" }]
          : [],
      );
      return new NovaInvalidInputError(message, issues, opts);
    }
    case "conflict":
      return new NovaConflictError(message, opts);
    case "rate-limited":
      return new NovaRateLimitedError(message, n(d["retryAfterMs"]), opts);
    case "upstream-error": {
      const c = d["cause"];
      const cause: UpstreamCause = { service: "unknown" };
      if (c !== null && typeof c === "object" && !Array.isArray(c)) {
        cause.service = s(c["service"]) ?? "unknown";
        const st = n(c["status"]);
        const sum = s(c["summary"]);
        if (st !== undefined) cause.status = st;
        if (sum !== undefined) cause.summary = sum;
      }
      return new NovaUpstreamError(message, cause, opts);
    }
    case "not-supported":
      return new NovaNotSupportedError(message, s(d["capability"]) ?? "unknown", opts);
    default:
      return new NovaUpstreamError(message, { service: "unknown", summary: "unknown error code" }, opts);
  }
}

export function isNovaError(e: unknown): e is NovaError {
  return e instanceof NovaError;
}
