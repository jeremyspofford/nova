import { validateEvent } from "@nova/shared/event-validator";
// The Service Manager against the real process runtime, real child processes
// (the fixture HTTP service), real files on disk and the hub's event bus.
// The port's guarantees are in its contract suite
// (tests/contract/service-manager/); this file covers what is specific to
// this implementation: the record files, health flips the fixture is told to
// make, the version actually served, and recovery after a restart.

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ProcessRuntime } from "@nova/adapter-runtime-process/process-runtime";
import { InProcessEventBus } from "@nova/core/hub/event-bus";
import type { ServiceHealthChangedPayload } from "@nova/contracts/events/base-events";
import type { ServiceRecord } from "@nova/contracts/schemas/service-record";
import { ServiceManager } from "@nova/service-manager/service-manager";
import { processFixtures as fx } from "../contract/service-runtime/process-fixtures.ts";
import { waitFor } from "../contract/wait.ts";

const POLICY = {
  intervalOverrideMs: 100,
  retryBaseMs: 50,
  retryMaxMs: 400,
  failureThreshold: 2,
  startupGraceMs: 3000,
  promoteAfter: 2,
  updateTimeoutMs: 3000,
  gateIntervalMs: 50,
  jitter: 0,
};

interface Harness {
  dataDir: string;
  runtime: ProcessRuntime;
  bus: InProcessEventBus;
  manager: ServiceManager;
  events: ServiceHealthChangedPayload[];
  logs: string[];
}

let dataDir: string;
const open: Harness[] = [];

async function start(dir = dataDir): Promise<Harness> {
  const runtime = new ProcessRuntime({ stopGraceMs: 2000 });
  const bus = new InProcessEventBus({ validate: validateEvent });
  const events: ServiceHealthChangedPayload[] = [];
  bus.subscribe({ namespaces: ["system"], types: ["service.health-changed"] }, (e) => {
    if (e.type === "service.health-changed") events.push(e.payload);
  });
  const logs: string[] = [];
  const manager = await ServiceManager.open({ dataDir: dir, runtime, bus, policy: POLICY, log: (l) => logs.push(l) });
  const h = { dataDir: dir, runtime, bus, manager, events, logs };
  open.push(h);
  return h;
}

async function stop(h: Harness): Promise<void> {
  await h.manager.close();
  await h.runtime.close();
  open.splice(open.indexOf(h), 1);
}

const fileOf = (dir: string, id: string): ServiceRecord =>
  JSON.parse(readFileSync(join(dir, "services", `${id}.json`), "utf8")) as ServiceRecord;

async function baseUrl(h: Harness, id: string): Promise<string> {
  const r = await h.manager.get(id);
  if (!r.ok) throw r.error;
  const i = await h.runtime.inspect({ serviceId: id, version: r.value.active.version });
  if (!i.ok || !i.value.baseUrl) throw new Error(`${id} is not running`);
  return i.value.baseUrl;
}

async function versionServed(h: Harness, id: string): Promise<string> {
  const url = await baseUrl(h, id);
  const info = await waitFor("info", () =>
    fetch(new URL("/info", url)).then((r) => r.json() as Promise<{ version: string }>).catch(() => undefined),
  );
  return info.version;
}

const post = (url: string, path: string) => fetch(new URL(path, url), { method: "POST" });

const healthIs = (h: Harness, id: string, status: string) =>
  waitFor(`${id} ${status}`, async () => {
    const r = await h.manager.get(id);
    return r.ok && r.value.health.status === status;
  });

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "nova-sm-"));
});
afterEach(async () => {
  for (const h of [...open]) await stop(h);
  rmSync(dataDir, { recursive: true, force: true });
});

