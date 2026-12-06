import type { ApprovalTier, CapabilityId, Identifier, Namespace } from "./common.ts";
/** The shared error taxonomy on the wire: what every port returns instead of a raw vendor error, in a form any language can read. TypeScript classes for each code live in contracts/errors/. */
export type NovaErrorWire = {
    code: "timeout";
    /** Plain words. Never contains secrets or raw vendor payloads. */
    message: string;
    retryable: boolean;
    /** Code-specific fields. They fail closed: each code allows only its own keys (the oneOf below, kept in step with ERROR_DETAIL_RULES in contracts/errors/errors.ts by a test), each of a fixed type, and identifiers have their schema shape. Never free-form JSON, never secrets. */
    details?: {
        timeoutMs?: number;
        reason?: never;
        namespace?: never;
        requiredTier?: never;
        heldTier?: never;
        limitCents?: never;
        spentCents?: never;
        issues?: never;
        retryAfterMs?: never;
        cause?: never;
        capability?: never;
    };
} | {
    code: "permission-denied";
    /** Plain words. Never contains secrets or raw vendor payloads. */
    message: string;
    retryable: boolean;
    /** Code-specific fields. They fail closed: each code allows only its own keys (the oneOf below, kept in step with ERROR_DETAIL_RULES in contracts/errors/errors.ts by a test), each of a fixed type, and identifiers have their schema shape. Never free-form JSON, never secrets. */
    details?: {
        timeoutMs?: never;
        reason?: "namespace" | "approval-tier" | "permission";
        namespace?: Namespace;
        requiredTier?: ApprovalTier;
        heldTier?: ApprovalTier;
        limitCents?: never;
        spentCents?: never;
        issues?: never;
        retryAfterMs?: never;
        cause?: never;
        capability?: never;
    };
} | {
    code: "budget-exceeded";
    /** Plain words. Never contains secrets or raw vendor payloads. */
    message: string;
    retryable: boolean;
    /** Code-specific fields. They fail closed: each code allows only its own keys (the oneOf below, kept in step with ERROR_DETAIL_RULES in contracts/errors/errors.ts by a test), each of a fixed type, and identifiers have their schema shape. Never free-form JSON, never secrets. */
    details?: {
        timeoutMs?: never;
        reason?: never;
        namespace?: never;
        requiredTier?: never;
        heldTier?: never;
        limitCents?: number;
        spentCents?: number;
        issues?: never;
        retryAfterMs?: never;
        cause?: never;
        capability?: never;
    };
} | {
    code: "invalid-input";
    /** Plain words. Never contains secrets or raw vendor payloads. */
    message: string;
    retryable: boolean;
    /** Code-specific fields. They fail closed: each code allows only its own keys (the oneOf below, kept in step with ERROR_DETAIL_RULES in contracts/errors/errors.ts by a test), each of a fixed type, and identifiers have their schema shape. Never free-form JSON, never secrets. */
    details?: {
        timeoutMs?: never;
        reason?: never;
        namespace?: never;
        requiredTier?: never;
        heldTier?: never;
        limitCents?: never;
        spentCents?: never;
        issues?: {
            /** JSON pointer into the input, "" for the whole input. */
            path?: string;
            message?: string;
        }[];
        retryAfterMs?: never;
        cause?: never;
        capability?: never;
    };
} | {
    code: "rate-limited";
    /** Plain words. Never contains secrets or raw vendor payloads. */
    message: string;
    retryable: boolean;
    /** Code-specific fields. They fail closed: each code allows only its own keys (the oneOf below, kept in step with ERROR_DETAIL_RULES in contracts/errors/errors.ts by a test), each of a fixed type, and identifiers have their schema shape. Never free-form JSON, never secrets. */
    details?: {
        timeoutMs?: never;
        reason?: never;
        namespace?: never;
        requiredTier?: never;
        heldTier?: never;
        limitCents?: never;
        spentCents?: never;
        issues?: never;
        retryAfterMs?: number;
        cause?: never;
        capability?: never;
    };
} | {
    code: "upstream-error";
    /** Plain words. Never contains secrets or raw vendor payloads. */
    message: string;
    retryable: boolean;
    /** Code-specific fields. They fail closed: each code allows only its own keys (the oneOf below, kept in step with ERROR_DETAIL_RULES in contracts/errors/errors.ts by a test), each of a fixed type, and identifiers have their schema shape. Never free-form JSON, never secrets. */
    details?: {
        timeoutMs?: never;
        reason?: never;
        namespace?: never;
        requiredTier?: never;
        heldTier?: never;
        limitCents?: never;
        spentCents?: never;
        issues?: never;
        retryAfterMs?: never;
        cause?: {
            service: Identifier;
            status?: number;
            summary?: string;
        };
        capability?: never;
    };
} | {
    code: "not-supported";
    /** Plain words. Never contains secrets or raw vendor payloads. */
    message: string;
    retryable: boolean;
    /** Code-specific fields. They fail closed: each code allows only its own keys (the oneOf below, kept in step with ERROR_DETAIL_RULES in contracts/errors/errors.ts by a test), each of a fixed type, and identifiers have their schema shape. Never free-form JSON, never secrets. */
    details?: {
        timeoutMs?: never;
        reason?: never;
        namespace?: never;
        requiredTier?: never;
        heldTier?: never;
        limitCents?: never;
        spentCents?: never;
        issues?: never;
        retryAfterMs?: never;
        cause?: never;
        capability?: CapabilityId;
    };
} | {
    code: "unavailable" | "not-found" | "conflict";
    /** Plain words. Never contains secrets or raw vendor payloads. */
    message: string;
    retryable: boolean;
    details?: never;
};
export type NovaErrorCode = "timeout" | "unavailable" | "not-found" | "permission-denied" | "budget-exceeded" | "invalid-input" | "conflict" | "rate-limited" | "upstream-error" | "not-supported";
/** The JSON Schema (draft 2020-12) these types are generated from. */
export declare const novaErrorSchema: {
    readonly $schema: "https://json-schema.org/draft/2020-12/schema";
    readonly $id: "https://nova.invalid/contracts/schemas/nova-error.schema.json";
    readonly title: "NovaErrorWire";
    readonly description: "The shared error taxonomy on the wire: what every port returns instead of a raw vendor error, in a form any language can read. TypeScript classes for each code live in contracts/errors/.";
    readonly type: "object";
    readonly additionalProperties: false;
    readonly required: readonly ["code", "message", "retryable"];
    readonly properties: {
        readonly code: {
            readonly $ref: "#/$defs/NovaErrorCode";
        };
        readonly message: {
            readonly description: "Plain words. Never contains secrets or raw vendor payloads.";
            readonly type: "string";
            readonly maxLength: 2048;
        };
        readonly retryable: {
            readonly type: "boolean";
        };
        readonly details: {
            readonly description: "Code-specific fields. They fail closed: each code allows only its own keys (the oneOf below, kept in step with ERROR_DETAIL_RULES in contracts/errors/errors.ts by a test), each of a fixed type, and identifiers have their schema shape. Never free-form JSON, never secrets.";
            readonly type: "object";
            readonly additionalProperties: false;
            readonly properties: {
                readonly timeoutMs: {
                    readonly type: "number";
                    readonly minimum: 0;
                };
                readonly reason: {
                    readonly type: "string";
                    readonly enum: readonly ["namespace", "approval-tier", "permission"];
                };
                readonly namespace: {
                    readonly $ref: "common.schema.json#/$defs/Namespace";
                };
                readonly requiredTier: {
                    readonly $ref: "common.schema.json#/$defs/ApprovalTier";
                };
                readonly heldTier: {
                    readonly $ref: "common.schema.json#/$defs/ApprovalTier";
                };
                readonly limitCents: {
                    readonly type: "integer";
                    readonly minimum: 0;
                };
                readonly spentCents: {
                    readonly type: "integer";
                    readonly minimum: 0;
                };
                readonly issues: {
                    readonly type: "array";
                    readonly maxItems: 50;
                    readonly items: {
                        readonly type: "object";
                        readonly additionalProperties: false;
                        readonly properties: {
                            readonly path: {
                                readonly description: "JSON pointer into the input, \"\" for the whole input.";
                                readonly type: "string";
                                readonly maxLength: 256;
                            };
                            readonly message: {
                                readonly type: "string";
                                readonly maxLength: 512;
                            };
                        };
                    };
                };
                readonly retryAfterMs: {
                    readonly type: "number";
                    readonly minimum: 0;
                };
                readonly cause: {
                    readonly type: "object";
                    readonly additionalProperties: false;
                    readonly required: readonly ["service"];
                    readonly properties: {
                        readonly service: {
                            readonly $ref: "common.schema.json#/$defs/Identifier";
                        };
                        readonly status: {
                            readonly type: "integer";
                            readonly minimum: 0;
                        };
                        readonly summary: {
                            readonly type: "string";
                            readonly maxLength: 512;
                        };
                    };
                };
                readonly capability: {
                    readonly $ref: "common.schema.json#/$defs/CapabilityId";
                };
            };
        };
    };
    readonly oneOf: readonly [{
        readonly properties: {
            readonly code: {
                readonly const: "timeout";
            };
            readonly details: {
                readonly properties: {
                    readonly reason: false;
                    readonly namespace: false;
                    readonly requiredTier: false;
                    readonly heldTier: false;
                    readonly limitCents: false;
                    readonly spentCents: false;
                    readonly issues: false;
                    readonly retryAfterMs: false;
                    readonly cause: false;
                    readonly capability: false;
                };
            };
        };
    }, {
        readonly properties: {
            readonly code: {
                readonly const: "permission-denied";
            };
            readonly details: {
                readonly properties: {
                    readonly timeoutMs: false;
                    readonly limitCents: false;
                    readonly spentCents: false;
                    readonly issues: false;
                    readonly retryAfterMs: false;
                    readonly cause: false;
                    readonly capability: false;
                };
            };
        };
    }, {
        readonly properties: {
            readonly code: {
                readonly const: "budget-exceeded";
            };
            readonly details: {
                readonly properties: {
                    readonly timeoutMs: false;
                    readonly reason: false;
                    readonly namespace: false;
                    readonly requiredTier: false;
                    readonly heldTier: false;
                    readonly issues: false;
                    readonly retryAfterMs: false;
                    readonly cause: false;
                    readonly capability: false;
                };
            };
        };
    }, {
        readonly properties: {
            readonly code: {
                readonly const: "invalid-input";
            };
            readonly details: {
                readonly properties: {
                    readonly timeoutMs: false;
                    readonly reason: false;
                    readonly namespace: false;
                    readonly requiredTier: false;
                    readonly heldTier: false;
                    readonly limitCents: false;
                    readonly spentCents: false;
                    readonly retryAfterMs: false;
                    readonly cause: false;
                    readonly capability: false;
                };
            };
        };
    }, {
        readonly properties: {
            readonly code: {
                readonly const: "rate-limited";
            };
            readonly details: {
                readonly properties: {
                    readonly timeoutMs: false;
                    readonly reason: false;
                    readonly namespace: false;
                    readonly requiredTier: false;
                    readonly heldTier: false;
                    readonly limitCents: false;
                    readonly spentCents: false;
                    readonly issues: false;
                    readonly cause: false;
                    readonly capability: false;
                };
            };
        };
    }, {
        readonly properties: {
            readonly code: {
                readonly const: "upstream-error";
            };
            readonly details: {
                readonly properties: {
                    readonly timeoutMs: false;
                    readonly reason: false;
                    readonly namespace: false;
                    readonly requiredTier: false;
                    readonly heldTier: false;
                    readonly limitCents: false;
                    readonly spentCents: false;
                    readonly issues: false;
                    readonly retryAfterMs: false;
                    readonly capability: false;
                };
            };
        };
    }, {
        readonly properties: {
            readonly code: {
                readonly const: "not-supported";
            };
            readonly details: {
                readonly properties: {
                    readonly timeoutMs: false;
                    readonly reason: false;
                    readonly namespace: false;
                    readonly requiredTier: false;
                    readonly heldTier: false;
                    readonly limitCents: false;
                    readonly spentCents: false;
                    readonly issues: false;
                    readonly retryAfterMs: false;
                    readonly cause: false;
                };
            };
        };
    }, {
        readonly description: "Codes with no details.";
        readonly properties: {
            readonly code: {
                readonly enum: readonly ["unavailable", "not-found", "conflict"];
            };
            readonly details: false;
        };
    }];
    readonly $defs: {
        readonly NovaErrorCode: {
            readonly title: "NovaErrorCode";
            readonly type: "string";
            readonly enum: readonly ["timeout", "unavailable", "not-found", "permission-denied", "budget-exceeded", "invalid-input", "conflict", "rate-limited", "upstream-error", "not-supported"];
        };
    };
};
