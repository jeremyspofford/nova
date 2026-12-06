import type { ApprovalTier, Namespace } from "../schemas/common.ts";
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
    details?: ErrorDetails;
}
/** Base of the taxonomy. Construct a subclass, not this. */
export declare abstract class NovaError extends Error {
    abstract readonly code: NovaErrorCode;
    readonly retryable: boolean;
    readonly details: ErrorDetails;
    constructor(message: string, retryable: boolean, options?: NovaErrorOptions);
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
/** The input is malformed or fails its schema. */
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
 * Backstop redaction of obvious credentials in text: private key blocks,
 * Authorization/Cookie headers, name=value secrets (also URL-encoded and in
 * query strings), bearer/basic credentials, well-known token prefixes (AWS,
 * Google, GitHub, GitLab, Slack, sk-/pk-), JWTs, Azure AccountKey / SAS
 * values, and URL passwords. It is a second line of defence: adapters must
 * not put secrets in messages at all. Idempotent.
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
 * sidecar). The input is untrusted and may not match the schema: a
 * non-string message becomes "", a non-boolean retryable falls back to the
 * code's default, and an unknown code becomes a NovaUpstreamError (the
 * other side failed in a way this side has no code for), so the result is
 * always a NovaError.
 */
export declare function fromWire(wire: NovaErrorWire): NovaError;
export declare function isNovaError(e: unknown): e is NovaError;