describe("Service Manager", () => {
  it("writes the record to disk at every change", async () => {
    const h = await start();
    await h.manager.install(fx.service({ id: "demo", version: "1.0.0" }));
    expect(fileOf(h.dataDir, "demo")).toMatchObject({ serviceId: "demo", state: "running", lastChange: { action: "install", outcome: "succeeded" } });
    const u = await h.manager.update("demo", fx.service({ id: "demo", version: "2.0.0", exitAfterMs: 1500 }));
    expect(u.ok && u.value.outcome).toBe("promoted");
    expect(await versionServed(h, "demo")).toBe("2.0.0");
    expect(fileOf(h.dataDir, "demo")).toMatchObject({
      active: { version: "2.0.0", status: "active" },
      history: [{ version: "1.0.0", status: "superseded" }],
      lastChange: { action: "update", outcome: "succeeded" },
    });
    // The process stops on its own: the file says so too.
    await waitFor("exited on disk", () => fileOf(h.dataDir, "demo").state === "exited");
    expect(h.logs.some((l) => /demo@2\.0\.0 exited on its own \(code 4\)/.test(l))).toBe(true);
  });

  it("publishes health flips: unhealthy when the service says so, healthy again when it recovers", async () => {
    const h = await start();
    await h.manager.install(fx.service({ id: "flip", version: "1.0.0" }));
    await healthIs(h, "flip", "healthy");
    const url = await baseUrl(h, "flip");
    await post(url, "/unhealthy");
    await waitFor("unhealthy event", () => h.events.find((e) => e.current === "unhealthy"));
    await post(url, "/healthy");
    await waitFor("second healthy event", () => h.events.filter((e) => e.current === "healthy").length === 2);
    expect(h.events.map((e) => `${e.previous}->${e.current}`)).toEqual(["unknown->healthy", "healthy->unhealthy", "unhealthy->healthy"]);
    // The check's message stays in the service record; the event carries statuses only (ADR 0001).
    expect(h.events.every((e) => !("message" in e) && typeof e.current === "string")).toBe(true);
    expect(h.logs.some((l) => l.startsWith("flip is unhealthy (") && l.includes("503"))).toBe(true);
  });

  it("update: a new version that fails its health check is rolled back automatically", async () => {
    const h = await start();
    await h.manager.install(fx.service({ id: "bad", version: "1.0.0" }));
    await healthIs(h, "bad", "healthy");
    const u = await h.manager.update("bad", fx.service({ id: "bad", version: "2.0.0", unhealthy: true }));
    expect(u.ok && u.value.outcome).toBe("rolled-back");
    const rec = u.ok ? u.value.record : undefined;
    expect(rec).toMatchObject({
      state: "running",
      active: { version: "1.0.0", status: "active" },
      history: [{ version: "2.0.0", status: "failed" }],
      lastChange: { action: "update", outcome: "rolled-back", fromVersion: "1.0.0", toVersion: "2.0.0" },
    });
    expect(rec?.history[0]?.note).toContain("503");
    expect(await versionServed(h, "bad")).toBe("1.0.0");
    await healthIs(h, "bad", "healthy");
    expect(fileOf(h.dataDir, "bad")).toMatchObject({ state: "running", active: { version: "1.0.0" } });
    // A failed version is not a rollback target.
    const rb = await h.manager.rollback("bad");
    expect(!rb.ok && rb.error.code).toBe("conflict");
  });

  it("restart: rebuilds the registry from disk and brings services back", async () => {
    const a = await start();
    await a.manager.install(fx.service({ id: "keep", version: "1.0.0" }));
    await a.manager.update("keep", fx.service({ id: "keep", version: "2.0.0" }));
    await a.manager.install(fx.service({ id: "other", version: "0.3.0" }));
    const before = await a.manager.list();
    await stop(a); // hub goes down: polling stops, children are stopped

    const b = await start(dataDir);
    const after = await b.manager.list();
    expect(after.ok && after.value.map((r) => [r.serviceId, r.state, r.active.version, r.history.map((x) => x.version)])).toEqual([
      ["keep", "running", "2.0.0", ["1.0.0"]],
      ["other", "running", "0.3.0", []],
    ]);
    expect(before.ok && after.ok && after.value[0]?.installedAt).toBe(before.ok ? before.value[0]?.installedAt : "");
    await healthIs(b, "keep", "healthy");
    await healthIs(b, "other", "healthy");
    expect(await versionServed(b, "keep")).toBe("2.0.0");
    // Rollback targets survive the restart.
    const rb = await b.manager.rollback("keep");
    expect(rb.ok && rb.value.active.version).toBe("1.0.0");
    expect(await versionServed(b, "keep")).toBe("1.0.0");
  });

  it("restart: an update interrupted mid-way ends on the active version, the staged one marked failed", async () => {
    const a = await start();
    await a.manager.install(fx.service({ id: "cut", version: "1.0.0" }));
    await stop(a);
    // Simulate a hub that died during an update: the file says "updating" with a staged version.
    const file = join(dataDir, "services", "cut.json");
    const rec = JSON.parse(readFileSync(file, "utf8")) as ServiceRecord;
    rec.state = "updating";
    rec.staged = { version: "2.0.0", manifest: fx.service({ id: "cut", version: "2.0.0" }), installedAt: rec.installedAt, status: "staged" };
    writeFileSync(file, JSON.stringify(rec));

    const b = await start(dataDir);
    const r = await b.manager.get("cut");
    expect(r.ok && r.value).toMatchObject({
      state: "running",
      active: { version: "1.0.0" },
      history: [{ version: "2.0.0", status: "failed" }],
      lastChange: { action: "recover", outcome: "succeeded" },
    });
    expect(r.ok && r.value.staged).toBeUndefined();
    expect(await versionServed(b, "cut")).toBe("1.0.0");
    expect(fileOf(dataDir, "cut").state).toBe("running");
  });

  it("restart: an unreadable record file is reported, left untouched, and blocks that id", async () => {
    const a = await start();
    await stop(a);
    const file = join(dataDir, "services", "broken.json");
    writeFileSync(file, "{ not json");
    const b = await start(dataDir);
    const health = await b.manager.health();
    expect(health.status).toBe("degraded");
    expect(health.message).toContain("broken");
    const r = await b.manager.install(fx.service({ id: "broken", version: "1.0.0" }));
    expect(!r.ok && r.error.code).toBe("conflict");
    expect(readFileSync(file, "utf8")).toBe("{ not json");
  });
});
