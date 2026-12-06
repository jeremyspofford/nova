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
//   generation (so anything the old call of run() still yields is ignored),
//   abort its signal, and later call run() again from the last checkpoint.

import { randomUUID } from "node:crypto";
import {
  NovaBudgetExceededError,
  NovaConflictError,
  NovaError,
  NovaInvalidInputError,
  NovaNotFoundError,
  NovaNotSupportedError,
  NovaPermissionDeniedError,
  NovaTimeoutError,
  NovaUpstreamError,
  type JsonValue,
} from "@nova/contracts/errors/errors";
import { err, ok, type Result } from "@nova/contracts/errors/result";
import type { AgentHandoffPayload } from "@nova/contracts/events/agent-events";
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
import type { Run, RunOrigin, RunStatus } from "@nova/contracts/schemas/run";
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
  /** Housekeeping interval (pacing roll-over, cooldowns, duration caps). Default 30 s. */
  tickMs?: number;
  log?: (line: string) => void;
}

interface Waiter {
  generation: number;
  resolve: (r: Result<RunOutcome>) => void;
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
const SOURCE = { kind: "core", id: "agent-runtime" } as const;

export function namespaceWithin(ns: string, allowed: readonly string[]): boolean {
  return allowed.some((a) => ns === a || ns.startsWith(`${a}/`));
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
  readonly #log: (line: string) => void;
  readonly #runs = new Map<string, Live>();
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
    for (const m of options.machines) this.#machines.set(m.id, m);
    this.#defaultMachine = options.defaultMachine ?? options.machines[0]!.id;
    if (!this.#machines.has(this.#defaultMachine)) throw new Error(`agent runtime: default machine "${this.#defaultMachine}" is not configured`);
    for (const s of options.seats ?? []) {
      if (!this.#machines.has(s.machine)) throw new Error(`agent runtime: seat "${s.id}" is on unknown machine "${s.machine}"`);
      this.#seats.set(s.id, s);
    }
    this.#providerLimits = options.providerLimits ?? {};
    this.#clock = options.clock ?? systemClock;
    this.#pacing = new PacingLedger(options.dataDir, this.#clock, options.pacing);
    this.#workspaces = options.workspaces;
    this.#validateRun = options.validateRun;
    this.#seatCooldownMs = options.seatCooldownMs ?? 15 * 60_000;
    this.#tickMs = options.tickMs ?? 30_000;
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
    for (const file of records) {
      const cp = rt.#files.loadCheckpoint(file.run.id);
      rt.#runs.set(file.run.id, { file, generation: 0, active: false, awaiting: new Map(), checkpointSeq: cp?.seq ?? 0, order: ++rt.#order });
    }
    // A run that was running when the hub stopped, or was preempted by live
    // work that no longer exists, queues to resume from its checkpoint. Owner
    // pauses, pacing pauses and parked questions stay as they were.
    for (const live of rt.#sorted()) {
      const run = live.file.run;
      if (run.status === "running" || (run.status === "paused" && run.pauseReason === "preempted")) {
        rt.#setStatus(live, "queued", { reason: "the hub restarted; resuming from the last checkpoint" });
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
    this.#setStatus(live, "queued", { reason: "resumed by the owner" });
    for (const child of this.#children(runId)) {
      if (child.file.run.status === "paused" && child.file.run.pauseReason === "owner") this.#setStatus(child, "queued", { reason: "its coordinator was resumed" });
    }
    this.#pump();
    return ok(structuredClone(live.file.run));
  }

  async stop(runId: string): Promise<Result<Run>> {
    const live = this.#runs.get(runId);
    if (!live) return err(new NovaNotFoundError(`no run "${runId}"`));
    if (!TERMINAL.has(live.file.run.status)) {
      this.#finish(live, "cancelled", { summary: "stopped by the owner" });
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
    if (live.file.parkKind === "seat-limit") delete run.seat;
    delete live.file.parkKind;
    delete run.parkedQuestion;
    this.#setStatus(live, "queued", { reason: "the owner answered" });
    this.#pump();
    return ok(structuredClone(run));
  }

  beginInteractive(scope: InteractiveScope): Result<InteractiveLease> {
    if (scope.machine === undefined && scope.seat === undefined) return err(new NovaInvalidInputError("live work needs a machine or a seat"));
    const id = randomUUID();
    this.#leases.set(id, { ...scope });
    for (const live of this.#sorted()) {
      const run = live.file.run;
      if (run.status === "running" && this.#leased(run.machine, run.seat)) {
        this.#deactivate(live);
        run.pauseReason = "preempted";
        this.#setStatus(live, "paused", { reason: `the owner started live work on ${scope.seat ?? scope.machine}` });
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
            this.#setStatus(live, "queued", { reason: "live work ended; resuming from the last checkpoint" });
          }
        }
        this.#pump();
      },
    });
  }

  onHandoff(to: RunOrigin, namespaces: Namespace[], handler: HandoffHandler): Result<HandoffSubscription> {
    const sub = this.#bus.subscribe({ namespaces, types: ["agent.handoff"] }, (e) => {
      const p = e.payload as unknown as AgentHandoffPayload;
      if (p.to.kind === to.kind && p.to.ref === to.ref) return handler(p);
    });
    if (!sub.ok) return sub;
    return ok({ unsubscribe: () => sub.value.unsubscribe() });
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
    const limit = request.budget?.limitCents as number;
    if (!Number.isInteger(limit) || limit < 0) return err(new NovaInvalidInputError("budget.limitCents must be a whole number of cents >= 0", [{ path: "/budget/limitCents", message: "invalid" }]));
    const maxDur = request.budget?.maxDurationSeconds;
    if (maxDur !== undefined && (!Number.isInteger(maxDur) || maxDur < 1)) return err(new NovaInvalidInputError("budget.maxDurationSeconds must be a whole number >= 1", [{ path: "/budget/maxDurationSeconds", message: "invalid" }]));

    // Nesting cap: only a non-subagent run spawns, and only subagents.
    let authority: SpawnerAuthority;
    let parent: Live | undefined;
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
    } else {
      if (request.kind === "subagent") {
        return err(new NovaInvalidInputError("a subagent is spawned by its coordinator run (spawnedBy.kind \"run\")", [{ path: "/spawnedBy/kind", message: "must be run" }]));
      }
      if (!request.authority) return err(new NovaInvalidInputError("the spawner's authority is required", [{ path: "/authority", message: "missing" }]));
      authority = request.authority;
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
      kind: request.kind,
      status: "queued",
      goal: request.goal,
      spawnedBy: { ...request.spawnedBy },
      namespace,
      approvalTier: tier,
      budget: { limitCents: limit, spentCents: 0, ...(maxDur !== undefined ? { maxDurationSeconds: maxDur } : {}) },
      machine,
      createdAt: now,
      updatedAt: now,
    };
    if (parent) run.parentRunId = parent.file.run.id;
    if (seat !== undefined) run.seat = seat;
    if (this.#validateRun) {
      const v = this.#validateRun(run);
      if (!v.ok) return err(v.error);
    }
    const file: RunRecordFile = { format: 1, run, worker: worker.id, answers: [] };
    if (request.input !== undefined) file.input = structuredClone(request.input);
    const live: Live = { file, generation: 0, active: false, awaiting: new Map(), checkpointSeq: 0, order: ++this.#order };
    this.#runs.set(run.id, live);
    this.#save(live);
    this.#publish(run, "agent.spawned", {
      runId: run.id, kind: run.kind, goal: run.goal, approvalTier: run.approvalTier, budget: { ...run.budget }, machine,
      ...(run.parentRunId ? { parentRunId: run.parentRunId } : {}),
    });
    this.#log(`spawned ${run.id} (${run.kind}, ${worker.id}) for ${run.spawnedBy.kind}:${run.spawnedBy.ref}: ${run.goal}`);
    return ok(live);
  }

  // -------------------------------------------------------------- scheduling

  #pump(): void {
    if (this.#closed) return;
    const now = this.#clock.now();
    // Wall-clock caps.
    for (const live of this.#sorted()) {
      const run = live.file.run;
      const max = run.budget.maxDurationSeconds;
      if (max !== undefined && !TERMINAL.has(run.status) && now - Date.parse(run.createdAt) > max * 1000) {
        this.#finish(live, "failed", { error: new NovaTimeoutError(`the run went past its ${max} s time limit`, max * 1000) });
      }
    }
    // A new day (or a raised cap): paced runs resume.
    if (!this.#pacing.overCap()) {
      for (const live of this.#sorted()) {
        if (live.file.run.status === "paused" && live.file.run.pauseReason === "paced") {
          this.#setStatus(live, "queued", { reason: "a new day's background budget is available" });
        }
      }
    }
    // Coordinators whose subagents are done take a slot back.
    for (const live of this.#sorted()) {
      if (live.file.run.status !== "running" || live.awaiting.size === 0) continue;
      const ready = [...live.awaiting].filter(([, w]) => w.ready);
      if (ready.length === 0) continue;
      const last = ready.length === live.awaiting.size;
      if (last && this.#blockedBySlots(live.file.run.machine!, live.file.run.seat) !== undefined) continue;
      for (const [childId, w] of ready) {
        live.awaiting.delete(childId);
        const outcome = this.#outcome(this.#runs.get(childId)!);
        if (live.awaiting.size === 0) live.active = true;
        w.resolve(ok(outcome));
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
    const run = live.file.run;
    delete run.pauseReason;
    this.#setStatus(live, "running", { reason: live.checkpointSeq > 0 ? "resuming from the last checkpoint" : "started" });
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
        this.#finish(live, "failed", { error: new NovaNotSupportedError("no workspace provider is configured", "agents.workspace") });
        this.#pump();
        return;
      }
      const lease = await provider.acquire({ runId: live.file.run.id, namespace: live.file.run.namespace, purpose: live.file.run.goal });
      if (stale()) return;
      if (!lease.ok) {
        this.#finish(live, "failed", { error: lease.error });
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
          void Promise.resolve(iterator.return?.()).catch(() => {});
          return;
        }
        if (next.done) {
          this.#finish(live, "failed", { error: new NovaUpstreamError("the worker stopped without a result", { service: worker.id }) });
          break;
        }
        if (this.#handle(live, next.value)) {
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
    if (TERMINAL.has(child.file.run.status)) return Promise.resolve(ok(this.#outcome(child)));
    if (live.generation !== gen) return Promise.resolve(err(new NovaConflictError("this run is no longer running")));
    const existing = live.awaiting.get(childId);
    if (existing) return Promise.resolve(err(new NovaConflictError(`already waiting for "${childId}"`)));
    return new Promise((resolve) => {
      live.awaiting.set(childId, { generation: gen, resolve, ready: false });
      // Waiting costs nothing: the slot goes to someone else meanwhile.
      live.active = false;
      this.#pump();
    });
  }

  /** Applies one step. True when the run left "running" (stop pulling). */
  #handle(live: Live, step: WorkStep): boolean {
    const run = live.file.run;
    const spent = step.spentCents;
    if (spent !== undefined) {
      if (!Number.isInteger(spent) || spent < 0) {
        this.#finish(live, "failed", { error: new NovaInvalidInputError("the worker reported spend that is not a whole number of cents >= 0") });
        return true;
      }
      if (spent > 0 && !this.#charge(live, spent)) return true;
    }
    switch (step.type) {
      case "spend":
        return false;
      case "progress":
        run.progress = String(step.note).slice(0, 1024) || run.goal;
        this.#touch(live);
        return false;
      case "checkpoint": {
        live.checkpointSeq++;
        run.checkpointRef = this.#files.saveCheckpoint(run.id, { seq: live.checkpointSeq, savedAt: this.#iso(), state: step.state });
        if (step.note) run.progress = String(step.note).slice(0, 1024);
        this.#touch(live);
        return false;
      }
      case "park":
        this.#park(live, String(step.question), "worker");
        return true;
      case "result":
        this.#finish(live, "succeeded", { summary: String(step.summary), ...(step.output !== undefined ? { output: step.output } : {}) });
        return true;
      case "fail":
        this.#fail(live, toNovaError(step.error));
        return true;
      default:
        this.#finish(live, "failed", { error: new NovaInvalidInputError(`the worker sent an unknown step "${(step as { type?: unknown }).type}"`) });
        return true;
    }
  }

  /** Records spend. False when the run had to stop or pause because of it. */
  #charge(live: Live, cents: number): boolean {
    const run = live.file.run;
    run.budget.spentCents += cents;
    this.#pacing.add(cents);
    this.#touch(live);
    const committed = run.budget.spentCents + this.#reserved(run.id);
    if (committed > run.budget.limitCents) {
      this.#finish(live, "failed", {
        error: new NovaBudgetExceededError(`the run spent ${dollars(run.budget.spentCents)}, past its ${dollars(run.budget.limitCents)} budget`, run.budget.limitCents, run.budget.spentCents),
      });
      return false;
    }
    if (this.#pacing.overCap()) {
      // The day's background budget is used up: every running background run pauses until tomorrow.
      for (const other of this.#sorted()) {
        if (other.file.run.status !== "running") continue;
        this.#deactivate(other);
        other.file.run.pauseReason = "paced";
        this.#setStatus(other, "paused", { reason: `the daily background budget of ${dollars(this.#pacing.capCents)} is used up` });
      }
      return false;
    }
    return true;
  }

  #fail(live: Live, error: NovaError): void {
    const run = live.file.run;
    if (error.code === "rate-limited" && run.seat !== undefined) {
      const from = run.seat;
      const retryAfter = (error.details["retryAfterMs"] as number | undefined) ?? this.#seatCooldownMs;
      this.#cooldowns.set(from, this.#clock.now() + retryAfter);
      const worker = this.#workers.get(live.file.worker)!;
      const to = this.#eligibleSeats(worker).find((s) => s.id !== from && this.#restingUntil(s.id) === undefined);
      this.#deactivate(live);
      if (to) {
        run.seat = to.id;
        run.machine = to.machine;
        this.#setStatus(live, "queued", { reason: `seat ${from} hit its usage limit; moving to ${to.id}` });
        this.#log(`${run.id}: seat ${from} hit its usage limit, migrating to ${to.id}`);
      } else {
        const until = new Date(this.#clock.now() + retryAfter).toISOString();
        this.#park(live, `Every seat this run can use is at its usage limit (${from} until ${until}). Answer to let it continue on the next free seat, or stop it.`, "seat-limit");
      }
      return;
    }
    this.#finish(live, "failed", { error });
  }

  #park(live: Live, question: string, kind: "worker" | "seat-limit"): void {
    const run = live.file.run;
    this.#deactivate(live);
    run.parkedQuestion = question.slice(0, 4096) || "The run needs the owner.";
    live.file.parkKind = kind;
    this.#setStatus(live, "parked", { reason: "waiting for the owner" });
    this.#publish(run, "agent.parked", { runId: run.id, question: run.parkedQuestion, spawnedBy: { ...run.spawnedBy } });
    this.#publish(run, "agent.handoff", { runId: run.id, to: { ...run.spawnedBy }, kind: "parked", question: run.parkedQuestion, spentCents: run.budget.spentCents });
  }

  #ownerPause(live: Live): void {
    const run = live.file.run;
    if (run.status === "paused") {
      run.pauseReason = "owner";
      this.#touch(live);
      return;
    }
    this.#deactivate(live);
    run.pauseReason = "owner";
    this.#setStatus(live, "paused", { reason: "paused by the owner" });
  }

  #finish(live: Live, status: "succeeded" | "failed" | "cancelled", how: { summary?: string; output?: JsonValue; error?: NovaError }): void {
    const run = live.file.run;
    if (TERMINAL.has(run.status)) return;
    this.#deactivate(live);
    const previous = run.status;
    const now = this.#iso();
    run.status = status;
    run.updatedAt = now;
    run.finishedAt = now;
    delete run.pauseReason;
    delete run.parkedQuestion;
    delete live.file.parkKind;
    delete live.waitReason;
    if (how.summary !== undefined) live.file.result = { summary: how.summary.slice(0, 4096), ...(how.output !== undefined ? { output: how.output } : {}) };
    if (how.error) live.file.error = how.error.toWire();
    this.#save(live);

    // A coordinator's subagents end with it; their results would have nowhere to go.
    for (const child of this.#children(run.id)) {
      if (!TERMINAL.has(child.file.run.status)) this.#finish(child, "cancelled", { summary: `its coordinator ${status === "cancelled" ? "was stopped" : status}` });
    }
    // A subagent's spend is charged to its coordinator (it was reserved there).
    const parent = run.parentRunId !== undefined ? this.#runs.get(run.parentRunId) : undefined;
    if (parent) {
      parent.file.run.budget.spentCents += run.budget.spentCents;
      this.#touch(parent);
      for (const [childId, w] of parent.awaiting) if (childId === run.id) w.ready = true;
    }

    const summary = live.file.result?.summary ?? live.file.error?.message;
    this.#publish(run, "agent.status-changed", { runId: run.id, previous, current: status });
    this.#publish(run, "agent.finished", {
      runId: run.id, status, spentCents: run.budget.spentCents,
      ...(summary !== undefined ? { summary: summary.slice(0, 4096) } : {}),
      ...(live.file.error ? { error: live.file.error } : {}),
    });
    this.#publish(run, "agent.handoff", {
      runId: run.id, to: { ...run.spawnedBy }, kind: "finished", status, spentCents: run.budget.spentCents,
      ...(summary !== undefined ? { summary: summary.slice(0, 4096) } : {}),
      ...(live.file.error ? { error: live.file.error } : {}),
    });
    this.#log(`${run.id} ${status}${summary ? `: ${summary}` : ""} (spent ${dollars(run.budget.spentCents)})`);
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

  #setStatus(live: Live, status: RunStatus, opts: { reason?: string } = {}): void {
    const run = live.file.run;
    const previous = run.status;
    run.status = status;
    if (status !== "paused") delete run.pauseReason;
    this.#touch(live);
    if (previous === status) return;
    this.#publish(run, "agent.status-changed", {
      runId: run.id, previous, current: status,
      ...(run.pauseReason ? { pauseReason: run.pauseReason } : {}),
      ...(opts.reason ? { reason: opts.reason.slice(0, 1024) } : {}),
      ...(run.machine ? { machine: run.machine } : {}),
      ...(run.seat ? { seat: run.seat } : {}),
    });
  }

  #touch(live: Live): void {
    live.file.run.updatedAt = this.#iso();
    this.#save(live);
  }

  #save(live: Live): void {
    this.#files.save(live.file);
  }

  #children(runId: string): Live[] {
    return this.#sorted().filter((l) => l.file.run.parentRunId === runId);
  }

  /** Budget held for a coordinator's unfinished subagents. */
  #reserved(runId: string): number {
    let sum = 0;
    for (const child of this.#children(runId)) if (!TERMINAL.has(child.file.run.status)) sum += child.file.run.budget.limitCents;
    return sum;
  }

  #available(live: Live): number {
    const b = live.file.run.budget;
    return Math.max(0, b.limitCents - b.spentCents - this.#reserved(live.file.run.id));
  }

  #outcome(live: Live): RunOutcome {
    const run = live.file.run;
    return {
      runId: run.id,
      status: run.status as RunOutcome["status"],
      spentCents: run.budget.spentCents,
      ...(live.file.result ? { result: structuredClone(live.file.result) } : {}),
      ...(live.file.error ? { error: structuredClone(live.file.error) } : {}),
    };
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
        doing = `paused (${run.pauseReason ?? "owner"})${run.progress ? `: ${run.progress}` : ""}`;
        break;
      case "running":
        doing = live.awaiting.size > 0 ? `waiting for ${live.awaiting.size} subagent(s)` : run.progress ?? run.goal;
        break;
      default:
        doing = live.file.result?.summary ?? live.file.error?.message ?? run.status;
    }
    return {
      run: structuredClone(run),
      worker: live.file.worker,
      doing,
      elapsedMs: Math.max(0, end - Date.parse(run.createdAt)),
      spentCents: run.budget.spentCents,
      ...(live.file.result ? { result: structuredClone(live.file.result) } : {}),
      ...(live.file.error ? { error: structuredClone(live.file.error) } : {}),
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

  #publish(run: Run, type: string, payload: Record<string, unknown>): void {
    const event = {
      specVersion: 1,
      id: randomUUID(),
      type,
      time: this.#iso(),
      namespace: run.namespace,
      source: { ...SOURCE },
      correlationId: run.id,
      payload,
    } as EventEnvelope;
    this.#bus.publish(event).then(
      (r) => {
        if (!r.ok) this.#log(`event ${type} for ${run.id} was rejected: ${r.error.message}`);
      },
      (e: unknown) => this.#log(`event ${type} for ${run.id} failed: ${String(e)}`),
    );
  }
}
