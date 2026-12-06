import type { ApprovalTier, BudgetEnvelope, Namespace, Timestamp } from "./common.ts";
import type { NovaErrorWire } from "./nova-error.ts";
/** A run's id. An identifier, never text: events carry it in place of the run's goal, summary or error. */
export type RunId = string;
/** What started the run; results hand off back here. */
export interface RunOrigin {
    kind: "session" | "schedule" | "proactive-loop" | "run";
    ref: string;
}
/** One background agent's unit of work (#19, #48). Four kinds, one machinery. A run carries the approval tier and namespace of whatever spawned it and can never exceed them (enforced by core/agents against the parent, not expressible in this schema). Every run checkpoints so it can resume or migrate. */
export type Run = {
    id: RunId;
    /** subagent: a delegated piece of a task, reporting to a coordinator. worker: one long job end to end. scheduled: trigger-started, finishes and exits. idle: the always-on improvement loop. */
    kind: "subagent";
    status: "queued" | "running" | "paused";
    /** What the run is doing, in plain words, as shown in the Activity view. */
    goal: string;
    /** The coordinator run, for a subagent. */
    parentRunId: RunId;
    /** What started the run; results hand off back here. */
    spawnedBy: RunOrigin;
    /** Inherited from the spawner. */
    namespace: Namespace;
    /** Highest tier this run may act at. Inherited from the spawner, never higher. */
    approvalTier: ApprovalTier;
    budget: BudgetEnvelope;
    /** Machine the run executes on. */
    machine?: string;
    /** Agent seat (provider/account) the run uses. */
    seat?: string;
    /** Opaque reference to the latest checkpoint; absent until the first checkpoint. */
    checkpointRef?: string;
    /** Plain-words result, handed off to the session that asked. Lives here, not in agent.finished: deleting the run deletes it (ADR 0001). */
    summary?: string;
    /** Why the run failed. The full error lives here; agent.finished carries only its code and retryability. */
    error?: NovaErrorWire;
    /** The question for the owner while status is 'parked'. */
    parkedQuestion?: string;
    /** What the run is doing right now, in plain words, as last reported by its worker. The Activity view shows it under the goal. */
    progress?: string;
    /** Why a paused run is paused. owner: the owner paused it (stays paused until the owner resumes it). preempted: the owner started live work on its machine or seat (resumes when that ends). paced: the daily background budget is used up (resumes when the day rolls over). */
    pauseReason?: "owner" | "preempted" | "paced";
    createdAt: Timestamp;
    updatedAt: Timestamp;
    finishedAt?: never;
} | {
    id: RunId;
    /** subagent: a delegated piece of a task, reporting to a coordinator. worker: one long job end to end. scheduled: trigger-started, finishes and exits. idle: the always-on improvement loop. */
    kind: "worker" | "scheduled" | "idle";
    status: "queued" | "running" | "paused";
    /** What the run is doing, in plain words, as shown in the Activity view. */
    goal: string;
    /** The coordinator run, for a subagent. */
    parentRunId?: RunId;
    /** What started the run; results hand off back here. */
    spawnedBy: RunOrigin;
    /** Inherited from the spawner. */
    namespace: Namespace;
    /** Highest tier this run may act at. Inherited from the spawner, never higher. */
    approvalTier: ApprovalTier;
    budget: BudgetEnvelope;
    /** Machine the run executes on. */
    machine?: string;
    /** Agent seat (provider/account) the run uses. */
    seat?: string;
    /** Opaque reference to the latest checkpoint; absent until the first checkpoint. */
    checkpointRef?: string;
    /** Plain-words result, handed off to the session that asked. Lives here, not in agent.finished: deleting the run deletes it (ADR 0001). */
    summary?: string;
    /** Why the run failed. The full error lives here; agent.finished carries only its code and retryability. */
    error?: NovaErrorWire;
    /** The question for the owner while status is 'parked'. */
    parkedQuestion?: string;
    createdAt: Timestamp;
    updatedAt: Timestamp;
    finishedAt?: never;
} | {
    id: RunId;
    /** subagent: a delegated piece of a task, reporting to a coordinator. worker: one long job end to end. scheduled: trigger-started, finishes and exits. idle: the always-on improvement loop. */
    kind: "subagent";
    status: "parked";
    /** What the run is doing, in plain words, as shown in the Activity view. */
    goal: string;
    /** The coordinator run, for a subagent. */
    parentRunId: RunId;
    /** What started the run; results hand off back here. */
    spawnedBy: RunOrigin;
    /** Inherited from the spawner. */
    namespace: Namespace;
    /** Highest tier this run may act at. Inherited from the spawner, never higher. */
    approvalTier: ApprovalTier;
    budget: BudgetEnvelope;
    /** Machine the run executes on. */
    machine?: string;
    /** Agent seat (provider/account) the run uses. */
    seat?: string;
    /** Opaque reference to the latest checkpoint; absent until the first checkpoint. */
    checkpointRef?: string;
    /** Plain-words result, handed off to the session that asked. Lives here, not in agent.finished: deleting the run deletes it (ADR 0001). */
    summary?: string;
    /** Why the run failed. The full error lives here; agent.finished carries only its code and retryability. */
    error?: NovaErrorWire;
    /** The question for the owner while status is 'parked'. */
    parkedQuestion: string;
    createdAt: Timestamp;
    updatedAt: Timestamp;
    finishedAt?: never;
} | {
    id: RunId;
    /** subagent: a delegated piece of a task, reporting to a coordinator. worker: one long job end to end. scheduled: trigger-started, finishes and exits. idle: the always-on improvement loop. */
    kind: "worker" | "scheduled" | "idle";
    status: "parked";
    /** What the run is doing, in plain words, as shown in the Activity view. */
    goal: string;
    /** The coordinator run, for a subagent. */
    parentRunId?: RunId;
    /** What started the run; results hand off back here. */
    spawnedBy: RunOrigin;
    /** Inherited from the spawner. */
    namespace: Namespace;
    /** Highest tier this run may act at. Inherited from the spawner, never higher. */
    approvalTier: ApprovalTier;
    budget: BudgetEnvelope;
    /** Machine the run executes on. */
    machine?: string;
    /** Agent seat (provider/account) the run uses. */
    seat?: string;
    /** Opaque reference to the latest checkpoint; absent until the first checkpoint. */
    checkpointRef?: string;
    /** Plain-words result, handed off to the session that asked. Lives here, not in agent.finished: deleting the run deletes it (ADR 0001). */
    summary?: string;
    /** Why the run failed. The full error lives here; agent.finished carries only its code and retryability. */
    error?: NovaErrorWire;
    /** The question for the owner while status is 'parked'. */
    parkedQuestion: string;
    createdAt: Timestamp;
    updatedAt: Timestamp;
    finishedAt?: never;
} | {
    id: RunId;
    /** subagent: a delegated piece of a task, reporting to a coordinator. worker: one long job end to end. scheduled: trigger-started, finishes and exits. idle: the always-on improvement loop. */
    kind: "subagent";
    status: "succeeded" | "failed" | "cancelled";
    /** What the run is doing, in plain words, as shown in the Activity view. */
    goal: string;
    /** The coordinator run, for a subagent. */
    parentRunId: RunId;
    /** What started the run; results hand off back here. */
    spawnedBy: RunOrigin;
    /** Inherited from the spawner. */
    namespace: Namespace;
    /** Highest tier this run may act at. Inherited from the spawner, never higher. */
    approvalTier: ApprovalTier;
    budget: BudgetEnvelope;
    /** Machine the run executes on. */
    machine?: string;
    /** Agent seat (provider/account) the run uses. */
    seat?: string;
    /** Opaque reference to the latest checkpoint; absent until the first checkpoint. */
    checkpointRef?: string;
    /** Plain-words result, handed off to the session that asked. Lives here, not in agent.finished: deleting the run deletes it (ADR 0001). */
    summary?: string;
    /** Why the run failed. The full error lives here; agent.finished carries only its code and retryability. */
    error?: NovaErrorWire;
    /** The question for the owner while status is 'parked'. */
    parkedQuestion?: string;
    createdAt: Timestamp;
    updatedAt: Timestamp;
    finishedAt: Timestamp;
} | {
    id: RunId;
    /** subagent: a delegated piece of a task, reporting to a coordinator. worker: one long job end to end. scheduled: trigger-started, finishes and exits. idle: the always-on improvement loop. */
    kind: "worker" | "scheduled" | "idle";
    status: "succeeded" | "failed" | "cancelled";
    /** What the run is doing, in plain words, as shown in the Activity view. */
    goal: string;
    /** The coordinator run, for a subagent. */
    parentRunId?: RunId;
    /** What started the run; results hand off back here. */
    spawnedBy: RunOrigin;
    /** Inherited from the spawner. */
    namespace: Namespace;
    /** Highest tier this run may act at. Inherited from the spawner, never higher. */
    approvalTier: ApprovalTier;
    budget: BudgetEnvelope;
    /** Machine the run executes on. */
    machine?: string;
    /** Agent seat (provider/account) the run uses. */
    seat?: string;
    /** Opaque reference to the latest checkpoint; absent until the first checkpoint. */
    checkpointRef?: string;
    /** Plain-words result, handed off to the session that asked. Lives here, not in agent.finished: deleting the run deletes it (ADR 0001). */
    summary?: string;
    /** Why the run failed. The full error lives here; agent.finished carries only its code and retryability. */
    error?: NovaErrorWire;
    /** The question for the owner while status is 'parked'. */
    parkedQuestion?: string;
    createdAt: Timestamp;
    updatedAt: Timestamp;
    finishedAt: Timestamp;
};
/** queued: waiting for a slot. running. paused: preempted by live work or stopped by the owner, resumable. parked: waiting on a question only the owner can answer. succeeded / failed / cancelled: finished. */
export type RunStatus = "queued" | "running" | "paused" | "parked" | "succeeded" | "failed" | "cancelled";
/** The JSON Schema (draft 2020-12) these types are generated from. */
export declare const runSchema: {
    readonly $schema: "https://json-schema.org/draft/2020-12/schema";
    readonly $id: "https://nova.invalid/contracts/schemas/run.schema.json";
    readonly title: "Run";
    readonly description: "One background agent's unit of work (#19, #48). Four kinds, one machinery. A run carries the approval tier and namespace of whatever spawned it and can never exceed them (enforced by core/agents against the parent, not expressible in this schema). Every run checkpoints so it can resume or migrate.";
    readonly type: "object";
    readonly additionalProperties: false;
    readonly required: readonly ["id", "kind", "status", "goal", "namespace", "approvalTier", "budget", "spawnedBy", "createdAt", "updatedAt"];
    readonly properties: {
        readonly id: {
            readonly $ref: "#/$defs/RunId";
        };
        readonly kind: {
            readonly description: "subagent: a delegated piece of a task, reporting to a coordinator. worker: one long job end to end. scheduled: trigger-started, finishes and exits. idle: the always-on improvement loop.";
            readonly type: "string";
            readonly enum: readonly ["subagent", "worker", "scheduled", "idle"];
        };
        readonly status: {
            readonly $ref: "#/$defs/RunStatus";
        };
        readonly goal: {
            readonly description: "What the run is doing, in plain words, as shown in the Activity view.";
            readonly type: "string";
            readonly minLength: 1;
            readonly maxLength: 2048;
        };
        readonly parentRunId: {
            readonly description: "The coordinator run, for a subagent.";
            readonly $ref: "#/$defs/RunId";
        };
        readonly spawnedBy: {
            readonly title: "RunOrigin";
            readonly description: "What started the run; results hand off back here.";
            readonly type: "object";
            readonly additionalProperties: false;
            readonly required: readonly ["kind", "ref"];
            readonly properties: {
                readonly kind: {
                    readonly type: "string";
                    readonly enum: readonly ["session", "schedule", "proactive-loop", "run"];
                };
                readonly ref: {
                    readonly type: "string";
                    readonly minLength: 1;
                    readonly maxLength: 256;
                };
            };
        };
        readonly namespace: {
            readonly description: "Inherited from the spawner.";
            readonly $ref: "common.schema.json#/$defs/Namespace";
        };
        readonly approvalTier: {
            readonly description: "Highest tier this run may act at. Inherited from the spawner, never higher.";
            readonly $ref: "common.schema.json#/$defs/ApprovalTier";
        };
        readonly budget: {
            readonly $ref: "common.schema.json#/$defs/BudgetEnvelope";
        };
        readonly machine: {
            readonly description: "Machine the run executes on.";
            readonly type: "string";
            readonly minLength: 1;
            readonly maxLength: 128;
        };
        readonly seat: {
            readonly description: "Agent seat (provider/account) the run uses.";
            readonly type: "string";
            readonly minLength: 1;
            readonly maxLength: 128;
        };
        readonly checkpointRef: {
            readonly description: "Opaque reference to the latest checkpoint; absent until the first checkpoint.";
            readonly type: "string";
            readonly minLength: 1;
            readonly maxLength: 1024;
        };
        readonly summary: {
            readonly description: "Plain-words result, handed off to the session that asked. Lives here, not in agent.finished: deleting the run deletes it (ADR 0001).";
            readonly type: "string";
            readonly maxLength: 4096;
        };
        readonly error: {
            readonly description: "Why the run failed. The full error lives here; agent.finished carries only its code and retryability.";
            readonly $ref: "nova-error.schema.json";
        };
        readonly parkedQuestion: {
            readonly description: "The question for the owner while status is 'parked'.";
            readonly type: "string";
            readonly minLength: 1;
            readonly maxLength: 4096;
        };
        readonly progress: {
            readonly description: "What the run is doing right now, in plain words, as last reported by its worker. The Activity view shows it under the goal.";
            readonly type: "string";
            readonly minLength: 1;
            readonly maxLength: 1024;
        };
        readonly pauseReason: {
            readonly description: "Why a paused run is paused. owner: the owner paused it (stays paused until the owner resumes it). preempted: the owner started live work on its machine or seat (resumes when that ends). paced: the daily background budget is used up (resumes when the day rolls over).";
            readonly type: "string";
            readonly enum: readonly ["owner", "preempted", "paced"];
        };
        readonly createdAt: {
            readonly $ref: "common.schema.json#/$defs/Timestamp";
        };
        readonly updatedAt: {
            readonly $ref: "common.schema.json#/$defs/Timestamp";
        };
        readonly finishedAt: {
            readonly $ref: "common.schema.json#/$defs/Timestamp";
        };
    };
    readonly allOf: readonly [{
        readonly description: "By status: only a finished run has a finish time, and a parked run carries its question.";
        readonly oneOf: readonly [{
            readonly properties: {
                readonly status: {
                    readonly enum: readonly ["queued", "running", "paused"];
                };
                readonly finishedAt: false;
            };
        }, {
            readonly required: readonly ["parkedQuestion"];
            readonly properties: {
                readonly status: {
                    readonly const: "parked";
                };
                readonly finishedAt: false;
            };
        }, {
            readonly required: readonly ["finishedAt"];
            readonly properties: {
                readonly status: {
                    readonly enum: readonly ["succeeded", "failed", "cancelled"];
                };
            };
        }];
    }, {
        readonly description: "By kind: a subagent names the coordinator run it reports to.";
        readonly oneOf: readonly [{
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
    }];
    readonly $defs: {
        readonly RunId: {
            readonly title: "RunId";
            readonly description: "A run's id. An identifier, never text: events carry it in place of the run's goal, summary or error.";
            readonly type: "string";
            readonly minLength: 1;
            readonly maxLength: 128;
            readonly pattern: "^[A-Za-z0-9_-]+$";
        };
        readonly RunStatus: {
            readonly title: "RunStatus";
            readonly description: "queued: waiting for a slot. running. paused: preempted by live work or stopped by the owner, resumable. parked: waiting on a question only the owner can answer. succeeded / failed / cancelled: finished.";
            readonly type: "string";
            readonly enum: readonly ["queued", "running", "paused", "parked", "succeeded", "failed", "cancelled"];
        };
    };
};
