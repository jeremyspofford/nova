import type { EventType, Namespace, Timestamp } from "../schemas/common.ts";
/** Who emitted the event. */
export interface EventSource {
    kind: "core" | "service" | "adapter" | "agent" | "device";
    /** An identifier such as 'agents', 'search-searxng' or 'claude@dell', never text. */
    id: string;
}
/** The base every event on the hub's event bus composes (rule 5: services talk only through port calls or contract events). Not publishable on its own: its payload is open, so the bus validates each event against its type's own schema (a core type in BaseEvent, or an extension type registered from a manifest's events) and refuses a type that has none (ADR 0001). Publishers take BaseEvent, not EventEnvelope. */
export interface EventEnvelope {
    /** Envelope format version. */
    specVersion: 1;
    /** Unique per event; consumers de-duplicate on it. An identifier, never text. */
    id: string;
    /** Names the event's schema. A type with no registered schema is refused, never envelope-checked only. */
    type: EventType;
    time: Timestamp;
    /** Namespace the event belongs to. Subscribers only receive events from namespaces they may access. */
    namespace: Namespace;
    /** Who emitted the event. */
    source: EventSource;
    /** Groups events of one flow (e.g. one run id). */
    correlationId?: string;
    /** Id of the event that caused this one. */
    causationId?: string;
    /** Event-specific body. Open here only because this is the base: each event type replaces it with its own closed payload (ADR 0001: identifiers, never content). */
    payload: Record<string, unknown>;
}
/** The JSON Schema (draft 2020-12) these types are generated from. */
export declare const envelopeSchema: {
    readonly $schema: "https://json-schema.org/draft/2020-12/schema";
    readonly $id: "https://nova.invalid/contracts/events/envelope.schema.json";
    readonly title: "EventEnvelope";
    readonly description: "The base every event on the hub's event bus composes (rule 5: services talk only through port calls or contract events). Not publishable on its own: its payload is open, so the bus validates each event against its type's own schema (a core type in BaseEvent, or an extension type registered from a manifest's events) and refuses a type that has none (ADR 0001). Publishers take BaseEvent, not EventEnvelope.";
    readonly type: "object";
    readonly additionalProperties: false;
    readonly required: readonly ["specVersion", "id", "type", "time", "namespace", "source", "payload"];
    readonly properties: {
        readonly specVersion: {
            readonly description: "Envelope format version.";
            readonly const: 1;
        };
        readonly id: {
            readonly description: "Unique per event; consumers de-duplicate on it. An identifier, never text.";
            readonly type: "string";
            readonly minLength: 1;
            readonly maxLength: 128;
            readonly pattern: "^[A-Za-z0-9_-]+$";
        };
        readonly type: {
            readonly description: "Names the event's schema. A type with no registered schema is refused, never envelope-checked only.";
            readonly $ref: "../schemas/common.schema.json#/$defs/EventType";
        };
        readonly time: {
            readonly $ref: "../schemas/common.schema.json#/$defs/Timestamp";
        };
        readonly namespace: {
            readonly description: "Namespace the event belongs to. Subscribers only receive events from namespaces they may access.";
            readonly $ref: "../schemas/common.schema.json#/$defs/Namespace";
        };
        readonly source: {
            readonly title: "EventSource";
            readonly description: "Who emitted the event.";
            readonly type: "object";
            readonly additionalProperties: false;
            readonly required: readonly ["kind", "id"];
            readonly properties: {
                readonly kind: {
                    readonly type: "string";
                    readonly enum: readonly ["core", "service", "adapter", "agent", "device"];
                };
                readonly id: {
                    readonly description: "An identifier such as 'agents', 'search-searxng' or 'claude@dell', never text.";
                    readonly type: "string";
                    readonly minLength: 1;
                    readonly maxLength: 256;
                    readonly pattern: "^[A-Za-z0-9][A-Za-z0-9._@:-]*$";
                };
            };
        };
        readonly correlationId: {
            readonly description: "Groups events of one flow (e.g. one run id).";
            readonly type: "string";
            readonly minLength: 1;
            readonly maxLength: 128;
            readonly pattern: "^[A-Za-z0-9_-]+$";
        };
        readonly causationId: {
            readonly description: "Id of the event that caused this one.";
            readonly type: "string";
            readonly minLength: 1;
            readonly maxLength: 128;
            readonly pattern: "^[A-Za-z0-9_-]+$";
        };
        readonly payload: {
            readonly description: "Event-specific body. Open here only because this is the base: each event type replaces it with its own closed payload (ADR 0001: identifiers, never content).";
            readonly type: "object";
        };
    };
};
