import type { JsonValue, NovaErrorWire } from "../errors/errors.ts";
import type { AgentHandoffPayload } from "../events/base-events.ts";
import type { Run, RunOrigin } from "../schemas/run.ts";
import type { ApprovalTier, Namespace, Result, ServiceHealth } from "./primitives.ts";
export type RunKind = Run["kind"];
/** Who is spawning, and the most they may hand down. */
export interface SpawnerAuthority {
    approvalTier: ApprovalTier;
    namespaces: Namespace[];
}
export interface SpawnRequest {
    kind: RunKind;
    /** Registered worker id (AgentWorker.id). NovaNotFoundError when unknown. */
    worker: string;
    /** Plain words; shown in the Activity view. */
    goal: string;
    input?: JsonValue;
    /** Results hand off back here. kind "run" (a coordinator) means kind must be "subagent". */
    spawnedBy: RunOrigin;
    /**
     * The spawner's authority. Required unless spawnedBy is a run, in which
     * case the parent run's own tier and namespace are used and this is ignored.
     */
    authority?: SpawnerAuthority;
    /** Default: the spawner's namespace, when it has exactly one. */
    namespace?: Namespace;
    /** Default: the spawner's tier. */
    approvalTier?: ApprovalTier;
    /** maxDurationSeconds: running time only (not queued, paused or parked). */
    budget: {
        limitCents: number;
        maxDurationSeconds?: number;
    };
    /** Machine to run on. Default: the runtime's default machine, or the chosen seat's machine. */
    machine?: string;
    /** Preferred seat, for a worker that requires one. Default: any eligible seat. */
    seat?: string;
}
/** A subagent spawned from inside a coordinator's work (WorkContext.spawnSubagent). */
export interface SubagentRequest {
    /**
     * Idempotency key, unique per coordinator ([A-Za-z0-9_.:-], at most 128).
     * Spawning again with a key this coordinator already used returns the
     * subagent spawned the first time (whatever its state) instead of a new
     * one, so a coordinator that re-runs from an older checkpoint after a crash
     * does not spawn (or pay for) the same subagent twice.
     */
    key?: string;
    worker: string;
    goal: string;
    input?: JsonValue;
    namespace?: Namespace;
    approvalTier?: ApprovalTier;
    budget: {
        limitCents: number;
        maxDurationSeconds?: number;
    };
    machine?: string;
    seat?: string;
}
export interface RunResult {
    summary: string;
    output?: JsonValue;
}
/** How a finished run ended. */
export interface RunOutcome {
    runId: string;
    status: "succeeded" | "failed" | "cancelled";
    spentCents: number;
    result?: RunResult;
    error?: NovaErrorWire;
}
/** Why a queued run is not running yet. Identifiers only; `doing` has the words. */
export type RunWaitCode = "worker-unregistered" | "machine-unknown" | "seat-unknown" | "daily-budget" | "owner-live-work" | "machine-full" | "seat-full" | "provider-full" | "seat-resting";
export interface RunWaiting {
    code: RunWaitCode;
    machine?: string;
    seat?: string;
    provider?: string;
    worker?: string;
    /** For "seat-resting": when the seat may be used again (ISO 8601). */
    until?: string;
}
/** A run as the Activity view shows it. */
export interface RunView {
    run: Run;
    worker: string;
    /** Plain words: the latest progress, the park question, or why it is waiting. */
    doing: string;
    /** Since the run was created, to now or to when it finished. */
    elapsedMs: number;
    spentCents: number;
    result?: RunResult;
    error?: NovaErrorWire;
    /** Set while the run is queued and cannot start yet. */
    waiting?: RunWaiting;
}
export interface RunListFilter {
    /** Only runs in these namespaces (or below them). Absent: every run. */
    namespaces?: Namespace[];
    /** Absent: every status. */
    statuses?: Run["status"][];
}
/** Where live owner work is happening. At least one of machine / seat. */
export interface InteractiveScope {
    machine?: string;
    seat?: string;
}
export interface InteractiveLease {
    readonly id: string;
    /** When the lease ends unless renewed (ISO 8601). */
    readonly expiresAt: string;
    /** Pushes expiresAt a full lease length from now. False when the lease has already ended or expired. */
    renew(): boolean;
    /** Ends the live work; preempted background runs resume. Idempotent. */
    end(): void;
}
/** An agent.handoff payload, as delivered to onHandoff handlers. */
export type HandoffHandler = (handoff: AgentHandoffPayload) => void | Promise<void>;
export interface HandoffSubscription {
    /** Idempotent. */
    unsubscribe(): void;
}
export interface AgentRuntimePort {
    /** Records the run and returns it (status "queued", or "running" if a slot was free). */
    spawn(request: SpawnRequest): Promise<Result<Run>>;
    /** NovaNotFoundError when no such run. */
    get(runId: string): Promise<Result<RunView>>;
    list(filter?: RunListFilter): Promise<Result<RunView[]>>;
    /** Owner pause. A coordinator's live subagents pause too. NovaConflictError for a finished or parked run. */
    pause(runId: string): Promise<Result<Run>>;
    /** Undoes an owner pause (the run queues for a slot). NovaConflictError when the run is not paused by the owner. */
    resume(runId: string): Promise<Result<Run>>;
    /** Cancels the run and its live subagents. Ok for a run that already finished (no change). */
    stop(runId: string): Promise<Result<Run>>;
    /** Answers the question a parked run is waiting on; the run resumes. NovaConflictError when it is not parked. */
    answer(runId: string, answer: string): Promise<Result<Run>>;
    /**
     * Owner live work starts on a machine or seat. Never refused for budget or
     * limits; NovaInvalidInputError for a machine or seat that is not configured.
     */
    beginInteractive(scope: InteractiveScope): Result<InteractiveLease>;
    /**
     * Delivers agent.handoff events addressed to `to` (a session, a schedule,
     * the proactive loop, or a run), from the given namespaces.
     */
    onHandoff(to: RunOrigin, namespaces: Namespace[], handler: HandoffHandler): Result<HandoffSubscription>;
    health(): Promise<ServiceHealth>;
}
