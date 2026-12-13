// Contract suite for contracts/ports/service-runtime.port.ts. Every runtime
// adapter runs these identical cases against real instances of the fixture
// HTTP service (tests/fixtures/services/http-service.ts):
//
//   serviceRuntimeContract("process", async () => ({ runtime, fixtures, cleanup }));
//
// The adapter supplies manifests in its own run format through `fixtures`;
// everything else (calls, result shapes, error codes) is identical.
// `cleanup()` is the runtime's shutdown (for the process runtime, close()):
// the suite checks it too, and it must be safe to call twice.

import { afterEach, describe, expect, it } from "vitest";
import type { InstanceRef, ServiceRuntimePort } from "@nova/contracts/ports/service-runtime.port";
import type { ServiceManifest } from "@nova/contracts/schemas/service-manifest";
import { validateServiceManifest } from "@nova/shared/manifest-validator";
import { waitFor } from "../wait.ts";

export interface FixtureOptions {
  id: string;
  version: string;
  /** The service answers 503 on its health endpoint from the start. */
  unhealthy?: boolean;
  /** Extra non-secret environment the service should see (it echoes GREETING on GET /info). */
  env?: Record<string, string>;
  /**
   * The service starts a helper process that ignores SIGTERM (as a worker or
   * a shell pipeline might) and reports its address as `helperUrl` and its
   * pid as `helperPid` on GET /info. The helper answers GET / with
   * "helper <its pid>".
   */
  helper?: boolean;
  /** The service exits on its own (code 4) this long after it starts. */
  exitAfterMs?: number;
}

export interface RuntimeFixtures {
  /** The fixture HTTP service, health endpoint GET /healthz. */
  service(options: FixtureOptions): ServiceManifest;
  /** A manifest this runtime accepts but cannot start (e.g. its command does not exist). */
  unstartable(options: FixtureOptions): ServiceManifest;
  /** A valid manifest this runtime cannot run at all (e.g. no run section it understands). */
  unrunnable(options: FixtureOptions): ServiceManifest;
}

export interface RuntimeUnderTest {
  runtime: ServiceRuntimePort;
  fixtures: RuntimeFixtures;
  /** Stops everything the runtime started. */
  cleanup(): Promise<void>;
}

/** Fields every fixture manifest shares; adapters add their own `run`. */
export function baseManifest(id: string, version: string): ServiceManifest {
  return {
    manifestVersion: 1,
    id,
    name: `Fixture ${id}`,
    kind: "service",
    version,
    licence: "LicenseRef-Nova",
    implements: [],
    capabilities: [],
    permissions: { files: { read: [], write: [] }, network: { egress: [] }, secrets: { scope: [] } },
    namespaces: [],
    health: { endpoint: "/healthz", timeoutMs: 1000 },
  };
}

async function post(baseUrl: string, path: string): Promise<void> {
  await fetch(new URL(path, baseUrl), { method: "POST", signal: AbortSignal.timeout(2000) }).catch(() => {});
}

/**
 * True when the fixture's helper with this pid answers at `url` within half a
 * second. The helper's port is kernel-picked: once the helper is gone another
 * process may get the same port, and its answer is not the helper's.
 */
async function helperAnswers(url: string, pid: number): Promise<boolean> {
  return fetch(url, { signal: AbortSignal.timeout(500) })
    .then(async (r) => (await r.text()) === `helper ${pid}`)
    .catch(() => false);
}

async function getInfo(baseUrl: string): Promise<Record<string, unknown>> {
  const res = await fetch(new URL("/info", baseUrl), { signal: AbortSignal.timeout(2000) });
  return (await res.json()) as Record<string, unknown>;
}

/** GET /info, when the fixture instance `serviceId` is what answers it; otherwise undefined. */
async function infoOf(baseUrl: string, serviceId: string): Promise<Record<string, unknown> | undefined> {
  const info = await getInfo(baseUrl).catch(() => undefined);
  return info?.["serviceId"] === serviceId ? info : undefined;
}

