import type { NovaErrorWire } from "../schemas/nova-error.ts";
import type { RunOrigin, RunStatus } from "../schemas/run.ts";
import type { EventEnvelope } from "./envelope.ts";
/** A run moved between states (started, paused, preempted, paced, resumed, migrated to another seat). Finishing is agent.finished. */
export interface AgentStatusChangedPayload {
    runId: string;
    previous: RunStatus;
    current: RunStatus;
    pauseReason?: "owner" | "preempted" | "paced";
    /** Plain words, e.g. 'seat claude-a hit its usage limit; moved to codex-b'. */
    reason?: string;
    machine?: string;
    seat?: string;
}
export type AgentStatusChangedEvent = EventEnvelope & {
    type: "agent.status-changed";
    payload: AgentStatusChangedPayload;
};
/** A run needs an answer only the owner can give. It waits (parked) until answered; it never guesses. */
export interface AgentParkedPayload {
    runId: string;
    question: string;
    spawnedBy: RunOrigin;
}
export type AgentParkedEvent = EventEnvelope & {
    type: "agent.parked";
    payload: AgentParkedPayload;
};
/** Delivered to whatever spawned the run (spawn and forget: no polling). 'finished' carries the outcome; 'parked' carries the owner question. */
export type AgentHandoffPayload = {
    runId: string;
    to: RunOrigin;
    kind: "finished";
    status: "succeeded" | "failed" | "cancelled";
    /** Plain-words result. */
    summary?: string;
    question?: never;
    spentCents: number;
    error?: NovaErrorWire;
} | {
    runId: string;
    to: RunOrigin;
    kind: "parked";
    status?: never;
    summary?: never;
    question: string;
    spentCents?: number;
    error?: never;
};
export type AgentHandoffEvent = EventEnvelope & {
    type: "agent.handoff";
    payload: AgentHandoffPayload;
};
/** Background agent events beyond spawn and finish (#48): status changes the Activity view shows, a run parking on a question only the owner can answer, and the handoff of a result (or a question) to whatever spawned the run. agent.spawned and agent.finished stay in base-events.schema.json. */
export type AgentEvent = AgentStatusChangedEvent | AgentParkedEvent | AgentHandoffEvent;
/** The JSON Schema (draft 2020-12) these types are generated from. */
export declare const agentEventsSchema: {
    readonly $schema: "https://json-schema.org/draft/2020-12/schema";
    readonly $id: "https://nova.invalid/contracts/events/agent-events.schema.json";
    readonly title: "AgentEvent";
    readonly description: "Background agent events beyond spawn and finish (#48): status changes the Activity view shows, a run parking on a question only the owner can answer, and the handoff of a result (or a question) to whatever spawned the run. agent.spawned and agent.finished stay in base-events.schema.json.";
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
            readonly description: "A run moved between states (started, paused, preempted, paced, resumed, migrated to another seat). Finishing is agent.finished.";
            readonly type: "object";
            readonly additionalProperties: false;
            readonly required: readonly ["runId", "previous", "current"];
            readonly properties: {
                readonly runId: {
                    readonly type: "string";
                    readonly minLength: 1;
                    readonly maxLength: 128;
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
                readonly reason: {
                    readonly description: "Plain words, e.g. 'seat claude-a hit its usage limit; moved to codex-b'.";
                    readonly type: "string";
                    readonly minLength: 1;
                    readonly maxLength: 1024;
                };
                readonly machine: {
                    readonly type: "string";
                    readonly minLength: 1;
                    readonly maxLength: 128;
                };
                readonly seat: {
                    readonly type: "string";
                    readonly minLength: 1;
                    readonly maxLength: 128;
                };
            };
        };
        readonly AgentParkedPayload: {
            readonly title: "AgentParkedPayload";
            readonly description: "A run needs an answer only the owner can give. It waits (parked) until answered; it never guesses.";
            readonly type: "object";
            readonly additionalProperties: false;
            readonly required: readonly ["runId", "question", "spawnedBy"];
            readonly properties: {
                readonly runId: {
                    readonly type: "string";
                    readonly minLength: 1;
                    readonly maxLength: 128;
                };
                readonly question: {
                    readonly type: "string";
                    readonly minLength: 1;
                    readonly maxLength: 4096;
                };
                readonly spawnedBy: {
                    readonly $ref: "../schemas/run.schema.json#/properties/spawnedBy";
                };
            };
        };
        readonly AgentHandoffPayload: {
            readonly title: "AgentHandoffPayload";
            readonly description: "Delivered to whatever spawned the run (spawn and forget: no polling). 'finished' carries the outcome; 'parked' carries the owner question.";
            readonly type: "object";
            readonly additionalProperties: false;
            readonly required: readonly ["runId", "to", "kind"];
            readonly properties: {
                readonly runId: {
                    readonly type: "string";
                    readonly minLength: 1;
                    readonly maxLength: 128;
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
                readonly summary: {
                    readonly description: "Plain-words result.";
                    readonly type: "string";
                    readonly maxLength: 4096;
                };
                readonly question: {
                    readonly type: "string";
                    readonly minLength: 1;
                    readonly maxLength: 4096;
                };
                readonly spentCents: {
                    readonly type: "integer";
                    readonly minimum: 0;
                };
                readonly error: {
                    readonly $ref: "../schemas/nova-error.schema.json";
                };
            };
            readonly oneOf: readonly [{
                readonly properties: {
                    readonly kind: {
                        readonly const: "finished";
                    };
                    readonly question: false;
                };
                readonly required: readonly ["status", "spentCents"];
            }, {
                readonly properties: {
                    readonly kind: {
                        readonly const: "parked";
                    };
                    readonly status: false;
                    readonly summary: false;
                    readonly error: false;
                };
                readonly required: readonly ["question"];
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
