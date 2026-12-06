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
// - The runtime may abandon a call of run() at any time (owner pause, live
//   work preempting the machine or seat, daily pacing, stop, budget exceeded,
//   hub shutdown) and aborts ctx.signal. A worker must stop promptly when the
//   signal aborts: finish or abort what it has in flight, and END its
//   iterable. Whatever it still yields after the abort is used ONLY for its
//   spend: the step that was in flight, plus at most one more pull, in which
//   the worker should yield one final { type: "spend" } step for anything its
//   in-flight call cost that it has not reported yet. The runtime waits for
//   that a bounded time (a few seconds), then ends the iterable (return()).
//   Spend reported this way is always charged to the run and the day; every
//   other effect of those steps (checkpoint, result, park, fail) is ignored,
//   and anything after the last checkpoint is redone on resume.
// - Resuming (after a pause, an answer, a seat migration or a hub restart)
//   calls run(ctx) again with the last checkpoint. So a worker checkpoints
//   whatever it would hate to redo, and its checkpoint is plain JSON.
// - Spend is reported by the worker on any step (spentCents, an increment in
//   whole US cents, >= 0) and enforced by the runtime between steps: the step
//   that carries it is applied first (a checkpoint saved, a result delivered),
//   then a run whose spend went past its budget envelope is stopped with
//   NovaBudgetExceededError and, when the day's background budget is used up,
//   running runs pause. Spend that is not a whole number of cents >= 0 fails
//   the run.
// - A seat usage limit is reported by yielding a "fail" step (or throwing)
//   with NovaRateLimitedError carrying retryAfterMs (how long the seat rests,
//   when the provider says; the runtime uses a default otherwise); the
//   runtime moves the run to another eligible seat and resumes it from its
//   checkpoint there, or parks it when none is.
// - Step text (progress notes, the park question, the result summary, error
//   messages) is the owner's content: the runtime keeps it in the run record
//   and never puts it in events or logs, so a worker must not rely on any of
//   it reaching an event subscriber.
// - Contract suite: tests/contract/agent-worker/ (every worker runs it).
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
   * NovaPermissionDeniedError: nesting is capped at one level. Give every
   * spawn a key (request.key) unique within this run: resumed from an older
   * checkpoint (after a crash, between spawning and checkpointing), the same
   * key returns the subagent already spawned instead of a second one.
   */
  spawnSubagent(request: SubagentRequest): Promise<Result<Run>>;
  /**
   * Waits for a subagent of this run to finish and returns its outcome. While
   * any of its waits is pending (several at once, e.g. Promise.all or
   * Promise.race over its subagents), this run holds a machine or seat slot
   * only inside withSlot() callbacks, so the subagents it waits on can always
   * get one, whatever the worker awaits and in whatever order. An outcome
   * that leaves other waits pending is delivered WITHOUT a slot; the last one
   * only once the run has its slot back (from then on, no wait pending, it
   * holds its slot as any working run does). Waiting again for a subagent
   * already being waited for returns the same outcome. NovaNotFoundError for
   * a run that is not this run's subagent.
   *
   * The runtime does not see a worker's model or tool calls (a worker calls
   * its seat or machine itself), so it cannot hold them back. A worker that
   * does machine or seat work while any of its waits is pending (after
   * Promise.race, after one outcome of several, or alongside a wait it did
   * not await) MUST do it inside withSlot(); see there. Work done
   * before the first wait started (holding the slot) needs no withSlot(), and
   * its spend may be reported in a later step.
   */
  awaitSubagent(runId: string): Promise<Result<RunOutcome>>;
  /**
   * Runs fn while this run holds its machine and seat slot, and gives the
   * slot back when the promise fn returns settles (when no wait is pending
   * the run keeps its slot anyway). Any machine or seat work (a model call, a
   * tool run) a worker does while a subagent wait is pending must be done
   * inside fn: the per-seat and per-machine concurrency limits (spec 13) hold
   * only for work done with the slot. fn waits for a free slot first, even
   * while waits are still pending.
   *
   * One slot is one unit of concurrency: two callbacks running at once on it
   * would be two calls on a seat whose limit is one. So a run's callbacks run
   * ONE AT A TIME: a withSlot() call made while another of this run's
   * callbacks is running waits until that one has settled (first come, first
   * served), also when no wait is pending. A withSlot() call made INSIDE a
   * running callback (nested, in its async context) runs at once on the same
   * slot, so nesting never deadlocks; it is the same unit of concurrency, so
   * nested work must not run two seat calls at once either.
   *
   * The slot is scoped to the callback, so awaiting a subagent wait OUTSIDE
   * fn never holds a slot its subagents need. Awaiting one INSIDE fn does
   * (the slot is held until fn settles). The runtime sees it when
   * awaitSubagent() is CALLED inside fn on a subagent still at work: when
   * that subagent waits for a slot the run holds (any machine, seat or
   * provider slot it could use) longer than a bound, it is reported (health
   * degraded, code coordinator-stall; RunView.doing says "stalled: ...").
   * A promise from awaitSubagent() called outside fn and awaited inside it
   * is not seen. A long callback with no such wait is plain work, never
   * reported as a stall.
   *
   * Spend: a step reports the spend of whatever the worker did since its
   * previous step. It is legitimate when the run held its slot at any time
   * since that step: it resumed holding it (no wait pending: withSlot() is
   * not needed then) and gave it up since in awaitSubagent(), or a
   * withSlot() callback ran. So spend for work done before a wait started
   * may be reported after it (after a Promise.race, or with a wait not
   * awaited yet). A step that reports spend while the run holds no slot is
   * charged at once and applied only once none of its waits is pending and
   * it has its slot back. Spend reported with no slot held at all since the
   * previous step (proof of paid work done without the slot) fails the run
   * with NovaInvalidInputError (issue path "/spentCents"), unless the spend
   * already stopped or paused it.
   *
   * Known limit (bounded; spec 13): the runtime does not see a worker's own
   * model or tool calls. Work done outside withSlot while waits are pending
   * is a worker bug it cannot always see: free work (a local tool run, a
   * free model) reports no spend, and paid work reported in the same step as
   * work done before the wait cannot be told apart from it, so it is charged,
   * not failed. Either can overrun a seat or machine limit for as long as
   * that work runs.
   *
   * When the run stops being worked (paused, stopped, preempted, the hub
   * closing), ctx.signal is aborted and withSlot() rejects with
   * NovaConflictError without calling fn (a call waiting for a slot, or for
   * its turn, rejects at once): check the signal before working. A callback
   * already running keeps its slot after the abort until the call has
   * drained, like any working run's.
   */
  withSlot<T>(fn: () => Promise<T>): Promise<T>;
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
