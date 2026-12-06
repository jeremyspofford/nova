import type { ApprovalTier, BudgetEnvelope, CapabilityId, HealthStatus, Identifier } from "../schemas/common.ts";
import type { NovaErrorCode } from "../schemas/nova-error.ts";
import type { RunId, RunOrigin, RunStatus } from "../schemas/run.ts";
import type { EventEnvelope } from "./envelope.ts";
/** A service's health status changed. Statuses and capability ids only: no health message (free text that can quote a failing request); read it from the service's health() when needed. */
export interface ServiceHealthChangedPayload {
    serviceId: Identifier;
    previous: HealthStatus;
    current: HealthStatus;
    /** Optional capabilities unavailable now, so core can degrade gracefully. */
    missingCapabilities?: CapabilityId[];
}
export type ServiceHealthChangedEvent = Omit<EventEnvelope, "type" | "payload"> & {
    type: "service.health-changed";
    payload: ServiceHealthChangedPayload;
};
/** A background run started. No goal: the goal is the owner's words and lives in the run record (read it through runId), which is deleted with the run. */
export type AgentSpawnedPayload = {
    runId: RunId;
    kind: "subagent";
    parentRunId: RunId;
    approvalTier: ApprovalTier;
    budget: BudgetEnvelope;
    machine?: string;
} | {
    runId: RunId;
    kind: "worker" | "scheduled" | "idle";
    parentRunId?: RunId;
    approvalTier: ApprovalTier;
    budget: BudgetEnvelope;
    machine?: string;
};
export type AgentSpawnedEvent = Omit<EventEnvelope, "type" | "payload"> & {
    type: "agent.spawned";
    payload: AgentSpawnedPayload;
};
/** Why the run failed: the error code and whether a retry may help. The message and details stay in the run record. */
export interface RunFailure {
    code: NovaErrorCode;
    retryable: boolean;
}
/** A background run finished. No summary and no error text: both live in the run record (read it through runId), which is deleted with the run. A failed run says why by error code only. */
export type AgentFinishedPayload = {
    runId: RunId;
    status: "failed";
    spentCents: number;
    /** Why the run failed: the error code and whether a retry may help. The message and details stay in the run record. */
    error: RunFailure;
} | {
    runId: RunId;
    status: "succeeded" | "cancelled";
    spentCents: number;
    error?: never;
};
export type AgentFinishedEvent = Omit<EventEnvelope, "type" | "payload"> & {
    type: "agent.finished";
    payload: AgentFinishedPayload;
};
/** A memory was created or changed. Carries the id only: no content, title, path or provenance (a path and a provenance source ref are free text that can hold what the memory says), so the event log cannot keep anything a later deletion removes (ADR 0001). Subscribers read the memory through the memory port. */
export interface MemoryWrittenPayload {
    recordId: string;
}
export type MemoryWrittenEvent = Omit<EventEnvelope, "type" | "payload"> & {
    type: "memory.written";
    payload: MemoryWrittenPayload;
};
/** A memory deletion was requested or completed. Carries the id only: no content, title or path, so the event log cannot keep what was deleted. */
export interface MemoryDeletedPayload {
    recordId: string;
    state: "deleting" | "deleted";
}
export type MemoryDeletedEvent = Omit<EventEnvelope, "type" | "payload"> & {
    type: "memory.deleted";
    payload: MemoryDeletedPayload;
};
/** A run moved between states (started, paused, preempted, paced, resumed, migrated to another seat). Finishing is agent.finished. No plain-words reason: the runtime logs it, and the Activity view reads what the run is doing from the run. */
export interface AgentStatusChangedPayload {
    runId: RunId;
    previous: RunStatus;
    current: RunStatus;
    pauseReason?: "owner" | "preempted" | "paced";
    /** Machine id the run is on. */
    machine?: string;
    /** Seat id the run uses. */
    seat?: string;
}
export type AgentStatusChangedEvent = Omit<EventEnvelope, "type" | "payload"> & {
    type: "agent.status-changed";
    payload: AgentStatusChangedPayload;
};
/** A run needs an answer only the owner can give. It waits (parked) until answered; it never guesses. The question is in the run record (parkedQuestion), not here. */
export interface AgentParkedPayload {
    runId: RunId;
    spawnedBy: RunOrigin;
}
export type AgentParkedEvent = Omit<EventEnvelope, "type" | "payload"> & {
    type: "agent.parked";
    payload: AgentParkedPayload;
};
/** Delivered to whatever spawned the run (spawn and forget: no polling). 'finished' carries the outcome by status, spend and, for a failed run, the error code; 'parked' says the run waits for the owner. The summary, the question and the full error are read from the run record through runId. */
export type AgentHandoffPayload = {
    runId: RunId;
    to: RunOrigin;
    kind: "finished";
    status: "failed";
    spentCents: number;
    error: RunFailure;
} | {
    runId: RunId;
    to: RunOrigin;
    kind: "finished";
    status: "succeeded" | "cancelled";
    spentCents: number;
    error?: never;
} | {
    runId: RunId;
    to: RunOrigin;
    kind: "parked";
    status?: never;
    spentCents?: number;
    error?: never;
};
export type AgentHandoffEvent = Omit<EventEnvelope, "type" | "payload"> & {
    type: "agent.handoff";
    payload: AgentHandoffPayload;
};
/** The core events: service health status, background agent lifecycle (spawned, status changes, parked on a question, handoff, finished), memory writes and deletes. Each is an EventEnvelope with a fixed type and a closed payload. Payloads carry identifiers, never the owner's text (ADR 0001): agent events point at the run record, memory events at the memory, and deleting the run or memory deletes the text. */
export type BaseEvent = ServiceHealthChangedEvent | AgentSpawnedEvent | AgentFinishedEvent | MemoryWrittenEvent | MemoryDeletedEvent | AgentStatusChangedEvent | AgentParkedEvent | AgentHandoffEvent;
/** The JSON Schema (draft 2020-12) these types are generated from. */
export declare const baseEventsSchema: {
    readonly $schema: "https://json-schema.org/draft/2020-12/schema";
    readonly $id: "https://nova.invalid/contracts/events/base-events.schema.json";
    readonly title: "BaseEvent";
    readonly description: "The core events: service health status, background agent lifecycle (spawned, status changes, parked on a question, handoff, finished), memory writes and deletes. Each is an EventEnvelope with a fixed type and a closed payload. Payloads carry identifiers, never the owner's text (ADR 0001): agent events point at the run record, memory events at the memory, and deleting the run or memory deletes the text.";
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
    }, {
        readonly $ref: "#/$defs/AgentStatusChangedEvent";
    }, {
        readonly $ref: "#/$defs/AgentParkedEvent";
    }, {
        readonly $ref: "#/$defs/AgentHandoffEvent";
    }];
    readonly $defs: {
        readonly ServiceHealthChangedPayload: {
            readonly title: "ServiceHealthChangedPayload";
            readonly description: "A service's health status changed. Statuses and capability ids only: no health message (free text that can quote a failing request); read it from the service's health() when needed.";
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
                    readonly $ref: "../schemas/common.schema.json#/$defs/HealthStatus";
                };
                readonly missingCapabilities: {
                    readonly description: "Optional capabilities unavailable now, so core can degrade gracefully.";
                    readonly type: "array";
                    readonly items: {
                        readonly $ref: "../schemas/common.schema.json#/$defs/CapabilityId";
                    };
                    readonly maxItems: 64;
                    readonly uniqueItems: true;
                };
            };
        };
        readonly AgentSpawnedPayload: {
            readonly title: "AgentSpawnedPayload";
            readonly type: "object";
            readonly additionalProperties: false;
            readonly description: "A background run started. No goal: the goal is the owner's words and lives in the run record (read it through runId), which is deleted with the run.";
            readonly required: readonly ["runId", "kind", "approvalTier", "budget"];
            readonly properties: {
                readonly runId: {
                    readonly $ref: "../schemas/run.schema.json#/$defs/RunId";
                };
                readonly kind: {
                    readonly type: "string";
                    readonly enum: readonly ["subagent", "worker", "scheduled", "idle"];
                };
                readonly parentRunId: {
                    readonly $ref: "../schemas/run.schema.json#/$defs/RunId";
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
                    readonly pattern: "^[A-Za-z0-9_.-]+$";
                };
            };
            readonly oneOf: readonly [{
                readonly description: "A subagent names the coordinator run it reports to (as in the run record).";
                readonly required: readonly ["parentRunId"];
                readonly properties: {
                    readonly kind: {
                        readonly const: "subagent";
                    };
                };
            }, {
                readonly properties: {
                    readonly kind: {
                        readonly enum: readonly ["worker", "scheduled", "idle"];
                    };
                };
            }];
        };
        readonly AgentFinishedPayload: {
            readonly title: "AgentFinishedPayload";
            readonly type: "object";
            readonly additionalProperties: false;
            readonly description: "A background run finished. No summary and no error text: both live in the run record (read it through runId), which is deleted with the run. A failed run says why by error code only.";
            readonly required: readonly ["runId", "status", "spentCents"];
            readonly properties: {
                readonly runId: {
                    readonly $ref: "../schemas/run.schema.json#/$defs/RunId";
                };
                readonly status: {
                    readonly type: "string";
                    readonly enum: readonly ["succeeded", "failed", "cancelled"];
                };
                readonly spentCents: {
                    readonly type: "integer";
                    readonly minimum: 0;
                };
                readonly error: {
                    readonly title: "RunFailure";
                    readonly description: "Why the run failed: the error code and whether a retry may help. The message and details stay in the run record.";
                    readonly type: "object";
                    readonly additionalProperties: false;
                    readonly required: readonly ["code", "retryable"];
                    readonly properties: {
                        readonly code: {
                            readonly $ref: "../schemas/nova-error.schema.json#/$defs/NovaErrorCode";
                        };
                        readonly retryable: {
                            readonly type: "boolean";
                        };
                    };
                };
            };
            readonly oneOf: readonly [{
                readonly description: "A failed run carries its error code.";
                readonly required: readonly ["error"];
                readonly properties: {
                    readonly status: {
                        readonly const: "failed";
                    };
                };
            }, {
                readonly description: "A run that did not fail has no error.";
                readonly properties: {
                    readonly status: {
                        readonly enum: readonly ["succeeded", "cancelled"];
                    };
                    readonly error: false;
                };
            }];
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
        readonly AgentStatusChangedPayload: {
            readonly title: "AgentStatusChangedPayload";
            readonly description: "A run moved between states (started, paused, preempted, paced, resumed, migrated to another seat). Finishing is agent.finished. No plain-words reason: the runtime logs it, and the Activity view reads what the run is doing from the run.";
            readonly type: "object";
            readonly additionalProperties: false;
            readonly required: readonly ["runId", "previous", "current"];
            readonly properties: {
                readonly runId: {
                    readonly $ref: "../schemas/run.schema.json#/$defs/RunId";
                };
                readonly previous: {
                    readonly $ref: "../schemas/run.schema.json#/$defs/RunStatus";
                };
                readonly current: {
                    readonly $ref: "../schemas/run.schema.json#/$defs/RunStatus";
                };
                readonly pauseReason: {
                    readonly type: "string";
                    readonly enum: readonly ["owner", "preempted", "paced"];
                };
                readonly machine: {
                    readonly type: "string";
                    readonly minLength: 1;
                    readonly maxLength: 128;
                    readonly pattern: "^[A-Za-z0-9_.-]+$";
                    readonly description: "Machine id the run is on.";
                };
                readonly seat: {
                    readonly type: "string";
                    readonly minLength: 1;
                    readonly maxLength: 128;
                    readonly pattern: "^[A-Za-z0-9_.-]+$";
                    readonly description: "Seat id the run uses.";
                };
            };
        };
        readonly AgentParkedPayload: {
            readonly title: "AgentParkedPayload";
            readonly description: "A run needs an answer only the owner can give. It waits (parked) until answered; it never guesses. The question is in the run record (parkedQuestion), not here.";
            readonly type: "object";
            readonly additionalProperties: false;
            readonly required: readonly ["runId", "spawnedBy"];
            readonly properties: {
                readonly runId: {
                    readonly $ref: "../schemas/run.schema.json#/$defs/RunId";
                };
                readonly spawnedBy: {
                    readonly $ref: "../schemas/run.schema.json#/properties/spawnedBy";
                };
            };
        };
        readonly AgentHandoffPayload: {
            readonly title: "AgentHandoffPayload";
            readonly description: "Delivered to whatever spawned the run (spawn and forget: no polling). 'finished' carries the outcome by status, spend and, for a failed run, the error code; 'parked' says the run waits for the owner. The summary, the question and the full error are read from the run record through runId.";
            readonly type: "object";
            readonly additionalProperties: false;
            readonly required: readonly ["runId", "to", "kind"];
            readonly properties: {
                readonly runId: {
                    readonly $ref: "../schemas/run.schema.json#/$defs/RunId";
                };
                readonly to: {
                    readonly $ref: "../schemas/run.schema.json#/properties/spawnedBy";
                };
                readonly kind: {
                    readonly type: "string";
                    readonly enum: readonly ["finished", "parked"];
                };
                readonly status: {
                    readonly type: "string";
                    readonly enum: readonly ["succeeded", "failed", "cancelled"];
                };
                readonly spentCents: {
                    readonly type: "integer";
                    readonly minimum: 0;
                };
                readonly error: {
                    readonly $ref: "#/$defs/AgentFinishedPayload/properties/error";
                };
            };
            readonly oneOf: readonly [{
                readonly description: "A failed run hands off its error code.";
                readonly properties: {
                    readonly kind: {
                        readonly const: "finished";
                    };
                    readonly status: {
                        readonly const: "failed";
                    };
                };
                readonly required: readonly ["status", "spentCents", "error"];
            }, {
                readonly description: "A run that did not fail has no error.";
                readonly properties: {
                    readonly kind: {
                        readonly const: "finished";
                    };
                    readonly status: {
                        readonly enum: readonly ["succeeded", "cancelled"];
                    };
                    readonly error: false;
                };
                readonly required: readonly ["status", "spentCents"];
            }, {
                readonly description: "A parked run: no outcome yet.";
                readonly properties: {
                    readonly kind: {
                        readonly const: "parked";
                    };
                    readonly status: false;
                    readonly error: false;
                };
            }];
        };
        readonly AgentStatusChangedEvent: {
            readonly title: "AgentStatusChangedEvent";
            readonly allOf: readonly [{
                readonly $ref: "envelope.schema.json";
            }];
            readonly type: "object";
            readonly required: readonly ["type", "payload"];
            readonly properties: {
                readonly type: {
                    readonly const: "agent.status-changed";
                };
                readonly payload: {
                    readonly $ref: "#/$defs/AgentStatusChangedPayload";
                };
            };
        };
        readonly AgentParkedEvent: {
            readonly title: "AgentParkedEvent";
            readonly allOf: readonly [{
                readonly $ref: "envelope.schema.json";
            }];
            readonly type: "object";
            readonly required: readonly ["type", "payload"];
            readonly properties: {
                readonly type: {
                    readonly const: "agent.parked";
                };
                readonly payload: {
                    readonly $ref: "#/$defs/AgentParkedPayload";
                };
            };
        };
        readonly AgentHandoffEvent: {
            readonly title: "AgentHandoffEvent";
            readonly allOf: readonly [{
                readonly $ref: "envelope.schema.json";
            }];
            readonly type: "object";
            readonly required: readonly ["type", "payload"];
            readonly properties: {
                readonly type: {
                    readonly const: "agent.handoff";
                };
                readonly payload: {
                    readonly $ref: "#/$defs/AgentHandoffPayload";
                };
            };
        };
    };
};
