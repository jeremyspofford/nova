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
   * any of its waits is pending (several at once, e.g. Promise.all over its
   * subagents), this run holds no machine or seat slot, so the subagents it
   * waits on can always get one. An outcome that leaves other waits pending
   * (Promise.race, or one wait of several) is delivered WITHOUT a slot; the
   * last one only once the run has its slot back. Waiting again for a
   * subagent already being waited for returns the same outcome and gives up
   * the slot again while it waits. NovaNotFoundError for a run that is not
   * this run's subagent.
   *
   * The runtime does not see a worker's model or tool calls (a worker calls
   * its seat or machine itself), so it cannot hold them back. A worker that
   * works while any of its waits is pending (after Promise.race, after one
   * outcome of several, or alongside a wait it did not await) MUST first
   * await resumeWork(); see there.
   */
  awaitSubagent(runId: string): Promise<Result<RunOutcome>>;
  /**
   * Resolves once this run holds its machine and seat slot again: at once
   * when it holds it, otherwise as soon as a slot is free, even while some
   * of its waits are still pending. Any machine or seat work (a model call,
   * a tool run) the worker does while a wait is pending, or after an
   * outcome delivered without a slot (Promise.race), must first await this:
   * the per-seat and per-machine concurrency limits (spec 13) hold only for
   * work done with the slot. The slot it gets back is kept until the run's
   * next step, or its next awaitSubagent call on a subagent still at work:
   * while waits are still pending, either gives the slot up again (so a
   * later `await` on a pending wait never keeps a slot its subagents need).
   * Work after that step needs resumeWork() again.
   *
   * Enforced where the runtime can see it: a step the run yields while it
   * holds no slot and did not resume is applied only once none of its waits
   * is pending and it has its slot back, and a step that reports spend in
   * that state (proof of paid work done without the slot) is charged, then
   * fails the run with NovaInvalidInputError (issue path "/spentCents"),
   * unless the spend already stopped or paused it.
   *
   * When the run stops being worked (paused, stopped, preempted, the hub
   * closing), a pending resumeWork() resolves at once and ctx.signal is
   * aborted: check the signal before working. A resumed run's call keeps its
   * slot after the abort until it has drained, like any working run's.
   */
  resumeWork(): Promise<void>;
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
