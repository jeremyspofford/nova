import { type ApprovalTier, type Namespace } from "../schemas/common.ts";
import type { NovaErrorCode, NovaErrorWire } from "../schemas/nova-error.ts";
export type { NovaErrorCode, NovaErrorWire };
/** Plain JSON, the only thing error details may hold. */
export type JsonValue = null | boolean | number | string | JsonValue[] | {
    [key: string]: JsonValue;
};
export type ErrorDetails = {
    [key: string]: JsonValue;
};
export interface NovaErrorOptions {
    /** Override the code's default retryability. */
    retryable?: boolean;
}
/** One allowed detail value: returns the cleaned value, or undefined to drop it. */
export type DetailRule = (v: JsonValue) => JsonValue | undefined;
/**
 * The detail keys each code may carry, and what each may hold. Built from
 * what the error classes need; nothing else survives. Adding a key is a
 * contract change (minor bump of errors/errors).
 */
export declare const ERROR_DETAIL_RULES: {
    readonly [C in NovaErrorCode]: Readonly<Record<string, DetailRule>>;
};
/** The allowed detail keys of every code (ERROR_DETAIL_RULES without the rules). */
export declare const ERROR_DETAIL_KEYS: {
    readonly [C in NovaErrorCode]: readonly string[];
};
/**
 * The details a `code` may carry, from untrusted input: generic sanitising
 * first (plain JSON, redaction, size caps, no prototype keys), then only the
 * code's allowed keys, each of its allowed type. An unknown code keeps nothing.
 */
export declare function allowedDetails(code: NovaErrorCode, details: unknown): ErrorDetails;
/** Base of the taxonomy. Construct a subclass, not this. */
export declare abstract class NovaError extends Error {
    abstract readonly code: NovaErrorCode;
    readonly retryable: boolean;
    readonly details: ErrorDetails;
    /** `details` are the code's typed fields; anything the code does not allow is dropped. */
    protected constructor(code: NovaErrorCode, message: string, retryable: boolean, details: ErrorDetails, options?: NovaErrorOptions);
    get name(): string;
    /** The wire form, safe to log, store, or send to another service. */
    toWire(): NovaErrorWire;
    toJSON(): NovaErrorWire;
}
/** The call did not finish in time. */
export declare class NovaTimeoutError extends NovaError {
    readonly code = "timeout";
    readonly timeoutMs: number;
    constructor(message: string, timeoutMs: number, options?: NovaErrorOptions);
}
/** The service is down or unreachable right now. */
export declare class NovaUnavailableError extends NovaError {
    readonly code = "unavailable";
    constructor(message: string, options?: NovaErrorOptions);
}
/** The thing asked for does not exist (or the caller may not know it exists). */
export declare class NovaNotFoundError extends NovaError {
    readonly code = "not-found";
    constructor(message: string, options?: NovaErrorOptions);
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
export declare class NovaPermissionDeniedError extends NovaError {
    readonly code = "permission-denied";
    readonly info: PermissionDeniedInfo;
    constructor(message: string, info: PermissionDeniedInfo, options?: NovaErrorOptions);
}
/** Spending would go past a budget cap. */
export declare class NovaBudgetExceededError extends NovaError {
    readonly code = "budget-exceeded";
    readonly limitCents: number;
    readonly spentCents: number;
    constructor(message: string, limitCents: number, spentCents: number, options?: NovaErrorOptions);
}
/** One problem with an input, located by JSON pointer. */
export interface InputIssue {
    /** JSON pointer into the input, "" for the whole input. */
    path: string;
    message: string;
}
/** The input is malformed or fails its schema. At most 50 issues are kept. */
export declare class NovaInvalidInputError extends NovaError {
    readonly code = "invalid-input";
    readonly issues: InputIssue[];
    constructor(message: string, issues?: InputIssue[], options?: NovaErrorOptions);
}
/** The change clashes with the current state (a version moved, a name is taken). */
export declare class NovaConflictError extends NovaError {
    readonly code = "conflict";
    constructor(message: string, options?: NovaErrorOptions);
}
/** The service or provider is rate limiting; try again later. */
export declare class NovaRateLimitedError extends NovaError {
    readonly code = "rate-limited";
    readonly retryAfterMs: number | undefined;
    constructor(message: string, retryAfterMs?: number, options?: NovaErrorOptions);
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
export declare class NovaUpstreamError extends NovaError {
    readonly code = "upstream-error";
    /** Named `upstream`, not `cause`: Error.cause conventionally holds a raw error, which this never does. */
    readonly upstream: UpstreamCause;
    constructor(message: string, cause: UpstreamCause, options?: NovaErrorOptions);
}
/** An optional capability this implementation does not have (marked in its manifest). */
export declare class NovaNotSupportedError extends NovaError {
    readonly code = "not-supported";
    readonly capability: string;
    constructor(message: string, capability: string, options?: NovaErrorOptions);
}
export declare const REDACTED = "[redacted]";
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
export declare function redactSecrets(text: string): string;
/**
 * Keys whose values are never kept, whatever they hold. The key is split into
 * words (camelCase, "_", "-", ".", spaces) and matched by word, so "Api Key",
 * "x.api.key", "X-Auth" and "sessionToken" match, while "sessionId",
 * "maxTokens", "tokenCount" and "secretary" do not.
 */
export declare function isSecretKey(key: string): boolean;
export declare const TRUNCATED = "[truncated]";
/** Size caps on error details, so an error cannot carry a payload. */
export declare const DETAILS_LIMITS: {
    /** Nesting below the top-level details object. */
    readonly maxDepth: 6;
    /** Keys per object / items per array (one slot is the truncation marker). */
    readonly maxEntries: 50;
    /** Values in the whole details tree. */
    readonly maxNodes: 500;
    /** Characters per string. */
    readonly maxString: 1024;
    /** Characters per key. */
    readonly maxKey: 128;
};
/**
 * Makes arbitrary error details safe to log, store and send: plain JSON only,
 * every string passed through redactSecrets, every value under a
 * secret-looking key replaced by "[redacted]", and depth, breadth, total size
 * and string length capped ("[truncated]" marks what was cut). Idempotent.
 * Anything that is not a plain object returns {}.
 */
export declare function sanitizeDetails(details: unknown): ErrorDetails;
/**
 * Rebuilds a typed error from its wire form (e.g. received from a Python
 * sidecar). The input is untrusted and may not match the schema: details are
 * cut to the code's allow-list before any field is read, a non-string message
 * becomes "", a non-boolean retryable falls back to the code's default, and
 * an unknown code becomes a NovaUpstreamError with no details (the other side
 * failed in a way this side has no code for), so the result is always a
 * NovaError.
 */
export declare function fromWire(wire: unknown): NovaError;
export declare function isNovaError(e: unknown): e is NovaError;
