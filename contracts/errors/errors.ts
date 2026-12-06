// The shared error taxonomy. Every port returns one of these, never a raw
// vendor error: a timeout is a NovaTimeoutError from every search adapter,
// whichever service is behind it (docs/architecture/14-repo-structure-and-contracts.md).
//
// The wire form (code, message, retryable, details) is defined by
// contracts/schemas/nova-error.schema.json so non-TypeScript services read
// the same errors. These classes add nothing a wire error cannot carry.
//
// No error here ever holds a raw vendor error, response body, header or
// secret. Adapters translate; they do not wrap. As a backstop, details are
// sanitised (see sanitizeDetails) when an error is built, when it is
// serialised, and when one is received off the wire.

import type { ApprovalTier, Namespace } from "../schemas/common.ts";
import type { NovaErrorCode, NovaErrorWire } from "../schemas/nova-error.ts";

export type { NovaErrorCode, NovaErrorWire };

/** Plain JSON, the only thing error details may hold. */
export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };
export type ErrorDetails = { [key: string]: JsonValue };

export interface NovaErrorOptions {
  /** Override the code's default retryability. */
  retryable?: boolean;
  details?: ErrorDetails;
}

const MAX_MESSAGE = 2048;

/** Base of the taxonomy. Construct a subclass, not this. */
export abstract class NovaError extends Error {
  abstract readonly code: NovaErrorCode;
  readonly retryable: boolean;
  readonly details: ErrorDetails;

  constructor(message: string, retryable: boolean, options: NovaErrorOptions = {}) {
    super(redactSecrets(message).slice(0, MAX_MESSAGE));
    this.retryable = options.retryable ?? retryable;
    this.details = sanitizeDetails(options.details ?? {});
  }

  override get name(): string {
    return this.constructor.name;
  }

  /** The wire form, safe to log, store, or send to another service. */
  toWire(): NovaErrorWire {
    // Sanitised again: `message` and `details` are writable and could have
    // been changed after construction.
    const message = typeof this.message === "string" ? redactSecrets(this.message).slice(0, MAX_MESSAGE) : "";
    const wire: NovaErrorWire = { code: this.code, message, retryable: this.retryable };
    const details = sanitizeDetails(this.details);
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
    super(message, true, { ...options, details: { ...options?.details, timeoutMs } });
    this.timeoutMs = timeoutMs;
  }
}

/** The service is down or unreachable right now. */
export class NovaUnavailableError extends NovaError {
  readonly code = "unavailable";
  constructor(message: string, options?: NovaErrorOptions) {
    super(message, true, options);
  }
}

/** The thing asked for does not exist (or the caller may not know it exists). */
export class NovaNotFoundError extends NovaError {
  readonly code = "not-found";
  constructor(message: string, options?: NovaErrorOptions) {
    super(message, false, options);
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
    const details: ErrorDetails = { ...options?.details, reason: info.reason };
    if (info.namespace !== undefined) details["namespace"] = info.namespace;
    if (info.requiredTier !== undefined) details["requiredTier"] = info.requiredTier;
    if (info.heldTier !== undefined) details["heldTier"] = info.heldTier;
    super(message, false, { ...options, details });
    this.info = info;
  }
}

/** Spending would go past a budget cap. */
export class NovaBudgetExceededError extends NovaError {
  readonly code = "budget-exceeded";
  readonly limitCents: number;
  readonly spentCents: number;
  constructor(message: string, limitCents: number, spentCents: number, options?: NovaErrorOptions) {
    super(message, false, { ...options, details: { ...options?.details, limitCents, spentCents } });
    this.limitCents = limitCents;
    this.spentCents = spentCents;
  }
}

/** One problem with an input, located by JSON pointer. */
export interface InputIssue {
  /** JSON pointer into the input, "" for the whole input. */
  path: string;
  message: string;
}

/** The input is malformed or fails its schema. */
export class NovaInvalidInputError extends NovaError {
  readonly code = "invalid-input";
  readonly issues: InputIssue[];
  constructor(message: string, issues: InputIssue[] = [], options?: NovaErrorOptions) {
    const safe = issues.map((i) => ({ path: i.path, message: redactSecrets(i.message) }));
    super(message, false, { ...options, details: { ...options?.details, issues: safe } });
    this.issues = safe;
  }
}

/** The change clashes with the current state (a version moved, a name is taken). */
export class NovaConflictError extends NovaError {
  readonly code = "conflict";
  constructor(message: string, options?: NovaErrorOptions) {
    super(message, false, options);
  }
}

/** The service or provider is rate limiting; try again later. */
export class NovaRateLimitedError extends NovaError {
  readonly code = "rate-limited";
  readonly retryAfterMs: number | undefined;
  constructor(message: string, retryAfterMs?: number, options?: NovaErrorOptions) {
    super(message, true, {
      ...options,
      details: retryAfterMs === undefined ? { ...options?.details } : { ...options?.details, retryAfterMs },
    });
    this.retryAfterMs = retryAfterMs;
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
    const safe: UpstreamCause = { service: cause.service };
    if (cause.status !== undefined) safe.status = cause.status;
    if (cause.summary !== undefined) safe.summary = redactSecrets(cause.summary).slice(0, 512);
    super(message, false, { ...options, details: { ...options?.details, cause: { ...safe } } });
    this.upstream = safe;
  }
}

