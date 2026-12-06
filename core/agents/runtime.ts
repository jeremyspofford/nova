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
//   there before any event goes out. A runtime opened over the same directory
//   resumes runnable runs from their last checkpoint.
// - A run occupies a slot while it is running and not waiting on subagents.
//   Slots are counted per machine, per seat and per provider; the pump starts
//   queued runs oldest first while slots, seats, pacing and live owner work
//   allow.
// - A worker is pulled one step at a time. Pausing, preempting, pacing,
//   parking, migrating and stopping all work the same way: bump the run's
//   generation, abort its signal, and later call run() again from the last
//   checkpoint. What the old call still yields is drained for its spend only
//   (charged to the run and the day; a bounded wait), never for its effects.
// - Limits apply between steps: a step is applied (and its spend charged)
//   first, then the run's envelope and the day's cap are checked.
// - Spend is written once, in the run record; the day's pacing count and a
//   coordinator's share of its subagents' spend are rebuilt from the records
//   at open. Handoffs are kept until an onHandoff handler takes them.
// - The log carries run ids, statuses, seats and codes, never owner text
//   (goal, notes, question, answer, summary, error message).

import { randomUUID } from "node:crypto";
import {
  NovaBudgetExceededError,
  NovaConflictError,
  NovaError,
  NovaInvalidInputError,
  NovaNotFoundError,
  NovaNotSupportedError,
  NovaPermissionDeniedError,
  NovaRateLimitedError,
  NovaTimeoutError,
  NovaUpstreamError,
  type JsonValue,
} from "@nova/contracts/errors/errors";
import { err, ok, type Result } from "@nova/contracts/errors/result";
import type { NovaErrorWire } from "@nova/contracts/errors/errors";
import type {
  AgentFinishedEvent,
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
  SpawnerAuthority,
  SpawnRequest,
  SubagentRequest,
} from "@nova/contracts/ports/agent-runtime.port";
import type { AgentWorker, SeatAssignment, WorkContext, WorkStep } from "@nova/contracts/ports/agent-worker.port";
import type { EventBusPort } from "@nova/contracts/ports/event-bus.port";
import type { WorkspaceProviderPort } from "@nova/contracts/ports/workspace-provider.port";
import type { ApprovalTier, Namespace, ServiceHealth } from "@nova/contracts/schemas/common";
import type { Run, RunId, RunOrigin, RunStatus } from "@nova/contracts/schemas/run";
import { systemClock, type Clock } from "./clock.ts";
import { PacingLedger, type PacingOptions } from "./pacing.ts";
import { RunFiles, type RunRecordFile } from "./run-files.ts";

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
  log?: (line: string) => void;
}

interface Waiter {
  generation: number;
  resolve: (r: Result<RunOutcome>) => void;
  /** The coordinator's pending awaitSubagent; waiting again returns it. */
  promise: Promise<Result<RunOutcome>>;
  ready: boolean;
}

interface Live {
  file: RunRecordFile;
  /** Bumped whenever the current call of worker.run() must be abandoned. */
  generation: number;
  abort?: AbortController;
  /** Holds a slot (running and not waiting on subagents). */
  active: boolean;
  /** Subagent id -> the coordinator's pending awaitSubagent. */
  awaiting: Map<string, Waiter>;
  /** Why a queued run is not running yet, in plain words. */
  waitReason?: string;
  checkpointSeq: number;
  /** Spawn order, for "oldest first" when timestamps tie. */
  order: number;
}

const TERMINAL: ReadonlySet<RunStatus> = new Set(["succeeded", "failed", "cancelled"]);
const DAY_MS = 24 * 3600_000;
const MIN_RETAIN_MS = 2 * DAY_MS;
const SOURCE = { kind: "core", id: "agent-runtime" } as const;

export function namespaceWithin(ns: string, allowed: readonly string[]): boolean {
  return allowed.some((a) => ns === a || ns.startsWith(`${a}/`));
}

/** Machine and seat ids ride in run records and agent events, so they are identifiers, never text. */
const MACHINE_OR_SEAT_ID = /^[A-Za-z0-9_.-]{1,128}$/;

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

