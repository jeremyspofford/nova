// The Service Manager (contracts/ports/service-manager.port.ts): installs,
// versions, health-checks, updates and rolls back services through a service
// runtime (contracts/ports/service-runtime.port.ts), and publishes health
// changes on the event bus (contracts/ports/event-bus.port.ts).
//
// Lifecycle of one service (ServiceRecord.state):
//
//   install:  installing -> running                (failure: nothing is kept)
//   update:   running -> updating -> running       (staged version promoted)
//                                 -> rolling-back -> running   (previous version back)
//                                                 -> failed    (nothing would start)
//   rollback: running -> rolling-back -> running | failed
//   crash:    running -> exited   (the active version's process stopped on its
//                                  own; update or a restart brings it back)
//
// A version that failed (did not start, or failed its health check) is
// forgotten by the runtime, so it can be tried again with a corrected
// manifest; its record stays in history.
//
// close() stops polling, ends a health gate in progress (the update is left
// on disk as interrupted, so the next start recovers it), and waits for every
// change in progress to finish, so the caller can stop the runtime knowing
// nothing will start afterwards.
//
// Every state change is written to the service's file before the next step
// runs, so a hub restart in the middle of a change is recovered from disk:
// an interrupted install is finished, an interrupted update or rollback ends
// on the active version, and the version that was being tried is recorded
// as failed.
//
// Health of the active version is polled per service with the policy in
// health-policy.ts. Polling pauses while the service is mid-change (the
// update gate does its own checks); every flip of the published status is a
// `service.health-changed` event.

import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { NovaConflictError, NovaInvalidInputError, NovaNotFoundError, NovaUnavailableError, type NovaError } from "@nova/contracts/errors/errors";
import { err, ok, type Result } from "@nova/contracts/errors/result";
import type { ServiceHealthChangedEvent } from "@nova/contracts/events/base-events";
import type { EventBusPort } from "@nova/contracts/ports/event-bus.port";
import type { ServiceManagerPort, UpdateOutcome } from "@nova/contracts/ports/service-manager.port";
import type { InstanceRef, ServiceRuntimePort } from "@nova/contracts/ports/service-runtime.port";
import { commonSchema, type CapabilityId, type HealthStatus, type ServiceHealth } from "@nova/contracts/schemas/common";
import type { ServiceManifest } from "@nova/contracts/schemas/service-manifest";
import type { ServiceChange, ServiceRecord, ServiceVersion } from "@nova/contracts/schemas/service-record";
import { validateServiceManifest } from "@nova/shared/manifest-validator";
import { DEFAULT_HEALTH_POLICY, intervalFor, nextHealth, type HealthPolicy, type HealthTracker } from "./health-policy.ts";
import { RecordStore } from "./record-store.ts";

export interface ServiceManagerOptions {
  /** Where service records live (<dataDir>/services/<id>.json). */
  dataDir: string;
  runtime: ServiceRuntimePort;
  bus: EventBusPort;
  policy?: Partial<HealthPolicy>;
  /** Namespace of the health events this manager publishes. Default "system". */
  eventNamespace?: string;
  /** One line per notable step. Default: console.log. */
  log?: (line: string) => void;
  /** For tests: the randomness behind backoff jitter. */
  random?: () => number;
}

interface Poller {
  timer?: NodeJS.Timeout | undefined;
  tracker: HealthTracker;
}

const MAX_TEXT = 1024;
const CAPABILITY_ID = new RegExp(commonSchema.$defs.CapabilityId.pattern);
const MAX_CAPABILITIES = 64;

/**
 * The capability ids a health event may carry: well-formed, unique, at most 64.
 * A check result comes from the service, so anything that is not an id is dropped
 * rather than failing the event (ADR 0001: identifiers only, never text).
 */
function missingCapabilitiesOf(health: ServiceHealth): CapabilityId[] {
  const ids = (health.missingCapabilities ?? []).filter(
    (c) => typeof c === "string" && c.length <= commonSchema.$defs.CapabilityId.maxLength && CAPABILITY_ID.test(c),
  );
  return [...new Set(ids)].slice(0, MAX_CAPABILITIES);
}

