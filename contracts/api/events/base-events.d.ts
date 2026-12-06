import type { ApprovalTier, BudgetEnvelope, HealthStatus, Identifier, ServiceHealth } from "../schemas/common.ts";
import type { NovaErrorWire } from "../schemas/nova-error.ts";
import type { EventEnvelope } from "./envelope.ts";
export interface ServiceHealthChangedPayload {
    serviceId: Identifier;
    previous: HealthStatus;
    current: ServiceHealth;
}
export type ServiceHealthChangedEvent = EventEnvelope & {
    type: "service.health-changed";
    payload: ServiceHealthChangedPayload;
};
export interface AgentSpawnedPayload {
    runId: string;
    kind: "subagent" | "worker" | "scheduled" | "idle";
    goal: string;
    parentRunId?: string;
    approvalTier: ApprovalTier;
    budget: BudgetEnvelope;
    machine?: string;
}
export type AgentSpawnedEvent = EventEnvelope & {
    type: "agent.spawned";
    payload: AgentSpawnedPayload;
};
export interface AgentFinishedPayload {
    runId: string;
    status: "succeeded" | "failed" | "cancelled";
    spentCents: number;
    /** Plain-words result, handed off to the session that asked. */
    summary?: string;
    error?: NovaErrorWire;
}
export type AgentFinishedEvent = EventEnvelope & {
    type: "agent.finished";
    payload: AgentFinishedPayload;
};
/** A memory was created or changed. Carries the id only: no content, title, path or provenance (a path and a provenance source ref are free text that can hold what the memory says), so the event log cannot keep anything a later deletion removes (ADR 0001). Subscribers read the memory through the memory port. */
export interface MemoryWrittenPayload {
    recordId: string;
}
export type MemoryWrittenEvent = EventEnvelope & {
    type: "memory.written";
    payload: MemoryWrittenPayload;
};
/** A memory deletion was requested or completed. Carries the id only: no content, title or path, so the event log cannot keep what was deleted. */
export interface MemoryDeletedPayload {
    recordId: string;
    state: "deleting" | "deleted";
}
export type MemoryDeletedEvent = EventEnvelope & {
    type: "memory.deleted";
    payload: MemoryDeletedPayload;
};
/** The first events the hub needs: service health, background agent lifecycle, memory writes and deletes. Each is an EventEnvelope with a fixed type and payload. */
export type BaseEvent = ServiceHealthChangedEvent | AgentSpawnedEvent | AgentFinishedEvent | MemoryWrittenEvent | MemoryDeletedEvent;
/** The JSON Schema (draft 2020-12) these types are generated from. */
export declare const baseEventsSchema: {
    readonly $schema: "https://json-schema.org/draft/2020-12/schema";
    readonly $id: "https://nova.invalid/contracts/events/base-events.schema.json";
    readonly title: "BaseEvent";
    readonly description: "The first events the hub needs: service health, background agent lifecycle, memory writes and deletes. Each is an EventEnvelope with a fixed type and payload.";
    readonly oneOf: readonly [{
        readonly $ref: "#/$defs/ServiceHealthChangedEvent";
    }, {
        readonly $ref: "#/$defs/AgentSpawnedEvent";
    }, {
        readonly $ref: "#/$defs/AgentFinishedEvent";
    }, {
        readonly $ref: "#/$defs/MemoryWrittenEvent";
    }, {
        readonly $ref: "#/$defs/MemoryDeletedEvent";
    }];
    readonly $defs: {
        readonly ServiceHealthChangedPayload: {
            readonly title: "ServiceHealthChangedPayload";
            readonly type: "object";
            readonly additionalProperties: false;
            readonly required: readonly ["serviceId", "previous", "current"];
            readonly properties: {
                readonly serviceId: {
                    readonly $ref: "../schemas/common.schema.json#/$defs/Identifier";
                };
                readonly previous: {
                    readonly $ref: "../schemas/common.schema.json#/$defs/HealthStatus";
                };
                readonly current: {
                    readonly $ref: "../schemas/common.schema.json#/$defs/ServiceHealth";
                };
            };
        };
        readonly AgentSpawnedPayload: {
            readonly title: "AgentSpawnedPayload";
            readonly type: "object";
            readonly additionalProperties: false;
            readonly required: readonly ["runId", "kind", "goal", "approvalTier", "budget"];
            readonly properties: {
                readonly runId: {
                    readonly type: "string";
                    readonly minLength: 1;
                    readonly maxLength: 128;
                };
                readonly kind: {
                    readonly type: "string";
                    readonly enum: readonly ["subagent", "worker", "scheduled", "idle"];
                };
                readonly goal: {
                    readonly type: "string";
                    readonly minLength: 1;
                    readonly maxLength: 2048;
                };
                readonly parentRunId: {
                    readonly type: "string";
                    readonly minLength: 1;
                    readonly maxLength: 128;
                };
                readonly approvalTier: {
                    readonly $ref: "../schemas/common.schema.json#/$defs/ApprovalTier";
                };
                readonly budget: {
                    readonly $ref: "../schemas/common.schema.json#/$defs/BudgetEnvelope";
                };
                readonly machine: {
                    readonly type: "string";
                    readonly minLength: 1;
                    readonly maxLength: 128;
                };
            };
        };
        readonly AgentFinishedPayload: {
            readonly title: "AgentFinishedPayload";
            readonly type: "object";
            readonly additionalProperties: false;
            readonly required: readonly ["runId", "status", "spentCents"];
            readonly properties: {
                readonly runId: {
                    readonly type: "string";
                    readonly minLength: 1;
                    readonly maxLength: 128;
                };
                readonly status: {
                    readonly type: "string";
                    readonly enum: readonly ["succeeded", "failed", "cancelled"];
                };
                readonly spentCents: {
                    readonly type: "integer";
                    readonly minimum: 0;
                };
                readonly summary: {
                    readonly description: "Plain-words result, handed off to the session that asked.";
                    readonly type: "string";
                    readonly maxLength: 4096;
                };
                readonly error: {
                    readonly $ref: "../schemas/nova-error.schema.json";
                };
            };
        };
        readonly MemoryWrittenPayload: {
            readonly title: "MemoryWrittenPayload";
            readonly description: "A memory was created or changed. Carries the id only: no content, title, path or provenance (a path and a provenance source ref are free text that can hold what the memory says), so the event log cannot keep anything a later deletion removes (ADR 0001). Subscribers read the memory through the memory port.";
            readonly type: "object";
            readonly additionalProperties: false;
            readonly required: readonly ["recordId"];
            readonly properties: {
                readonly recordId: {
                    readonly type: "string";
                    readonly minLength: 1;
                    readonly maxLength: 128;
                    readonly pattern: "^[A-Za-z0-9_-]+$";
                };
            };
        };
        readonly MemoryDeletedPayload: {
            readonly title: "MemoryDeletedPayload";
            readonly description: "A memory deletion was requested or completed. Carries the id only: no content, title or path, so the event log cannot keep what was deleted.";
            readonly type: "object";
            readonly additionalProperties: false;
            readonly required: readonly ["recordId", "state"];
            readonly properties: {
                readonly recordId: {
                    readonly type: "string";
                    readonly minLength: 1;
                    readonly maxLength: 128;
                    readonly pattern: "^[A-Za-z0-9_-]+$";
                };
                readonly state: {
                    readonly type: "string";
                    readonly enum: readonly ["deleting", "deleted"];
                };
            };
        };
        readonly ServiceHealthChangedEvent: {
            readonly title: "ServiceHealthChangedEvent";
            readonly allOf: readonly [{
                readonly $ref: "envelope.schema.json";
            }];
            readonly type: "object";
            readonly required: readonly ["type", "payload"];
            readonly properties: {
                readonly type: {
                    readonly const: "service.health-changed";
                };
                readonly payload: {
                    readonly $ref: "#/$defs/ServiceHealthChangedPayload";
                };
            };
        };
        readonly AgentSpawnedEvent: {
            readonly title: "AgentSpawnedEvent";
            readonly allOf: readonly [{
                readonly $ref: "envelope.schema.json";
            }];
            readonly type: "object";
            readonly required: readonly ["type", "payload"];
            readonly properties: {
                readonly type: {
                    readonly const: "agent.spawned";
                };
                readonly payload: {
                    readonly $ref: "#/$defs/AgentSpawnedPayload";
                };
            };
        };
        readonly AgentFinishedEvent: {
            readonly title: "AgentFinishedEvent";
            readonly allOf: readonly [{
                readonly $ref: "envelope.schema.json";
            }];
            readonly type: "object";
            readonly required: readonly ["type", "payload"];
            readonly properties: {
                readonly type: {
                    readonly const: "agent.finished";
                };
                readonly payload: {
                    readonly $ref: "#/$defs/AgentFinishedPayload";
                };
            };
        };
        readonly MemoryWrittenEvent: {
            readonly title: "MemoryWrittenEvent";
            readonly allOf: readonly [{
                readonly $ref: "envelope.schema.json";
            }];
            readonly type: "object";
            readonly required: readonly ["type", "payload"];
            readonly properties: {
                readonly type: {
                    readonly const: "memory.written";
                };
                readonly payload: {
                    readonly $ref: "#/$defs/MemoryWrittenPayload";
                };
            };
        };
        readonly MemoryDeletedEvent: {
            readonly title: "MemoryDeletedEvent";
            readonly allOf: readonly [{
                readonly $ref: "envelope.schema.json";
            }];
            readonly type: "object";
            readonly required: readonly ["type", "payload"];
            readonly properties: {
                readonly type: {
                    readonly const: "memory.deleted";
                };
                readonly payload: {
                    readonly $ref: "#/$defs/MemoryDeletedPayload";
                };
            };
        };
    };
};
