// Contract suite for contracts/ports/service-manager.port.ts. Every Service
// Manager implementation (today the in-process one in services/service-manager/,
// later a remote client of it) runs these identical cases against real
// services:
//
//   serviceManagerContract("in-process", async () => ({ manager, fixtures, events, cleanup }));
//
// The harness chooses the runtime underneath and supplies manifests in that
// runtime's run format through `fixtures` (the service-runtime suite's
// fixtures, so the same fixture HTTP service is used). It should configure a
// fast health policy: the suite waits at most a few seconds for health to
// settle, and an update's health gate must end well within that.
//
// What the suite holds every implementation to (the port's documented guarantees):
// - Manifests are validated before anything runs; an invalid one is
//   invalid-input and nothing is installed. A manifest that cannot start
//   leaves nothing behind.
// - Install starts the service with health "unknown", which then follows the
//   checks; install is idempotent for the same version and manifest and a
//   conflict otherwise.
// - Update stages, health-checks and promotes a healthy version; a version
//   that fails its check or does not start is rolled back automatically
//   (Ok, outcome "rolled-back", the previous version active and serving).
// - A version that failed may be tried again with a corrected manifest.
// - One change at a time per service: a second install/update/rollback while
//   one is in progress is a conflict.
// - Rollback returns to the newest superseded version, never to a failed one;
//   no target is a conflict.
// - A service whose process stops on its own is not reported "running".
// - Health flips of the active version are published as service.health-changed.
// - Records handed out are copies.

import { afterEach, describe, expect, it } from "vitest";
import type { ServiceHealthChangedPayload } from "@nova/contracts/events/base-events";
import type { ServiceManagerPort } from "@nova/contracts/ports/service-manager.port";
import type { ServiceRecord } from "@nova/contracts/schemas/service-record";
import type { RuntimeFixtures } from "../service-runtime/suite.ts";
import { waitFor } from "../wait.ts";

export interface ServiceManagerUnderTest {
  manager: ServiceManagerPort;
  /** Manifests for the runtime the manager runs on (see tests/contract/service-runtime/suite.ts). */
  fixtures: RuntimeFixtures;
  /** Every service.health-changed payload the manager published so far, in order. */
  events(): ServiceHealthChangedPayload[];
  /** Stops the manager and every service it started. */
  cleanup(): Promise<void>;
}

const SETTLE_MS = 8000;

async function record(m: ServiceManagerPort, id: string): Promise<ServiceRecord> {
  const r = await m.get(id);
  if (!r.ok) throw new Error(`get(${id}) failed: ${r.error.code}: ${r.error.message}`);
  return r.value;
}

const healthIs = (m: ServiceManagerPort, id: string, status: string) =>
  waitFor(`${id} health ${status}`, async () => (await record(m, id)).health.status === status, SETTLE_MS);

