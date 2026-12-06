import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ProcessRuntime } from "@nova/adapter-runtime-process/process-runtime";
import type { ServiceManifest } from "@nova/contracts/schemas/service-manifest";
import { waitFor } from "../wait.ts";
import { baseManifest, serviceRuntimeContract, type FixtureOptions, type RuntimeFixtures } from "./suite.ts";

const SERVICE = join(import.meta.dirname, "../../fixtures/services/http-service.ts");

export const processFixtures: RuntimeFixtures = {
  service: (o: FixtureOptions): ServiceManifest => ({
    ...baseManifest(o.id, o.version),
    run: {
      process: {
        command: process.execPath,
        args: [SERVICE, ...(o.unhealthy ? ["--unhealthy"] : [])],
        ...(o.env ? { env: o.env } : {}),
      },
    },
  }),
  unstartable: (o: FixtureOptions): ServiceManifest => ({
    ...baseManifest(o.id, o.version),
    run: { process: { command: "/nonexistent/nova-no-such-command" } },
  }),
  unrunnable: (o: FixtureOptions): ServiceManifest => baseManifest(o.id, o.version),
};

serviceRuntimeContract("process (adapters/runtime-process)", async () => {
  const runtime = new ProcessRuntime({ stopGraceMs: 2000 });
  return { runtime, fixtures: processFixtures, cleanup: () => runtime.close() };
});

describe("process runtime specifics", () => {
  let runtime: ProcessRuntime | undefined;
  let dir: string | undefined;
  afterEach(async () => {
    await runtime?.close();
    if (dir) rmSync(dir, { recursive: true, force: true });
    runtime = undefined;
    dir = undefined;
  });

  it("does not pass the hub's environment through to a service, only PATH", async () => {
    process.env["NOVA_TEST_SECRET"] = "hunter2-should-not-leak";
    try {
      runtime = new ProcessRuntime();
      const ref = { serviceId: "fx-env", version: "1.0.0" };
      await runtime.install(processFixtures.service({ id: "fx-env", version: "1.0.0" }));
      const s = await runtime.start(ref);
      const info = await waitFor("info", () =>
        fetch(new URL("/info", s.ok ? s.value.baseUrl! : "")).then((r) => r.json() as Promise<Record<string, unknown>>).catch(() => undefined),
      );
      expect(info["inheritedSecret"]).toBeNull();
    } finally {
      delete process.env["NOVA_TEST_SECRET"];
    }
  });

  it("writes service output to the log dir when one is set", async () => {
    dir = mkdtempSync(join(tmpdir(), "nova-runtime-log-"));
    runtime = new ProcessRuntime({ logDir: dir });
    const manifest: ServiceManifest = {
      ...baseManifest("fx-log", "1.0.0"),
      run: { process: { command: process.execPath, args: ["-e", "console.log('hello from fx-log')"] } },
    };
    await runtime.install(manifest);
    await runtime.start({ serviceId: "fx-log", version: "1.0.0" });
    const log = join(dir, "fx-log@1.0.0.log");
    await waitFor("log line", () => {
      try {
        return readFileSync(log, "utf8").includes("hello from fx-log");
      } catch {
        return false;
      }
    });
  });

  it("forces a service that ignores SIGTERM to stop after the grace period", async () => {
    runtime = new ProcessRuntime({ stopGraceMs: 200 });
    const manifest: ServiceManifest = {
      ...baseManifest("fx-stubborn", "1.0.0"),
      run: { process: { command: process.execPath, args: ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"] } },
    };
    const ref = { serviceId: "fx-stubborn", version: "1.0.0" };
    await runtime.install(manifest);
    await runtime.start(ref);
    await new Promise((r) => setTimeout(r, 100));
    const started = Date.now();
    const s = await runtime.stop(ref);
    expect(s.ok && s.value.state).toBe("installed");
    expect(Date.now() - started).toBeGreaterThanOrEqual(150);
  });
});
