// Agent worker port: the thing that does one background agent's work (#48).
//
// The background-agent runtime (core/agents/) owns everything around the
// work: scheduling, limits, budgets, pacing, preemption, checkpoint files,
// parking, seat migration, events. A worker owns only the work itself. LLM
// seats (Claude Code, Codex, API models, ...) arrive later as workers behind
// this port (Track B adapters); the runtime does not know which kind it runs.
//
// How a worker is driven:
// - run(ctx) is called with the run, its input, and the LAST CHECKPOINT the
//   worker saved (undefined on a fresh start). It returns an async iterable
//   of steps. The runtime pulls one step at a time.
// - The runtime may stop pulling at any step boundary (owner pause, live work
//   preempting the machine or seat, daily pacing, stop, budget exceeded,
//   hub shutdown) and aborts ctx.signal. A worker must stop promptly when the
//   signal aborts; anything after its last checkpoint is lost and redone.
// - Resuming (after a pause, an answer, a seat migration or a hub restart)
//   calls run(ctx) again with the last checkpoint. So a worker checkpoints
//   whatever it would hate to redo, and its checkpoint is plain JSON.
// - Spend is reported by the worker on any step (spentCents, an increment in
//   integer US cents) and enforced by the runtime: a run whose spend goes past
//   its budget envelope is stopped with NovaBudgetExceededError.
// - A seat usage limit is reported by yielding a "fail" step (or throwing)
//   with NovaRateLimitedError; the runtime moves the run to another eligible
//   seat and resumes it from its checkpoint there, or parks it when none is.
// - A question only the owner can answer: yield "park". The runtime parks the
//   run, asks, and resumes it with the answer in ctx.answers. Checkpoint first.
// - The iterable must end with exactly one "result" (success) or "fail"
//   (failure) step. Ending without one is a failure.

import type { JsonValue } from "../errors/errors.ts";
import type { Run } from "../schemas/run.ts";
import type { NovaError, Result, ServiceHealth } from "./primitives.ts";
import type { RunOutcome, SubagentRequest } from "./agent-runtime.port.ts";
import type { WorkspaceLease } from "./workspace-provider.port.ts";

/** What a worker needs before it may start. */
export interface WorkerRequirements {
  /**
   * The worker drives an agent seat (#10). Absent: no seat. providers limits
   * which seats are eligible (e.g. ["anthropic"]); absent means any seat.
   */
  seat?: { providers?: string[] };
  /**
   * The worker writes files (e.g. a coding agent): it gets its own worktree
   * or sandbox from the WorkspaceProvider, and the runtime refuses to start
   * it when no provider is configured (#48 Isolation).
   */
  workspace?: boolean;
}

/** A seat the runtime assigned to the run. */
export interface SeatAssignment {
  id: string;
  provider: string;
  machine: string;
}

/** An owner answer to a question the run parked on. */
export interface OwnerAnswer {
  question: string;
  answer: string;
  answeredAt: string;
}

export interface WorkContext {
  /** A snapshot of the run as the runtime sees it when run() is called. */
  readonly run: Readonly<Run>;
  readonly input: JsonValue | undefined;
  /** The state of the last "checkpoint" step, or undefined on a fresh start. */
  readonly checkpoint: JsonValue | undefined;
  /** Every owner answer this run has had, oldest first. */
  readonly answers: readonly OwnerAnswer[];
  /** Set when the worker requires a seat. */
  readonly seat?: SeatAssignment;
  /** Set when the worker requires a workspace. The same lease across resumes. */
  readonly workspace?: WorkspaceLease;
  /** Aborted when the runtime stops pulling steps from this call of run(). */
  readonly signal: AbortSignal;
  /**
   * Coordinator pattern: spawn a subagent of this run. The child inherits
   * this run's namespace and approval tier (or a narrower one) and its budget
   * comes out of what this run has left. A subagent calling this gets
   * NovaPermissionDeniedError: nesting is capped at one level.
   */
  spawnSubagent(request: SubagentRequest): Promise<Result<Run>>;
  /**
   * Waits for a subagent of this run to finish and returns its outcome. While
   * waiting, this run holds no machine or seat slot. NovaNotFoundError for a
   * run that is not this run's subagent.
   */
  awaitSubagent(runId: string): Promise<Result<RunOutcome>>;
}

/** One step of work, reported to the runtime. spentCents is an increment. */
export type WorkStep =
  | { type: "progress"; note: string; spentCents?: number }
  | { type: "checkpoint"; state: JsonValue; note?: string; spentCents?: number }
  | { type: "spend"; spentCents: number }
  | { type: "park"; question: string; spentCents?: number }
  | { type: "result"; summary: string; output?: JsonValue; spentCents?: number }
  | { type: "fail"; error: NovaError; spentCents?: number };

export interface AgentWorker {
  /** Registered name; a spawn request names the worker by it. Stable across restarts. */
  readonly id: string;
  readonly requires?: WorkerRequirements;
  run(ctx: WorkContext): AsyncIterable<WorkStep>;
  health(): Promise<ServiceHealth>;
}
