// The background-agent runtime (spec 13, #48): one machinery for subagents,
// workers, scheduled agents and the idle loop. Implements
// contracts/ports/agent-runtime.port.ts; drives work through
// contracts/ports/agent-worker.port.ts; asks
// contracts/ports/workspace-provider.port.ts for isolation. Imports contracts
// only: the event validator, run validator, workers and workspace provider are
// all injected by the composition root.
//
// How it holds together:
// - Every run has a record file (run-files.ts). Every state change is written
//   there before anything else changes (memory, the worker, events): a write
//   that fails changes nothing and the caller gets unavailable. The one
//   exception is queueing an orphaned run (#requeueOrphan), which the record
//   on disk already implies. A runtime opened over the same directory
//   resumes runnable runs from their last checkpoint.
// - A run occupies a slot while it is running and not waiting on subagents.
//   Slots are counted per machine, per seat and per provider; the pump starts
//   queued runs oldest first while slots, seats, pacing and live owner work
//   allow. While any of a coordinator's awaitSubagent calls is pending it
//   holds a slot only inside ctx.withSlot() callbacks (slotHolders): the
//   slot is scoped to the callback and goes back when it settles, so no
//   order of awaits outside one (Promise.all, Promise.race, the original
//   promise again) keeps a slot its subagents need. An outcome that leaves
//   other waits pending is handed over without a slot; the last one, and
//   any step the run yields, only once it has a slot back. The worker makes
//   its model and tool calls itself, so one that works while a wait is
//   pending does it inside withSlot(), which the pump grants as soon as a
//   slot is free. A run's callbacks run one at a time (one slot, one unit
//   of concurrency); a nested one (seen through AsyncLocalStorage) runs at
//   once on the same slot. Spend a slotless step reports is charged; it
//   fails the run (invalid-input) only when the run held no slot at all
//   since its previous step (slotWorked): spend for work done holding the
//   slot before a wait started may be reported after it. A coordinator that
//   calls awaitSubagent() inside a withSlot() callback on a subagent queued
//   for a slot it holds (any it could use) is reported past stallAfterMs:
//   health degraded (coordinator-stall), RunView.doing "stalled: ...".
// - A worker is pulled one step at a time. Pausing, preempting, pacing,
//   parking, migrating and stopping all work the same way: bump the run's
//   generation, abort its signal, and later call run() again from the last
//   checkpoint. What the old call still yields is drained for its spend only
//   (charged to the run and the day; a bounded wait), never for its effects,
//   and the slot it held stays taken (a Hold) until that drain ends or
//   abortDrainMs passes. The run itself starts no new call until the
//   abandoned one has really ended (Live.previous), also past abortDrainMs:
//   one run never has two calls at work. A step a run yields while it holds
//   no slot (it gave the slot up in awaitSubagent and did not wait) is
//   applied only once none of its waits is pending and the pump gives the
//   slot back; its spend is charged and checked against the limits at once.
// - A finished run's workspace is released after its last call of
//   worker.run() has really ended (Live.previous), and the record says so
//   (workspaceReleased). At least once, not exactly once: a release that
//   fails degrades health and is retried by the pump; one a crash (or a
//   close() whose bounded wait ran out) cut short before its record is done
//   again after the next open (release() is idempotent). close() waits for
//   a release in flight like any other request, and records its result.
//   Retention deletes a run only once its workspace is released.
// - Every run record is checked against the run schema before it is written
//   (run-files.ts). One that fails is a runtime bug, not a storage fault: the
//   log gets the code, the run fails with invalid-input, nothing is retried.
// - Limits apply between steps: a step is applied (and its spend charged)
//   first, then the run's envelope and the day's cap are checked.
// - A checkpoint step commits with one write: the new checkpoint file first
//   (unnamed), then the run record naming it with the step's spend
//   (run-files.ts). A subagent spawned with a key is spawned once per
//   coordinator, so a coordinator re-run after a crash finds it again.
// - Configuration drift (a machine, seat or worker a stored run names and
//   this hub no longer has) makes the run wait with a code; it never stops
//   open(). The runtime's own failures (a write) are logged by code and
//   reported by health(), never thrown from the timer, a port method or left
//   unhandled, and never recorded as the worker failing. A record a write
//   failed for is written again by the pump; a run left running with no
//   worker (a step it could not record) is queued again; a stop, pause or
//   preemption a write cut short is redone by the pump from what the run's
//   state calls for. health() stays degraded until all of that went through.
// - budget.maxDurationSeconds counts running time only (runningMs in the
//   record, plus the current stretch).
// - Spend is written once, in the run record; the day's pacing count and a
//   coordinator's share of its subagents' spend are rebuilt from the records
//   at open. Handoffs are kept until an onHandoff handler takes them.
// - close() aborts every call and waits, at most abortDrainMs in all, for
//   every call and workspace request in flight to settle, writing the final
//   spend and leases they report in that time. Then the run files are sealed
//   (RunFiles.seal): after close() returns this runtime writes nothing.
// - A run holding a workspace stays on the machine it was acquired on: it
//   moves only between seats there until the workspace is released.
// - An error a worker or the workspace provider returns is kept by its code
//   and a fixed summary only (foreignError); a raw exception by its class
//   name. Their words never reach the run record or the hub API. A workspace
//   request carries the run id as its purpose, never the goal.
// - The log carries run ids, statuses, seats and codes, never owner text
//   (goal, notes, question, answer, summary, error message).

import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import {
  ERROR_DETAIL_RULES,
  NovaBudgetExceededError,
  NovaConflictError,
  NovaError,
  NovaInvalidInputError,
  NovaNotFoundError,
  NovaNotSupportedError,
  NovaPermissionDeniedError,
  NovaRateLimitedError,
  NovaTimeoutError,
  NovaUnavailableError,
  NovaUpstreamError,
  fromWire,
  type JsonValue,
} from "@nova/contracts/errors/errors";
import { err, ok, type Result } from "@nova/contracts/errors/result";
import type { NovaErrorCode, NovaErrorWire } from "@nova/contracts/errors/errors";
import type {
  AgentFinishedEvent,
  AgentHandoffPayload,
  BaseEvent,
  AgentHandoffEvent,
  AgentParkedEvent,
  AgentSpawnedEvent,
  AgentStatusChangedEvent,
} from "@nova/contracts/events/base-events";
import type { EventEnvelope } from "@nova/contracts/events/envelope";
import type {
  AgentRuntimePort,
  HandoffHandler,
  HandoffSubscription,
  InteractiveLease,
  InteractiveScope,
  RunListFilter,
  RunOutcome,
  RunView,
  RunWaiting,
  SpawnerAuthority,
  SpawnRequest,
  SubagentRequest,
} from "@nova/contracts/ports/agent-runtime.port";
import type { AgentWorker, SeatAssignment, WorkContext, WorkStep } from "@nova/contracts/ports/agent-worker.port";
import type { EventBusPort } from "@nova/contracts/ports/event-bus.port";
import type { WorkspaceLease, WorkspaceProviderPort } from "@nova/contracts/ports/workspace-provider.port";
import type { ApprovalTier, Namespace, ServiceHealth } from "@nova/contracts/schemas/common";
import type { Run, RunId, RunOrigin, RunStatus } from "@nova/contracts/schemas/run";
import { systemClock, type Clock } from "./clock.ts";
import { PacingLedger, type PacingOptions } from "./pacing.ts";
import { RunFiles, RunRecordInvalidError, type CheckpointFile, type RunRecordFile } from "./run-files.ts";

export interface MachineConfig {
  id: string;
  /** Most runs at once on this machine (CPU/RAM). */
  maxConcurrent: number;
}

export interface SeatConfig {
  id: string;
  /** Provider the seat belongs to, e.g. "anthropic", "openai". */
  provider: string;
  /** The machine the seat's agent/account lives on (#10: sessions are fixed to it). */
  machine: string;
  /** Most runs at once on this seat. Default 1. */
  maxConcurrent?: number;
}

export interface AgentRuntimeOptions {
  /** Directory for run records, checkpoints and the pacing ledger. */
  dataDir: string;
  bus: EventBusPort;
  workers: AgentWorker[];
  /** At least one. The first is the default machine unless defaultMachine says otherwise. */
  machines: MachineConfig[];
  defaultMachine?: string;
  seats?: SeatConfig[];
  /** Most runs at once per provider, across its seats (rate limits, seat quotas). */
  providerLimits?: Record<string, number>;
  pacing?: PacingOptions;
  /** Isolation for workers that require a workspace. Without one they are refused. */
  workspaces?: WorkspaceProviderPort;
  clock?: Clock;
  /** Checks run records read from disk and runs before they are written. */
  validateRun?: (input: unknown) => Result<Run>;
  /** How long a seat rests after a usage-limit error that gives no retry time. Default 15 minutes. */
  seatCooldownMs?: number;
  /** Housekeeping interval (pacing roll-over, cooldowns, duration caps, retention). Default 30 s. */
  tickMs?: number;
  /**
   * A coordinator holding its slot (inside withSlot) while its own subagents
   * wait for that slot this long is reported: health degraded with the code
   * coordinator-stall, and RunView.doing says so. Default 10 minutes.
   */
  stallAfterMs?: number;
  /**
   * How long an abandoned call of worker.run() gets to report its last spend
   * after its signal aborts (real time). Spend it reports later is still
   * charged. Default 5 s.
   */
  abortDrainMs?: number;
  /**
   * Finished runs older than this are deleted with their files. At least two
   * days (the day's pacing count is rebuilt from run records). Default 30 days.
   */
  retainFinishedMs?: number;
  /** Owner live work (beginInteractive) ends this long after it starts or was last renewed. Default 15 minutes. */
  interactiveLeaseMs?: number;
  /**
   * A handoff whose handler throws is delivered again to the same handler,
   * after baseMs, then 2x, 4x, ... until it has been tried `attempts` times
   * in all; then it stays owed for the next subscriber. Default 5 attempts, 2 s.
   */
  handoffRetry?: { attempts: number; baseMs: number };
  log?: (line: string) => void;
}

/**
 * One top-level withSlot() callback of one call of worker.run(), as the
 * async context its code runs in sees it (#slotScope): a withSlot() call
 * made in it is nested (runs at once on the same slot), and an
 * awaitSubagent() call made in it on a subagent still at work is recorded,
 * for the coordinator-stall check.
 */
interface SlotScope {
  live: Live;
  generation: number;
  settled: boolean;
  /** Subagents awaitSubagent() was called on, still at work, inside this callback. */
  awaited: Set<string>;
}

interface Waiter {
  generation: number;
  resolve: (r: Result<RunOutcome>) => void;
  /** The coordinator's pending awaitSubagent; waiting again returns it. */
  promise: Promise<Result<RunOutcome>>;
  ready: boolean;
}

/** One call of worker.run(), and where it runs. */
interface Call {
  machine: string;
  seat?: string;
  /** The runtime is done with the call (an abandoned one drained, or its drain time passed). */
  settled: boolean;
  /** Set when the call was abandoned holding a slot: gives the slot back. */
  onSettle?: () => void;
  /**
   * Resolves when the worker's own call has ended: its last pull answered and
   * return() done. Unset when it had ended by the time the call settled. An
   * abandoned call may outlive its drain time; its run starts no new call
   * until this resolves.
   */
  workerEnd?: Promise<void>;
}

/** Where a queued run starts: the machine, and the seat for a worker that needs one. */
interface Placement {
  machine: string;
  seat?: string;
}

/** A slot an abandoned call keeps until it has drained (at most abortDrainMs). */
interface Hold {
  machine: string;
  seat?: string;
}

interface Live {
  file: RunRecordFile;
  /** Bumped whenever the current call of worker.run() must be abandoned. */
  generation: number;
  abort?: AbortController;
  /** The current call of worker.run(), until it is abandoned or ends. */
  call?: Call;
  /**
   * The call abandoned last, until the worker's call has really ended (it
   * may outlive abortDrainMs). The run starts no new call while it is set:
   * one run never has two calls of worker.run() at work, nor two holders of
   * its workspace.
   */
  previous?: Call;
  /**
   * Holds a slot: running with no subagent wait pending, or inside a
   * withSlot() callback (slotHolders > 0) while waits are pending.
   */
  active: boolean;
  /**
   * A top-level withSlot() callback of the current call holds the slot now
   * (0 or 1: a run's callbacks run one at a time; nested ones share it).
   */
  slotHolders: number;
  /** The top-level withSlot() callback running now. */
  slotScope?: SlotScope;
  /** withSlot() calls waiting for the slot, or for the running callback to settle (FIFO). */
  slotRequests?: Array<{ grant: () => void; refuse: (e: NovaError) => void }>;
  /**
   * The run held its slot at some time since its previous step (it resumed
   * holding it, gave it up since, or a withSlot() callback ran): spend a
   * slotless step reports is then legitimate (it may have been earned with
   * the slot). Reset whenever the worker is pulled for its next step.
   */
  slotWorked: boolean;
  /**
   * Every slot reason a queued run waits on (all its eligible seats and
   * machines), for the coordinator-stall check; set with waiting.
   */
  blockedBy?: RunWaiting[];
  /** Since when it holds a slot its own subagents wait for, with waits pending (coordinator-stall). */
  stalledSince?: number;
  /** The stall was reported (logged) once it passed the bound. */
  stallReported?: boolean;
  /** Subagent id -> the coordinator's pending awaitSubagent. */
  awaiting: Map<string, Waiter>;
  /** A step the run yielded while it held no slot, waiting for the slot to come back. */
  slotWaiter?: () => void;
  /** When the run last started running, or the time up to it was last counted (runningMs). */
  runningSince?: number;
  /** The id of the latest agent.handoff event published, and the handoff it carries. */
  handoffEvent?: { id: string; seq: number };
  /** Why a queued run is not running yet. */
  waiting?: RunWaiting;
  checkpointSeq: number;
  /** Spawn order, for "oldest first" when timestamps tie. */
  order: number;
}

const TERMINAL: ReadonlySet<RunStatus> = new Set(["succeeded", "failed", "cancelled"]);
/** Wait codes that mean "no free slot" (machine, seat or provider full). */
const SLOT_WAITS: ReadonlySet<string> = new Set(["machine-full", "seat-full", "provider-full"]);
const DAY_MS = 24 * 3600_000;
const MIN_RETAIN_MS = 2 * DAY_MS;
const SOURCE = { kind: "core", id: "agent-runtime" } as const;
/** The fixed issue of a run failed for spend reported while it held no slot. */
const SLOTLESS_SPEND = "reported while the run held no slot: do machine or seat work inside ctx.withSlot()";

