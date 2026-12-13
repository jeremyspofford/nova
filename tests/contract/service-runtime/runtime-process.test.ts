import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_PORT_RANGE, ProcessRuntime } from "@nova/adapter-runtime-process/process-runtime";
import type { ServiceManifest } from "@nova/contracts/schemas/service-manifest";
import { waitFor } from "../wait.ts";
import { processFixtures } from "./process-fixtures.ts";
import { baseManifest, serviceRuntimeContract } from "./suite.ts";

serviceRuntimeContract("process (adapters/runtime-process)", async () => {
  const runtime = new ProcessRuntime({ stopGraceMs: 2000 });
  return { runtime, fixtures: processFixtures, cleanup: () => runtime.close() };
});

describe("process runtime specifics", () => {
  let runtime: ProcessRuntime | undefined;
  let dir: string | undefined;
  let blocker: Server | undefined;
  afterEach(async () => {
    await runtime?.close();
    if (dir) rmSync(dir, { recursive: true, force: true });
    await new Promise<void>((r) => (blocker ? blocker.close(() => r()) : r()));
    runtime = undefined;
    dir = undefined;
    blocker = undefined;
  });

  /** Holds a port in the default range that the kernel would not hand out on its own. */
  async function holdPort(): Promise<number> {
    for (let port = DEFAULT_PORT_RANGE.to; port >= DEFAULT_PORT_RANGE.from; port--) {
      const srv = createServer();
      const held = await new Promise<boolean>((done) => {
        srv.once("error", () => done(false));
        srv.listen(port, "127.0.0.1", () => done(true));
      });
      if (held) {
        blocker = srv;
        return port;
      }
    }
    throw new Error("no port to hold");
  }

  const portOf = (baseUrl: string | undefined) => Number(new URL(baseUrl ?? "").port);

  it("gives services ports from its own range, outside the kernel's ephemeral range", async () => {
    // A port from the kernel's range (what binding port 0 gives) can go to any
    // other process's listen(0) or outgoing connection between the runtime
    // releasing it and the service binding it.
    runtime = new ProcessRuntime();
    await runtime.install(processFixtures.service({ id: "fx-port", version: "1.0.0" }));
    const s = await runtime.start({ serviceId: "fx-port", version: "1.0.0" });
    const port = portOf(s.ok ? s.value.baseUrl : undefined);
    expect(port).toBeGreaterThanOrEqual(DEFAULT_PORT_RANGE.from);
    expect(port).toBeLessThanOrEqual(DEFAULT_PORT_RANGE.to);
    let kernel: number[] | undefined;
    try {
      kernel = readFileSync("/proc/sys/net/ipv4/ip_local_port_range", "utf8").trim().split(/\s+/).map(Number);
    } catch {
      kernel = undefined; // not Linux
    }
    const swallowed = kernel && kernel[0]! <= DEFAULT_PORT_RANGE.from && DEFAULT_PORT_RANGE.to <= kernel[1]!;
    if (kernel && !swallowed) expect(port < kernel[0]! || port > kernel[1]!).toBe(true);
  });

  it("skips a port in its range that another process holds, and is unavailable when none is left", async () => {
    const taken = await holdPort();
    runtime = new ProcessRuntime({ portRange: { from: taken, to: taken } });
    await runtime.install(processFixtures.service({ id: "fx-noport", version: "1.0.0" }));
    const none = await runtime.start({ serviceId: "fx-noport", version: "1.0.0" });
    expect(!none.ok && none.error.code).toBe("unavailable");
    await runtime.close();

    runtime = new ProcessRuntime({ portRange: { from: taken - 1, to: taken } });
    await runtime.install(processFixtures.service({ id: "fx-noport", version: "1.0.0" }));
    const s = await runtime.start({ serviceId: "fx-noport", version: "1.0.0" });
    expect(portOf(s.ok ? s.value.baseUrl : undefined)).toBe(taken - 1);
  });

  it("does not give two of its own instances the same port", async () => {
    const taken = await holdPort();
    runtime = new ProcessRuntime({ portRange: { from: taken - 2, to: taken } });
    for (const id of ["fx-pa", "fx-pb"]) await runtime.install(processFixtures.service({ id, version: "1.0.0" }));
    const a = await runtime.start({ serviceId: "fx-pa", version: "1.0.0" });
    // fx-pa may not have bound its port yet; the runtime must not hand it out again regardless.
    const b = await runtime.start({ serviceId: "fx-pb", version: "1.0.0" });
    const ports = [portOf(a.ok ? a.value.baseUrl : undefined), portOf(b.ok ? b.value.baseUrl : undefined)].sort();
    expect(ports).toEqual([taken - 2, taken - 1]);
  });

  it("rejects a port range that is not one", () => {
    expect(() => new ProcessRuntime({ portRange: { from: 3000, to: 2000 } })).toThrow(RangeError);
    expect(() => new ProcessRuntime({ portRange: { from: 0, to: 2000 } })).toThrow(RangeError);
    expect(() => new ProcessRuntime({ portRange: { from: 1, to: 70000 } })).toThrow(RangeError);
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