/** An optional capability this implementation does not have (marked in its manifest). */
export class NovaNotSupportedError extends NovaError {
  readonly code = "not-supported";
  readonly capability: string;
  constructor(message: string, capability: string, options?: NovaErrorOptions) {
    super(message, false, { ...options, details: { ...options?.details, capability } });
    this.capability = capability;
  }
}

export const REDACTED = "[redacted]";

// Text patterns, applied in this order. Each keeps the label and replaces only
// the credential, so a message stays readable.

/** A PEM private key block, or its start if the end was cut off. */
const PEM_PRIVATE_KEY = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g;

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
].join("|");
/** name, separator (":", "=", or URL-encoded "=" / ":"), value. */
const KEY_VALUE = new RegExp(
  `(?<![A-Za-z0-9])(${SECRET_NAME})(?![A-Za-z0-9])(["']?\\s*(?:[:=]|%3[dDaA])\\s*)(?!\\[redacted\\])("[^"]*"|'[^']*'|[^\\s&,;"']+)`,
  "gi",
);
/** "apikey X" / "api key X": names unambiguous enough to need no separator. */
const KEY_SPACE_VALUE = /(?<![A-Za-z0-9])(api[ _.-]?key)(\s+)(?!\[redacted\])([A-Za-z0-9._~+/=-]{4,})/gi;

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
];

/** user:password@ in a URL. */
const URL_PASSWORD = /(\/\/[^/\s:@]+):[^@\s/]+@/g;

/**
 * Backstop redaction of obvious credentials in text: private key blocks,
 * Authorization/Cookie headers, name=value secrets (also URL-encoded and in
 * query strings), bearer/basic credentials, well-known token prefixes (AWS,
 * Google, GitHub, GitLab, Slack, sk-/pk-), JWTs, Azure AccountKey / SAS
 * values, and URL passwords. It is a second line of defence: adapters must
 * not put secrets in messages at all. Idempotent.
 */
export function redactSecrets(text: string): string {
  let out = text
    .replace(PEM_PRIVATE_KEY, REDACTED)
    .replace(HEADER, (_m, name: string, sep: string) => `${name}${sep}${REDACTED}`)
    .replace(KEY_VALUE, (_m, name: string, sep: string) => `${name}${sep}${REDACTED}`)
    .replace(KEY_SPACE_VALUE, (_m, name: string, sep: string) => `${name}${sep}${REDACTED}`)
    .replace(SCHEME, (_m, scheme: string, sep: string) => `${scheme}${sep}${REDACTED}`);
  for (const p of PREFIXED) out = out.replace(p, REDACTED);
  return out.replace(URL_PASSWORD, `$1:${REDACTED}@`);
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
]);
/** A word that marks a secret as the key's last word only: "sessionToken" yes, "tokenCount" no. */
const SECRET_LAST_WORD = new Set(["token", "auth", "session", "pass", "pin", "otp", "jwt"]);
/** "key" as the last word marks a secret after one of these: "api key", "ssh_key", "privKey". */
const KEY_QUALIFIER = new Set([
  "api", "access", "secret", "private", "priv", "client", "ssh", "signing", "encryption", "master", "account", "shared",
  "session", "auth", "subscription", "license", "licence",
]);

/**
 * Keys whose values are never kept, whatever they hold. The key is split into
 * words (camelCase, "_", "-", ".", spaces) and matched by word, so "Api Key",
 * "x.api.key", "X-Auth" and "sessionToken" match, while "sessionId",
 * "maxTokens", "tokenCount" and "secretary" do not.
 */
export function isSecretKey(key: string): boolean {
  const words = keyWords(key);
  const last = words.at(-1);
  if (last === undefined) return false;
  if (words.some((w) => SECRET_WORD.has(w))) return true;
  if (SECRET_LAST_WORD.has(last)) return true;
  return last === "key" && words.length > 1 && KEY_QUALIFIER.has(words.at(-2)!);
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
    const raw = o[rawKey];
    if (raw === undefined || typeof raw === "function" || typeof raw === "symbol") continue;
    const key = redactSecrets(rawKey).slice(0, DETAILS_LIMITS.maxKey);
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

const n = (v: unknown): number | undefined => (typeof v === "number" ? v : undefined);
const s = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);

/**
 * Rebuilds a typed error from its wire form (e.g. received from a Python
 * sidecar). The input is untrusted and may not match the schema: a
 * non-string message becomes "", a non-boolean retryable falls back to the
 * code's default, and an unknown code becomes a NovaUpstreamError (the
 * other side failed in a way this side has no code for), so the result is
 * always a NovaError.
 */
export function fromWire(wire: NovaErrorWire): NovaError {
  const w: Record<string, unknown> = isPlainRecord(wire) ? wire : {};
  // Sanitise before any field is read, so the typed fields (capability,
  // namespace, upstream summary...) are as clean as the details.
  const d = sanitizeDetails(w["details"]);
  const message = s(w["message"]) ?? "";
  const opts: NovaErrorOptions = { details: d };
  if (typeof w["retryable"] === "boolean") opts.retryable = w["retryable"];
  const code = w["code"] as NovaErrorCode;
  switch (code) {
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
      const req = n(d["requiredTier"]);
      const held = n(d["heldTier"]);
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