export function namespaceWithin(ns: string, allowed: readonly string[]): boolean {
  return allowed.some((a) => ns === a || ns.startsWith(`${a}/`));
}

/** Machine and seat ids ride in run records and agent events, so they are identifiers, never text. */
const MACHINE_OR_SEAT_ID = /^[A-Za-z0-9_.-]{1,128}$/;
/** A subagent's idempotency key (SubagentRequest.key). */
const SPAWN_KEY = /^[A-Za-z0-9_.:-]{1,128}$/;

interface Lease {
  scope: InteractiveScope;
  expiresAt: number;
}

/** One onHandoff subscription, for retries. */
interface HandoffSub {
  active: boolean;
  handler: HandoffHandler;
  label: string;
}

type PauseReason = "owner" | "preempted" | "paced";
type FinishedStatus = "succeeded" | "failed" | "cancelled";
type FinishedRun = Extract<Run, { status: FinishedStatus }>;

/** What a run keeps whatever its state: who it is, what it is for and what it has used. */
type RunCore = Omit<Run, "status" | "kind" | "parentRunId" | "finishedAt" | "parkedQuestion" | "pauseReason" | "summary" | "error">;

/** A subagent names its coordinator; no other kind has one. */
type RunLineage = { kind: "subagent"; parentRunId: RunId } | { kind: "worker" | "scheduled" | "idle" };

/** The state part of a run: each status with exactly the fields it carries (schemas/run). */
type RunState =
  | { status: "queued" | "running" }
  | { status: "paused"; pauseReason: PauseReason }
  | { status: "parked"; parkedQuestion: string }
  | { status: "succeeded" | "cancelled"; finishedAt: string; summary?: string }
  | { status: "failed"; finishedAt: string; summary?: string; error: NovaErrorWire };

/** How a run ends: a result or a stop, or a failure with its error. */
type Ending = { status: "succeeded" | "cancelled"; summary?: string; output?: JsonValue } | { status: "failed"; error: NovaError };

function runCore(run: Run): RunCore {
  return {
    id: run.id,
    goal: run.goal,
    spawnedBy: { ...run.spawnedBy },
    namespace: run.namespace,
    approvalTier: run.approvalTier,
    budget: { ...run.budget },
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
    ...(run.machine !== undefined ? { machine: run.machine } : {}),
    ...(run.seat !== undefined ? { seat: run.seat } : {}),
    ...(run.checkpointRef !== undefined ? { checkpointRef: run.checkpointRef } : {}),
    ...(run.progress !== undefined ? { progress: run.progress } : {}),
  };
}

function runLineage(run: Run): RunLineage {
  return run.kind === "subagent" ? { kind: run.kind, parentRunId: run.parentRunId } : { kind: run.kind };
}

function finishedRun(run: Run): FinishedRun | undefined {
  return run.status === "succeeded" || run.status === "failed" || run.status === "cancelled" ? run : undefined;
}

/**
 * The bus validates every event of a known type against its schema before it
 * delivers it (contracts/ports/event-bus.port.ts), so a delivered event whose
 * type is agent.handoff carries a valid handoff payload.
 */
function isHandoff(e: BaseEvent): e is AgentHandoffEvent {
  return e.type === "agent.handoff";
}

/**
 * An error a worker or the workspace provider returned, as the run record
 * keeps it: its code, its retryable flag, a fixed summary, and only the
 * details whose values come from a fixed set or are numbers (a wait, a
 * limit, a status code, a permission reason or tier). Its message, an
 * upstream summary, input issues, a namespace or capability are dropped:
 * they are the other side's words, may quote a path, a file or the owner's
 * text, and the run record is read back over the hub API.
 *
 * Its wire form is the other side's too (toWire can be overridden), so each
 * kept value is checked against the error schema's rule for its code and
 * key (type, range, enum: ERROR_DETAIL_RULES), and one that fails is
 * dropped, never replaced by a default (fromWire fills a missing reason or
 * limit in; those are taken out again). An unknown code is upstream-error.
 */
function foreignError(e: NovaError, from: "agent-worker" | "workspace-provider"): NovaError {
  let wire: Partial<NovaErrorWire>;
  try {
    const w: unknown = e.toWire();
    wire = w !== null && typeof w === "object" ? (w as Partial<NovaErrorWire>) : {};
  } catch {
    wire = {};
  }
  const known = typeof wire.code === "string" && Object.hasOwn(ERROR_DETAIL_RULES, wire.code);
  const code: NovaErrorCode = known ? (wire.code as NovaErrorCode) : "upstream-error";
  const raw = wire.details;
  const d: { [key: string]: JsonValue } = known && raw !== null && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  const keep: Partial<Record<NovaErrorCode, readonly string[]>> = {
    timeout: ["timeoutMs"],
    "rate-limited": ["retryAfterMs"],
    "budget-exceeded": ["limitCents", "spentCents"],
    "permission-denied": ["reason", "requiredTier", "heldTier"],
  };
  const rules = ERROR_DETAIL_RULES[code];
  const details: { [key: string]: JsonValue } = {};
  for (const k of keep[code] ?? []) {
    if (!Object.hasOwn(d, k)) continue;
    const rule = rules[k];
    const v = rule === undefined ? undefined : rule(d[k]!);
    if (v !== undefined) details[k] = v;
  }
  if (code === "upstream-error") {
    const c = Object.hasOwn(d, "cause") ? d["cause"] : undefined;
    const rawStatus = c !== null && typeof c === "object" && !Array.isArray(c) && Object.hasOwn(c, "status") ? c["status"] : undefined;
    const status = rawStatus === undefined ? undefined : ERROR_DETAIL_RULES["upstream-error"]["cause"]!({ status: rawStatus });
    const s = status !== null && typeof status === "object" && !Array.isArray(status) ? status["status"] : undefined;
    details["cause"] = { service: from, ...(s !== undefined ? { status: s } : {}) };
  }
  const who = from === "agent-worker" ? "the worker" : "the workspace provider";
  const retryable = typeof wire.retryable === "boolean" ? wire.retryable : undefined;
  const out = fromWire({ code, message: `${who} failed (${code})`, ...(retryable !== undefined ? { retryable } : {}), details });
  // fromWire builds the class, which fills in what its constructor needs (a
  // limit of 0, reason "permission"): keep only what was checked here.
  for (const k of Object.keys(out.details)) if (!Object.hasOwn(details, k)) delete out.details[k];
  return out;
}

/**
 * A worker's failure as a NovaError. A NovaError is the worker's own,
 * deliberate report: its code is kept (foreignError), not its words. Anything else (a raw exception) is recorded
 * by its kind only, the class name or the value's type: its message may
 * quote a path, a file's contents or a credential, and the run record is
 * read back over the hub API.
 */
function toNovaError(e: unknown): NovaError {
  if (e instanceof NovaError) return foreignError(e, "agent-worker");
  const name = e instanceof Error ? e.constructor.name || e.name : e === null ? "null" : typeof e;
  const kind = /^[A-Za-z0-9_$]{1,64}$/.test(name) ? name : "Error";
  return new NovaUpstreamError("the worker failed", { service: "agent-worker", summary: kind });
}

/**
 * Thrown by a write whose record did not fit the run schema, after the run
 * was failed with invalid-input in its place: the caller stops what it was
 * doing; there is nothing to write again and the disk is not at fault.
 */
class RecordRefused extends Error {}

/** True when the value survives JSON (a checkpoint state must). */
function isJson(value: unknown): boolean {
  try {
    return JSON.stringify(value) !== undefined;
  } catch {
    return false;
  }
}

