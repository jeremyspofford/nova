export type NovaErrorCode = "timeout" | "unavailable" | "not-found" | "permission-denied" | "budget-exceeded" | "invalid-input" | "conflict" | "rate-limited" | "upstream-error" | "not-supported";
/** The shared error taxonomy on the wire: what every port returns instead of a raw vendor error, in a form any language can read. TypeScript classes for each code live in contracts/errors/. */
export interface NovaErrorWire {
    code: NovaErrorCode;
    /** Plain words. Never contains secrets or raw vendor payloads. */
    message: string;
    retryable: boolean;
    /** Code-specific fields (e.g. retryAfterMs for rate-limited). Plain JSON values only; never secrets. */
    details?: Record<string, unknown>;
}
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
            readonly description: "Code-specific fields (e.g. retryAfterMs for rate-limited). Plain JSON values only; never secrets.";
            readonly type: "object";
            readonly additionalProperties: true;
        };
    };
    readonly $defs: {
        readonly NovaErrorCode: {
            readonly title: "NovaErrorCode";
            readonly type: "string";
            readonly enum: readonly ["timeout", "unavailable", "not-found", "permission-denied", "budget-exceeded", "invalid-input", "conflict", "rate-limited", "upstream-error", "not-supported"];
        };
    };
};