const clip = (s: string): string => (s.length > MAX_TEXT ? `${s.slice(0, MAX_TEXT - 1)}…` : s);
const now = (): string => new Date().toISOString();
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const refOf = (r: ServiceRecord, v: ServiceVersion = r.active): InstanceRef => ({ serviceId: r.serviceId, version: v.version });
const unknownHealth = (message?: string): ServiceHealth => ({ status: "unknown", checkedAt: now(), ...(message ? { message } : {}) });

export class ServiceManager implements ServiceManagerPort {
  readonly #store: RecordStore;
  readonly #runtime: ServiceRuntimePort;
  readonly #bus: EventBusPort;
  readonly #policy: HealthPolicy;
  readonly #namespace: string;
  readonly #log: (line: string) => void;
  readonly #random: () => number;
  readonly #records = new Map<string, ServiceRecord>();
  readonly #unreadable = new Map<string, string>();
  readonly #busy = new Set<string>();
  readonly #pollers = new Map<string, Poller>();
  readonly #inflight = new Set<Promise<unknown>>();
  #closed = false;

  private constructor(options: ServiceManagerOptions) {
    this.#store = new RecordStore(options.dataDir);
    this.#runtime = options.runtime;
    this.#bus = options.bus;
    this.#policy = { ...DEFAULT_HEALTH_POLICY, ...options.policy };
    this.#namespace = options.eventNamespace ?? "system";
    this.#log = options.log ?? ((l) => console.log(`service-manager: ${l}`));
    this.#random = options.random ?? Math.random;
  }

  /** Loads every record from disk, brings each service back to its recorded state, and starts health polling. */
  static async open(options: ServiceManagerOptions): Promise<ServiceManager> {
    const m = new ServiceManager(options);
    await m.#recover();
    return m;
  }