function toNovaError(e: unknown): NovaError {
  if (e instanceof NovaError) return e;
  return new NovaUpstreamError("the worker failed", { service: "agent-worker", summary: e instanceof Error ? e.message : String(e) });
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
  readonly #abortDrainMs: number;
  readonly #retainMs: number;
  readonly #log: (line: string) => void;
  readonly #runs = new Map<string, Live>();
  /** Coordinator id -> its subagents' ids. */
  readonly #childrenOf = new Map<string, Set<string>>();
  /** Abandoned worker calls still being drained for their spend. */
  readonly #drains = new Set<Promise<void>>();
  /** Seat id -> resting until (ms). */
  readonly #cooldowns = new Map<string, number>();
  readonly #leases = new Map<string, InteractiveScope>();
  #timer: unknown;
  #closed = false;
  #order = 0;
  /** Files that could not be read at open; never overwritten. */
  readonly unreadable: Map<string, string>;

  private constructor(options: AgentRuntimeOptions, unreadable: Map<string, string>) {
    if (options.machines.length === 0) throw new Error("agent runtime: at least one machine is required");
    this.#files = new RunFiles(options.dataDir);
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
    this.#abortDrainMs = options.abortDrainMs ?? 5_000;
    this.#retainMs = options.retainFinishedMs ?? 30 * DAY_MS;
    if (!(this.#retainMs >= MIN_RETAIN_MS)) throw new Error(`agent runtime: retainFinishedMs must be at least ${MIN_RETAIN_MS} (two days)`);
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
    for (const file of records) {
      const cp = rt.#files.loadCheckpoint(file.run.id);
      rt.#runs.set(file.run.id, { file, generation: 0, active: false, awaiting: new Map(), checkpointSeq: cp?.seq ?? 0, order: ++rt.#order });
      if (file.run.kind === "subagent") rt.#indexChild(file.run.parentRunId, file.run.id);
      if (file.spendDay?.day === today) spentToday += file.spendDay.cents;
    }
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
        rt.#transition(live, { status: "queued" }, "the hub restarted; resuming from the last checkpoint");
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
    const live = this.#runs.get(runId);
    if (!live) return err(new NovaNotFoundError(`no run "${runId}"`));
    const status = live.file.run.status;
    if (TERMINAL.has(status)) return err(new NovaConflictError(`run "${runId}" has finished (${status})`));
    if (status === "parked") return err(new NovaConflictError(`run "${runId}" is waiting for an answer; answer or stop it`));
    this.#ownerPause(live);
    for (const child of this.#children(runId)) if (!TERMINAL.has(child.file.run.status) && child.file.run.status !== "parked") this.#ownerPause(child);
    this.#pump();
    return ok(structuredClone(live.file.run));
  }

  async resume(runId: string): Promise<Result<Run>> {
    const live = this.#runs.get(runId);
    if (!live) return err(new NovaNotFoundError(`no run "${runId}"`));
    const run = live.file.run;
    if (run.status !== "paused" || run.pauseReason !== "owner") {
      return err(new NovaConflictError(`run "${runId}" is not paused by the owner (${run.status}${run.pauseReason ? `, ${run.pauseReason}` : ""})`));
    }
    this.#transition(live, { status: "queued" }, "resumed by the owner");
    for (const child of this.#children(runId)) {
      const c = child.file.run;
      if (c.status === "paused" && c.pauseReason === "owner") this.#transition(child, { status: "queued" }, "its coordinator was resumed");
    }
    this.#pump();
    return ok(structuredClone(live.file.run));
  }

  async stop(runId: string): Promise<Result<Run>> {
    const live = this.#runs.get(runId);
    if (!live) return err(new NovaNotFoundError(`no run "${runId}"`));
    if (!TERMINAL.has(live.file.run.status)) {
      this.#finish(live, { status: "cancelled", summary: "stopped by the owner" });
      this.#pump();
    }
    return ok(structuredClone(live.file.run));
  }

  async answer(runId: string, answer: string): Promise<Result<Run>> {
    const live = this.#runs.get(runId);
    if (!live) return err(new NovaNotFoundError(`no run "${runId}"`));
    const run = live.file.run;
    if (run.status !== "parked" || run.parkedQuestion === undefined) return err(new NovaConflictError(`run "${runId}" is not waiting for an answer`));
    if (typeof answer !== "string" || answer.trim() === "") return err(new NovaInvalidInputError("the answer is empty"));
    live.file.answers.push({ question: run.parkedQuestion, answer, answeredAt: this.#iso() });
    // A run parked because every seat was at its limit may now take any eligible seat.
    const anySeat = live.file.parkKind === "seat-limit";
    delete live.file.parkKind;
    this.#transition(live, { status: "queued" }, "the owner answered");
    if (anySeat) delete live.file.run.seat;
    this.#save(live);
    this.#pump();
    return ok(structuredClone(live.file.run));
  }

  beginInteractive(scope: InteractiveScope): Result<InteractiveLease> {
    if (scope.machine === undefined && scope.seat === undefined) return err(new NovaInvalidInputError("live work needs a machine or a seat"));
    const id = randomUUID();
    this.#leases.set(id, { ...scope });
    for (const live of this.#sorted()) {
      const run = live.file.run;
      if (run.status === "running" && this.#leased(run.machine, run.seat)) {
        this.#deactivate(live);
        this.#transition(live, { status: "paused", pauseReason: "preempted" }, `the owner started live work on ${scope.seat ?? scope.machine}`);
      }
    }
    let ended = false;
    return ok({
      id,
      end: () => {
        if (ended) return;
        ended = true;
        this.#leases.delete(id);
        for (const live of this.#sorted()) {
          const run = live.file.run;
          if (run.status === "paused" && run.pauseReason === "preempted" && !this.#leased(run.machine, run.seat)) {
            this.#transition(live, { status: "queued" }, "live work ended; resuming from the last checkpoint");
          }
        }
        this.#pump();
      },
    });
  }

  onHandoff(to: RunOrigin, namespaces: Namespace[], handler: HandoffHandler): Result<HandoffSubscription> {
    let active = true;
    const sub = this.#bus.subscribe({ namespaces, types: ["agent.handoff"] }, async (e) => {
      if (!isHandoff(e)) return;
      const p = e.payload;
      if (p.to.kind !== to.kind || p.to.ref !== to.ref) return;
      await handler(p);
      this.#handoffTaken(p.runId, p.kind);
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
          if (!active || !h || h.seq !== seq || !this.#runs.has(live.file.run.id)) continue;
          try {
            await handler(this.#handoffPayload(live.file.run, h.kind));
            this.#handoffTaken(live.file.run.id, h.kind);
          } catch {
            this.#log(`handoff of ${live.file.run.id} to ${to.kind}:${to.ref} was not taken (the handler failed); it is owed again`);
          }
        }
      })();
    }
    return ok({
      unsubscribe: () => {
        active = false;
        sub.value.unsubscribe();
      },
    });
  }

  async health(): Promise<ServiceHealth> {
    const checkedAt = this.#iso();
    if (this.#closed) return { status: "unhealthy", checkedAt, message: "the agent runtime is shut down" };
    if (this.unreadable.size > 0) return { status: "degraded", checkedAt, message: `${this.unreadable.size} run file(s) could not be read` };
    return { status: "healthy", checkedAt };
  }

  /** Stops pulling work and timers. Run files keep their state, so the next open() resumes. */
  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    if (this.#timer !== undefined) this.#clock.clearTimer(this.#timer);
    for (const live of this.#runs.values()) this.#deactivate(live);
    // Abandoned calls get their bounded time to report what they spent.
    await Promise.allSettled([...this.#drains]);
  }

  /** Re-runs scheduling and housekeeping now (also runs on a timer). */
  tick(): void {
    this.#pump();
  }

  // ------------------------------------------------------------------ spawn

  #create(request: SpawnRequest): Result<Live> {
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
    const live: Live = { file, generation: 0, active: false, awaiting: new Map(), checkpointSeq: 0, order: ++this.#order };
    this.#runs.set(run.id, live);
    this.#save(live);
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

  #pump(): void {
    if (this.#closed) return;
    const now = this.#clock.now();
    // Retention: finished runs past the window are deleted with their files.
    for (const live of this.#sorted()) {
      const end = live.file.run.finishedAt;
      if (end !== undefined && now - Date.parse(end) > this.#retainMs) this.#prune(live);
    }
    // Wall-clock caps.
    for (const live of this.#sorted()) {
      const run = live.file.run;
      const max = run.budget.maxDurationSeconds;
      if (max !== undefined && !TERMINAL.has(run.status) && now - Date.parse(run.createdAt) > max * 1000) {
        this.#finish(live, { status: "failed", error: new NovaTimeoutError(`the run went past its ${max} s time limit`, max * 1000) });
      }
    }
    // A new day (or a raised cap): paced runs resume.
    if (!this.#pacing.overCap()) {
      for (const live of this.#sorted()) {
        const run = live.file.run;
        if (run.status === "paused" && run.pauseReason === "paced") {
          this.#transition(live, { status: "queued" }, "a new day's background budget is available");
        }
      }
    }
    // Coordinators whose subagents are done take a slot back before they
    // get any outcome: a coordinator racing several waits must not work
    // without a slot while the others are still pending.
    for (const live of this.#sorted()) {
      if (live.file.run.status !== "running" || live.awaiting.size === 0) continue;
      const ready = [...live.awaiting].filter(([, w]) => w.ready);
      if (ready.length === 0) continue;
      if (!live.active && this.#blockedBySlots(live.file.run.machine!, live.file.run.seat) !== undefined) continue;
      live.active = true;
      for (const [childId, w] of ready) {
        live.awaiting.delete(childId);
        const child = this.#runs.get(childId);
        const done = child === undefined ? undefined : finishedRun(child.file.run);
        w.resolve(child && done ? ok(this.#outcome(child, done)) : err(new NovaConflictError(`subagent "${childId}" has not finished`)));
      }
    }
    // Queued runs, oldest first.
    for (const live of this.#sorted()) {
      if (live.file.run.status !== "queued") continue;
      const blocked = this.#blocker(live);
      if (blocked !== undefined) {
        live.waitReason = blocked;
        continue;
      }
      delete live.waitReason;
      this.#start(live);
    }
  }

  /** Why a queued run cannot start now, or undefined (and its seat chosen) when it can. */
  #blocker(live: Live): string | undefined {
    const run = live.file.run;
    const worker = this.#workers.get(live.file.worker);
    if (!worker) return `worker "${live.file.worker}" is not registered on this hub`;
    if (this.#pacing.overCap()) return `waiting: the daily background budget of ${dollars(this.#pacing.capCents)} is used up`;
    if (!worker.requires?.seat) return this.#blockedBySlots(run.machine!, undefined);
    if (run.seat !== undefined) {
      const resting = this.#restingUntil(run.seat);
      if (resting !== undefined) return `waiting: seat ${run.seat} is at its usage limit until ${new Date(resting).toISOString()}`;
      return this.#blockedBySlots(this.#seats.get(run.seat)!.machine, run.seat);
    }
    let why: string | undefined;
    for (const s of this.#eligibleSeats(worker)) {
      if (this.#restingUntil(s.id) !== undefined) continue;
      const b = this.#blockedBySlots(s.machine, s.id);
      if (b === undefined) {
        run.seat = s.id;
        run.machine = s.machine;
        return undefined;
      }
      why ??= b;
    }
    return why ?? "waiting: every seat it may use is at its usage limit";
  }

  /** Why a slot on this machine/seat is not free, or undefined. */
  #blockedBySlots(machine: string, seat: string | undefined): string | undefined {
    if (this.#leased(machine, seat)) return `paused for the owner's live work on ${seat ?? machine}`;
    const active = [...this.#runs.values()].filter((l) => l.active);
    const m = this.#machines.get(machine)!;
    if (active.filter((l) => l.file.run.machine === machine).length >= m.maxConcurrent) return `waiting for a free slot on ${machine} (max ${m.maxConcurrent})`;
    if (seat !== undefined) {
      const s = this.#seats.get(seat)!;
      const max = s.maxConcurrent ?? 1;
      if (active.filter((l) => l.file.run.seat === seat).length >= max) return `waiting for seat ${seat} (max ${max} at once)`;
      const pmax = this.#providerLimits[s.provider];
      if (pmax !== undefined && active.filter((l) => l.file.run.seat !== undefined && this.#seats.get(l.file.run.seat)?.provider === s.provider).length >= pmax) {
        return `waiting for provider ${s.provider} (max ${pmax} at once)`;
      }
    }
    return undefined;
  }

  #leased(machine: string | undefined, seat: string | undefined): boolean {
    for (const l of this.#leases.values()) {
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

  #eligibleSeats(worker: AgentWorker): SeatConfig[] {
    const providers = worker.requires?.seat?.providers;
    return [...this.#seats.values()].filter((s) => !providers || providers.includes(s.provider));
  }

  #start(live: Live): void {
    live.active = true;
    live.generation++;
    const gen = live.generation;
    this.#transition(live, { status: "running" }, live.checkpointSeq > 0 ? "resuming from the last checkpoint" : "started");
    void this.#execute(live, gen);
  }

  async #execute(live: Live, gen: number): Promise<void> {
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
      const lease = await provider.acquire({ runId: live.file.run.id, namespace: live.file.run.namespace, purpose: live.file.run.goal });
      if (stale()) return;
      if (!lease.ok) {
        this.#finish(live, { status: "failed", error: lease.error });
        this.#pump();
        return;
      }
      live.file.workspace = lease.value;
      this.#save(live);
    }

    const ctx = this.#context(live, gen, abort.signal, worker);
    let iterator: AsyncIterator<WorkStep> | undefined;
    try {
      iterator = worker.run(ctx)[Symbol.asyncIterator]();
      for (;;) {
        const next = await iterator.next();
        if (stale()) {
          // Abandoned while this step was in flight: charge what it spent.
          this.#drainAbandoned(live, iterator, next);
          return;
        }
        if (next.done) {
          this.#finish(live, { status: "failed", error: new NovaUpstreamError("the worker stopped without a result", { service: worker.id }) });
          break;
        }
        if (this.#handle(live, gen, next.value)) {
          void Promise.resolve(iterator.return?.()).catch(() => {});
          break;
        }
      }
    } catch (e) {
      if (stale()) return;
      this.#fail(live, toNovaError(e));
    }
    this.#pump();
  }

  #context(live: Live, gen: number, signal: AbortSignal, worker: AgentWorker): WorkContext {
    const cp = this.#files.loadCheckpoint(live.file.run.id);
    const run = live.file.run;
    let seat: SeatAssignment | undefined;
    if (worker.requires?.seat && run.seat !== undefined) {
      const s = this.#seats.get(run.seat)!;
      seat = { id: s.id, provider: s.provider, machine: s.machine };
    }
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
    };
  }

  #awaitSubagent(live: Live, gen: number, childId: string): Promise<Result<RunOutcome>> {
    const child = this.#runs.get(childId);
    if (!child || child.file.run.parentRunId !== live.file.run.id) return Promise.resolve(err(new NovaNotFoundError(`run "${childId}" is not a subagent of this run`)));
    const done = finishedRun(child.file.run);
    if (done) return Promise.resolve(ok(this.#outcome(child, done)));
    if (live.generation !== gen) return Promise.resolve(err(new NovaConflictError("this run is no longer running")));
    const existing = live.awaiting.get(childId);
    if (existing) {
      // Waiting again for the same subagent: the same outcome, and no slot while waiting.
      live.active = false;
      this.#pump();
      return existing.promise;
    }
    let resolve!: (r: Result<RunOutcome>) => void;
    const promise = new Promise<Result<RunOutcome>>((r) => {
      resolve = r;
    });
    live.awaiting.set(childId, { generation: gen, resolve, promise, ready: false });
    // Waiting costs nothing: the slot goes to someone else meanwhile.
    live.active = false;
    this.#pump();
    return promise;
  }

  /**
   * A call of worker.run() was abandoned while a step was in flight. Its
   * spend is charged; nothing else it yields counts. Then it gets one more
   * pull, for the final spend step the port asks of an aborted worker, for at
   * most abortDrainMs, and is ended. Spend it reports after that wait is
   * still charged when it arrives.
   */
  #drainAbandoned(live: Live, iterator: AsyncIterator<WorkStep>, first: IteratorResult<WorkStep>): void {
    const id = live.file.run.id;
    const take = (r: IteratorResult<WorkStep>): void => {
      if (!r.done) this.#chargeLate(live, r.value);
    };
    const drain = (async () => {
      take(first);
      if (first.done) return;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const more = iterator.next().then(take, () => {});
      const timedOut = await Promise.race([
        more.then(() => false),
        new Promise<boolean>((r) => {
          timer = setTimeout(() => r(true), this.#abortDrainMs);
          timer.unref?.();
        }),
      ]);
      clearTimeout(timer);
      if (timedOut) this.#log(`${id}: an abandoned worker call did not end within ${this.#abortDrainMs} ms of its abort; spend it reports later is still charged`);
      void Promise.resolve(iterator.return?.()).catch(() => {});
    })();
    this.#drains.add(drain);
    void drain.finally(() => this.#drains.delete(drain));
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
    try {
      this.#addSpend(live, cents);
      this.#save(live);
      this.#log(`${run.id}: late spend of ${dollars(cents)} from an abandoned worker call charged (${live.file.run.status}, now ${dollars(live.file.run.budget.spentCents)})`);
      if (this.#closed) return;
      this.#enforce(live);
      this.#pump();
    } catch (e) {
      this.#log(`${run.id}: could not record late spend of ${dollars(cents)} (${e instanceof Error && "code" in e ? String(e.code) : "write failed"})`);
    }
  }

  /**
   * Applies one step: its spend first (into the run record, the same write
   * as the step), then the step itself, then the limits for the next step.
   * The step that crosses a limit is kept: its checkpoint is saved, its
   * result delivered. True when this call must stop (the run left "running").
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
        run.progress = String(step.note).slice(0, 1024) || run.goal;
        this.#touch(live);
        break;
      case "checkpoint": {
        live.checkpointSeq++;
        run.checkpointRef = this.#files.saveCheckpoint(run.id, { seq: live.checkpointSeq, savedAt: this.#iso(), state: step.state });
        if (step.note) run.progress = String(step.note).slice(0, 1024);
        this.#touch(live);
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
      this.#save(live);
      const parent = this.#rollUp(live);
      if (parent && !this.#closed) this.#enforce(parent);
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
    this.#touch(parent);
    return parent;
  }

  /**
   * The limits, checked between steps: an unfinished run whose spend (plus
   * what its live subagents hold) is past its envelope stops with
   * budget-exceeded; when the day's background budget is used up, every
   * running run pauses until tomorrow.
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
      for (const other of this.#runs.values()) {
        if (other.file.run.status !== "running") continue;
        this.#deactivate(other);
        this.#transition(other, { status: "paused", pauseReason: "paced" }, `the daily background budget of ${dollars(this.#pacing.capCents)} is used up`);
      }
    }
  }

  #fail(live: Live, error: NovaError): void {
    const run = live.file.run;
    if (error.code === "rate-limited" && run.seat !== undefined) {
      const from = run.seat;
      const retryAfter = (error instanceof NovaRateLimitedError ? error.retryAfterMs : undefined) ?? this.#seatCooldownMs;
      this.#cooldowns.set(from, this.#clock.now() + retryAfter);
      const worker = this.#workers.get(live.file.worker)!;
      const to = this.#eligibleSeats(worker).find((s) => s.id !== from && this.#restingUntil(s.id) === undefined);
      this.#deactivate(live);
      if (to) {
        run.seat = to.id;
        run.machine = to.machine;
        this.#transition(live, { status: "queued" }, `seat ${from} hit its usage limit; moving to ${to.id}`);
      } else {
        const until = new Date(this.#clock.now() + retryAfter).toISOString();
        this.#park(live, `Every seat this run can use is at its usage limit (${from} until ${until}). Answer to let it continue on the next free seat, or stop it.`, "seat-limit");
      }
      return;
    }
    this.#finish(live, { status: "failed", error });
  }

  #park(live: Live, question: string, kind: "worker" | "seat-limit"): void {
    this.#deactivate(live);
    live.file.parkKind = kind;
    this.#owe(live, "parked");
    // The question stays in the run record; the events say only that the run waits (ADR 0001).
    const run = this.#transition(live, { status: "parked", parkedQuestion: question.slice(0, 4096) || "The run needs the owner." }, "waiting for the owner");
    this.#publish({ ...this.#envelope(run), type: "agent.parked", payload: { runId: run.id, spawnedBy: { ...run.spawnedBy } } });
    this.#publish({ ...this.#envelope(run), type: "agent.handoff", payload: this.#handoffPayload(run, "parked") });
  }

  /** Marks a new handoff as owed; saved with the state change that follows. */
  #owe(live: Live, kind: "parked" | "finished"): void {
    live.file.handoff = { seq: (live.file.handoff?.seq ?? 0) + 1, kind, taken: false };
  }

  /** The run's handoff when no handler has taken it and it still says what the run is doing. */
  #owedHandoff(live: Live): { seq: number; kind: "parked" | "finished" } | undefined {
    const h = live.file.handoff;
    if (!h || h.taken) return undefined;
    const status = live.file.run.status;
    if (h.kind === "parked" ? status !== "parked" : !TERMINAL.has(status)) return undefined;
    return h;
  }

  #handoffTaken(runId: string, kind: "parked" | "finished"): void {
    if (this.#closed) return;
    const live = this.#runs.get(runId);
    const h = live?.file.handoff;
    if (!live || !h || h.taken || h.kind !== kind) return;
    h.taken = true;
    this.#save(live);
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
    if (live.file.run.status !== "paused") this.#deactivate(live);
    this.#transition(live, { status: "paused", pauseReason: "owner" }, "paused by the owner");
  }

  #finish(live: Live, ending: Ending): void {
    if (TERMINAL.has(live.file.run.status)) return;
    this.#deactivate(live);
    const previous = live.file.run.status;
    const finishedAt = this.#iso();
    const state: RunState =
      ending.status === "failed"
        ? { status: "failed", finishedAt, error: ending.error.toWire() }
        : { status: ending.status, finishedAt, ...(ending.summary !== undefined ? { summary: ending.summary.slice(0, 4096) } : {}) };
    delete live.file.parkKind;
    delete live.waitReason;
    if (ending.status !== "failed" && ending.output !== undefined) live.file.output = ending.output;
    this.#owe(live, "finished");
    const run = finishedRun(this.#transition(live, state, undefined));
    if (!run) return;
    const status = run.status;

    // A coordinator's subagents end with it; their results would have nowhere to go.
    for (const child of this.#children(run.id)) {
      if (!TERMINAL.has(child.file.run.status)) this.#finish(child, { status: "cancelled", summary: `its coordinator ${status === "cancelled" ? "was stopped" : status}` });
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
    this.#publish({ ...this.#envelope(run), type: "agent.handoff", payload: this.#handoffPayload(run, "finished") });
    // Ids, status and code only: never the summary or the error message.
    this.#log(`${run.id} ${status}${run.status === "failed" ? ` (${run.error.code})` : ""} (spent ${dollars(spentCents)})`);
    // A subagent that went past its envelope may take its coordinator past its own.
    if (parent) this.#enforce(parent);
  }

  /** Abandons the current call of worker.run(): ignore what it yields, abort its signal, free its slot. */
  #deactivate(live: Live): void {
    live.generation++;
    live.abort?.abort();
    delete live.abort;
    live.active = false;
    for (const w of live.awaiting.values()) w.resolve(err(new NovaConflictError("this run is no longer running")));
    live.awaiting.clear();
  }

  // ---------------------------------------------------------------- helpers

  /**
   * Moves a run to a new state by building the next run record from its core,
   * its lineage and the new state's own fields, so nothing of the old state
   * (a pause reason, a park question) carries over. Saves it, and tells
   * subscribers when the status changed. The reason is for the log only:
   * events carry identifiers, never words (ADR 0001).
   */
  #transition(live: Live, state: RunState, reason: string | undefined): Run {
    const prev = live.file.run;
    const next: Run = { ...runCore(prev), ...runLineage(prev), ...state, updatedAt: this.#iso() };
    live.file.run = next;
    this.#save(live);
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

  #touch(live: Live): void {
    live.file.run.updatedAt = this.#iso();
    this.#save(live);
  }

  #save(live: Live): void {
    this.#files.save(live.file);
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
    if (run.kind === "subagent") this.#childrenOf.get(run.parentRunId)?.delete(run.id);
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
        doing = live.waitReason ?? "queued";
        break;
      case "paused":
        doing = `paused (${run.pauseReason})${run.progress ? `: ${run.progress}` : ""}`;
        break;
      case "running":
        doing = live.awaiting.size > 0 && !live.active ? `waiting for ${live.awaiting.size} subagent(s)` : run.progress ?? run.goal;
        break;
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
      this.#pump();
      this.#scheduleTick();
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
