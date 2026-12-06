// The hub as wired by its composition root: HTTP API, default-deny auth,
// dev sign-in, Service Manager with the process runtime, events over SSE.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DevLoopbackRequestAuth, isLoopback } from "@nova/core/hub/auth";
import { buildHub, type Hub } from "@nova/core/hub/composition-root/build";
import { parseHubConfig } from "@nova/core/hub/composition-root/config";
import { processFixtures as fx } from "../contract/service-runtime/process-fixtures.ts";
import { waitFor } from "../contract/wait.ts";

let dataDir: string;
let hub: Hub | undefined;

const config = (extra: Record<string, unknown> = {}) =>
  parseHubConfig(
    {
      listen: { host: "127.0.0.1", port: 0 },
      dataDir,
      health: { intervalOverrideMs: 100, retryBaseMs: 50, retryMaxMs: 400, startupGraceMs: 3000, gateIntervalMs: 50, updateTimeoutMs: 3000 },
      ...extra,
    },
    process.cwd(),
  );

async function startHub(devAuth: boolean): Promise<Hub> {
  hub = await buildHub(config(), { devAuth, version: "0.1.0-test", log: () => {} });
  await hub.listen();
  return hub;
}

const api = (path: string, init?: RequestInit) => fetch(new URL(path, hub!.url()), init);
const postJson = (path: string, body: unknown) =>
  api(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "nova-hub-"));
});
afterEach(async () => {
  await hub?.close();
  hub = undefined;
  rmSync(dataDir, { recursive: true, force: true });
});

describe("hub sign-in seam", () => {
  it("denies every request by default", async () => {
    await startHub(false);
    for (const [path, method] of [["/health", "GET"], ["/api/services", "GET"], ["/api/services", "POST"], ["/api/events", "GET"]] as const) {
      const res = await api(path, { method });
      expect(res.status).toBe(401);
      const body = (await res.json()) as { error: { code: string } };
      expect(body.error.code).toBe("permission-denied");
    }
  });

  it("refuses --dev-auth when the hub would listen beyond this machine", async () => {
    await expect(buildHub(config({ listen: { host: "0.0.0.0", port: 0 } }), { devAuth: true, log: () => {} })).rejects.toThrow(/loopback/);
  });

  it("dev sign-in accepts only direct loopback requests", async () => {
    const auth = new DevLoopbackRequestAuth({ namespaces: ["system"] });
    const req = (remoteAddress: string, headers: Record<string, string> = {}) => ({ method: "GET", path: "/", headers, remoteAddress });
    expect((await auth.authenticate(req("127.0.0.1"))).ok).toBe(true);
    expect((await auth.authenticate(req("::ffff:127.0.0.1"))).ok).toBe(true);
    expect((await auth.authenticate(req("::1"))).ok).toBe(true);
    expect((await auth.authenticate(req("192.168.1.20"))).ok).toBe(false);
    expect((await auth.authenticate(req("127.0.0.1", { "x-forwarded-for": "203.0.113.9" }))).ok).toBe(false);
    expect(isLoopback(undefined)).toBe(false);
  });

  it("with dev sign-in, a proxied request is still refused", async () => {
    await startHub(true);
    const res = await api("/health", { headers: { forwarded: "for=203.0.113.9" } });
    expect(res.status).toBe(401);
  });
});

describe("hub API", () => {
  it("reports its own health and its components", async () => {
    await startHub(true);
    const res = await api("/health");
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, any>;
    expect(body).toMatchObject({ status: "healthy", version: "0.1.0-test", services: [] });
    expect(Object.keys(body["components"]).sort()).toEqual(["auth", "event-bus", "memory", "runtime", "service-manager"]);
  });

  it("installs a service, lists it, shows it healthy, and streams its health events", async () => {
    await startHub(true);
    const stream = await api("/api/events?types=service.*");
    expect(stream.status).toBe(200);
    expect(stream.headers.get("content-type")).toMatch(/text\/event-stream/);
    const reader = stream.body!.getReader();
    let text = "";
    const pump = (async () => {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) return;
        text += new TextDecoder().decode(value);
      }
    })();

    const created = await postJson("/api/services", fx.service({ id: "demo", version: "1.0.0" }));
    expect(created.status).toBe(201);
    expect(await created.json()).toMatchObject({ serviceId: "demo", state: "running" });

    await waitFor("demo healthy in /health", async () => {
      const h = (await (await api("/health")).json()) as { services: { serviceId: string; health: { status: string } }[] };
      return h.services.find((s) => s.serviceId === "demo")?.health.status === "healthy";
    });
    const list = (await (await api("/api/services")).json()) as { services: { serviceId: string }[] };
    expect(list.services.map((s) => s.serviceId)).toEqual(["demo"]);
    expect(((await (await api("/api/services/demo")).json()) as { active: { version: string } }).active.version).toBe("1.0.0");

    await waitFor("healthy event on the stream", () => text.includes('"current":{"status":"healthy"'));
    expect(text).toContain("event: service.health-changed");

    // Kill the service: health goes red, the event arrives, /health says degraded.
    const i = await hub!.runtime.inspect({ serviceId: "demo", version: "1.0.0" });
    await fetch(new URL("/exit", i.ok ? i.value.baseUrl! : ""), { method: "POST" });
    await waitFor("unhealthy event on the stream", () => text.includes('"previous":"healthy","current":{"status":"unhealthy"'));
    const h = (await (await api("/health")).json()) as { status: string };
    expect(h.status).toBe("degraded");
    await reader.cancel();
    await pump.catch(() => {});
  });

  it("updates and rolls back through the API", async () => {
    await startHub(true);
    await postJson("/api/services", fx.service({ id: "up", version: "1.0.0" }));
    const bad = await postJson("/api/services/up/update", fx.service({ id: "up", version: "2.0.0", unhealthy: true }));
    expect(bad.status).toBe(200);
    expect(await bad.json()).toMatchObject({ outcome: "rolled-back", record: { active: { version: "1.0.0" } } });
    const good = await postJson("/api/services/up/update", fx.service({ id: "up", version: "2.1.0" }));
    expect(await good.json()).toMatchObject({ outcome: "promoted", record: { active: { version: "2.1.0" } } });
    const rb = await api("/api/services/up/rollback", { method: "POST" });
    expect(rb.status).toBe(200);
    expect(await rb.json()).toMatchObject({ active: { version: "1.0.0" } });
  });

  it("answers bad requests with the shared error taxonomy", async () => {
    await startHub(true);
    const notJson = await api("/api/services", { method: "POST", headers: { "content-type": "application/json" }, body: "{oops" });
    expect(notJson.status).toBe(400);
    expect(((await notJson.json()) as { error: { code: string } }).error.code).toBe("invalid-input");
    const invalid = await postJson("/api/services", { id: "x" });
    expect(invalid.status).toBe(400);
    const missing = await api("/api/services/nope");
    expect(missing.status).toBe(404);
    const conflict = await api("/api/services/nope/rollback", { method: "POST" });
    expect(conflict.status).toBe(404);
    const unknown = await api("/nowhere");
    expect(unknown.status).toBe(404);
    const wrongType = await api("/api/services", { method: "POST", headers: { "content-type": "text/plain" }, body: "hi" });
    expect(wrongType.status).toBe(415);
  });
});