  /**
   * Stops health polling, refuses new changes, cuts short an update's health
   * gate, and resolves once every change in progress has finished. Does not
   * stop services; the runtime owns their processes (stop it after this).
   */
  async close(): Promise<void> {
    this.#closed = true;
    for (const p of this.#pollers.values()) clearTimeout(p.timer);
    this.#pollers.clear();
    await Promise.allSettled([...this.#inflight]);
  }

  async list(): Promise<Result<ServiceRecord[]>> {
    return ok([...this.#records.values()].sort((a, b) => a.serviceId.localeCompare(b.serviceId)).map((r) => structuredClone(r)));
  }

  async get(serviceId: string): Promise<Result<ServiceRecord>> {
    const r = this.#records.get(serviceId);
    return r ? ok(structuredClone(r)) : err(new NovaNotFoundError(`no service "${serviceId}" is installed`));
  }

  async health(): Promise<ServiceHealth> {
    const message =
      this.#unreadable.size > 0
        ? `${this.#records.size} service(s); ${this.#unreadable.size} record file(s) unreadable: ${[...this.#unreadable.keys()].join(", ")}`
        : `${this.#records.size} service(s)`;
    return { status: this.#unreadable.size > 0 ? "degraded" : "healthy", checkedAt: now(), message: clip(message) };
  }

  async install(input: unknown): Promise<Result<ServiceRecord>> {
    const v = validateServiceManifest(input);
    if (!v.ok) return v;
    const manifest = v.value;
    const id = manifest.id;
    const blocked = this.#blocked(id);
    if (blocked) return err(blocked);
    const existing = this.#records.get(id);
    if (existing) {
      return existing.active.version === manifest.version && isDeepStrictEqual(existing.active.manifest, manifest)
        ? ok(structuredClone(existing))
        : err(new NovaConflictError(`"${id}" is already installed at ${existing.active.version}; use update to change it`));
    }
    return this.#exclusive(id, async () => {
      const at = now();
      const record: ServiceRecord = {
        serviceId: id,
        state: "installing",
        active: { version: manifest.version, manifest, installedAt: at, status: "active" },
        history: [],
        health: unknownHealth(),
        installedAt: at,
        updatedAt: at,
      };
      this.#put(record);
      const started = await this.#installAndStart(manifest);
      if (!started.ok) {
        await this.#runtime.remove(refOf(record));
        this.#records.delete(id);
        this.#store.delete(id);
        this.#log(`install of ${id}@${manifest.version} failed: ${started.error.message}`);
        return started;
      }
      record.state = "running";
      record.lastChange = this.#change("install", "succeeded", { toVersion: manifest.version });
      this.#put(record);
      this.#log(`installed ${id}@${manifest.version}`);
      this.#startPolling(id, "unknown", 0);
      return ok(structuredClone(record));
    });
  }

  async update(serviceId: string, input: unknown): Promise<Result<UpdateOutcome>> {
    const record = this.#records.get(serviceId);
    if (!record) return err(new NovaNotFoundError(`no service "${serviceId}" is installed`));
    const blocked = this.#blocked(serviceId);
    if (blocked) return err(blocked);
    const v = validateServiceManifest(input);
    if (!v.ok) return v;
    const manifest = v.value;
    if (manifest.id !== serviceId) {
      return err(new NovaInvalidInputError("the manifest is for a different service", [{ path: "/id", message: `must be "${serviceId}"` }]));
    }
    if (manifest.version === record.active.version) {
      return err(new NovaConflictError(`"${serviceId}" is already at ${manifest.version}`));
    }
    if (record.history.some((h) => h.version === manifest.version && h.status === "superseded")) {
      return err(
        new NovaConflictError(`${manifest.version} is an earlier version of "${serviceId}"; use rollback to return to it, or update to a new version`),
      );
    }
    if (record.state !== "running" && record.state !== "failed" && record.state !== "exited") {
      return err(new NovaConflictError(`"${serviceId}" is ${record.state}; it can be updated only when running, exited or failed`));
    }

    return this.#exclusive(serviceId, async () => {
      const from = record.active;
      const staged: ServiceVersion = { version: manifest.version, manifest, installedAt: now(), status: "staged" };
      record.staged = staged;
      record.state = "updating";
      this.#put(record);
      this.#log(`updating ${serviceId} ${from.version} -> ${manifest.version}`);

      const switched = await this.#runtime.update(refOf(record, from), manifest);
      if (!switched.ok) {
        // The runtime guarantees the old version was started again.
        const back = await this.#isRunning(refOf(record, from));
        await this.#retire(record, staged, `did not start: ${switched.error.message}`);
        record.state = back ? "running" : "failed";
        record.lastChange = this.#change("update", back ? "rolled-back" : "failed", {
          fromVersion: from.version,
          toVersion: manifest.version,
          message: `${manifest.version} did not start: ${switched.error.message}`,
        });
        this.#put(record);
        this.#log(`update of ${serviceId} to ${manifest.version} failed to start; ${back ? `${from.version} is running again` : "no version is running"}`);
        this.#startPolling(serviceId, this.#published(serviceId), 0);
        return back ? ok({ outcome: "rolled-back", record: structuredClone(record) }) : err(switched.error);
      }

      const gate = await this.#healthGate(refOf(record, staged));
      if (!gate.ok && gate.aborted) {
        // Shutting down: leave the record as it is on disk ("updating", staged).
        // The next start retires the staged version and runs the active one.
        this.#log(`update of ${serviceId} to ${staged.version} cut short by shutdown; it will be recovered at the next start`);
        return err(new NovaUnavailableError(`the hub is shutting down; the update of "${serviceId}" to ${staged.version} was not finished`));
      }
      if (gate.ok) {
        from.status = "superseded";
        record.history.unshift(from);
        staged.status = "active";
        record.active = staged;
        delete record.staged;
        record.state = "running";
        record.lastChange = this.#change("update", "succeeded", { fromVersion: from.version, toVersion: staged.version });
        const previous = this.#published(serviceId);
        record.health = gate.health;
        this.#put(record);
        this.#log(`promoted ${serviceId}@${staged.version}`);
        if (previous !== "healthy") await this.#publishHealth(serviceId, previous, gate.health);
        this.#startPolling(serviceId, "healthy", intervalFor(this.#policy, staged.manifest.health.intervalSeconds), false);
        return ok({ outcome: "promoted", record: structuredClone(record) });
      }

      record.state = "rolling-back";
      this.#put(record);
      this.#log(`${serviceId}@${staged.version} failed its health check (${gate.reason}); rolling back to ${from.version}`);
      const rolled = await this.#runtime.rollback(refOf(record, staged), refOf(record, from));
      await this.#retire(record, staged, `failed its health check: ${gate.reason}`);
      record.state = rolled.ok ? "running" : "failed";
      record.lastChange = this.#change("update", rolled.ok ? "rolled-back" : "failed", {
        fromVersion: from.version,
        toVersion: staged.version,
        message: rolled.ok
          ? `${staged.version} failed its health check (${gate.reason}); ${from.version} is running again`
          : `${staged.version} failed its health check and ${from.version} did not start again: ${rolled.error.message}`,
      });
      this.#put(record);
      this.#startPolling(serviceId, this.#published(serviceId), 0);
      return rolled.ok ? ok({ outcome: "rolled-back", record: structuredClone(record) }) : err(rolled.error);
    });
  }

  async rollback(serviceId: string): Promise<Result<ServiceRecord>> {
    const record = this.#records.get(serviceId);
    if (!record) return err(new NovaNotFoundError(`no service "${serviceId}" is installed`));
    const blocked = this.#blocked(serviceId);
    if (blocked) return err(blocked);
    const target = record.history.find((h) => h.status === "superseded");
    if (!target) return err(new NovaConflictError(`"${serviceId}" has no earlier version to roll back to`));

    return this.#exclusive(serviceId, async () => {
      const from = record.active;
      record.state = "rolling-back";
      this.#put(record);
      this.#log(`rolling back ${serviceId} ${from.version} -> ${target.version} (requested)`);
      const rolled = await this.#runtime.rollback(refOf(record, from), refOf(record, target));
      if (!rolled.ok) {
        const back = await this.#isRunning(refOf(record, from));
        record.state = back ? "running" : "failed";
        record.lastChange = this.#change("rollback", "failed", {
          fromVersion: from.version,
          toVersion: target.version,
          message: `${target.version} did not start: ${rolled.error.message}`,
        });
        this.#put(record);
        this.#startPolling(serviceId, this.#published(serviceId), 0);
        return err(rolled.error);
      }
      record.history = record.history.filter((h) => h !== target);
      from.status = "superseded";
      from.note = "rolled back by request";
      record.history.unshift(from);
      target.status = "active";
      delete target.note;
      record.active = target;
      record.state = "running";
      record.lastChange = this.#change("rollback", "succeeded", { fromVersion: from.version, toVersion: target.version });
      this.#put(record);
      this.#startPolling(serviceId, this.#published(serviceId), 0);
      return ok(structuredClone(record));
    });
  }

  // --- internals ---

  #blocked(serviceId: string): NovaError | undefined {
    if (this.#unreadable.has(serviceId)) {
      return new NovaConflictError(
        `the record file for "${serviceId}" is unreadable (${this.#unreadable.get(serviceId)}); fix or remove ${this.#store.pathOf(serviceId)}`,
      );
    }
    if (this.#busy.has(serviceId)) return new NovaConflictError(`"${serviceId}" is in the middle of another change`);
    if (this.#closed) return new NovaUnavailableError("the Service Manager is shutting down");
    return undefined;
  }

  async #exclusive<T>(serviceId: string, fn: () => Promise<T>): Promise<T> {
    this.#busy.add(serviceId);
    this.#stopPolling(serviceId);
    const run = (async () => {
      try {
        return await fn();
      } finally {
        this.#busy.delete(serviceId);
      }
    })();
    this.#inflight.add(run);
    try {
      return await run;
    } finally {
      this.#inflight.delete(run);
    }
  }

  #put(record: ServiceRecord): void {
    record.updatedAt = now();
    this.#records.set(record.serviceId, record);
    this.#store.save(record);
  }

  #change(action: ServiceChange["action"], outcome: ServiceChange["outcome"], extra: Partial<ServiceChange> = {}): ServiceChange {
    const c: ServiceChange = { action, outcome, at: now(), ...extra };
    if (c.message !== undefined) c.message = clip(c.message);
    return c;
  }

  /**
   * Moves a version that was tried and failed into history, and makes the
   * runtime forget it, so the same version can be tried again with a
   * corrected manifest.
   */
  async #retire(record: ServiceRecord, version: ServiceVersion, note: string): Promise<void> {
    version.status = "failed";
    version.note = clip(note);
    record.history.unshift(version);
    delete record.staged;
    const removed = await this.#runtime.remove(refOf(record, version));
    if (!removed.ok) this.#log(`could not remove failed ${record.serviceId}@${version.version} from the runtime: ${removed.error.message}`);
  }

  async #installAndStart(manifest: ServiceManifest): Promise<Result<void>> {
    const installed = await this.#runtime.install(manifest);
    if (!installed.ok) return installed;
    const started = await this.#runtime.start({ serviceId: manifest.id, version: manifest.version });
    return started.ok ? ok(undefined) : started;
  }

  async #isRunning(ref: InstanceRef): Promise<boolean> {
    const i = await this.#runtime.inspect(ref);
    return i.ok && i.value.state === "running";
  }

  /** Health-checks a staged version until it passes `promoteAfter` checks in a row, or the update timeout. */
  async #healthGate(
    ref: InstanceRef,
  ): Promise<{ ok: true; health: ServiceHealth } | { ok: false; aborted: boolean; reason: string }> {
    const deadline = Date.now() + this.#policy.updateTimeoutMs;
    let passes = 0;
    let last = "no check completed";
    for (;;) {
      if (this.#closed) return { ok: false, aborted: true, reason: "the Service Manager is shutting down" };
      const h = await this.#runtime.checkHealth(ref);
      if (h.ok && h.value.status === "healthy") {
        passes += 1;
        if (passes >= this.#policy.promoteAfter) return { ok: true, health: h.value };
      } else {
        passes = 0;
        last = h.ok ? (h.value.message ?? h.value.status) : h.error.message;
        const i = await this.#runtime.inspect(ref);
        if (i.ok && i.value.state === "exited") return { ok: false, aborted: false, reason: last };
      }
      if (Date.now() >= deadline) {
        return { ok: false, aborted: false, reason: `not healthy within ${this.#policy.updateTimeoutMs} ms; last: ${last}` };
      }
      await sleep(this.#policy.gateIntervalMs);
    }
  }

  async #recover(): Promise<void> {
    const { records, unreadable } = this.#store.load();
    for (const [id, reason] of unreadable) {
      this.#unreadable.set(id, reason);
      this.#log(`record file for ${id} is unreadable and was left untouched: ${reason}`);
    }
    for (const record of records) {
      this.#records.set(record.serviceId, record);
      record.health = unknownHealth("not checked since the Service Manager started");
      const interrupted = record.state === "installing" || record.state === "updating" || record.state === "rolling-back";
      if (record.staged) await this.#retire(record, record.staged, "interrupted by a hub restart before it was promoted");

      // Rollback targets must be known to the runtime again.
      for (const h of record.history) {
        if (h.status === "superseded") await this.#runtime.install(h.manifest);
      }
      if (record.state === "stopped") {
        await this.#runtime.install(record.active.manifest);
        this.#put(record);
        continue;
      }
      const started = await this.#installAndStart(record.active.manifest);
      const before = record.state;
      record.state = started.ok ? "running" : "failed";
      if (interrupted || !started.ok) {
        record.lastChange = this.#change("recover", started.ok ? "succeeded" : "failed", {
          toVersion: record.active.version,
          message: started.ok
            ? `hub restarted while ${before}; ${record.active.version} is running`
            : `hub restarted; ${record.active.version} did not start: ${started.error.message}`,
        });
      }
      this.#put(record);
      this.#log(`restored ${record.serviceId}@${record.active.version} (${record.state})`);
      if (started.ok) this.#startPolling(record.serviceId, "unknown", 0);
    }
  }

  #stopPolling(serviceId: string): void {
    const p = this.#pollers.get(serviceId);
    if (p) clearTimeout(p.timer);
    this.#pollers.delete(serviceId);
  }

  /** (Re)starts polling. `justStarted`: the active version was just (re)started, so a start-up grace period applies. */
  #startPolling(serviceId: string, status: HealthStatus, firstDelayMs: number, justStarted = true): void {
    if (this.#closed) return;
    this.#stopPolling(serviceId);
    const tracker: HealthTracker = { status, failures: 0 };
    if (justStarted) tracker.graceUntilMs = Date.now() + this.#policy.startupGraceMs;
    const p: Poller = { tracker };
    this.#pollers.set(serviceId, p);
    this.#schedule(serviceId, p, firstDelayMs);
  }

  #schedule(serviceId: string, p: Poller, delayMs: number): void {
    if (this.#closed || this.#pollers.get(serviceId) !== p) return;
    p.timer = setTimeout(() => void this.#poll(serviceId, p), delayMs);
    p.timer.unref();
  }

  async #poll(serviceId: string, p: Poller): Promise<void> {
    const record = this.#records.get(serviceId);
    if (!record || this.#pollers.get(serviceId) !== p || this.#busy.has(serviceId)) return;
    const interval = intervalFor(this.#policy, record.active.manifest.health.intervalSeconds);
    if (record.state !== "running") return this.#schedule(serviceId, p, interval);
    const r = await this.#runtime.checkHealth(refOf(record));
    const inspected = await this.#runtime.inspect(refOf(record));
    // The service may have changed (update started) while the check was in flight.
    if (this.#pollers.get(serviceId) !== p || this.#busy.has(serviceId)) return;
    if (inspected.ok && inspected.value.state === "exited") {
      // Its process stopped on its own: say so instead of "running".
      const how = inspected.value.exitSignal ? `signal ${inspected.value.exitSignal}` : `code ${inspected.value.exitCode ?? "unknown"}`;
      const previous = this.#published(serviceId);
      record.state = "exited";
      record.health = { status: "unhealthy", checkedAt: now(), message: clip(`process exited on its own (${how})`) };
      this.#put(record);
      this.#log(`${serviceId}@${record.active.version} exited on its own (${how})`);
      // No failure threshold for a process that is gone: polling stops here, so publish now.
      if (previous !== "unhealthy") await this.#publishHealth(serviceId, previous, record.health);
      return this.#schedule(serviceId, p, interval);
    }
    const result: ServiceHealth = r.ok ? r.value : { status: "unhealthy", checkedAt: now(), message: clip(r.error.message) };
    const step = nextHealth(p.tracker, result, this.#policy, interval, this.#random);
    p.tracker = step.tracker;
    if (step.tracker.status === result.status) {
      record.health = result;
    }
    if (step.changed) {
      const previous = this.#published(serviceId);
      this.#log(`${serviceId} is ${result.status}${result.message ? ` (${result.message})` : ""}`);
      await this.#publishHealth(serviceId, previous, result);
    }
    this.#schedule(serviceId, p, step.delayMs);
  }

  readonly #lastPublished = new Map<string, HealthStatus>();

  /** The health status subscribers last heard for a service. */
  #published(serviceId: string): HealthStatus {
    return this.#lastPublished.get(serviceId) ?? "unknown";
  }

  async #publishHealth(serviceId: string, previous: HealthStatus, current: ServiceHealth): Promise<void> {
    this.#lastPublished.set(serviceId, current.status);
    const missing = missingCapabilitiesOf(current);
    const event: ServiceHealthChangedEvent = {
      specVersion: 1,
      id: randomUUID(),
      type: "service.health-changed",
      time: now(),
      namespace: this.#namespace,
      source: { kind: "service", id: "service-manager" },
      // Statuses only: the check's message is free text and never goes into an event.
      payload: { serviceId, previous, current: current.status, ...(missing.length > 0 ? { missingCapabilities: missing } : {}) },
    };
    const r = await this.#bus.publish(event);
    if (!r.ok) this.#log(`could not publish health event for ${serviceId}: ${r.error.message}`);
  }
}
