import type { RunId, RunOrigin, RunStatus } from "../schemas/run.ts";
import type { RunFailure } from "./base-events.ts";
import type { EventEnvelope } from "./envelope.ts";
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
/** Background agent events beyond spawn and finish (#48): status changes the Activity view shows, a run parking on a question only the owner can answer, and the handoff of a result (or a question) to whatever spawned the run. agent.spawned and agent.finished stay in base-events.schema.json. Like every event (ADR 0001), these carry identifiers only: the goal, progress, park question, summary and full error are the owner's or the agent's words and live in the run record (read it through runId), which is deleted with the run. */
export type AgentEvent = AgentStatusChangedEvent | AgentParkedEvent | AgentHandoffEvent;
/** The JSON Schema (draft 2020-12) these types are generated from. */
export declare const agentEventsSchema: {
    readonly $schema: "https://json-schema.org/draft/2020-12/schema";
    readonly $id: "https://nova.invalid/contracts/events/agent-events.schema.json";
    readonly title: "AgentEvent";
    readonly description: "Background agent events beyond spawn and finish (#48): status changes the Activity view shows, a run parking on a question only the owner can answer, and the handoff of a result (or a question) to whatever spawned the run. agent.spawned and agent.finished stay in base-events.schema.json. Like every event (ADR 0001), these carry identifiers only: the goal, progress, park question, summary and full error are the owner's or the agent's words and live in the run record (read it through runId), which is deleted with the run.";
    readonly oneOf: readonly [{
        readonly $ref: "#/$defs/AgentStatusChangedEvent";
    }, {
        readonly $ref: "#/$defs/AgentParkedEvent";
    }, {
        readonly $ref: "#/$defs/AgentHandoffEvent";
    }];
    readonly $defs: {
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
                    readonly $ref: "base-events.schema.json#/$defs/AgentFinishedPayload/properties/error";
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