export function serviceRuntimeContract(name: string, make: () => Promise<RuntimeUnderTest>): void {
  describe(`service runtime contract: ${name}`, () => {
    let current: RuntimeUnderTest | undefined;
    const setup = async (): Promise<RuntimeUnderTest> => (current = await make());
    afterEach(async () => {
      await current?.cleanup();
      current = undefined;
    });

    const ref = (id: string, version: string): InstanceRef => ({ serviceId: id, version });

    async function healthStatus(runtime: ServiceRuntimePort, r: InstanceRef): Promise<string> {
      const h = await runtime.checkHealth(r);
      expect(h.ok).toBe(true);
      return h.ok ? h.value.status : "error";
    }

    it("fixture manifests are valid service manifests", async () => {
      const { fixtures } = await setup();
      for (const m of [
        fixtures.service({ id: "fx-a", version: "1.0.0" }),
        fixtures.service({ id: "fx-a", version: "1.0.0", helper: true, exitAfterMs: 1000, unhealthy: true }),
        fixtures.unstartable({ id: "fx-a", version: "1.0.0" }),
        fixtures.unrunnable({ id: "fx-a", version: "1.0.0" }),
      ]) {
        const v = validateServiceManifest(m);
        expect(v.ok ? [] : v.error.issues).toEqual([]);
      }
    });

    it("install makes a version known but not running, and is idempotent", async () => {
      const { runtime, fixtures } = await setup();
      const m = fixtures.service({ id: "fx-install", version: "1.0.0" });
      const a = await runtime.install(m);
      expect(a.ok && a.value).toMatchObject({ serviceId: "fx-install", version: "1.0.0", state: "installed" });
      const b = await runtime.install(m);
      expect(b.ok && b.value.state).toBe("installed");
      const i = await runtime.inspect(ref("fx-install", "1.0.0"));
      expect(i.ok && i.value.state).toBe("installed");
    });

    it("install of the same version with a different manifest is a conflict", async () => {
      const { runtime, fixtures } = await setup();
      expect((await runtime.install(fixtures.service({ id: "fx-conflict", version: "1.0.0" }))).ok).toBe(true);
      const r = await runtime.install(fixtures.service({ id: "fx-conflict", version: "1.0.0", unhealthy: true }));
      expect(!r.ok && r.error.code).toBe("conflict");
    });

    it("rejects a manifest it cannot run with invalid-input", async () => {
      const { runtime, fixtures } = await setup();
      const r = await runtime.install(fixtures.unrunnable({ id: "fx-unrunnable", version: "1.0.0" }));
      expect(!r.ok && r.error.code).toBe("invalid-input");
    });

    it("unknown versions are not-found on every per-instance call", async () => {
      const { runtime } = await setup();
      const r = ref("fx-nobody", "9.9.9");
      for (const res of [
        await runtime.start(r),
        await runtime.stop(r),
        await runtime.inspect(r),
        await runtime.checkHealth(r),
      ]) {
        expect(!res.ok && res.error.code).toBe("not-found");
      }
      expect((await runtime.remove(r)).ok).toBe(true);
    });

    it("starts a version, reports a base URL, and a repeated start changes nothing", async () => {
      const { runtime, fixtures } = await setup();
      await runtime.install(fixtures.service({ id: "fx-start", version: "1.0.0", env: { GREETING: "hello" } }));
      const a = await runtime.start(ref("fx-start", "1.0.0"));
      expect(a.ok).toBe(true);
      if (!a.ok) return;
      expect(a.value.state).toBe("running");
      expect(a.value.baseUrl).toMatch(/^https?:\/\//);
      expect(typeof a.value.startedAt).toBe("string");
      const b = await runtime.start(ref("fx-start", "1.0.0"));
      expect(b.ok && b.value.baseUrl).toBe(a.value.baseUrl);
      const info = await waitFor("service answers", () => infoOf(a.value.baseUrl!, "fx-start"));
      expect(info).toMatchObject({ serviceId: "fx-start", version: "1.0.0", greeting: "hello" });
    });

    it("health is ok(healthy) for a healthy service and ok(unhealthy) with a message otherwise", async () => {
      const { runtime, fixtures } = await setup();
      await runtime.install(fixtures.service({ id: "fx-good", version: "1.0.0" }));
      await runtime.install(fixtures.service({ id: "fx-bad", version: "1.0.0", unhealthy: true }));
      const good = ref("fx-good", "1.0.0");
      const bad = ref("fx-bad", "1.0.0");
      // Not running yet: unhealthy, not an error.
      const before = await runtime.checkHealth(good);
      expect(before.ok && before.value.status).toBe("unhealthy");
      expect(before.ok && before.value.message).toBeTruthy();
      await runtime.start(good);
      await runtime.start(bad);
      await waitFor("good is healthy", async () => (await healthStatus(runtime, good)) === "healthy");
      const h = await runtime.checkHealth(good);
      expect(h.ok && h.value).toMatchObject({ status: "healthy" });
      expect(h.ok && typeof h.value.checkedAt).toBe("string");
      expect(h.ok && typeof h.value.latencyMs).toBe("number");
      // Give the bad one time to come up, then it must answer unhealthy (503), not error.
      await waitFor("bad answers", async () => {
        const r = await runtime.checkHealth(bad);
        return r.ok && r.value.status === "unhealthy" && /503/.test(r.value.message ?? "");
      });
    });

    it("stop stops a running version, keeps it installed, and is idempotent", async () => {
      const { runtime, fixtures } = await setup();
      const r = ref("fx-stop", "1.0.0");
      await runtime.install(fixtures.service({ id: "fx-stop", version: "1.0.0" }));
      await runtime.start(r);
      await waitFor("healthy", async () => (await healthStatus(runtime, r)) === "healthy");
      const s = await runtime.stop(r);
      expect(s.ok && s.value.state).toBe("installed");
      expect(s.ok && s.value.baseUrl).toBeUndefined();
      expect(await healthStatus(runtime, r)).toBe("unhealthy");
      const again = await runtime.stop(r);
      expect(again.ok && again.value.state).toBe("installed");
      // It can be started again.
      expect((await runtime.start(r)).ok).toBe(true);
      await waitFor("healthy again", async () => (await healthStatus(runtime, r)) === "healthy");
    });

    it("an instance that exits on its own is reported as exited and unhealthy", async () => {
      const { runtime, fixtures } = await setup();
      const r = ref("fx-crash", "1.0.0");
      await runtime.install(fixtures.service({ id: "fx-crash", version: "1.0.0" }));
      const s = await runtime.start(r);
      await waitFor("healthy", async () => (await healthStatus(runtime, r)) === "healthy");
      await post(s.ok ? s.value.baseUrl! : "", "/exit");
      const info = await waitFor("exited", async () => {
        const i = await runtime.inspect(r);
        return i.ok && i.value.state === "exited" ? i.value : undefined;
      });
      expect(info.exitCode).toBe(3);
      expect(await healthStatus(runtime, r)).toBe("unhealthy");
      // An exited instance can be started again.
      expect((await runtime.start(r)).ok && (await runtime.inspect(r)).ok).toBe(true);
      await waitFor("healthy after restart", async () => (await healthStatus(runtime, r)) === "healthy");
    });

    it("a version that cannot start is unavailable and stays installed", async () => {
      const { runtime, fixtures } = await setup();
      const r = ref("fx-nostart", "1.0.0");
      expect((await runtime.install(fixtures.unstartable({ id: "fx-nostart", version: "1.0.0" }))).ok).toBe(true);
      const s = await runtime.start(r);
      expect(!s.ok && s.error.code).toBe("unavailable");
      const i = await runtime.inspect(r);
      expect(i.ok && i.value.state).not.toBe("running");
    });

    it("update replaces the running version and keeps the old one installed", async () => {
      const { runtime, fixtures } = await setup();
      const v1 = ref("fx-update", "1.0.0");
      const v2 = ref("fx-update", "2.0.0");
      await runtime.install(fixtures.service({ id: "fx-update", version: "1.0.0" }));
      await runtime.start(v1);
      const u = await runtime.update(v1, fixtures.service({ id: "fx-update", version: "2.0.0" }));
      expect(u.ok && u.value).toMatchObject({ serviceId: "fx-update", version: "2.0.0", state: "running" });
      await waitFor("v2 healthy", async () => (await healthStatus(runtime, v2)) === "healthy");
      const old = await runtime.inspect(v1);
      expect(old.ok && old.value.state).toBe("installed");
      const info = await getInfo(u.ok ? u.value.baseUrl! : "");
      expect(info["version"]).toBe("2.0.0");
      // Repeating the same update changes nothing.
      const again = await runtime.update(v1, fixtures.service({ id: "fx-update", version: "2.0.0" }));
      expect(again.ok && again.value.baseUrl).toBe(u.ok && u.value.baseUrl);
    });

    it("a failed update leaves the old version running", async () => {
      const { runtime, fixtures } = await setup();
      const v1 = ref("fx-badupdate", "1.0.0");
      await runtime.install(fixtures.service({ id: "fx-badupdate", version: "1.0.0" }));
      await runtime.start(v1);
      const u = await runtime.update(v1, fixtures.unstartable({ id: "fx-badupdate", version: "2.0.0" }));
      expect(!u.ok && u.error.code).toBe("unavailable");
      const i = await runtime.inspect(v1);
      expect(i.ok && i.value.state).toBe("running");
      await waitFor("v1 healthy", async () => (await healthStatus(runtime, v1)) === "healthy");
    });

    it("rollback returns to an installed earlier version", async () => {
      const { runtime, fixtures } = await setup();
      const v1 = ref("fx-rollback", "1.0.0");
      const v2 = ref("fx-rollback", "2.0.0");
      await runtime.install(fixtures.service({ id: "fx-rollback", version: "1.0.0" }));
      await runtime.start(v1);
      await runtime.update(v1, fixtures.service({ id: "fx-rollback", version: "2.0.0", unhealthy: true }));
      const r = await runtime.rollback(v2, v1);
      expect(r.ok && r.value).toMatchObject({ version: "1.0.0", state: "running" });
      await waitFor("v1 healthy", async () => (await healthStatus(runtime, v1)) === "healthy");
      const two = await runtime.inspect(v2);
      expect(two.ok && two.value.state).toBe("installed");
    });

    it("rollback to a version that is not installed is not-found and stops nothing", async () => {
      const { runtime, fixtures } = await setup();
      const v1 = ref("fx-rbmissing", "1.0.0");
      await runtime.install(fixtures.service({ id: "fx-rbmissing", version: "1.0.0" }));
      await runtime.start(v1);
      const r = await runtime.rollback(v1, ref("fx-rbmissing", "0.9.0"));
      expect(!r.ok && r.error.code).toBe("not-found");
      const i = await runtime.inspect(v1);
      expect(i.ok && i.value.state).toBe("running");
    });

    it("remove stops and forgets a version, and is idempotent", async () => {
      const { runtime, fixtures } = await setup();
      const r = ref("fx-remove", "1.0.0");
      await runtime.install(fixtures.service({ id: "fx-remove", version: "1.0.0" }));
      const s = await runtime.start(r);
      await waitFor("healthy", async () => (await healthStatus(runtime, r)) === "healthy");
      expect((await runtime.remove(r)).ok).toBe(true);
      expect((await runtime.remove(r)).ok).toBe(true);
      const i = await runtime.inspect(r);
      expect(!i.ok && i.error.code).toBe("not-found");
      // The process is really gone: the service no longer answers at its address.
      expect(await infoOf(s.ok ? s.value.baseUrl! : "", "fx-remove")).toBeUndefined();
    });

    describe("leaves no helper process behind", () => {
      // A service's own child processes (workers, a shell pipeline's other
      // half) belong to it: when the runtime stops the service, by any route,
      // they stop too, even when they ignore the polite signal.
      async function startWithHelper(runtime: ServiceRuntimePort, fixtures: RuntimeFixtures, id: string, version = "1.0.0") {
        await runtime.install(fixtures.service({ id, version, helper: true }));
        const s = await runtime.start(ref(id, version));
        expect(s.ok).toBe(true);
        const info = await waitFor("service answers with its helper", () => infoOf(s.ok ? s.value.baseUrl! : "", id));
        const helperUrl = info["helperUrl"];
        const helperPid = info["helperPid"];
        expect(typeof helperUrl, "fixture: the service reports its helper").toBe("string");
        expect(typeof helperPid, "fixture: the service reports its helper's pid").toBe("number");
        const helper = { url: helperUrl as string, pid: helperPid as number };
        expect(await helperAnswers(helper.url, helper.pid), "fixture: the helper runs").toBe(true);
        return { baseUrl: s.ok ? s.value.baseUrl! : "", helper };
      }

      const gone = (h: { url: string; pid: number }) => waitFor("helper gone", async () => !(await helperAnswers(h.url, h.pid)), 1000);

      it("after stop", async () => {
        const { runtime, fixtures } = await setup();
        const { helper } = await startWithHelper(runtime, fixtures, "fx-helper-stop");
        expect((await runtime.stop(ref("fx-helper-stop", "1.0.0"))).ok).toBe(true);
        await gone(helper);
      });

      it("after the service exited on its own and is then stopped", async () => {
        const { runtime, fixtures } = await setup();
        const r = ref("fx-helper-exit", "1.0.0");
        const { baseUrl, helper } = await startWithHelper(runtime, fixtures, "fx-helper-exit");
        await post(baseUrl, "/exit");
        await waitFor("exited", async () => {
          const i = await runtime.inspect(r);
          return i.ok && i.value.state === "exited";
        });
        expect((await runtime.stop(r)).ok).toBe(true);
        await gone(helper);
      });

      it("after the service exited on its own and is started again", async () => {
        const { runtime, fixtures } = await setup();
        const r = ref("fx-helper-restart", "1.0.0");
        const { baseUrl, helper } = await startWithHelper(runtime, fixtures, "fx-helper-restart");
        await post(baseUrl, "/exit");
        await waitFor("exited", async () => {
          const i = await runtime.inspect(r);
          return i.ok && i.value.state === "exited";
        });
        expect((await runtime.start(r)).ok).toBe(true);
        await gone(helper);
      });

      it("after update", async () => {
        const { runtime, fixtures } = await setup();
        const { helper } = await startWithHelper(runtime, fixtures, "fx-helper-update");
        const u = await runtime.update(ref("fx-helper-update", "1.0.0"), fixtures.service({ id: "fx-helper-update", version: "2.0.0" }));
        expect(u.ok).toBe(true);
        await gone(helper);
      });

      it("after rollback", async () => {
        const { runtime, fixtures } = await setup();
        await runtime.install(fixtures.service({ id: "fx-helper-rb", version: "1.0.0" }));
        const { helper } = await startWithHelper(runtime, fixtures, "fx-helper-rb", "2.0.0");
        const r = await runtime.rollback(ref("fx-helper-rb", "2.0.0"), ref("fx-helper-rb", "1.0.0"));
        expect(r.ok).toBe(true);
        await gone(helper);
      });

      it("after remove", async () => {
        const { runtime, fixtures } = await setup();
        const { helper } = await startWithHelper(runtime, fixtures, "fx-helper-remove");
        expect((await runtime.remove(ref("fx-helper-remove", "1.0.0"))).ok).toBe(true);
        await gone(helper);
      });

      it("after the runtime shuts down (cleanup)", async () => {
        const under = await setup();
        const { helper } = await startWithHelper(under.runtime, under.fixtures, "fx-helper-close");
        await under.cleanup();
        await gone(helper);
      });

      it("after shutdown, even when the service had already exited", async () => {
        const under = await setup();
        const r = ref("fx-helper-close-exited", "1.0.0");
        const { baseUrl, helper } = await startWithHelper(under.runtime, under.fixtures, "fx-helper-close-exited");
        await post(baseUrl, "/exit");
        await waitFor("exited", async () => {
          const i = await under.runtime.inspect(r);
          return i.ok && i.value.state === "exited";
        });
        await under.cleanup();
        await gone(helper);
      });
    });

    it("never throws, even on nonsense input", async () => {
      const { runtime } = await setup();
      const junk = { serviceId: "", version: "" } as InstanceRef;
      await expect(runtime.inspect(junk)).resolves.toMatchObject({ ok: false });
      await expect(runtime.install({} as ServiceManifest)).resolves.toMatchObject({ ok: false });
    });

    it("reports its own health", async () => {
      const { runtime } = await setup();
      const h = await runtime.health();
      expect(h.status).toBe("healthy");
    });
  });
}
