// Background agent runtime port (#48): what sessions, the scheduler, the
// proactive loop, the hub API and the console may ask of the runtime that
// runs background agents. The implementation is core/agents/.
//
// Guarantees the runtime keeps:
// - Spawn and forget. spawn() returns as soon as the run is recorded; the
//   result arrives later as an `agent.handoff` event addressed to the
//   spawner (onHandoff), never by polling. At least once: a handoff no
//   onHandoff handler has taken yet (none subscribed, the handler threw, or
//   the hub stopped before delivery) is handed to the next handler that
//   subscribes for that spawner, also after a restart and for runs that
//   finished while the runtime was opening. A handler that throws gets the
//   handoff again on the same subscription, with backoff, a bounded number
//   of times; after that it stays owed for the next subscriber. A handler
//   may see a handoff twice and dedupes by runId and kind.
// - Four kinds, one machinery: subagent, worker, scheduled, idle.
// - Nesting is capped. Only a run that is not itself a subagent may spawn,
//   and what it spawns is a subagent. A subagent spawning anything, or a run
//   spawning a non-subagent, is NovaPermissionDeniedError (reason
//   "permission").
// - Inherited authority. A run's approval tier is <= its spawner's and its
//   namespace is one of the spawner's namespaces or lies below one.
//   Anything wider is NovaPermissionDeniedError ("approval-tier" /
//   "namespace"). A subagent's budget limit is at most what its parent has
//   left (NovaBudgetExceededError otherwise); its spend is charged to the
//   parent when it finishes.
// - Hard limits. At most N runs at once per machine, per seat and per
//   provider (configured); more wait, queued, and say why (RunView.waiting).
//   While any of a coordinator's awaitSubagent calls is pending, it holds a
//   slot only inside WorkContext.withSlot() callbacks (agent-worker.port.ts),
//   so whatever it awaits outside one (Promise.all, Promise.race, the
//   original promise again after some work) never keeps a slot its
//   subagents need. An outcome that leaves other waits pending is delivered
//   without a slot; the last one only once the coordinator holds a slot
//   again. The runtime cannot see a worker's own model or tool calls, so a
//   coordinator does machine or seat work while a wait is pending inside
//   withSlot(), which runs it once it holds a slot and gives the slot back
//   when it settles. A step it yields while it holds no slot is applied
//   once none of its waits is pending and it has a slot back; its spend
//   counts toward the run's envelope and the day's cap as soon as it is
//   reported, and fails the run (invalid-input) when the run held no slot
//   at all since its previous step: paid work done without the slot. A
//   coordinator whose own subagents wait longer than a bound for a slot it
//   holds (it awaited one inside withSlot) is reported: health() degraded
//   with the code coordinator-stall, RunView.doing "stalled: ...".
//   A run's workspace (WorkspaceProviderPort) is released after the run has
//   finished (succeeded, failed, stopped or stopped at its budget) and its
//   last call of AgentWorker.run() has ended, also after a crash, and
//   before retention deletes the run. At least once, never exactly once: a
//   crash or close() between a release and the record of it means the next
//   open releases it again, which release() being idempotent makes safe.
//   A run's
//   spend past its budget envelope stops it with NovaBudgetExceededError.
//   Background work is paced: once the day's background spend reaches the
//   daily cap, new runs wait (or are refused, by configuration) and running
//   runs pause until the next day. Limits apply between steps: the step that
//   crosses one is kept (its checkpoint saved, its result delivered). Every
//   cent a worker reports is charged, also spend it reports after its run was
//   paused, preempted, paced, moved or stopped.
// - One run, one call. A run never has two calls of AgentWorker.run() at
//   work at once. A call is abandoned when its run is paused, preempted,
//   paced, moved, re-queued after a failed write or stopped: its signal
//   aborts, and the run starts no new call until the abandoned one has
//   really ended (its pending step answered and its iterator returned),
//   however long that takes; meanwhile the run is queued and says so in
//   RunView.doing. So two calls never share the run's workspace lease or
//   checkpoint. The machine/seat slot the abandoned call held stays taken
//   until it has ended or a bounded drain time (the runtime's abortDrainMs)
//   has passed, whichever comes first; after that the slot is free for
//   other runs, so a worker that ignores its abort costs its own run time,
//   never the whole machine's.
// - budget.maxDurationSeconds counts only time the run spends running
//   (including waiting on its subagents); time queued, paused or parked, and
//   time the hub is down, does not count. A run past it fails with
//   NovaTimeoutError.
// - Interactive work always wins and is never paced: beginInteractive() never
//   fails for budget or limits (only for a machine or seat that is not
//   configured), and background runs on that machine or seat pause
//   (preempted) until the lease ends or expires (a configured time unless
//   renewed), then resume from their checkpoint.
// - Survives interruption. Run state and checkpoints are plain files; a
//   runtime opened over the same data directory resumes runnable runs from
//   their last checkpoint. A step's spend and its checkpoint are committed
//   together, so a crash at any point neither loses nor doubles spend. A
//   subagent spawned with a key is spawned once per coordinator: a coordinator
//   that re-runs after a crash and spawns the same key gets the same
//   subagent. A seat usage limit moves the run to another eligible seat, or
//   parks it with a question when there is none. A checkpoint that cannot be
//   read parks the run (the owner answers to restart it from scratch or stops
//   it); it never silently starts over. Configuration drift (a run's machine
//   or seat no longer configured, its worker no longer registered) never
//   stops the runtime from opening: the run waits, with a code saying why.
// - A disk that will not take a write never strands a run. Every method
//   answers it with a Result (NovaUnavailableError, never a throw, never a
//   path or the system's message) and changes nothing: a run stays in the
//   state its files say. A run whose step could not be recorded is queued to
//   resume from its last committed checkpoint, so no run is ever "running"
//   without a worker at work or a subagent wait; every cent its worker
//   reported stays charged (a step redone after such a failure was paid for
//   twice and is charged twice). health() is degraded, with the error code,
//   until every such run is written and recovered and the disk takes writes
//   again.
// - Visible and killable. list() returns every run with what it is doing, how
//   long it has existed and what it has spent; pause/resume/stop act on any run.
//   A finished run is kept for a configured retention window, then deleted
//   with its files.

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
  budget: { limitCents: number; maxDurationSeconds?: number };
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
  budget: { limitCents: number; maxDurationSeconds?: number };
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
export type RunWaitCode =
  | "worker-unregistered"
  | "machine-unknown"
  | "seat-unknown"
  | "daily-budget"
  | "owner-live-work"
  | "machine-full"
  | "seat-full"
  | "provider-full"
  | "seat-resting";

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