function dollars(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`;
}

export class AgentRuntime implements AgentRuntimePort {
  readonly #files: RunFiles;
  readonly #bus: EventBusPort;
  readonly #workers = new Map<string, AgentWorker>();
  readonly #machines = new Map<string, MachineConfig>();
  readonly #defaultMachine: string;
  readonly #seats = new Map<string, SeatConfig>();
  readonly #providerLimits: Record<string, number>;
  readonly #pacing: PacingLedger;
  readonly #workspaces: WorkspaceProviderPort | undefined;
  readonly #clock: Clock;
  readonly #validateRun: ((input: unknown) => Result<Run>) | undefined;
  readonly #seatCooldownMs: number;
  readonly #tickMs: number;
  readonly #stallAfterMs: number;
  /** The withSlot() callback the current async context runs in, if any. */
  readonly #slotScope = new AsyncLocalStorage<SlotScope>();
  readonly #abortDrainMs: number;
  readonly #retainMs: number;
  readonly #log: (line: string) => void;
  readonly #runs = new Map<string, Live>();
  /** Coordinator id -> its subagents' ids. */
  readonly #childrenOf = new Map<string, Set<string>>();
  /** Abandoned worker calls still being drained for their spend. */
  readonly #drains = new Set<Promise<void>>();
  /**
   * Every call of worker.run() the runtime has started and not finished with
   * (#execute, from its workspace request to its drain). close() waits for
   * these, bounded by abortDrainMs.
   */
  readonly #inflight = new Set<Promise<void>>();
  /** Seat id -> resting until (ms). */
  readonly #cooldowns = new Map<string, number>();
  readonly #leases = new Map<string, Lease>();
  readonly #leaseMs: number;
  readonly #handoffRetry: { attempts: number; baseMs: number };
  /** Handoff redeliveries waiting for their backoff. */
  readonly #retryTimers = new Set<unknown>();
  /**
   * The code of the last error the runtime caught in its own machinery (a
   * write that failed). Cleared only by a pump that had no failure, left no
   * record unwritten and no run orphaned, and could write to the data
   * directory again.
   */
  #fault: string | undefined;
  /** Runs whose record in memory is ahead of the file (a write failed); the pump writes them again. */
  readonly #dirty = new Set<string>();
  /** Slots abandoned calls keep until they have drained. */
  readonly #holds = new Set<Hold>();
  /** Failures caught so far (the pump compares before and after). */
  #failures = 0;
  /** Runs whose workspace release is in flight. */
  readonly #releasing = new Set<string>();
  /** Runs whose last workspace release failed; health stays degraded until it goes through. */
  readonly #releaseFailed = new Set<string>();
  /** Runs being failed because a record of theirs did not fit the run schema. */
  readonly #refusing = new Set<Live>();
  #timer: unknown;
  #closed = false;
  /** close() has returned: nothing is written any more. */
  #shut = false;
  #order = 0;
  /** Files that could not be read at open; never overwritten. */
  readonly unreadable: Map<string, string>;

  private constructor(options: AgentRuntimeOptions, unreadable: Map<string, string>) {
    if (options.machines.length === 0) throw new Error("agent runtime: at least one machine is required");
    this.#files = new RunFiles(options.dataDir, options.validateRun);
    this.#bus = options.bus;
    for (const w of options.workers) {
      if (this.#workers.has(w.id)) throw new Error(`agent runtime: worker "${w.id}" registered twice`);
      this.#workers.set(w.id, w);
    }
    for (const m of options.machines) {
      if (!MACHINE_OR_SEAT_ID.test(m.id)) throw new Error(`agent runtime: machine id ${JSON.stringify(m.id)} is not an identifier ([A-Za-z0-9_.-])`);
      this.#machines.set(m.id, m);
    }
    this.#defaultMachine = options.defaultMachine ?? options.machines[0]!.id;
    if (!this.#machines.has(this.#defaultMachine)) throw new Error(`agent runtime: default machine "${this.#defaultMachine}" is not configured`);
    for (const s of options.seats ?? []) {
      if (!MACHINE_OR_SEAT_ID.test(s.id)) throw new Error(`agent runtime: seat id ${JSON.stringify(s.id)} is not an identifier ([A-Za-z0-9_.-])`);
      if (!this.#machines.has(s.machine)) throw new Error(`agent runtime: seat "${s.id}" is on unknown machine "${s.machine}"`);
      this.#seats.set(s.id, s);
    }
    this.#providerLimits = options.providerLimits ?? {};
    this.#clock = options.clock ?? systemClock;
    this.#pacing = new PacingLedger(this.#clock, options.pacing);
    this.#workspaces = options.workspaces;
    this.#validateRun = options.validateRun;
    this.#seatCooldownMs = options.seatCooldownMs ?? 15 * 60_000;
    this.#tickMs = options.tickMs ?? 30_000;
    this.#stallAfterMs = options.stallAfterMs ?? 600_000;
    this.#abortDrainMs = options.abortDrainMs ?? 5_000;
    this.#retainMs = options.retainFinishedMs ?? 30 * DAY_MS;
    if (!(this.#retainMs >= MIN_RETAIN_MS)) throw new Error(`agent runtime: retainFinishedMs must be at least ${MIN_RETAIN_MS} (two days)`);
    this.#leaseMs = options.interactiveLeaseMs ?? 15 * 60_000;
    if (!(this.#leaseMs > 0)) throw new Error("agent runtime: interactiveLeaseMs must be > 0");
    this.#handoffRetry = options.handoffRetry ?? { attempts: 5, baseMs: 2_000 };
    if (!(Number.isInteger(this.#handoffRetry.attempts) && this.#handoffRetry.attempts >= 1 && this.#handoffRetry.baseMs > 0)) {
      throw new Error("agent runtime: handoffRetry needs attempts >= 1 and baseMs > 0");
    }
    this.#log = options.log ?? (() => {});
    this.unreadable = unreadable;
  }

  /** Opens the runtime over a data directory and resumes whatever was runnable there. */
  static async open(options: AgentRuntimeOptions): Promise<AgentRuntime> {
    const files = new RunFiles(options.dataDir);
    const { records, unreadable } = files.load(options.validateRun);
    const rt = new AgentRuntime(options, unreadable);
    for (const [id, why] of unreadable) rt.#log(`run file ${id} is unreadable, left as is: ${why}`);
    records.sort((a, b) => a.run.createdAt.localeCompare(b.run.createdAt) || a.run.id.localeCompare(b.run.id));
    const today = rt.#pacing.today();
    let spentToday = 0;
    const committed = new Map<string, number>();
    for (const file of records) {
      const seq = file.checkpointSeq ?? 0;
      committed.set(file.run.id, seq);
      rt.#runs.set(file.run.id, { file, generation: 0, active: false, slotHolders: 0, slotWorked: false, awaiting: new Map(), checkpointSeq: seq, order: ++rt.#order });
      if (file.run.kind === "subagent") rt.#indexChild(file.run.parentRunId, file.run.id);
      if (file.spendDay?.day === today) spentToday += file.spendDay.cents;
    }
    // Checkpoints written but never committed by a run record (a crash
    // between the two writes) are dropped: the step is redone.
    rt.#files.pruneUncommitted(committed, new Set(unreadable.keys()));
    // The day's background spend, from the records that hold it.
    rt.#pacing.add(spentToday);
    // A finished subagent's spend reaches its coordinator exactly once, even
    // when the hub stopped between the two writes.
    for (const live of rt.#sorted()) {
      if (live.file.run.kind === "subagent" && TERMINAL.has(live.file.run.status)) rt.#rollUp(live);
    }
    // A run that was running when the hub stopped, or was preempted by live
    // work that no longer exists, queues to resume from its checkpoint. Owner
    // pauses, pacing pauses and parked questions stay as they were.
    for (const live of rt.#sorted()) {
      const run = live.file.run;
      if (run.status === "running" || (run.status === "paused" && run.pauseReason === "preempted")) {
        // A write that fails here leaves it running and orphaned; the pump re-queues it.
        rt.#tryRun(live, "resuming after a restart", () => rt.#transition(live, { status: "queued" }, "the hub restarted; resuming from the last checkpoint"));
      }
    }
    rt.#scheduleTick();
    rt.#pump();
    return rt;
  }

  // ---------------------------------------------------------------- port API

  async spawn(request: SpawnRequest): Promise<Result<Run>> {
    if (this.#closed) return err(new NovaConflictError("the agent runtime is shut down"));
    const r = this.#create(request);
    if (!r.ok) return r;
    this.#pump();
    return ok(structuredClone(r.value.file.run));
  }

  /**
   * Runs a port method's state change. A write that fails (the data
   * directory is read-only, full or gone) changes nothing, in memory or on
   * disk: the caller gets unavailable (never the path or the system's
   * message), health() is degraded, and the pump writes the run again until
   * the disk takes it.
   */
  #attempt<T>(live: Live, what: string, fn: () => T): Result<T> {
    try {
      return ok(fn());
    } catch (e) {
      if (e instanceof RecordRefused) return err(new NovaInvalidInputError("the agent runtime could not record this change and failed the run; see its error"));
      this.#dirty.add(live.file.run.id);
      this.#noteFault(`${live.file.run.id}: ${what}`, e);
      return err(this.#unavailable());
    }
  }

  #unavailable(): NovaUnavailableError {
    return new NovaUnavailableError(`the agent runtime could not write its run files (${this.#fault ?? "error"}); try again`);
  }

  async get(runId: string): Promise<Result<RunView>> {
    const live = this.#runs.get(runId);
    if (!live) return err(new NovaNotFoundError(`no run "${runId}"`));
    return ok(this.#view(live));
  }

  async list(filter: RunListFilter = {}): Promise<Result<RunView[]>> {
    const out: RunView[] = [];
    for (const live of this.#sorted()) {
      const run = live.file.run;
      if (filter.namespaces && !namespaceWithin(run.namespace, filter.namespaces)) continue;
      if (filter.statuses && !filter.statuses.includes(run.status)) continue;
      out.push(this.#view(live));
    }
    return ok(out);
  }

  async pause(runId: string): Promise<Result<Run>> {
    if (this.#closed) return err(new NovaConflictError("the agent runtime is shut down"));
    const live = this.#runs.get(runId);
    if (!live) return err(new NovaNotFoundError(`no run "${runId}"`));
    const status = live.file.run.status;
    if (TERMINAL.has(status)) return err(new NovaConflictError(`run "${runId}" has finished (${status})`));
    if (status === "parked") return err(new NovaConflictError(`run "${runId}" is waiting for an answer; answer or stop it`));
    // The coordinator first, then its subagents: pausing again finishes a
    // cascade a failed write cut short.
    const r = this.#attempt(live, "pausing", () => this.#ownerPause(live));
    if (!r.ok) return r;
    for (const child of this.#children(runId)) {
      if (TERMINAL.has(child.file.run.status) || child.file.run.status === "parked") continue;
      const c = this.#attempt(child, "pausing with its coordinator", () => this.#ownerPause(child));
      if (!c.ok) return c;
    }
    this.#pump();
    return ok(structuredClone(live.file.run));
  }

  async resume(runId: string): Promise<Result<Run>> {
    if (this.#closed) return err(new NovaConflictError("the agent runtime is shut down"));
    const live = this.#runs.get(runId);
    if (!live) return err(new NovaNotFoundError(`no run "${runId}"`));
    const run = live.file.run;
    if (run.status !== "paused" || run.pauseReason !== "owner") {
      return err(new NovaConflictError(`run "${runId}" is not paused by the owner (${run.status}${run.pauseReason ? `, ${run.pauseReason}` : ""})`));
    }
    // The subagents first, then the coordinator: while it stays paused,
    // resuming again finishes a cascade a failed write cut short.
    for (const child of this.#children(runId)) {
      const c = child.file.run;
      if (c.status !== "paused" || c.pauseReason !== "owner") continue;
      const r = this.#attempt(child, "resuming with its coordinator", () => this.#transition(child, { status: "queued" }, "its coordinator was resumed"));
      if (!r.ok) return r;
    }
    const r = this.#attempt(live, "resuming", () => this.#transition(live, { status: "queued" }, "resumed by the owner"));
    if (!r.ok) return r;
    this.#pump();
    return ok(structuredClone(live.file.run));
  }

  async stop(runId: string): Promise<Result<Run>> {
    if (this.#closed) return err(new NovaConflictError("the agent runtime is shut down"));
    const live = this.#runs.get(runId);
    if (!live) return err(new NovaNotFoundError(`no run "${runId}"`));
    if (!TERMINAL.has(live.file.run.status)) {
      // Subagents a failed write left behind are stopped by the pump.
      const r = this.#attempt(live, "stopping", () => this.#finish(live, { status: "cancelled", summary: "stopped by the owner" }));
      if (!r.ok) return r;
      this.#pump();
    }
    return ok(structuredClone(live.file.run));
  }

  async answer(runId: string, answer: string): Promise<Result<Run>> {
    if (this.#closed) return err(new NovaConflictError("the agent runtime is shut down"));
    const live = this.#runs.get(runId);
    if (!live) return err(new NovaNotFoundError(`no run "${runId}"`));
    const run = live.file.run;
    if (run.status !== "parked" || run.parkedQuestion === undefined) return err(new NovaConflictError(`run "${runId}" is not waiting for an answer`));
    if (typeof answer !== "string" || answer.trim() === "") return err(new NovaInvalidInputError("the answer is empty"));
    const given = { question: run.parkedQuestion, answer, answeredAt: this.#iso() };
    // A run parked because every seat was at its limit may now take any eligible seat.
    const anySeat = live.file.parkKind === "seat-limit";
    // A run parked on an unreadable checkpoint starts over, as its question said.
    const startOver = live.file.parkKind === "checkpoint-unreadable";
    const r = this.#attempt(live, "recording the answer", () =>
      this.#transition(live, { status: "queued" }, "the owner answered", (f) => {
        f.answers = [...f.answers, given];
        delete f.parkKind;
        if (startOver) {
          delete f.checkpointSeq;
          delete f.run.checkpointRef;
        }
        if (anySeat) delete f.run.seat;
      }));
    if (!r.ok) return r;
    if (startOver) {
      live.checkpointSeq = 0;
      this.#tidy(() => this.#files.pruneCheckpoints(run.id, 0));
    }
    this.#pump();
    return ok(structuredClone(live.file.run));
  }

  beginInteractive(scope: InteractiveScope): Result<InteractiveLease> {
    if (scope.machine === undefined && scope.seat === undefined) return err(new NovaInvalidInputError("live work needs a machine or a seat"));
    if (scope.machine !== undefined && !this.#machines.has(scope.machine)) return err(new NovaInvalidInputError(`no machine "${scope.machine}"`, [{ path: "/machine", message: "unknown" }]));
    if (scope.seat !== undefined && !this.#seats.has(scope.seat)) return err(new NovaInvalidInputError(`no seat "${scope.seat}"`, [{ path: "/seat", message: "unknown" }]));
    const id = randomUUID();
    const lease: Lease = { scope: { ...scope }, expiresAt: this.#clock.now() + this.#leaseMs };
    this.#leases.set(id, lease);
    // Never refused: a run whose pause cannot be written now is preempted by
    // the pump once the disk takes it.
    for (const live of this.#sorted()) {
      const run = live.file.run;
      if (run.status === "running" && this.#leased(run.machine, run.seat)) {
        this.#tryRun(live, "preempting", () => this.#preempt(live, `the owner started live work on ${scope.seat ?? scope.machine}`));
      }
    }
    const handle: InteractiveLease = {
      id,
      get expiresAt() {
        return new Date(lease.expiresAt).toISOString();
      },
      renew: () => {
        if (this.#leases.get(id) !== lease || lease.expiresAt <= this.#clock.now()) return false;
        lease.expiresAt = this.#clock.now() + this.#leaseMs;
        return true;
      },
      end: () => {
        if (this.#leases.get(id) !== lease) return;
        this.#endLease(id, "live work ended");
        this.#pump();
      },
    };
    return ok(handle);
  }

  /** Ends a lease; the pump queues the runs it preempted to resume from their checkpoint. */
  #endLease(id: string, why: string): void {
    this.#leases.delete(id);
    this.#log(`interactive lease ${id}: ${why}`);
  }

  #preempt(live: Live, why: string): void {
    this.#transition(live, { status: "paused", pauseReason: "preempted" }, why);
    this.#deactivate(live);
  }

  onHandoff(to: RunOrigin, namespaces: Namespace[], handler: HandoffHandler): Result<HandoffSubscription> {
    const state: HandoffSub = { active: true, handler, label: `${to.kind}:${to.ref}` };
    const sub = this.#bus.subscribe({ namespaces, types: ["agent.handoff"] }, (e) => {
      if (!isHandoff(e)) return;
      const p = e.payload;
      if (p.to.kind !== to.kind || p.to.ref !== to.ref) return;
      // The handoff this event carries, by its event id: when the run has
      // handed off again since, it is an older one and taking it marks nothing.
      const ev = this.#runs.get(p.runId)?.handoffEvent;
      return this.#deliver(state, p, ev?.id === e.id ? ev.seq : undefined, 1);
    });
    if (!sub.ok) return sub;
    // At least once: hand this handler what no handler has taken yet (none
    // was subscribed, one threw, or the hub stopped before delivery). The list
    // is taken now, so a handoff issued from here on comes by the bus alone.
    const owed: Array<{ live: Live; seq: number }> = [];
    for (const live of this.#sorted()) {
      const run = live.file.run;
      const h = this.#owedHandoff(live);
      if (h && run.spawnedBy.kind === to.kind && run.spawnedBy.ref === to.ref && namespaceWithin(run.namespace, namespaces)) owed.push({ live, seq: h.seq });
    }
    if (owed.length > 0) {
      void (async () => {
        await Promise.resolve();
        for (const { live, seq } of owed) {
          const h = this.#owedHandoff(live);
          if (!state.active || !h || h.seq !== seq || !this.#runs.has(live.file.run.id)) continue;
          await this.#deliver(state, this.#handoffPayload(live.file.run, h.kind), seq, 1);
        }
      })();
    }
    return ok({
      unsubscribe: () => {
        state.active = false;
        sub.value.unsubscribe();
      },
    });
  }

  /**
   * Hands one handoff to one handler. When the handler throws, the same
   * handler gets it again after a backoff, while it is still owed (same
   * handoff seq, not taken) and the subscription is live, up to the
   * configured attempts; after that it stays owed for the next subscriber.
   */
  async #deliver(sub: HandoffSub, payload: AgentHandoffPayload, seq: number | undefined, attempt: number): Promise<void> {
    try {
      await sub.handler(payload);
    } catch {
      const { attempts, baseMs } = this.#handoffRetry;
      if (attempt >= attempts || seq === undefined) {
        this.#log(`handoff of ${payload.runId} to ${sub.label} was not taken after ${attempt} attempt(s) (the handler failed); it is owed to the next subscriber`);
        return;
      }
      const delay = baseMs * 2 ** (attempt - 1);
      this.#log(`handoff of ${payload.runId} to ${sub.label} was not taken (the handler failed); retrying in ${delay} ms`);
      if (this.#closed) return;
      const timer = this.#clock.setTimer(() => {
        this.#retryTimers.delete(timer);
        const live = this.#runs.get(payload.runId);
        const h = live && this.#owedHandoff(live);
        if (!sub.active || this.#closed || !live || !h || h.seq !== seq || h.kind !== payload.kind) return;
        void this.#deliver(sub, this.#handoffPayload(live.file.run, h.kind), seq, attempt + 1);
      }, delay);
      this.#retryTimers.add(timer);
      return;
    }
    if (seq !== undefined) this.#handoffTaken(payload.runId, seq);
  }

  async health(): Promise<ServiceHealth> {
    const checkedAt = this.#iso();
    if (this.#closed) return { status: "unhealthy", checkedAt, message: "the agent runtime is shut down" };
    if (this.#fault !== undefined) return { status: "degraded", checkedAt, message: `the agent runtime could not write its run files (${this.#fault}); it retries every tick` };
    if (this.unreadable.size > 0) return { status: "degraded", checkedAt, message: `${this.unreadable.size} run file(s) could not be read` };
    const stalled = this.#stalled();
    if (stalled > 0) {
      return { status: "degraded", checkedAt, message: `${stalled} coordinator run(s) await a subagent inside withSlot() while that subagent waits for the slot they hold (coordinator-stall)` };
    }
    return { status: "healthy", checkedAt };
  }

  /**
   * Stops pulling work and timers. Run files keep their state, so the next
   * open() resumes. Every call in flight is aborted, and close() waits for
   * all of them, and for every workspace request in flight (acquire or
   * release), to settle, at most abortDrainMs (real time) in all: the final
   * spend an aborted call reports in that time, a lease a request returns in
   * it, and a release that went through in it, are written.
   * Then the run files are sealed: nothing this runtime does later (spend
   * reported after the wait, a lease returned after it) is written, and the
   * files are the next runtime's.
   */
  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    if (this.#timer !== undefined) this.#clock.clearTimer(this.#timer);
    for (const t of this.#retryTimers) this.#clock.clearTimer(t);
    this.#retryTimers.clear();
    for (const live of this.#runs.values()) this.#deactivate(live);
    // Calls that answer their abort only now join #drains on the way, so
    // the sets are read again after each wait.
    const deadline = Date.now() + this.#abortDrainMs;
    for (;;) {
      const pending = [...this.#inflight, ...this.#drains];
      if (pending.length === 0) break;
      const left = deadline - Date.now();
      if (left <= 0) {
        this.#log(`close(): ${pending.length} worker call(s) or workspace request(s) did not settle within ${this.#abortDrainMs} ms; what they report later is not written (after-close)`);
        break;
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        Promise.allSettled(pending),
        new Promise<void>((r) => {
          timer = setTimeout(r, left);
          timer.unref?.();
        }),
      ]);
      clearTimeout(timer);
    }
    this.#shut = true;
    this.#files.seal();
  }

  /** Re-runs scheduling and housekeeping now (also runs on a timer). */
  tick(): void {
    this.#pump();
  }

  /** Coordinators in the child index (a diagnostic, for tests). */
  get indexedCoordinators(): number {
    return this.#childrenOf.size;
  }

  // ------------------------------------------------------------------ spawn

  #create(request: SpawnRequest & { key?: string }): Result<Live> {
    const worker = this.#workers.get(request.worker);
    if (!worker) return err(new NovaNotFoundError(`no worker "${request.worker}" is registered`));
    if (typeof request.goal !== "string" || request.goal.trim() === "") return err(new NovaInvalidInputError("a run needs a goal", [{ path: "/goal", message: "empty" }]));
    const limit = request.budget?.limitCents;
    if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 0) return err(new NovaInvalidInputError("budget.limitCents must be a whole number of cents >= 0", [{ path: "/budget/limitCents", message: "invalid" }]));
    const maxDur = request.budget?.maxDurationSeconds;
    if (maxDur !== undefined && (!Number.isInteger(maxDur) || maxDur < 1)) return err(new NovaInvalidInputError("budget.maxDurationSeconds must be a whole number >= 1", [{ path: "/budget/maxDurationSeconds", message: "invalid" }]));

    // Nesting cap: only a non-subagent run spawns, and only subagents.
    let authority: SpawnerAuthority;
    let parent: Live | undefined;
    let lineage: RunLineage;
    if (request.spawnedBy.kind === "run") {
      parent = this.#runs.get(request.spawnedBy.ref);
      if (!parent) return err(new NovaNotFoundError(`no run "${request.spawnedBy.ref}" to spawn from`));
      if (parent.file.run.kind === "subagent") {
        return err(new NovaPermissionDeniedError("a subagent cannot spawn agents: nesting is capped at one level", { reason: "permission" }));
      }
      if (request.kind !== "subagent") {
        return err(new NovaPermissionDeniedError(`a run can only spawn subagents, not a ${request.kind}`, { reason: "permission" }));
      }
      if (request.key !== undefined) {
        if (typeof request.key !== "string" || !SPAWN_KEY.test(request.key)) {
          return err(new NovaInvalidInputError("a subagent key is an identifier ([A-Za-z0-9_.:-], at most 128)", [{ path: "/key", message: "invalid" }]));
        }
        // Spawned before (e.g. by a call of run() a crash cut short): the same subagent.
        const existing = this.#children(parent.file.run.id).find((c) => c.file.spawnKey === request.key);
        if (existing) return ok(existing);
      }
      if (TERMINAL.has(parent.file.run.status)) return err(new NovaConflictError(`run "${parent.file.run.id}" has finished and cannot spawn`));
      authority = { approvalTier: parent.file.run.approvalTier, namespaces: [parent.file.run.namespace] };
      lineage = { kind: "subagent", parentRunId: parent.file.run.id };
    } else {
      if (request.kind === "subagent") {
        return err(new NovaInvalidInputError("a subagent is spawned by its coordinator run (spawnedBy.kind \"run\")", [{ path: "/spawnedBy/kind", message: "must be run" }]));
      }
      if (!request.authority) return err(new NovaInvalidInputError("the spawner's authority is required", [{ path: "/authority", message: "missing" }]));
      authority = request.authority;
      lineage = { kind: request.kind };
    }

    // Inherited authority: never more than the spawner.
    const tier: ApprovalTier = request.approvalTier ?? authority.approvalTier;
    if (tier > authority.approvalTier) {
      return err(new NovaPermissionDeniedError(`a run cannot act at tier ${tier}; its spawner holds tier ${authority.approvalTier}`, {
        reason: "approval-tier", requiredTier: tier, heldTier: authority.approvalTier,
      }));
    }
    let namespace = request.namespace;
    if (namespace === undefined) {
      if (authority.namespaces.length !== 1) return err(new NovaInvalidInputError("say which namespace the run works in; the spawner has several", [{ path: "/namespace", message: "missing" }]));
      namespace = authority.namespaces[0]!;
    }
    if (!namespaceWithin(namespace, authority.namespaces)) {
      return err(new NovaPermissionDeniedError(`a run cannot work in namespace "${namespace}"; its spawner may not`, { reason: "namespace", namespace }));
    }

    // A subagent's budget comes out of what its coordinator has left.
    if (parent) {
      const left = this.#available(parent);
      if (limit > left) {
        return err(new NovaBudgetExceededError(`a subagent cannot be given ${dollars(limit)}; its coordinator has ${dollars(left)} left`, parent.file.run.budget.limitCents, parent.file.run.budget.limitCents - left));
      }
    }

    if (worker.requires?.workspace && !this.#workspaces) {
      return err(new NovaNotSupportedError(`worker "${worker.id}" needs its own workspace and no workspace provider is configured`, "agents.workspace"));
    }

    let machine = request.machine ?? this.#defaultMachine;
    if (request.machine !== undefined && !this.#machines.has(request.machine)) return err(new NovaInvalidInputError(`no machine "${request.machine}"`, [{ path: "/machine", message: "unknown" }]));
    let seat: string | undefined;
    if (worker.requires?.seat) {
      const eligible = this.#eligibleSeats(worker);
      if (eligible.length === 0) return err(new NovaNotSupportedError(`worker "${worker.id}" needs a seat and none is configured that it may use`, "agents.seat"));
      if (request.seat !== undefined) {
        const s = eligible.find((e) => e.id === request.seat);
        if (!s) return err(new NovaInvalidInputError(`seat "${request.seat}" is not one worker "${worker.id}" may use`, [{ path: "/seat", message: "not eligible" }]));
        if (request.machine !== undefined && request.machine !== s.machine) return err(new NovaInvalidInputError(`seat "${s.id}" is on machine "${s.machine}", not "${request.machine}"`, [{ path: "/machine", message: "conflicts with seat" }]));
        seat = s.id;
        machine = s.machine;
      }
    } else if (request.seat !== undefined) {
      return err(new NovaInvalidInputError(`worker "${worker.id}" does not use a seat`, [{ path: "/seat", message: "not used" }]));
    }

    if (this.#pacing.overCapMode === "refuse" && this.#pacing.overCap()) {
      return err(new NovaBudgetExceededError(`the daily background budget of ${dollars(this.#pacing.capCents)} is used up; try again tomorrow`, this.#pacing.capCents, this.#pacing.spentToday()));
    }

    const now = this.#iso();
    const run: Run = {
      id: `run-${randomUUID()}`,
      ...lineage,
      status: "queued",
      goal: request.goal,
      spawnedBy: { ...request.spawnedBy },
      namespace,
      approvalTier: tier,
      budget: { limitCents: limit, spentCents: 0, ...(maxDur !== undefined ? { maxDurationSeconds: maxDur } : {}) },
      machine,
      ...(seat !== undefined ? { seat } : {}),
      createdAt: now,
      updatedAt: now,
    };
    if (this.#validateRun) {
      const v = this.#validateRun(run);
      if (!v.ok) return err(v.error);
    }
    const file: RunRecordFile = { format: 1, run, worker: worker.id, answers: [] };
    if (request.input !== undefined) file.input = structuredClone(request.input);
    if (parent && request.key !== undefined) file.spawnKey = request.key;
    // Written before it exists anywhere else: a write that fails leaves no trace.
    try {
      this.#files.save(file);
    } catch (e) {
      if (e instanceof RunRecordInvalidError) {
        this.#log(`spawning ${run.id}: its run record does not fit the run schema (${e.code}); refused`);
        return err(new NovaInvalidInputError("the run does not fit the run schema"));
      }
      this.#noteFault(`spawning ${run.id}`, e);
      return err(this.#unavailable());
    }
    const live: Live = { file, generation: 0, active: false, slotHolders: 0, slotWorked: false, awaiting: new Map(), checkpointSeq: 0, order: ++this.#order };
    this.#runs.set(run.id, live);
    // No goal: it is the owner's words and stays in the run record (ADR 0001).
    const common = { runId: run.id, approvalTier: run.approvalTier, budget: { ...run.budget }, machine };
    this.#publish({
      ...this.#envelope(run),
      type: "agent.spawned",
      // A subagent names the coordinator it reports to; the event schema requires it.
      payload: run.kind === "subagent" ? { ...common, kind: "subagent", parentRunId: run.parentRunId } : { ...common, kind: run.kind },
    });
    if (run.kind === "subagent") this.#indexChild(run.parentRunId, run.id);
    this.#log(`spawned ${run.id} (${run.kind}, ${worker.id}) for ${run.spawnedBy.kind}:${run.spawnedBy.ref}`);
    return ok(live);
  }

  // -------------------------------------------------------------- scheduling

  /**
   * Scheduling and housekeeping. Never throws: it runs from the timer and
   * from every port call. Each run is handled on its own, so a write that
   * fails for one (logged by code, health degraded) never holds up the
   * others. Health comes back only after a pump with no failure that left
   * no record unwritten and no run orphaned, and that could write to the
   * data directory again.
   */
  #pump(): void {
    if (this.#closed) return;
    const before = this.#failures;
    try {
      this.#pumpOnce();
    } catch (e) {
      this.#noteFault("housekeeping", e);
    }
    if (this.#fault === undefined || this.#failures !== before || this.#dirty.size > 0 || this.#releaseFailed.size > 0) return;
    if ([...this.#runs.values()].some((l) => this.#orphaned(l))) return;
    try {
      this.#files.probe();
      this.#fault = undefined;
      this.#log("the run files can be written again; health is back");
    } catch (e) {
      this.#noteFault("checking the run files", e);
    }
  }

  #noteFault(where: string, e: unknown): void {
    // The code only: a message may quote a path or a file's contents.
    const code = e instanceof NovaError ? e.code : typeof (e as { code?: unknown })?.code === "string" ? String((e as { code: string }).code) : "error";
    this.#fault = code;
    this.#failures++;
    this.#log(`${where} failed (${code}); health is degraded until it goes through`);
  }

  /**
   * Runs one state change of one run. A write that fails leaves the run as
   * the disk has it (state changes write first) and marks it for the pump
   * to write again. False when it failed.
   */
  #tryRun(live: Live, what: string, fn: () => unknown): boolean {
    try {
      fn();
      return true;
    } catch (e) {
      if (e instanceof RecordRefused) return false;
      this.#dirty.add(live.file.run.id);
      this.#noteFault(`${live.file.run.id}: ${what}`, e);
      return false;
    }
  }

  /** Deleting a file nothing names any more (it is cleaned up at the next open when this fails). */
  #tidy(fn: () => void): void {
    try {
      fn();
    } catch {
      this.#log("could not delete a file no run names any more; it is removed at the next open");
    }
  }

  /**
   * Running in its record, yet no call of worker.run() is working for it and
   * it waits on no subagent: what a write that failed mid-step leaves. The
   * pump queues it to resume from its last checkpoint.
   */
  #orphaned(live: Live): boolean {
    return live.file.run.status === "running" && !live.active && live.awaiting.size === 0 && live.slotWaiter === undefined && !live.slotRequests?.length;
  }

  #pumpOnce(): void {
    const now = this.#clock.now();
    // Records a write failed for, written again first.
    for (const id of [...this.#dirty]) {
      const live = this.#runs.get(id);
      if (!live) {
        this.#dirty.delete(id);
        continue;
      }
      this.#tryRun(live, "writing its record again", () => this.#write(live));
    }
    // Owner live work that was not renewed in time ends.
    for (const [id, lease] of [...this.#leases]) {
      if (lease.expiresAt <= now) this.#endLease(id, "live work expired (not renewed)");
    }
    for (const live of this.#sorted()) {
      const run = live.file.run;
      if (run.finishedAt !== undefined) {
        // Its workspace goes back once its last call has ended; retention
        // waits for that.
        if (live.call !== undefined || live.previous !== undefined) continue;
        if (live.file.workspace !== undefined && !live.file.workspaceReleased) {
          this.#releaseWorkspace(live);
          continue;
        }
        // Retention: finished runs past the window are deleted with their files.
        if (now - Date.parse(run.finishedAt) > this.#retainMs) this.#tryRun(live, "deleting it", () => this.#prune(live));
        continue;
      }
      // Time caps count running time only.
      const max = run.budget.maxDurationSeconds;
      if (max !== undefined && this.#runningMs(live) > max * 1000) {
        this.#tryRun(live, "ending it at its time limit", () => this.#finish(live, { status: "failed", error: new NovaTimeoutError(`the run ran past its ${max} s time limit`, max * 1000) }));
        continue;
      }
      // A budget stop a failed write cut short.
      if (run.budget.spentCents + this.#reserved(run.id) > run.budget.limitCents) {
        this.#tryRun(live, "stopping it at its budget", () => this.#enforce(live));
        continue;
      }
      // A subagent whose coordinator finished ends with it (a cascade a failed write cut short).
      if (run.kind === "subagent") {
        const parent = this.#runs.get(run.parentRunId);
        if (parent && TERMINAL.has(parent.file.run.status)) {
          this.#tryRun(live, "stopping it with its coordinator", () => this.#finish(live, { status: "cancelled", summary: `its coordinator ${parent.file.run.status === "cancelled" ? "was stopped" : parent.file.run.status}` }));
          continue;
        }
      }
      if (run.status === "paused") {
        // A new day (or a raised cap): paced runs resume. Live work that ended: preempted runs resume.
        if (run.pauseReason === "paced" && !this.#pacing.overCap()) {
          this.#tryRun(live, "resuming it", () => this.#transition(live, { status: "queued" }, "a new day's background budget is available"));
        } else if (run.pauseReason === "preempted" && !this.#leased(run.machine, run.seat)) {
          this.#tryRun(live, "resuming it", () => this.#transition(live, { status: "queued" }, "live work ended; resuming from the last checkpoint"));
        }
        continue;
      }
      if (run.status !== "running") continue;
      // Running where it must not (a pause a failed write cut short), or orphaned.
      if (this.#leased(run.machine, run.seat)) {
        this.#tryRun(live, "preempting it", () => this.#preempt(live, "the owner has live work here"));
      } else if (this.#pacing.overCap()) {
        this.#tryRun(live, "pausing it for the day", () => this.#pace(live));
      } else if (this.#orphaned(live)) {
        this.#tryRun(live, "re-queueing it", () => this.#requeueOrphan(live));
      }
    }
    // Subagent outcomes, steps yielded without a slot, and withSlot()
    // calls. A coordinator holds no slot while any of its waits is pending,
    // except inside withSlot() callbacks: with Promise.all over several
    // subagents, the ones still at work may need the very slot it held. So
    // an outcome that leaves other waits pending is handed over without a
    // slot. The last outcome, and a step the run yielded without a slot,
    // wait until none of its waits is pending and a slot is free: a
    // coordinator racing its waits gets no step applied without a slot. A
    // withSlot() call gets the slot as soon as one is free, waits pending or
    // not, and gives it back when its callback settles: the worker does its
    // model and tool calls itself, so this is how they stay inside the
    // limits, and why the slot is scoped to a callback rather than held
    // until the worker happens to do something next.
    for (const live of this.#sorted()) {
      if (live.file.run.status !== "running") continue;
      const ready = [...live.awaiting].filter(([, w]) => w.ready);
      const pending = live.awaiting.size - ready.length;
      const requesting = (live.slotRequests?.length ?? 0) > 0;
      if (pending > 0) {
        this.#handOver(live, ready);
        if (requesting && this.#takeSlot(live)) this.#grantSlot(live);
        continue;
      }
      if (ready.length === 0 && live.slotWaiter === undefined && !requesting) continue;
      if (!this.#takeSlot(live)) continue;
      this.#handOver(live, ready);
      const step = live.slotWaiter;
      delete live.slotWaiter;
      step?.();
      this.#grantSlot(live);
    }
    // Queued runs, oldest first.
    for (const live of this.#sorted()) {
      if (live.file.run.status !== "queued") continue;
      // Its previous call of worker.run() is still at work (abandoned, and
      // not ended yet, also past the drain time): one call per run at a time.
      if (live.previous !== undefined) {
        delete live.waiting;
        delete live.blockedBy;
        continue;
      }
      const b = this.#blocker(live);
      if ("waiting" in b) {
        live.waiting = b.waiting;
        live.blockedBy = b.all;
        continue;
      }
      delete live.waiting;
      delete live.blockedBy;
      this.#tryRun(live, "starting it", () => this.#start(live, b.place));
    }
    this.#checkStalls(now);
  }

  /** Gives a running run its slot back when it has none and one is free. False when none is. */
  #takeSlot(live: Live): boolean {
    if (live.active) return true;
    if (this.#blockedBySlots(live.file.run.machine, live.file.run.seat) !== undefined) return false;
    live.active = true;
    return true;
  }

  /**
   * Starts the run's next waiting withSlot() callback: it holds its slot
   * now. One at a time: the next waits until the running one settles.
   */
  #grantSlot(live: Live): void {
    if (live.slotHolders > 0) return;
    const r = live.slotRequests?.shift();
    if (live.slotRequests?.length === 0) delete live.slotRequests;
    if (!r) return;
    live.slotHolders++;
    r.grant();
  }

  /** Refuses the run's waiting withSlot() calls: it stopped being worked. */
  #refuseSlot(live: Live): void {
    const requests = live.slotRequests;
    delete live.slotRequests;
    for (const r of requests ?? []) r.refuse(new NovaConflictError("this run is no longer running"));
  }

  /** Subagents still at work that this run waits on. */
  #atWork(live: Live): number {
    let n = 0;
    for (const w of live.awaiting.values()) if (!w.ready) n++;
    return n;
  }

  /**
   * Gives the slot up while waits are pending and no withSlot() callback
   * holds it: from then on, only a callback holds a slot for it.
   */
  #releaseIdleSlot(live: Live): void {
    if (live.active && live.slotHolders === 0 && this.#atWork(live) > 0) {
      // It held the slot up to now: spend for work done with it is earned.
      live.slotWorked = true;
      live.active = false;
      this.#pump();
    }
  }

  /**
   * Its own subagents it waits on in a way that holds the slot they need:
   * awaitSubagent() was called inside the withSlot() callback holding the
   * slot now, on a subagent still at work, and that subagent is queued
   * waiting for a slot (machine, seat or provider) this run holds. A long
   * withSlot() call with no such wait is plain work, never counted.
   */
  #blockedChildren(live: Live): number {
    const scope = live.slotScope;
    if (!live.active || !scope || scope.settled || scope.awaited.size === 0) return 0;
    let n = 0;
    for (const childId of scope.awaited) {
      const w = live.awaiting.get(childId);
      if (!w || w.ready) continue;
      if (this.#heldFor(live, this.#runs.get(childId))) n++;
    }
    return n;
  }

  /** The run's subagent is queued waiting for a slot this run holds (any of the ones it waits on). */
  #heldFor(live: Live, child: Live | undefined): boolean {
    if (child?.file.run.status !== "queued" || !child.waiting) return false;
    const run = live.file.run;
    const machine = run.machine ?? this.#defaultMachine;
    const provider = run.seat === undefined ? undefined : this.#seats.get(run.seat)?.provider;
    return (child.blockedBy ?? [child.waiting]).some((why) =>
      (why.code === "machine-full" && why.machine === machine)
      || (why.code === "seat-full" && run.seat !== undefined && why.seat === run.seat)
      || (why.code === "provider-full" && provider !== undefined && why.provider === provider));
  }

  /** Its subagents still at work that are queued waiting for a slot (RunView.doing). */
  #queuedChildren(live: Live): number {
    let n = 0;
    for (const [childId, w] of live.awaiting) {
      if (w.ready) continue;
      const c = this.#runs.get(childId);
      if (c?.file.run.status === "queued" && c.waiting && SLOT_WAITS.has(c.waiting.code)) n++;
    }
    return n;
  }

  /** Marks (and logs, once) coordinators holding a slot their own subagents wait for, past stallAfterMs. */
  #checkStalls(now: number): void {
    for (const live of this.#runs.values()) {
      if (live.file.run.status !== "running" || this.#blockedChildren(live) === 0) {
        delete live.stalledSince;
        delete live.stallReported;
        continue;
      }
      live.stalledSince ??= now;
      if (!live.stallReported && now - live.stalledSince >= this.#stallAfterMs) {
        live.stallReported = true;
        this.#log(`${live.file.run.id}: awaits a subagent inside withSlot() while that subagent waits for the slot it holds, for ${Math.round((now - live.stalledSince) / 1000)} s (coordinator-stall)`);
      }
    }
  }

  /** Runs reported as stalled (coordinator-stall). */
  #stalled(): number {
    let n = 0;
    for (const live of this.#runs.values()) if (live.stallReported && live.stalledSince !== undefined) n++;
    return n;
  }

  /** Hands finished subagents' outcomes to the coordinator's pending waits. */
  #handOver(live: Live, ready: Array<[string, Waiter]>): void {
    for (const [childId, w] of ready) {
      live.awaiting.delete(childId);
      const child = this.#runs.get(childId);
      const done = child === undefined ? undefined : finishedRun(child.file.run);
      w.resolve(child && done ? ok(this.#outcome(child, done)) : err(new NovaConflictError(`subagent "${childId}" has not finished`)));
    }
  }

  /**
   * Gives a finished run's workspace back (its last call has ended). At most
   * one release per run is in flight; one that fails degrades health and the
   * pump tries again. Once it went through, the record says so. After
   * close() nothing is written: the next open releases it again (release()
   * is idempotent).
   */
  #releaseWorkspace(live: Live): void {
    const id = live.file.run.id;
    const lease = live.file.workspace;
    const provider = this.#workspaces;
    // No provider configured any more (configuration drift): kept until there is one.
    if (!lease || !provider || this.#releasing.has(id) || this.#closed) return;
    this.#releasing.add(id);
    // Tracked with the worker calls, so close() waits for it (bounded) and
    // its result is recorded; one still out when close() returns is done
    // again after the next open (at least once).
    const releasing = (async () => {
      let r: Result<void>;
      try {
        r = await provider.release(lease.ref);
      } catch (e) {
        r = err(e instanceof NovaError ? e : new NovaUpstreamError("the workspace provider failed", { service: "workspace-provider" }));
      }
      this.#releasing.delete(id);
      if (this.#runs.get(id) !== live) return;
      if (this.#shut) {
        // close() has returned: the files are the next runtime's, which releases it again.
        this.#log(`${id}: a workspace release answered after close(); not written (after-close)`);
        return;
      }
      if (!r.ok) {
        this.#releaseFailed.add(id);
        this.#noteFault(`${id}: releasing its workspace`, r.error);
        return;
      }
      this.#releaseFailed.delete(id);
      live.file.workspaceReleased = true;
      this.#persist(live);
      this.#log(`${id}: workspace released`);
      if (!this.#closed) this.#pump();
    })();
    this.#inflight.add(releasing);
    void releasing.finally(() => this.#inflight.delete(releasing));
  }

  /**
   * Why a queued run cannot start now, or where it starts (its seat chosen)
   * when it can. Changes nothing: #start writes the place with the start.
   * Configuration drift (a worker, machine or seat the run names that this
   * hub no longer has) is a reason to wait, never a crash.
   */
  #blocker(live: Live): { waiting: RunWaiting; all: RunWaiting[] } | { place: Placement | undefined } {
    const run = live.file.run;
    const wait = (all: RunWaiting[], place: Placement | undefined) => (all[0] !== undefined ? { waiting: all[0], all } : { place });
    const only = (w: RunWaiting) => ({ waiting: w, all: [w] });
    const worker = this.#workers.get(live.file.worker);
    if (!worker) return only({ code: "worker-unregistered", worker: live.file.worker });
    if (this.#pacing.overCap()) return only({ code: "daily-budget" });
    if (!worker.requires?.seat) return wait(this.#slotBlocks(run.machine, undefined), undefined);
    const pin = this.#pinnedMachine(live);
    if (run.seat !== undefined) {
      const seat = this.#seats.get(run.seat);
      // A seat configured onto another machine since is not the seat this run's workspace is on.
      if (!seat || (pin !== undefined && seat.machine !== pin)) return only({ code: "seat-unknown", seat: run.seat });
      const resting = this.#restingUntil(run.seat);
      if (resting !== undefined) return only({ code: "seat-resting", seat: run.seat, until: new Date(resting).toISOString() });
      return wait(this.#slotBlocks(seat.machine, run.seat), { machine: seat.machine, seat: seat.id });
    }
    // Every reason, over every eligible seat: the stall check looks for its
    // coordinator among all of them (the first is RunView.waiting).
    const all: RunWaiting[] = [];
    const seats = this.#eligibleSeats(worker).filter((s) => pin === undefined || s.machine === pin);
    if (seats.length === 0 && pin !== undefined) return only({ code: "seat-unknown", machine: pin });
    for (const s of seats) {
      if (this.#restingUntil(s.id) !== undefined) continue;
      const b = this.#slotBlocks(s.machine, s.id);
      if (b.length === 0) return { place: { machine: s.machine, seat: s.id } };
      all.push(...b);
    }
    return all[0] !== undefined ? { waiting: all[0], all } : only({ code: "seat-resting" });
  }

  /** Why a slot on this machine/seat is not free, or undefined. */
  #blockedBySlots(machine: string | undefined, seat: string | undefined): RunWaiting | undefined {
    return this.#slotBlocks(machine, seat)[0];
  }

  /** Every reason a slot on this machine/seat is not free (machine, seat and provider full at once), or none. */
  #slotBlocks(machine: string | undefined, seat: string | undefined): RunWaiting[] {
    const machineId = machine ?? this.#defaultMachine;
    const m = this.#machines.get(machineId);
    if (!m) return [{ code: "machine-unknown", machine: machineId }];
    const s = seat === undefined ? undefined : this.#seats.get(seat);
    if (seat !== undefined && !s) return [{ code: "seat-unknown", seat }];
    if (this.#leased(machineId, seat)) return [{ code: "owner-live-work", ...(seat !== undefined ? { seat } : { machine: machineId }) }];
    // Slots in use: runs working, and abandoned calls still draining.
    const used: Hold[] = [...this.#holds];
    for (const l of this.#runs.values()) {
      if (l.active) used.push({ machine: l.file.run.machine ?? this.#defaultMachine, ...(l.file.run.seat !== undefined ? { seat: l.file.run.seat } : {}) });
    }
    const why: RunWaiting[] = [];
    if (used.filter((u) => u.machine === machineId).length >= m.maxConcurrent) why.push({ code: "machine-full", machine: machineId });
    if (s) {
      const max = s.maxConcurrent ?? 1;
      if (used.filter((u) => u.seat === s.id).length >= max) why.push({ code: "seat-full", seat: s.id });
      const pmax = this.#providerLimits[s.provider];
      if (pmax !== undefined && used.filter((u) => u.seat !== undefined && this.#seats.get(u.seat)?.provider === s.provider).length >= pmax) {
        why.push({ code: "provider-full", provider: s.provider });
      }
    }
    return why;
  }

  /** The words for a wait code (RunView.doing). */
  #waitingWords(w: RunWaiting): string {
    switch (w.code) {
      case "worker-unregistered":
        return `worker "${w.worker}" is not registered on this hub`;
      case "machine-unknown":
        return `machine ${w.machine} is not configured on this hub; waiting until it is (or stop the run)`;
      case "seat-unknown":
        return w.seat !== undefined
          ? `seat ${w.seat} is not configured on this hub (on the machine its workspace is on); waiting until it is (or stop the run)`
          : `no seat it may use is configured on ${w.machine}, where its workspace is; waiting until one is (or stop the run)`;
      case "daily-budget":
        return `waiting: the daily background budget of ${dollars(this.#pacing.capCents)} is used up`;
      case "owner-live-work":
        return `paused for the owner's live work on ${w.seat ?? w.machine}`;
      case "machine-full":
        return `waiting for a free slot on ${w.machine} (max ${this.#machines.get(w.machine!)?.maxConcurrent})`;
      case "seat-full":
        return `waiting for seat ${w.seat} (max ${this.#seats.get(w.seat!)?.maxConcurrent ?? 1} at once)`;
      case "provider-full":
        return `waiting for provider ${w.provider} (max ${this.#providerLimits[w.provider!]} at once)`;
      case "seat-resting":
        return w.seat !== undefined ? `waiting: seat ${w.seat} is at its usage limit until ${w.until}` : "waiting: every seat it may use is at its usage limit";
    }
  }

  #leased(machine: string | undefined, seat: string | undefined): boolean {
    const now = this.#clock.now();
    for (const { scope: l, expiresAt } of this.#leases.values()) {
      if (expiresAt <= now) continue;
      if (l.machine !== undefined && l.machine === machine) return true;
      if (l.seat !== undefined && l.seat === seat) return true;
    }
    return false;
  }

  #restingUntil(seat: string): number | undefined {
    const until = this.#cooldowns.get(seat);
    if (until === undefined) return undefined;
    if (until <= this.#clock.now()) {
      this.#cooldowns.delete(seat);
      return undefined;
    }
    return until;
  }

  /**
   * The machine a run is pinned to: the one its workspace was acquired on,
   * while it holds one (a lease's path means nothing on another machine).
   * Such a run moves only between seats on that machine; once the workspace
   * is released it is free again. Undefined when it holds none.
   */
  #pinnedMachine(live: Live): string | undefined {
    if (!live.file.workspace || live.file.workspaceReleased) return undefined;
    return live.file.run.machine ?? this.#defaultMachine;
  }

  #eligibleSeats(worker: AgentWorker): SeatConfig[] {
    const providers = worker.requires?.seat?.providers;
    return [...this.#seats.values()].filter((s) => !providers || providers.includes(s.provider));
  }

  #start(live: Live, place: Placement | undefined): void {
    // Written first, with the seat and machine it starts on: when the write
    // fails the run stays queued, where it was.
    this.#transition(live, { status: "running" }, live.checkpointSeq > 0 ? "resuming from the last checkpoint" : "started", place && ((f) => {
      f.run.machine = place.machine;
      if (place.seat !== undefined) f.run.seat = place.seat;
    }));
    live.active = true;
    live.slotWorked = false;
    live.generation++;
    const gen = live.generation;
    const call: Call = { machine: live.file.run.machine ?? this.#defaultMachine, ...(live.file.run.seat !== undefined ? { seat: live.file.run.seat } : {}), settled: false };
    live.call = call;
    const running = this.#execute(live, gen, call)
      .catch((e: unknown) => this.#storageFault(live, gen, e, call))
      .finally(() => {
        call.settled = true;
        if (live.call === call) delete live.call;
        call.onSettle?.();
        // The run may start its next call once the worker's own call has
        // ended too (an abandoned call may outlive the drain).
        void (call.workerEnd ?? Promise.resolve()).then(() => {
          if (live.previous !== call) return;
          delete live.previous;
          this.#pump();
        });
      });
    this.#inflight.add(running);
    void running.finally(() => this.#inflight.delete(running));
  }

  /**
   * The runtime's own machinery failed while this call of worker.run() was
   * working (a write). That is not the worker failing: the run stays as the
   * disk has it (running, at its last committed checkpoint), the call is
   * abandoned (drained for its spend), and the pump re-queues the orphaned
   * run once the disk takes writes again. Nothing about the failure goes
   * into the run record. Resolves when the abandoned call has drained.
   */
  async #storageFault(live: Live, gen: number, e: unknown, call: Call, iterator?: AsyncIterator<WorkStep>): Promise<void> {
    // A record that did not fit the schema already failed the run (#save):
    // nothing to write again, and the disk is not at fault.
    const refused = e instanceof RecordRefused;
    if (!refused) {
      this.#dirty.add(live.file.run.id);
      this.#noteFault(`${live.file.run.id}: recording a step`, e);
    }
    if (live.generation === gen) {
      this.#deactivate(live);
      if (!refused) this.#tryRun(live, "re-queueing it", () => this.#requeueOrphan(live));
    }
    this.#pump();
    // Whatever became of the run meanwhile, this call is over: it is drained
    // and ended, so the worker's own call ends (its finally blocks run).
    if (iterator) await this.#drainAbandoned(live, call, iterator, undefined);
  }

  /**
   * Queues a run that is running in its record with no call working for it
   * (orphaned), to resume from its last committed checkpoint. On disk,
   * "running" means exactly that already (open() queues every running run),
   * so when the write fails the run is queued in memory anyway and the pump
   * writes its record later: a run is never left running without a worker.
   */
  #requeueOrphan(live: Live): void {
    if (this.#orphaned(live)) this.#transition(live, { status: "queued" }, "recovering from a failed write; resuming from the last checkpoint", undefined, true);
  }

  async #execute(live: Live, gen: number, call: Call): Promise<void> {
    const worker = this.#workers.get(live.file.worker)!;
    const abort = new AbortController();
    live.abort = abort;
    const stale = () => live.generation !== gen || this.#closed;

    if (worker.requires?.workspace && !live.file.workspace) {
      const provider = this.#workspaces;
      if (!provider) {
        this.#finish(live, { status: "failed", error: new NovaNotSupportedError("no workspace provider is configured", "agents.workspace") });
        this.#pump();
        return;
      }
      let lease: Result<WorkspaceLease>;
      try {
        // The run's id, never its goal: the purpose is shown wherever the
        // provider lists workspaces (a branch name, a sandbox label).
        lease = await provider.acquire({ runId: live.file.run.id, namespace: live.file.run.namespace, purpose: `agent run ${live.file.run.id}` });
      } catch (e) {
        lease = err(e instanceof NovaError ? e : new NovaUpstreamError("the workspace provider failed", { service: "workspace-provider" }));
      }
      if (lease.ok) {
        if (this.#shut) {
          // close() has returned: the files are the next runtime's. A run
          // that can still run gets this same lease there (acquire is
          // idempotent per run) and releases it when it ends; one that had
          // finished never runs again, so nobody else would release it.
          this.#log(`${live.file.run.id}: a workspace request answered after close(); not written (after-close)`);
          if (TERMINAL.has(live.file.run.status)) void provider.release(lease.value.ref).catch(() => {});
          return;
        }
        // Recorded also when the run moved on meanwhile: a lease the record
        // does not name could never be released.
        live.file.workspace = lease.value;
        if (stale()) {
          if (this.#runs.get(live.file.run.id) === live) this.#persist(live);
          return;
        }
        this.#write(live);
      } else {
        if (stale()) return;
        this.#finish(live, { status: "failed", error: foreignError(lease.error, "workspace-provider") });
        this.#pump();
        return;
      }
    }

    let checkpoint: CheckpointFile | undefined;
    if (live.checkpointSeq > 0) {
      const read = this.#files.loadCheckpoint(live.file.run.id, live.checkpointSeq);
      if (!read.ok) {
        // Never start over silently: the owner decides.
        this.#log(`${live.file.run.id}: checkpoint ${live.checkpointSeq} could not be read (${read.why}); parked for the owner`);
        this.#park(live, "Its last checkpoint could not be read. Answer to start it over from the beginning, or stop it.", "checkpoint-unreadable");
        this.#pump();
        return;
      }
      checkpoint = read.checkpoint;
    }

    const ctx = this.#context(live, gen, abort.signal, worker, checkpoint);
    let iterator: AsyncIterator<WorkStep> | undefined;
    for (;;) {
      let next: IteratorResult<WorkStep>;
      try {
        iterator ??= worker.run(ctx)[Symbol.asyncIterator]();
        // A new interval: the worker resumes now, holding its slot or not.
        live.slotWorked = live.active || live.slotHolders > 0;
        next = await iterator.next();
      } catch (e) {
        // The worker failed (a storage failure recording that is the runtime's, see #start).
        if (stale()) return;
        this.#fail(live, toNovaError(e));
        break;
      }
      if (stale()) {
        // Abandoned while this step was in flight: charge what it spent.
        await this.#drainAbandoned(live, call, iterator, next);
        return;
      }
      if (next.done) {
        this.#finish(live, { status: "failed", error: new NovaUpstreamError("the worker stopped without a result", { service: worker.id }) });
        break;
      }
      let step = next.value;
      // Spend this step reports may have been earned with the slot when the
      // run holds it now, or held it at any time since its previous step:
      // it resumed with it and gave it up since (awaitSubagent), or a
      // withSlot() callback ran. Work done before a wait started is reported
      // after it as often as not (review 9).
      const earned = live.slotWorked || live.active;
      if (!live.active) {
        // A step from a run that holds no slot (waits are pending and no
        // withSlot() callback is running): applied only once it has a slot
        // again. Its spend counts now, toward the run's envelope and the
        // day's cap (written with the run record), so waiting for a slot
        // never lets a run spend past either.
        const cents = step.spentCents;
        if (cents !== undefined && Number.isInteger(cents) && cents > 0) {
          try {
            this.#addSpend(live, cents);
            this.#write(live);
            this.#enforce(live);
          } catch (e) {
            await this.#storageFault(live, gen, e, call, iterator);
            return;
          }
          step = { ...step, spentCents: 0 };
          if (stale()) {
            await this.#drainAbandoned(live, call, iterator, undefined);
            return;
          }
        }
        // Spend reported when the run held no slot at all since its previous
        // step is paid work done without it: the worker broke the port (work
        // while a wait is pending goes inside ctx.withSlot()), and the seat
        // or machine limit may have been overrun. The run fails rather than
        // go on overlapping.
        if (!earned && cents !== undefined && Number.isInteger(cents) && cents > 0) {
          try {
            this.#finish(live, { status: "failed", error: new NovaInvalidInputError("the worker reported spend while the run held no slot", [{ path: "/spentCents", message: SLOTLESS_SPEND }]) });
          } catch (e) {
            await this.#storageFault(live, gen, e, call, iterator);
            return;
          }
          this.#log(`${live.file.run.id}: the worker reported spend while the run held no slot since its previous step (work outside withSlot()); failed`);
          call.workerEnd = Promise.resolve(iterator.return?.()).then(() => {}, () => {});
          break;
        }
        await new Promise<void>((resolve) => {
          live.slotWaiter = resolve;
          queueMicrotask(() => this.#pump());
        });
        if (stale()) {
          await this.#drainAbandoned(live, call, iterator, { done: false, value: step });
          return;
        }
      }
      let done: boolean;
      try {
        done = this.#handle(live, gen, step);
      } catch (e) {
        await this.#storageFault(live, gen, e, call, iterator);
        return;
      }
      if (done) {
        call.workerEnd = Promise.resolve(iterator.return?.()).then(() => {}, () => {});
        break;
      }
      // While waits are pending only a withSlot() callback holds the slot.
      this.#releaseIdleSlot(live);
    }
    this.#pump();
  }

  #context(live: Live, gen: number, signal: AbortSignal, worker: AgentWorker, cp: CheckpointFile | undefined): WorkContext {
    const run = live.file.run;
    let seat: SeatAssignment | undefined;
    const s = worker.requires?.seat && run.seat !== undefined ? this.#seats.get(run.seat) : undefined;
    if (s) seat = { id: s.id, provider: s.provider, machine: s.machine };
    return {
      run: structuredClone(run),
      input: live.file.input === undefined ? undefined : structuredClone(live.file.input),
      checkpoint: cp?.state,
      answers: structuredClone(live.file.answers),
      ...(seat ? { seat } : {}),
      ...(live.file.workspace ? { workspace: { ...live.file.workspace } } : {}),
      signal,
      spawnSubagent: async (req: SubagentRequest) => {
        if (live.generation !== gen) return err(new NovaConflictError("this run is no longer running"));
        const r = this.#create({ ...req, kind: "subagent", spawnedBy: { kind: "run", ref: run.id } });
        if (!r.ok) return r;
        this.#pump();
        return ok(structuredClone(r.value.file.run));
      },
      awaitSubagent: (childId: string) => this.#awaitSubagent(live, gen, childId),
      withSlot: <T>(fn: () => Promise<T>) => this.#withSlot(live, gen, fn),
    };
  }

  /**
   * An outcome is handed over only while the coordinator holds a slot, and
   * never synchronously: every outcome, also a finished subagent's, is
   * resolved by a pump that runs after the coordinator's current synchronous
   * code. So in Promise.race([awaitSubagent(done), awaitSubagent(pending)])
   * the second call has already given up the slot when the first outcome is
   * due, and that outcome waits for the slot to come back. A coordinator
   * still holding its slot gets a finished subagent's outcome on the next
   * microtask.
   */
  #awaitSubagent(live: Live, gen: number, childId: string): Promise<Result<RunOutcome>> {
    const child = this.#runs.get(childId);
    if (!child || child.file.run.parentRunId !== live.file.run.id) return Promise.resolve(err(new NovaNotFoundError(`run "${childId}" is not a subagent of this run`)));
    if (live.generation !== gen) return Promise.resolve(err(new NovaConflictError("this run is no longer running")));
    const finished = finishedRun(child.file.run) !== undefined;
    let waiter = live.awaiting.get(childId);
    if (!waiter) {
      let resolve!: (r: Result<RunOutcome>) => void;
      const promise = new Promise<Result<RunOutcome>>((r) => {
        resolve = r;
      });
      waiter = { generation: gen, resolve, promise, ready: finished };
      live.awaiting.set(childId, waiter);
    }
    // Waiting on a subagent still at work costs nothing: the slot goes to
    // someone else meanwhile, unless a withSlot() callback holds it (then it
    // goes when the callback settles). Waiting on one that finished keeps it.
    if (!waiter.ready && live.slotHolders === 0 && live.active) {
      // It held the slot up to now: spend for work done with it is earned.
      live.slotWorked = true;
      live.active = false;
    }
    // Called inside a withSlot() callback on a subagent still at work: the
    // callback keeps the slot while it waits (coordinator-stall, when the
    // subagent waits for that slot).
    const scope = this.#slotScope.getStore();
    if (!waiter.ready && scope?.live === live && scope.generation === gen && !scope.settled) scope.awaited.add(childId);
    queueMicrotask(() => this.#pump());
    return waiter.promise;
  }

  /**
   * ctx.withSlot(fn): runs fn holding the run's slot, at once when it holds
   * it and no other callback is running, otherwise once the running one has
   * settled and the pump gives the slot back, also while waits are pending.
   * A run's callbacks run one at a time (one slot is one unit of
   * concurrency: two callbacks at once would be two calls on a seat with
   * one slot); a withSlot() call made inside a running callback (nested,
   * seen through the async context) runs at once on the same slot, never
   * waiting for itself. The slot goes back when fn settles, unless the run
   * keeps it anyway (no wait pending), or hands it straight to the next
   * waiting callback. A run that stopped being worked (this call abandoned,
   * the runtime closed) is refused: its signal is aborted. A callback of an
   * abandoned call settling later changes nothing: the abandon took the
   * slot (as a hold until the call drained).
   */
  async #withSlot<T>(live: Live, gen: number, fn: () => Promise<T>): Promise<T> {
    if (live.generation !== gen || this.#closed) throw new NovaConflictError("this run is no longer running");
    const outer = this.#slotScope.getStore();
    if (outer?.live === live && outer.generation === gen && !outer.settled) return fn();
    if (live.active && live.slotHolders === 0 && (live.slotRequests?.length ?? 0) === 0) {
      live.slotHolders++;
    } else {
      await new Promise<void>((grant, refuse) => {
        (live.slotRequests ??= []).push({ grant, refuse });
        queueMicrotask(() => this.#pump());
      });
      // Granted, then abandoned before fn could start: the abandon took the slot.
      if (live.generation !== gen) throw new NovaConflictError("this run is no longer running");
    }
    // Granted: slotHolders counts this callback.
    live.slotWorked = true;
    const scope: SlotScope = { live, generation: gen, settled: false, awaited: new Set() };
    live.slotScope = scope;
    try {
      return await this.#slotScope.run(scope, fn);
    } finally {
      scope.settled = true;
      if (live.generation === gen) {
        if (live.slotScope === scope) delete live.slotScope;
        live.slotHolders--;
        if (live.active && (live.slotRequests?.length ?? 0) > 0) this.#grantSlot(live);
        else this.#releaseIdleSlot(live);
      }
    }
  }

  /**
   * A call of worker.run() was abandoned while a step was in flight. Its
   * spend is charged; nothing else it yields counts. Then it gets one more
   * pull, for the final spend step the port asks of an aborted worker, for at
   * most abortDrainMs, and is ended. Spend it reports after that wait is
   * still charged when it arrives.
   */
  #drainAbandoned(live: Live, call: Call, iterator: AsyncIterator<WorkStep>, first: IteratorResult<WorkStep> | undefined): Promise<void> {
    const id = live.file.run.id;
    const take = (r: IteratorResult<WorkStep>): void => {
      if (!r.done) this.#chargeLate(live, r.value);
    };
    const drain = (async () => {
      // No first step: the one in flight was already charged (a write failed after it).
      if (first) take(first);
      if (first?.done) return;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const more = iterator.next().then(take, () => {});
      // The worker's call has ended once its last pull is answered and
      // return() is done, which may be long after the drain time.
      call.workerEnd = more.then(() => Promise.resolve(iterator.return?.())).then(() => {}, () => {});
      const timedOut = await Promise.race([
        more.then(() => false),
        new Promise<boolean>((r) => {
          timer = setTimeout(() => r(true), this.#abortDrainMs);
          timer.unref?.();
        }),
      ]);
      clearTimeout(timer);
      if (timedOut) this.#log(`${id}: an abandoned worker call did not end within ${this.#abortDrainMs} ms of its abort; spend it reports later is still charged, and the run starts no new call until it ends`);
      void Promise.resolve(iterator.return?.()).catch(() => {});
    })();
    this.#drains.add(drain);
    void drain.finally(() => this.#drains.delete(drain));
    return drain;
  }

  /** Charges spend an abandoned call reported, then enforces the limits it may have crossed. */
  #chargeLate(live: Live, step: WorkStep): void {
    const cents = step.spentCents;
    if (cents === undefined || cents === 0) return;
    const run = live.file.run;
    if (!Number.isInteger(cents) || cents < 0) {
      this.#log(`${run.id}: an abandoned worker call reported spend that is not a whole number of cents >= 0; not charged`);
      return;
    }
    if (this.#runs.get(run.id) !== live) return; // deleted by retention
    if (this.#shut) {
      // close() has returned: the files are the next runtime's now.
      this.#log(`${run.id}: late spend from an abandoned worker call arrived after close(); not written (after-close)`);
      return;
    }
    // Charged in memory whatever the disk does; a write that fails is retried by the pump.
    this.#addSpend(live, cents);
    this.#persist(live);
    this.#log(`${run.id}: late spend of ${dollars(cents)} from an abandoned worker call charged (${live.file.run.status}, now ${dollars(live.file.run.budget.spentCents)})`);
    if (this.#closed) return;
    this.#tryRun(live, "enforcing its limits", () => this.#enforce(live));
    this.#pump();
  }

  /**
   * Applies one step: its spend first (into the run record, the same write
   * as the step), then the step itself, then the limits for the next step.
   * The step that crosses a limit is kept: its checkpoint is saved, its
   * result delivered. True when this call must stop (the run left "running").
   * Throws when a write fails: the run is then still running on disk, at its
   * last committed checkpoint (see #storageFault).
   */
  #handle(live: Live, gen: number, step: WorkStep): boolean {
    const run = live.file.run;
    const spent = step.spentCents;
    if (spent !== undefined && (!Number.isInteger(spent) || spent < 0)) {
      this.#finish(live, { status: "failed", error: new NovaInvalidInputError("the worker reported spend that is not a whole number of cents >= 0") });
      return true;
    }
    if (spent !== undefined && spent > 0) this.#addSpend(live, spent);
    switch (step.type) {
      case "spend":
        this.#touch(live);
        break;
      case "progress":
        // Clamped to the schema's 1024: an empty note shows the goal, which may be longer.
        run.progress = (String(step.note) || run.goal).slice(0, 1024);
        this.#touch(live);
        break;
      case "checkpoint": {
        // A state that is not JSON (a cycle, a BigInt) is the worker's error, not the disk's.
        if (!isJson(step.state)) {
          this.#finish(live, { status: "failed", error: new NovaInvalidInputError("the worker's checkpoint state is not JSON") });
          break;
        }
        // The new checkpoint file first (nothing names it yet), then the run
        // record naming it with the step's spend: that one write commits
        // both. Then the older checkpoint goes. See run-files.ts.
        const previous = live.checkpointSeq;
        const seq = previous + 1;
        const ref = this.#files.saveCheckpoint(run.id, { seq, savedAt: this.#iso(), state: step.state });
        live.checkpointSeq = seq;
        live.file.checkpointSeq = seq;
        run.checkpointRef = ref;
        if (step.note) run.progress = String(step.note).slice(0, 1024);
        this.#touch(live);
        if (previous > 0) this.#tidy(() => this.#files.removeCheckpoint(run.id, previous));
        break;
      }
      case "park":
        this.#park(live, String(step.question), "worker");
        break;
      case "result":
        this.#finish(live, { status: "succeeded", summary: String(step.summary), ...(step.output !== undefined ? { output: step.output } : {}) });
        break;
      case "fail":
        this.#fail(live, toNovaError(step.error));
        break;
      default:
        this.#finish(live, { status: "failed", error: new NovaInvalidInputError("the worker sent a step of an unknown type") });
    }
    this.#enforce(live);
    return live.generation !== gen || live.file.run.status !== "running";
  }

  /** Adds spend to the run record (and the day's count). The caller saves the record. */
  #addSpend(live: Live, cents: number): void {
    const run = live.file.run;
    run.budget.spentCents += cents;
    run.updatedAt = this.#iso();
    const day = this.#pacing.today();
    const prev = live.file.spendDay;
    live.file.spendDay = { day, cents: (prev?.day === day ? prev.cents : 0) + cents };
    this.#pacing.add(cents);
    // Spend after a subagent finished reaches its coordinator too.
    if (run.kind === "subagent" && TERMINAL.has(run.status)) {
      this.#persist(live);
      const parent = this.#rollUp(live);
      if (parent && !this.#closed) this.#tryRun(parent, "enforcing its limits", () => this.#enforce(parent));
    }
  }

  /**
   * Brings a coordinator's share of a finished subagent's spend up to date:
   * idempotent, so it is safe to replay at open after a crash between the
   * subagent's write and the coordinator's. Returns the coordinator.
   */
  #rollUp(child: Live): Live | undefined {
    const run = child.file.run;
    if (run.kind !== "subagent") return undefined;
    const parent = this.#runs.get(run.parentRunId);
    if (!parent) return undefined;
    const shares = (parent.file.childSpend ??= {});
    const delta = run.budget.spentCents - (shares[run.id] ?? 0);
    if (delta === 0) return parent;
    shares[run.id] = run.budget.spentCents;
    parent.file.run.budget.spentCents += delta;
    parent.file.run.updatedAt = this.#iso();
    this.#persist(parent);
    return parent;
  }

  /**
   * The limits, checked between steps: an unfinished run whose spend (plus
   * what its live subagents hold) is past its envelope stops with
   * budget-exceeded; when the day's background budget is used up, every
   * running run pauses until tomorrow. Throws when this run's stop cannot be
   * written; another run's pause that cannot be is left to the pump.
   */
  #enforce(live: Live): void {
    const run = live.file.run;
    if (!TERMINAL.has(run.status) && run.budget.spentCents + this.#reserved(run.id) > run.budget.limitCents) {
      this.#finish(live, {
        status: "failed",
        error: new NovaBudgetExceededError(`the run spent ${dollars(run.budget.spentCents)}, past its ${dollars(run.budget.limitCents)} budget`, run.budget.limitCents, run.budget.spentCents),
      });
    }
    if (this.#pacing.overCap()) {
      for (const other of this.#sorted()) {
        if (other.file.run.status !== "running") continue;
        if (other === live) this.#pace(other);
        else this.#tryRun(other, "pausing it for the day", () => this.#pace(other));
      }
    }
  }

  #pace(live: Live): void {
    this.#transition(live, { status: "paused", pauseReason: "paced" }, `the daily background budget of ${dollars(this.#pacing.capCents)} is used up`);
    this.#deactivate(live);
  }

  #fail(live: Live, error: NovaError): void {
    const run = live.file.run;
    if (error.code === "rate-limited" && run.seat !== undefined) {
      const from = run.seat;
      const retryAfter = (error instanceof NovaRateLimitedError ? error.retryAfterMs : undefined) ?? this.#seatCooldownMs;
      this.#cooldowns.set(from, this.#clock.now() + retryAfter);
      const worker = this.#workers.get(live.file.worker)!;
      // A run holding a workspace moves only to a seat on its machine (#pinnedMachine).
      const pin = this.#pinnedMachine(live);
      const to = this.#eligibleSeats(worker).find((s) => s.id !== from && this.#restingUntil(s.id) === undefined && (pin === undefined || s.machine === pin));
      if (to) {
        this.#transition(live, { status: "queued" }, `seat ${from} hit its usage limit; moving to ${to.id}`, (f) => {
          f.run.seat = to.id;
          f.run.machine = to.machine;
        });
        this.#deactivate(live);
      } else {
        const until = new Date(this.#clock.now() + retryAfter).toISOString();
        this.#park(live, `Every seat this run can use is at its usage limit (${from} until ${until}). Answer to let it continue on the next free seat, or stop it.`, "seat-limit");
      }
      return;
    }
    this.#finish(live, { status: "failed", error });
  }

  #park(live: Live, question: string, kind: "worker" | "seat-limit" | "checkpoint-unreadable"): void {
    // The question stays in the run record; the events say only that the run waits (ADR 0001).
    const run = this.#transition(live, { status: "parked", parkedQuestion: question.slice(0, 4096) || "The run needs the owner." }, "waiting for the owner", (f) => {
      f.parkKind = kind;
      this.#owe(f, "parked");
    });
    this.#deactivate(live);
    this.#publish({ ...this.#envelope(run), type: "agent.parked", payload: { runId: run.id, spawnedBy: { ...run.spawnedBy } } });
    this.#publishHandoff(live, "parked");
  }

  /** Marks a new handoff as owed, in the record the state change writes. */
  #owe(file: RunRecordFile, kind: "parked" | "finished"): void {
    file.handoff = { seq: (file.handoff?.seq ?? 0) + 1, kind, taken: false };
  }

  /** Publishes the run's latest handoff, noting which event carries it (a handler takes it by that). */
  #publishHandoff(live: Live, kind: "parked" | "finished"): void {
    const run = live.file.run;
    const envelope = this.#envelope(run);
    const seq = live.file.handoff?.seq;
    if (seq !== undefined) live.handoffEvent = { id: envelope.id, seq };
    this.#publish({ ...envelope, type: "agent.handoff", payload: this.#handoffPayload(run, kind) });
  }

  /** The run's handoff when no handler has taken it and it still says what the run is doing. */
  #owedHandoff(live: Live): { seq: number; kind: "parked" | "finished" } | undefined {
    const h = live.file.handoff;
    if (!h || h.taken) return undefined;
    const status = live.file.run.status;
    if (h.kind === "parked" ? status !== "parked" : !TERMINAL.has(status)) return undefined;
    return h;
  }

  /** A handler took handoff number seq; a newer one stays owed. */
  #handoffTaken(runId: string, seq: number): void {
    if (this.#closed) return;
    const live = this.#runs.get(runId);
    const h = live?.file.handoff;
    if (!live || !h || h.taken || h.seq !== seq) return;
    live.file.handoff = { ...h, taken: true };
    this.#persist(live);
  }

  /** Outcome by status, spend and error code only: the summary and the full error stay in the run record (ADR 0001). */
  #handoffPayload(run: Run, kind: "parked" | "finished"): AgentHandoffEvent["payload"] {
    const spentCents = run.budget.spentCents;
    if (kind === "parked") return { runId: run.id, to: { ...run.spawnedBy }, kind: "parked", spentCents };
    const done = finishedRun(run);
    if (!done) throw new Error(`run ${run.id} has not finished`);
    return done.status === "failed"
      ? { runId: run.id, to: { ...run.spawnedBy }, kind: "finished", status: done.status, spentCents, error: { code: done.error.code, retryable: done.error.retryable } }
      : { runId: run.id, to: { ...run.spawnedBy }, kind: "finished", status: done.status, spentCents };
  }

  #ownerPause(live: Live): void {
    const was = live.file.run.status;
    this.#transition(live, { status: "paused", pauseReason: "owner" }, "paused by the owner");
    if (was !== "paused") this.#deactivate(live);
  }

  #finish(live: Live, ending: Ending): void {
    if (TERMINAL.has(live.file.run.status)) return;
    const previous = live.file.run.status;
    const finishedAt = this.#iso();
    const state: RunState =
      ending.status === "failed"
        ? { status: "failed", finishedAt, error: ending.error.toWire() }
        : { status: ending.status, finishedAt, ...(ending.summary !== undefined ? { summary: ending.summary.slice(0, 4096) } : {}) };
    // Written first: when the write fails nothing changes and the worker keeps its slot.
    const run = finishedRun(this.#transition(live, state, undefined, (f) => {
      delete f.parkKind;
      if (ending.status !== "failed" && ending.output !== undefined) f.output = ending.output;
      this.#owe(f, "finished");
    }));
    this.#deactivate(live);
    delete live.waiting;
    delete live.blockedBy;
    if (!run) return;
    const status = run.status;

    // A coordinator's subagents end with it; their results would have nowhere
    // to go. One whose write fails is stopped by the pump.
    for (const child of this.#children(run.id)) {
      if (!TERMINAL.has(child.file.run.status)) {
        this.#tryRun(child, "stopping it with its coordinator", () => this.#finish(child, { status: "cancelled", summary: `its coordinator ${status === "cancelled" ? "was stopped" : status}` }));
      }
    }
    // A subagent's spend is charged to its coordinator (it was reserved there).
    const parent = this.#rollUp(live);
    if (parent) for (const [childId, w] of parent.awaiting) if (childId === run.id) w.ready = true;

    // Outcome by status, spend and error code only: the summary and the full
    // error stay in the run record, which is deleted with the run (ADR 0001).
    const spentCents = run.budget.spentCents;
    const outcome =
      run.status === "failed"
        ? { status: run.status, spentCents, error: { code: run.error.code, retryable: run.error.retryable } }
        : { status: run.status, spentCents };
    this.#publish({ ...this.#envelope(run), type: "agent.status-changed", payload: { runId: run.id, previous, current: status } });
    this.#publish({ ...this.#envelope(run), type: "agent.finished", payload: { runId: run.id, ...outcome } });
    this.#publishHandoff(live, "finished");
    // Ids, status and code only: never the summary or the error message.
    this.#log(`${run.id} ${status}${run.status === "failed" ? ` (${run.error.code})` : ""} (spent ${dollars(spentCents)})`);
    // A subagent that went past its envelope may take its coordinator past its own.
    if (parent) this.#tryRun(parent, "enforcing its limits", () => this.#enforce(parent));
  }

  /**
   * Abandons the current call of worker.run(): ignore what it yields, abort
   * its signal, give its slot up. Called only after the state change that
   * stops it was written. A call that held a slot keeps it (as a hold) until
   * it has drained, at most abortDrainMs; after that the machine/seat slot
   * is free for other runs. The run itself (live.previous) starts no new
   * call until the abandoned one has really ended, however long that takes.
   */
  #deactivate(live: Live): void {
    const call = live.call;
    delete live.call;
    // The run's own hold: it starts no new call until this one has ended.
    if (call && !call.settled) live.previous = call;
    if (call && !call.settled && live.active) {
      const hold: Hold = { machine: call.machine, ...(call.seat !== undefined ? { seat: call.seat } : {}) };
      this.#holds.add(hold);
      let timer: ReturnType<typeof setTimeout> | undefined;
      const release = () => {
        if (!this.#holds.delete(hold)) return;
        clearTimeout(timer);
        this.#pump();
      };
      timer = setTimeout(release, this.#abortDrainMs);
      timer.unref?.();
      call.onSettle = release;
    }
    live.generation++;
    live.abort?.abort();
    delete live.abort;
    live.active = false;
    live.slotHolders = 0;
    live.slotWorked = false;
    if (live.slotScope) live.slotScope.settled = true;
    delete live.slotScope;
    delete live.stalledSince;
    delete live.stallReported;
    for (const w of live.awaiting.values()) w.resolve(err(new NovaConflictError("this run is no longer running")));
    live.awaiting.clear();
    const step = live.slotWaiter;
    delete live.slotWaiter;
    step?.();
    this.#refuseSlot(live);
  }

  // ---------------------------------------------------------------- helpers

  /**
   * Moves a run to a new state by building the next run record from its core,
   * its lineage and the new state's own fields, so nothing of the old state
   * (a pause reason, a park question) carries over. Saves it, and tells
   * subscribers when the status changed. Throws when the write fails, having
   * changed nothing. The reason is for the log only:
   * events carry identifiers, never words (ADR 0001).
   */
  #transition(live: Live, state: RunState, reason: string | undefined, edit?: (file: RunRecordFile) => void, unwrittenOk = false): Run {
    const prev = live.file.run;
    const now = this.#clock.now();
    const next: Run = { ...runCore(prev), ...runLineage(prev), ...state, updatedAt: new Date(now).toISOString() };
    // The new record, with whatever else changes with this state (edit
    // replaces fields, never mutates the old record's objects).
    const file: RunRecordFile = { ...live.file, run: next };
    edit?.(file);
    if (prev.status === "running" && live.runningSince !== undefined) file.runningMs = (file.runningMs ?? 0) + Math.max(0, now - live.runningSince);
    // Written first: when the write fails the run stays in its old state, in
    // memory as on disk, and the next pump tries again. (unwrittenOk: only for
    // a change the record on disk already implies, see #requeueOrphan.)
    let written = true;
    try {
      this.#save(live, file);
    } catch (e) {
      if (!unwrittenOk || e instanceof RecordRefused) throw e;
      written = false;
      this.#dirty.add(next.id);
      this.#noteFault(`${next.id}: ${prev.status} -> ${next.status}`, e);
    }
    live.file = file;
    if (written) this.#dirty.delete(next.id);
    if (next.status === "running") live.runningSince = now;
    else delete live.runningSince;
    if (reason !== undefined) this.#log(`${next.id}: ${prev.status} -> ${next.status}: ${reason}`);
    if (prev.status !== next.status && !TERMINAL.has(next.status)) {
      this.#publish({
        ...this.#envelope(next),
        type: "agent.status-changed",
        payload: {
          runId: next.id, previous: prev.status, current: next.status,
          ...(next.status === "paused" ? { pauseReason: next.pauseReason } : {}),
          ...(next.machine !== undefined ? { machine: next.machine } : {}),
          ...(next.seat !== undefined ? { seat: next.seat } : {}),
        },
      });
    }
    return next;
  }

  /** Records an in-place change (a step) with one write. Throws when the write fails. */
  #touch(live: Live): void {
    live.file.run.updatedAt = this.#iso();
    this.#write(live);
  }

  /** Writes the run's record as memory has it. Throws when the write fails. */
  #write(live: Live): void {
    if (live.file.run.status === "running" && live.runningSince !== undefined) {
      const now = this.#clock.now();
      live.file.runningMs = (live.file.runningMs ?? 0) + Math.max(0, now - live.runningSince);
      live.runningSince = now;
    }
    this.#save(live, live.file);
    this.#dirty.delete(live.file.run.id);
  }

  /**
   * Saves one of the run's records. A record that does not fit the run
   * schema is a runtime bug: it is never written, the log gets the code,
   * and the run fails with invalid-input in its place (RecordRefused is
   * thrown for the caller to stop). Throws the disk's error when the write
   * fails.
   */
  #save(live: Live, file: RunRecordFile): void {
    try {
      this.#files.save(file);
    } catch (e) {
      if (!(e instanceof RunRecordInvalidError)) throw e;
      // #failRefused is writing the failed record: let it see the refusal.
      if (this.#refusing.has(live)) throw e;
      this.#log(`${file.run.id}: the runtime built a run record that does not fit the run schema (${e.code}); not written, the run fails with invalid-input`);
      this.#refusing.add(live);
      try {
        this.#failRefused(live);
      } finally {
        this.#refusing.delete(live);
      }
      throw new RecordRefused();
    }
  }

  /**
   * Fails a run whose record did not fit the schema. The failed record is
   * built from the run as memory has it; when that does not fit either, the
   * worker's progress note (the one field a worker fills in place) is
   * dropped. A finished run keeps its state and only loses the note.
   */
  #failRefused(live: Live): void {
    const ending: Ending = { status: "failed", error: new NovaInvalidInputError("the agent runtime built a run record that does not fit the run schema; the run was stopped") };
    const attempt = (): boolean => {
      try {
        if (TERMINAL.has(live.file.run.status)) this.#files.save(live.file);
        else this.#finish(live, ending);
        return true;
      } catch (e) {
        if (e instanceof RunRecordInvalidError) return false;
        throw e;
      }
    };
    if (attempt()) return;
    const run = { ...live.file.run };
    delete run.progress;
    live.file = { ...live.file, run };
    if (attempt()) return;
    this.#noteFault(`${live.file.run.id}: failing it`, new RunRecordInvalidError("invalid-input"));
  }

  /** Writes the run's record; when the write fails it is noted and the pump writes it again. */
  #persist(live: Live): void {
    this.#tryRun(live, "saving its record", () => this.#write(live));
  }

  /** Time the run has spent running (budget.maxDurationSeconds). */
  #runningMs(live: Live): number {
    const since = live.file.run.status === "running" && live.runningSince !== undefined ? Math.max(0, this.#clock.now() - live.runningSince) : 0;
    return (live.file.runningMs ?? 0) + since;
  }

  #children(runId: string): Live[] {
    const ids = this.#childrenOf.get(runId);
    if (!ids) return [];
    const out: Live[] = [];
    for (const id of ids) {
      const l = this.#runs.get(id);
      if (l) out.push(l);
    }
    return out.sort((a, b) => a.order - b.order);
  }

  #indexChild(parentId: string, childId: string): void {
    let set = this.#childrenOf.get(parentId);
    if (!set) this.#childrenOf.set(parentId, (set = new Set()));
    set.add(childId);
  }

  /** Retention: deletes a finished run and its files for real. */
  #prune(live: Live): void {
    const run = live.file.run;
    this.#files.remove(run.id);
    this.#runs.delete(run.id);
    this.#childrenOf.delete(run.id);
    if (run.kind === "subagent") {
      const siblings = this.#childrenOf.get(run.parentRunId);
      siblings?.delete(run.id);
      if (siblings?.size === 0) this.#childrenOf.delete(run.parentRunId);
    }
    this.#log(`deleted ${run.id} (${run.status} at ${run.finishedAt}, past the retention window)`);
  }

  /** Budget held for a coordinator's unfinished subagents. */
  #reserved(runId: string): number {
    const ids = this.#childrenOf.get(runId);
    if (!ids) return 0;
    let sum = 0;
    for (const id of ids) {
      const child = this.#runs.get(id);
      if (child && !TERMINAL.has(child.file.run.status)) sum += child.file.run.budget.limitCents;
    }
    return sum;
  }

  #available(live: Live): number {
    const b = live.file.run.budget;
    return Math.max(0, b.limitCents - b.spentCents - this.#reserved(live.file.run.id));
  }

  #outcome(live: Live, run: FinishedRun): RunOutcome {
    return {
      runId: run.id,
      status: run.status,
      spentCents: run.budget.spentCents,
      ...this.#ended(live, run),
    };
  }

  /** A finished run's result (summary and output) or error, from the run record. */
  #ended(live: Live, run: Run): Pick<RunOutcome, "result" | "error"> {
    if (run.status === "failed") return { error: structuredClone(run.error) };
    if (run.status !== "succeeded" && run.status !== "cancelled") return {};
    if (run.summary === undefined) return {};
    return { result: { summary: run.summary, ...(live.file.output !== undefined ? { output: structuredClone(live.file.output) } : {}) } };
  }

  #view(live: Live): RunView {
    const run = live.file.run;
    const end = run.finishedAt !== undefined ? Date.parse(run.finishedAt) : this.#clock.now();
    let doing: string;
    switch (run.status) {
      case "parked":
        doing = `waiting for the owner: ${run.parkedQuestion}`;
        break;
      case "queued":
        doing = live.previous !== undefined
          ? "waiting for its previous call to end"
          : live.waiting ? this.#waitingWords(live.waiting) : "queued";
        break;
      case "paused":
        doing = `paused (${run.pauseReason})${run.progress ? `: ${run.progress}` : ""}`;
        break;
      case "running": {
        // From the slot state, which the port ties to what the worker may
        // do: holding its slot it is working; without it, it is waiting on
        // the subagents still at work, or for a slot to continue (a step, a
        // withSlot() call or its last outcome is ready).
        const atWork = this.#atWork(live);
        const blocked = this.#blockedChildren(live);
        if (blocked > 0 && live.stalledSince !== undefined && this.#clock.now() - live.stalledSince >= this.#stallAfterMs) {
          doing = `stalled: holding its slot while ${blocked} of its subagent(s) wait for it (coordinator-stall)`;
        } else if (!live.active && (live.slotRequests?.length ?? 0) > 0) {
          // withSlot() waits for a slot (also while waits are pending).
          doing = "waiting for a free slot to continue";
        } else if (!live.active && atWork > 0) {
          // A step it yielded is applied only once none of its waits is pending.
          doing = live.slotWaiter !== undefined ? `waiting for ${atWork} subagent(s) before its next step` : `waiting for ${atWork} subagent(s)`;
        } else if (!live.active && (live.slotWaiter !== undefined || live.awaiting.size > 0)) {
          // A step, or its last outcome, is ready; the slot is not.
          doing = "waiting for a free slot to continue";
        } else if (live.active && atWork > 0 && this.#queuedChildren(live) > 0) {
          // Working inside withSlot() while subagents wait for a slot: plain facts, no blame.
          doing = `working; ${this.#queuedChildren(live)} subagent(s) wait for a slot`;
        } else {
          doing = run.progress ?? run.goal;
        }
        break;
      }
      case "failed":
        doing = run.summary ?? run.error.message;
        break;
      default:
        doing = run.summary ?? run.status;
    }
    return {
      run: structuredClone(run),
      worker: live.file.worker,
      doing,
      elapsedMs: Math.max(0, end - Date.parse(run.createdAt)),
      spentCents: run.budget.spentCents,
      ...this.#ended(live, run),
      ...(run.status === "queued" && live.waiting ? { waiting: { ...live.waiting } } : {}),
    };
  }

  #sorted(): Live[] {
    return [...this.#runs.values()].sort((a, b) => a.order - b.order);
  }

  #iso(): string {
    return new Date(this.#clock.now()).toISOString();
  }

  #scheduleTick(): void {
    if (this.#closed) return;
    this.#timer = this.#clock.setTimer(() => {
      this.#scheduleTick();
      this.#pump();
    }, this.#tickMs);
  }

  #envelope(run: Run): Omit<EventEnvelope, "type" | "payload"> {
    return { specVersion: 1, id: randomUUID(), time: this.#iso(), namespace: run.namespace, source: { ...SOURCE }, correlationId: run.id };
  }

  #publish(event: AgentSpawnedEvent | AgentFinishedEvent | AgentStatusChangedEvent | AgentParkedEvent | AgentHandoffEvent): void {
    const runId = event.payload.runId;
    this.#bus.publish(event).then(
      (r) => {
        if (!r.ok) this.#log(`event ${event.type} for ${runId} was rejected (${r.error.code})`);
      },
      () => this.#log(`event ${event.type} for ${runId} could not be published`),
    );
  }
}