export function serviceManagerContract(name: string, make: () => Promise<ServiceManagerUnderTest>): void {
  describe(`service manager contract: ${name}`, () => {
    let current: ServiceManagerUnderTest | undefined;
    const setup = async (): Promise<ServiceManagerUnderTest> => (current = await make());
    afterEach(async () => {
      await current?.cleanup();
      current = undefined;
    });

    describe("lookup", () => {
      it("starts empty; unknown services are not-found on every per-service call", async () => {
        const { manager, fixtures } = await setup();
        const list = await manager.list();
        expect(list.ok && list.value).toEqual([]);
        for (const r of [
          await manager.get("nobody"),
          await manager.update("nobody", fixtures.service({ id: "nobody", version: "1.0.0" })),
          await manager.rollback("nobody"),
        ]) {
          expect(!r.ok && r.error.code).toBe("not-found");
        }
      });

      it("reports its own health", async () => {
        const { manager } = await setup();
        const h = await manager.health();
        expect(h.status).toBe("healthy");
        expect(Number.isNaN(Date.parse(h.checkedAt))).toBe(false);
      });
    });

    describe("install", () => {
      it("validates the manifest first: invalid-input, and nothing is installed", async () => {
        const { manager, fixtures } = await setup();
        for (const bad of [{ id: "half" }, null, "manifest", { ...fixtures.service({ id: "half", version: "1.0.0" }), version: "one" }]) {
          const r = await manager.install(bad);
          expect(!r.ok && r.error.code).toBe("invalid-input");
        }
        const list = await manager.list();
        expect(list.ok && list.value).toEqual([]);
      });

      it("installs and starts a service; health starts unknown, then follows the checks and is published", async () => {
        const { manager, fixtures, events } = await setup();
        const r = await manager.install(fixtures.service({ id: "demo", version: "1.0.0" }));
        expect(r.ok && r.value).toMatchObject({
          serviceId: "demo",
          state: "running",
          active: { version: "1.0.0", status: "active" },
          history: [],
          health: { status: "unknown" },
        });
        await healthIs(manager, "demo", "healthy");
        await waitFor("healthy event", () => events().find((e) => e.serviceId === "demo" && e.current === "healthy"), SETTLE_MS);
        expect(events()[0]).toMatchObject({ serviceId: "demo", previous: "unknown", current: "healthy" });
        const list = await manager.list();
        expect(list.ok && list.value.map((s) => s.serviceId)).toEqual(["demo"]);
      });

      it("is idempotent for the same version and manifest, a conflict otherwise", async () => {
        const { manager, fixtures } = await setup();
        const first = await manager.install(fixtures.service({ id: "idem", version: "1.0.0" }));
        expect(first.ok).toBe(true);
        const again = await manager.install(fixtures.service({ id: "idem", version: "1.0.0" }));
        expect(again.ok && again.value).toMatchObject({ serviceId: "idem", active: { version: "1.0.0" } });
        expect(again.ok && first.ok && again.value.installedAt).toBe(first.ok ? first.value.installedAt : "");
        const otherVersion = await manager.install(fixtures.service({ id: "idem", version: "2.0.0" }));
        expect(!otherVersion.ok && otherVersion.error.code).toBe("conflict");
        const otherManifest = await manager.install(fixtures.service({ id: "idem", version: "1.0.0", env: { GREETING: "x" } }));
        expect(!otherManifest.ok && otherManifest.error.code).toBe("conflict");
        expect((await record(manager, "idem")).active.version).toBe("1.0.0");
      });

      it("a service that cannot start is an error and leaves nothing behind", async () => {
        const { manager, fixtures } = await setup();
        const r = await manager.install(fixtures.unstartable({ id: "nostart", version: "1.0.0" }));
        expect(r.ok).toBe(false);
        expect(!r.ok && r.error.code).toBe("unavailable");
        expect(!(await manager.get("nostart")).ok).toBe(true);
        // ...so the id is free for a manifest that works.
        expect((await manager.install(fixtures.service({ id: "nostart", version: "1.0.0" }))).ok).toBe(true);
      });
    });

    describe("update", () => {
      it("stages, health-checks and promotes a healthy new version", async () => {
        const { manager, fixtures } = await setup();
        await manager.install(fixtures.service({ id: "up", version: "1.0.0" }));
        await healthIs(manager, "up", "healthy");
        const u = await manager.update("up", fixtures.service({ id: "up", version: "2.0.0" }));
        expect(u.ok && u.value.outcome).toBe("promoted");
        const rec = u.ok ? u.value.record : undefined;
        expect(rec).toMatchObject({
          state: "running",
          active: { version: "2.0.0", status: "active" },
          history: [{ version: "1.0.0", status: "superseded" }],
          lastChange: { action: "update", outcome: "succeeded", fromVersion: "1.0.0", toVersion: "2.0.0" },
        });
        expect(rec?.staged).toBeUndefined();
        await healthIs(manager, "up", "healthy");
      });

      it("rolls a version that fails its health check back automatically", async () => {
        const { manager, fixtures } = await setup();
        await manager.install(fixtures.service({ id: "bad", version: "1.0.0" }));
        await healthIs(manager, "bad", "healthy");
        const u = await manager.update("bad", fixtures.service({ id: "bad", version: "2.0.0", unhealthy: true }));
        expect(u.ok, "a rolled-back update is Ok").toBe(true);
        expect(u.ok && u.value).toMatchObject({
          outcome: "rolled-back",
          record: {
            state: "running",
            active: { version: "1.0.0", status: "active" },
            history: [{ version: "2.0.0", status: "failed" }],
            lastChange: { action: "update", outcome: "rolled-back", fromVersion: "1.0.0", toVersion: "2.0.0" },
          },
        });
        expect(u.ok && u.value.record.staged).toBeUndefined();
        await healthIs(manager, "bad", "healthy");
      });

      it("rolls a version that does not start back automatically", async () => {
        const { manager, fixtures } = await setup();
        await manager.install(fixtures.service({ id: "nostart2", version: "1.0.0" }));
        const u = await manager.update("nostart2", fixtures.unstartable({ id: "nostart2", version: "2.0.0" }));
        expect(u.ok && u.value).toMatchObject({
          outcome: "rolled-back",
          record: { state: "running", active: { version: "1.0.0" }, history: [{ version: "2.0.0", status: "failed" }] },
        });
        await healthIs(manager, "nostart2", "healthy");
      });

      it("tries a version that failed before again when its manifest is corrected", async () => {
        const { manager, fixtures } = await setup();
        await manager.install(fixtures.service({ id: "retry", version: "1.0.0" }));
        const broken = await manager.update("retry", fixtures.unstartable({ id: "retry", version: "2.0.0" }));
        expect(broken.ok && broken.value.outcome).toBe("rolled-back");
        const unhealthy = await manager.update("retry", fixtures.service({ id: "retry", version: "2.0.0", unhealthy: true }));
        expect(unhealthy.ok && unhealthy.value.outcome, "the corrected manifest was not attempted").toBe("rolled-back");
        expect(unhealthy.ok && unhealthy.value.record.lastChange?.message).toMatch(/health/);
        const fixed = await manager.update("retry", fixtures.service({ id: "retry", version: "2.0.0" }));
        expect(fixed.ok && fixed.value.outcome, "the corrected manifest was not attempted").toBe("promoted");
        expect(fixed.ok && fixed.value.record.active).toMatchObject({ version: "2.0.0", status: "active" });
        await healthIs(manager, "retry", "healthy");
      });

      it("refuses an invalid manifest, another service's manifest, and the active version", async () => {
        const { manager, fixtures } = await setup();
        await manager.install(fixtures.service({ id: "strict", version: "1.0.0" }));
        const invalid = await manager.update("strict", { id: "strict" });
        expect(!invalid.ok && invalid.error.code).toBe("invalid-input");
        const other = await manager.update("strict", fixtures.service({ id: "someone-else", version: "2.0.0" }));
        expect(!other.ok && other.error.code).toBe("invalid-input");
        const same = await manager.update("strict", fixtures.service({ id: "strict", version: "1.0.0" }));
        expect(!same.ok && same.error.code).toBe("conflict");
        expect(await record(manager, "strict")).toMatchObject({ state: "running", active: { version: "1.0.0" }, history: [] });
      });
    });

    describe("one change at a time", () => {
      it("install, update and rollback are conflicts while an update is in progress", async () => {
        const { manager, fixtures } = await setup();
        await manager.install(fixtures.service({ id: "busy", version: "1.0.0" }));
        await manager.update("busy", fixtures.service({ id: "busy", version: "1.5.0" }));
        const first = manager.update("busy", fixtures.service({ id: "busy", version: "2.0.0" }));
        const results = [
          await manager.update("busy", fixtures.service({ id: "busy", version: "3.0.0" })),
          await manager.rollback("busy"),
          await manager.install(fixtures.service({ id: "busy", version: "1.5.0" })),
        ];
        for (const r of results) expect(!r.ok && r.error.code).toBe("conflict");
        const done = await first;
        expect(done.ok && done.value.outcome).toBe("promoted");
      });
    });

    describe("rollback", () => {
      it("returns to the newest superseded version", async () => {
        const { manager, fixtures } = await setup();
        await manager.install(fixtures.service({ id: "rb", version: "1.0.0" }));
        await manager.update("rb", fixtures.service({ id: "rb", version: "2.0.0" }));
        await manager.update("rb", fixtures.service({ id: "rb", version: "3.0.0" }));
        const r = await manager.rollback("rb");
        expect(r.ok && r.value).toMatchObject({
          state: "running",
          active: { version: "2.0.0", status: "active" },
          history: [{ version: "3.0.0", status: "superseded" }, { version: "1.0.0", status: "superseded" }],
          lastChange: { action: "rollback", outcome: "succeeded", fromVersion: "3.0.0", toVersion: "2.0.0" },
        });
        await healthIs(manager, "rb", "healthy");
      });

      it("is a conflict when there is nothing to return to, and never returns to a failed version", async () => {
        const { manager, fixtures } = await setup();
        await manager.install(fixtures.service({ id: "rbnone", version: "1.0.0" }));
        const none = await manager.rollback("rbnone");
        expect(!none.ok && none.error.code).toBe("conflict");
        await manager.update("rbnone", fixtures.service({ id: "rbnone", version: "2.0.0", unhealthy: true }));
        const onlyFailed = await manager.rollback("rbnone");
        expect(!onlyFailed.ok && onlyFailed.error.code).toBe("conflict");
        expect((await record(manager, "rbnone")).active.version).toBe("1.0.0");
      });
    });

    describe("reports what is true", () => {
      it("a service whose process stops on its own is not reported running, and its health goes unhealthy", async () => {
        const { manager, fixtures, events } = await setup();
        await manager.install(fixtures.service({ id: "crash", version: "1.0.0", exitAfterMs: 1500 }));
        await healthIs(manager, "crash", "healthy");
        await waitFor("unhealthy event", () => events().find((e) => e.serviceId === "crash" && e.current === "unhealthy"), SETTLE_MS);
        const rec = await waitFor("state no longer running", async () => {
          const r = await record(manager, "crash");
          return r.state !== "running" ? r : undefined;
        }, SETTLE_MS);
        expect(rec.state).toBe("exited");
        expect(rec.health.status).toBe("unhealthy");
      });

      it("a service that stopped on its own can be brought back by an update", async () => {
        const { manager, fixtures } = await setup();
        await manager.install(fixtures.service({ id: "revive", version: "1.0.0", exitAfterMs: 1000 }));
        await waitFor("exited", async () => (await record(manager, "revive")).state === "exited", SETTLE_MS);
        const u = await manager.update("revive", fixtures.service({ id: "revive", version: "1.0.1" }));
        expect(u.ok && u.value).toMatchObject({ outcome: "promoted", record: { state: "running", active: { version: "1.0.1" } } });
        await healthIs(manager, "revive", "healthy");
      });

      it("hands out copies: changing a returned record changes nothing", async () => {
        const { manager, fixtures } = await setup();
        const r = await manager.install(fixtures.service({ id: "copy", version: "1.0.0" }));
        if (!r.ok) throw r.error;
        r.value.state = "failed";
        r.value.history.push({ ...r.value.active, status: "superseded" });
        const listed = await manager.list();
        if (listed.ok) listed.value[0]!.active.version = "9.9.9";
        expect(await record(manager, "copy")).toMatchObject({ state: "running", active: { version: "1.0.0" }, history: [] });
        expect((await manager.rollback("copy")).ok).toBe(false);
      });
    });
  });
}
