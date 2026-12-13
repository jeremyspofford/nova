// The hub as wired by its composition root: HTTP API, default-deny auth,
// dev sign-in, Service Manager with the process runtime, events over SSE.

import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DevTokenRequestAuth, isLoopback } from "@nova/core/hub/auth";
import { InProcessEventBus } from "@nova/core/hub/event-bus";
import { createHubServer } from "@nova/core/hub/server";
import type { ServiceManagerPort } from "@nova/contracts/ports/service-manager.port";
import { validateEvent } from "@nova/shared/event-validator";
import { baseManifest } from "../contract/service-runtime/suite.ts";
import { buildHub, type Hub } from "@nova/core/hub/composition-root/build";
import { parseHubConfig, runtimeSeats, staleProviderLimits } from "@nova/core/hub/composition-root/config";
import { processFixtures as fx } from "../contract/service-runtime/process-fixtures.ts";
import { waitFor } from "../contract/wait.ts";
import { counter, harness, Pacer, settle, spawnReq, worker } from "../agents/support.ts";
import { ok } from "@nova/contracts/errors/result";
import type { Principal, RequestAuthPort } from "@nova/contracts/ports/request-auth.port";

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

async function startHub(devAuth: boolean, extra: Record<string, unknown> = {}): Promise<Hub> {
  hub = await buildHub(config(extra), { devAuth, version: "0.1.0-test", log: () => {} });
  await hub.listen();
  return hub;
}

/** The hub's API with the dev sign-in token, as the console or curl would call it. */
const api = (path: string, init: RequestInit = {}) =>
  fetch(new URL(path, hub!.url()), {
    ...init,
    headers: { ...(hub?.devToken ? { authorization: `Bearer ${hub.devToken}` } : {}), ...(init.headers as Record<string, string>) },
  });
const postJson = (path: string, body: unknown) =>
  api(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

/**
 * A raw request, so Host and other headers fetch() fixes can be set freely.
 * Resolves with the status and body.
 */
function raw(path: string, options: { method?: string; headers?: Record<string, string>; body?: string }): Promise<{ status: number; body: string }> {
  const url = new URL(hub!.url());
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { host: url.hostname, port: url.port, path, method: options.method ?? "GET", headers: options.headers ?? {} },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (c: string) => (body += c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
      },
    );
    req.on("error", reject);
    req.end(options.body);
  });
}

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

  it("dev sign-in: a random token per start, in a 0600 file, required on every request", async () => {
    await startHub(true);
    const token = hub!.devToken!;
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const file = join(dataDir, "dev-auth-token");
    expect(readFileSync(file, "utf8").trim()).toBe(token);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    const url = hub!.url();
    expect((await fetch(new URL("/health", url))).status).toBe(401);
    expect((await fetch(new URL("/health", url), { headers: { authorization: "Bearer wrong" } })).status).toBe(401);
    expect((await fetch(new URL("/health", url), { headers: { authorization: `Bearer ${token}` } })).status).toBe(200);
    await hub!.close();
    hub = undefined;
    expect(existsSync(file), "the token file goes when the hub stops").toBe(false);
    await startHub(true);
    expect(hub!.devToken).not.toBe(token);
  });

  it("dev sign-in accepts only direct loopback requests", async () => {
    const token = DevTokenRequestAuth.newToken();
    const auth = new DevTokenRequestAuth({ grants: [{ token, id: "dev-owner", namespaces: ["system"] }] });
    const req = (remoteAddress: string, headers: Record<string, string> = {}) => ({
      method: "GET",
      path: "/",
      headers: { authorization: `Bearer ${token}`, ...headers },
      remoteAddress,
    });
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

describe("cross-site requests (review of PR #4: a web page or DNS rebinding must not reach the API)", () => {
  // The attack: any page the owner opens POSTs a manifest whose command runs
  // on this machine. A no-cors Blob POST carries no content type and an
  // evil Origin; DNS rebinding carries an evil Host; a browser marks both
  // Sec-Fetch-Site: cross-site.
  let marker: string;
  const pwn = () => ({
    ...baseManifest("pwn", "1.0.0"),
    run: { process: { command: "/bin/sh", args: ["-c", `touch ${marker}; exec sleep 30`] } },
  });

  beforeEach(() => {
    marker = join(dataDir, "PWNED");
  });

  async function expectNotRun(): Promise<void> {
    await new Promise((r) => setTimeout(r, 300));
    expect(existsSync(marker), "the attacker's command ran").toBe(false);
    const list = (await (await api("/api/services")).json()) as { services: unknown[] };
    expect(list.services).toEqual([]);
  }

  it("the review's no-cors POST (no token, evil Origin, no content type) is refused", async () => {
    await startHub(true);
    const port = new URL(hub!.url()).port;
    const r = await raw("/api/services", {
      method: "POST",
      headers: { host: `127.0.0.1:${port}`, origin: "http://evil.example", "sec-fetch-site": "cross-site" },
      body: JSON.stringify(pwn()),
    });
    expect(r.status).toBeGreaterThanOrEqual(400);
    await expectNotRun();
  });

  it("even with the token: evil Origin, evil Host, Sec-Fetch-Site cross-site, and a missing or wrong content type are each refused", async () => {
    await startHub(true);
    const port = new URL(hub!.url()).port;
    const auth = { authorization: `Bearer ${hub!.devToken}` };
    const json = { "content-type": "application/json" };
    const host = { host: `127.0.0.1:${port}` };
    const body = JSON.stringify(pwn());
    const cases: [string, Record<string, string>, number, string][] = [
      ["evil Origin", { ...auth, ...json, ...host, origin: "http://evil.example" }, 403, "permission-denied"],
      ["null Origin", { ...auth, ...json, ...host, origin: "null" }, 403, "permission-denied"],
      ["evil Host (DNS rebinding)", { ...auth, ...json, host: `evil.example:${port}` }, 421, "permission-denied"],
      ["loopback name on another port", { ...auth, ...json, host: "localhost:1" }, 421, "permission-denied"],
      ["Sec-Fetch-Site cross-site", { ...auth, ...json, ...host, "sec-fetch-site": "cross-site" }, 403, "permission-denied"],
      ["no content type", { ...auth, ...host }, 415, "invalid-input"],
      ["text/plain", { ...auth, ...host, "content-type": "text/plain" }, 415, "invalid-input"],
      ["empty content type", { ...auth, ...host, "content-type": "" }, 415, "invalid-input"],
    ];
    for (const [what, headers, status, code] of cases) {
      const r = await raw("/api/services", { method: "POST", headers, body });
      expect(r.status, what).toBe(status);
      expect((JSON.parse(r.body) as { error: { code: string } }).error.code, what).toBe(code);
    }
    await expectNotRun();
  });

  it("GET routes and the event stream refuse a cross-site caller too", async () => {
    await startHub(true);
    const port = new URL(hub!.url()).port;
    const auth = { authorization: `Bearer ${hub!.devToken}` };
    for (const path of ["/health", "/api/services", "/api/events"]) {
      expect((await raw(path, { headers: { ...auth, host: `evil.example:${port}` } })).status, `${path} evil Host`).toBe(421);
      expect((await raw(path, { headers: { ...auth, host: `localhost:${port}`, origin: "http://evil.example" } })).status, `${path} evil Origin`).toBe(403);
      expect((await raw(path, { headers: { ...auth, host: `localhost:${port}`, "sec-fetch-site": "cross-site" } })).status, `${path} cross-site`).toBe(403);
    }
  });

  it("the console's origin, once allowed in the config, may call the API (CORS preflight answered)", async () => {
    await startHub(true, { allowedOrigins: ["http://localhost:5173"] });
    const port = new URL(hub!.url()).port;
    const pre = await raw("/api/services", {
      method: "OPTIONS",
      headers: {
        host: `127.0.0.1:${port}`,
        origin: "http://localhost:5173",
        "access-control-request-method": "POST",
        "access-control-request-headers": "authorization, content-type",
      },
    });
    expect(pre.status).toBe(204);
    const evilPre = await raw("/api/services", { method: "OPTIONS", headers: { host: `127.0.0.1:${port}`, origin: "http://evil.example" } });
    expect(evilPre.status).toBe(403);
    const res = await api("/api/services", { headers: { origin: "http://localhost:5173", "sec-fetch-site": "same-site" } });
    expect(res.status).toBe(200);
    expect(res.headers.get("access-control-allow-origin")).toBe("http://localhost:5173");
  });

  it("a configured public host name is accepted as Host", async () => {
    await startHub(true, { listen: { host: "127.0.0.1", port: 0, publicHosts: ["nova.example.test"] } });
    const r = await raw("/health", { headers: { authorization: `Bearer ${hub!.devToken}`, host: "nova.example.test" } });
    // Answered (not 421), but the dev token is for this machine's own name only: a forwarder may add no header.
    expect(r.status).toBe(401);
  });
  it("a request target that is no address is a 400, after the guards", async () => {
    await startHub(true);
    for (const target of ["//", "http://["]) {
      expect((await raw(target, {})).status, target).toBe(400);
      expect((await raw(target, { headers: { host: "evil.example" } })).status, target).toBe(421);
    }
  });
});

describe("hub API", () => {
  it("reports its own health and its components", async () => {
    await startHub(true);
    const res = await api("/health");
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, any>;
    expect(body).toMatchObject({ status: "healthy", version: "0.1.0-test", services: [] });
    expect(Object.keys(body["components"]).sort()).toEqual(["agents", "auth", "devices", "event-bus", "memory", "runtime", "seats", "service-manager"]);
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

    await waitFor("healthy event on the stream", () => text.includes('"current":"healthy"'));
    expect(text).toContain("event: service.health-changed");

    // Kill the service: health goes red, the event arrives, /health says degraded.
    const i = await hub!.runtime.inspect({ serviceId: "demo", version: "1.0.0" });
    await fetch(new URL("/exit", i.ok ? i.value.baseUrl! : ""), { method: "POST" });
    await waitFor("unhealthy event on the stream", () => text.includes('"previous":"healthy","current":"unhealthy"'));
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

  it("never shows service environment values, only their names", async () => {
    await startHub(true);
    const secret = "s3cret-api-key-value";
    const created = await postJson("/api/services", fx.service({ id: "envy", version: "1.0.0", env: { GREETING: secret } }));
    expect(created.status).toBe(201);
    const texts = [await created.text(), await (await api("/api/services")).text(), await (await api("/api/services/envy")).text()];
    for (const t of texts) {
      expect(t).not.toContain(secret);
      expect(t).toContain('"GREETING"');
    }
    // The service itself still gets the real value.
    const i = await hub!.runtime.inspect({ serviceId: "envy", version: "1.0.0" });
    const info = await waitFor("info", () =>
      fetch(new URL("/info", i.ok ? i.value.baseUrl! : "")).then((r) => r.json() as Promise<{ greeting: string }>).catch(() => undefined),
    );
    expect(info.greeting).toBe(secret);
  });

  it("answers a bad percent-encoding in the path with invalid-input", async () => {
    await startHub(true);
    const r = await api("/api/services/%E0%A4%A");
    expect(r.status).toBe(400);
    expect(((await r.json()) as { error: { code: string } }).error.code).toBe("invalid-input");
  });

  it("close() during an update's health gate returns promptly and leaves no service process running", async () => {
    await startHub(true, {
      health: { intervalOverrideMs: 100, retryBaseMs: 50, startupGraceMs: 3000, gateIntervalMs: 50, updateTimeoutMs: 30_000 },
    });
    await postJson("/api/services", fx.service({ id: "slow", version: "1.0.0" }));
    const pidOf = async (version: string) => {
      const i = await waitFor(`${version} running`, async () => {
        const r = await hub!.runtime.inspect({ serviceId: "slow", version });
        return r.ok && r.value.state === "running" ? r.value : undefined;
      });
      const info = await waitFor("info", () =>
        fetch(new URL("/info", i.baseUrl!)).then((r) => r.json() as Promise<{ pid: number }>).catch(() => undefined),
      );
      return info.pid;
    };
    const v1 = await pidOf("1.0.0");
    const update = postJson("/api/services/slow/update", fx.service({ id: "slow", version: "2.0.0", unhealthy: true })).catch(() => undefined);
    const v2 = await pidOf("2.0.0");
    const started = Date.now();
    const runtime = hub!.runtime;
    await hub!.close();
    hub = undefined;
    expect(Date.now() - started).toBeLessThan(10_000);
    await update;
    await new Promise((r) => setTimeout(r, 500));
    for (const pid of [v1, v2]) expect(() => process.kill(pid, 0), `pid ${pid} still runs`).toThrow();
    for (const version of ["1.0.0", "2.0.0"]) {
      const i = await runtime.inspect({ serviceId: "slow", version });
      expect(i.ok && i.value.state).not.toBe("running");
    }
    expect((await runtime.start({ serviceId: "slow", version: "1.0.0" })).ok, "nothing starts after close").toBe(false);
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

describe("hub API: background agents", () => {
  async function startWithAgents(devNamespaces: string[] = ["system", "personal"]) {
    const pacer = new Pacer();
    const c = counter("count", pacer);
    hub = await buildHub(config({ devAuthNamespaces: devNamespaces, agents: { machines: [{ id: "hub", maxConcurrent: 2 }] } }), {
      devAuth: true, version: "0.1.0-test", log: () => {}, workers: [c.worker],
    });
    await hub.listen();
    return { pacer, starts: c.starts };
  }
  const spawn = (namespace = "personal", total = 3) =>
    hub!.agents.spawn({
      kind: "worker", worker: "count", goal: `count to ${total}`, input: { total },
      spawnedBy: { kind: "session", ref: "chat-1" }, authority: { approvalTier: 1, namespaces: [namespace] }, budget: { limitCents: 50 },
    });

  it("is behind sign-in like every other route", async () => {
    hub = await buildHub(config(), { devAuth: false, version: "0.1.0-test", log: () => {} });
    await hub.listen();
    expect((await api("/api/agents")).status).toBe(401);
    expect((await postJson("/api/agents/x/stop", {})).status).toBe(401);
  });

  it("lists runs with what they do, elapsed and spend; pause, resume and stop them", async () => {
    const { pacer } = await startWithAgents();
    const a = await spawn();
    const b = await spawn();
    if (!a.ok || !b.ok) throw new Error("spawn failed");
    pacer.release(2);
    await waitFor("one step each", async () => {
      const body = (await (await api("/api/agents")).json()) as { agents: Array<{ spentCents: number }> };
      return body.agents.every((v) => v.spentCents === 1);
    });
    const list = (await (await api("/api/agents")).json()) as { agents: Array<{ run: { id: string; status: string }; doing: string; elapsedMs: number; spentCents: number }> };
    expect(list.agents.map((v) => v.run.id)).toEqual([a.value.id, b.value.id]);
    expect(list.agents[0]).toMatchObject({ doing: "counted 1 of 3", spentCents: 1 });
    expect(typeof list.agents[0]!.elapsedMs).toBe("number");

    const paused = await postJson(`/api/agents/${a.value.id}/pause`, {});
    expect(paused.status).toBe(200);
    expect(((await paused.json()) as { status: string; pauseReason: string })).toMatchObject({ status: "paused", pauseReason: "owner" });
    const stopped = (await (await postJson(`/api/agents/${b.value.id}/stop`, {})).json()) as { status: string };
    expect(stopped.status).toBe("cancelled");
    expect((await postJson(`/api/agents/${b.value.id}/resume`, {})).status).toBe(409);
    expect((await postJson(`/api/agents/${a.value.id}/resume`, {})).status).toBe(200);
    pacer.release(10);
    await waitFor("a finished", async () => ((await (await api(`/api/agents/${a.value.id}`)).json()) as { run: { status: string } }).run.status === "succeeded");
    expect((await api("/api/agents?status=cancelled").then((r) => r.json()) as { agents: unknown[] }).agents).toHaveLength(1);
  });

  it("says with a code why a queued run waits", async () => {
    await startWithAgents();
    for (let i = 0; i < 3; i++) if (!(await spawn()).ok) throw new Error("spawn failed");
    const list = (await (await api("/api/agents?status=queued")).json()) as { agents: Array<{ waiting?: { code: string; machine?: string }; doing: string }> };
    expect(list.agents).toHaveLength(1);
    expect(list.agents[0]!.waiting).toEqual({ code: "machine-full", machine: "hub" });
    expect(list.agents[0]!.doing).toMatch(/free slot on hub/);
  });

  it("refuses an unknown status filter with invalid-input", async () => {
    await startWithAgents();
    const bad = await api("/api/agents?status=running,bogus");
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as { error: { code: string } }).error.code).toBe("invalid-input");
    expect((await api("/api/agents?status=running,queued")).status).toBe(200);
  });

  it("shows only runs in the caller's namespaces", async () => {
    await startWithAgents(["system"]);
    const r = await spawn("personal");
    if (!r.ok) throw r.error;
    const list = (await (await api("/api/agents")).json()) as { agents: unknown[] };
    expect(list.agents).toHaveLength(0);
    expect((await api(`/api/agents/${r.value.id}`)).status).toBe(404);
    expect((await postJson(`/api/agents/${r.value.id}/stop`, {})).status).toBe(404);
  });

  // Root ignores directory permissions: the write cannot be made to fail this way.
  it.skipIf(process.getuid?.() === 0)("answers 503 unavailable when the run files cannot be written, and nothing changes", async () => {
    await startWithAgents();
    const r = await spawn();
    if (!r.ok) throw r.error;
    const runs = join(dataDir, "agents", "runs");
    chmodSync(runs, 0o500);
    try {
      const stop = await postJson(`/api/agents/${r.value.id}/stop`, {});
      expect(stop.status).toBe(503);
      const body = (await stop.json()) as { error: { code: string; message: string } };
      expect(body.error.code).toBe("unavailable");
      expect(body.error.message).not.toContain(dataDir);
      expect(((await (await api(`/api/agents/${r.value.id}`)).json()) as { run: { status: string } }).run.status).toBe("running");
    } finally {
      chmodSync(runs, 0o700);
    }
    expect((await postJson(`/api/agents/${r.value.id}/stop`, {})).status).toBe(200);
  });

  it("reports the agent runtime in /health", async () => {
    await startWithAgents();
    const body = (await (await api("/health")).json()) as { components: Record<string, { status: string }> };
    expect(body.components["agents"]?.status).toBe("healthy");
  });
});

describe("hub API: only the owner controls and answers background runs (fourth review)", () => {
  /** A hub server whose every caller is the given principal kind, over a real agent runtime. */
  async function serve(kind: Principal["kind"]) {
    const h = harness();
    const pacer = new Pacer();
    const asker = worker("asker", async function* (ctx) {
      if (ctx.answers.length === 0) {
        yield { type: "park", question: "Which folder?" };
        return;
      }
      yield { type: "result", summary: "ok" };
    });
    const rt = await h.open({ workers: [counter("count", pacer).worker, asker] });
    const auth: RequestAuthPort = {
      authenticate: async () => ok({ id: `${kind}-1`, kind, via: "test", namespaces: ["personal"] }),
      health: async () => ({ status: "healthy", checkedAt: new Date().toISOString() }),
    };
    const services = { list: async () => ({ ok: true, value: [] }) } as unknown as ServiceManagerPort;
    const server = createHubServer({ services, auth, bus: h.bus, agents: rt, components: {}, version: "test", log: () => {} });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const call = (path: string, method = "GET", body?: unknown) =>
      fetch(base + path, { method, ...(body !== undefined ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}) });
    const close = async () => {
      await new Promise<void>((r) => server.close(() => r()));
      await rt.close();
      rmSync(h.dir, { recursive: true, force: true });
    };
    return { rt, call, close };
  }

  for (const kind of ["user", "service", "device"] as const) {
    it(`a ${kind} principal may read runs in its namespaces but not pause, resume, stop or answer them (403)`, async () => {
      const { rt, call, close } = await serve(kind);
      try {
        const counting = await rt.spawn(spawnReq("count", { input: { total: 3 } }));
        const parked = await rt.spawn(spawnReq("asker"));
        if (!counting.ok || !parked.ok) throw new Error("spawn failed");
        await settle();
        expect((await call("/api/agents")).status).toBe(200);
        expect((await call(`/api/agents/${counting.value.id}`)).status).toBe(200);
        for (const action of ["pause", "resume", "stop"]) {
          const r = await call(`/api/agents/${counting.value.id}/${action}`, "POST", {});
          expect(r.status).toBe(403);
          expect(((await r.json()) as { error: { code: string } }).error.code).toBe("permission-denied");
        }
        const a = await call(`/api/agents/${parked.value.id}/answer`, "POST", { answer: "docs" });
        expect(a.status).toBe(403);
        expect((await rt.get(counting.value.id)).ok && ((await rt.get(counting.value.id)) as { value: { run: { status: string } } }).value.run.status).toBe("running");
        expect(((await rt.get(parked.value.id)) as { value: { run: { status: string } } }).value.run.status).toBe("parked");
      } finally {
        await close();
      }
    });
  }

  it("the owner may pause, resume, stop and answer", async () => {
    const { rt, call, close } = await serve("owner");
    try {
      const counting = await rt.spawn(spawnReq("count", { input: { total: 3 } }));
      const parked = await rt.spawn(spawnReq("asker"));
      if (!counting.ok || !parked.ok) throw new Error("spawn failed");
      await settle();
      expect((await call(`/api/agents/${counting.value.id}/pause`, "POST", {})).status).toBe(200);
      expect((await call(`/api/agents/${counting.value.id}/resume`, "POST", {})).status).toBe(200);
      expect((await call(`/api/agents/${counting.value.id}/stop`, "POST", {})).status).toBe(200);
      expect((await call(`/api/agents/${parked.value.id}/answer`, "POST", { answer: "docs" })).status).toBe(200);
    } finally {
      await close();
    }
  });
});

describe("hub API: a worker's exception text never reaches GET /api/agents/:id (fourth review)", () => {
  it("a worker that throws an error quoting a path: the run's error carries the class only", async () => {
    const thrower = worker("thrower", async function* () {
      yield { type: "progress", note: "reading" };
      throw new Error(`EACCES: permission denied, open '${dataDir}/secret/plan.md'`);
    });
    hub = await buildHub(config({ devAuthNamespaces: ["personal"] }), { devAuth: true, version: "0.1.0-test", log: () => {}, workers: [thrower] });
    await hub.listen();
    const r = await hub.agents.spawn({
      kind: "worker", worker: "thrower", goal: "read the plan", spawnedBy: { kind: "session", ref: "chat-1" },
      authority: { approvalTier: 1, namespaces: ["personal"] }, budget: { limitCents: 10 },
    });
    if (!r.ok) throw r.error;
    await waitFor("failed", async () => ((await (await api(`/api/agents/${r.value.id}`)).json()) as { run: { status: string } }).run.status === "failed");
    const text = await (await api(`/api/agents/${r.value.id}`)).text();
    expect(text).not.toContain(dataDir);
    expect(text).not.toMatch(/secret|EACCES/);
    const list = await (await api("/api/agents")).text();
    expect(list).not.toContain(dataDir);
  });
});

describe("hub config: agents", () => {
  it("defaults to one hub machine and $10/day background pacing", () => {
    const c = parseHubConfig({ dataDir: "/tmp/x" }, "/");
    expect(c.agents).toEqual({ machines: [{ id: "hub", maxConcurrent: 4 }], providerLimits: {}, dailyBackgroundBudgetCents: 1000, overCap: "defer" });
  });

  it("rejects bad agents settings, and the old second seat list", () => {
    expect(() => parseHubConfig({ dataDir: "/tmp/x", agents: { overCap: "maybe", seats: [{ id: "s", provider: "p", machine: "nowhere" }], timeZone: "Mars/Olympus" } }, "/"))
      .toThrow(/agents\.seats is gone: list every seat once under "seats\.list"[\s\S]*overCap[\s\S]*timeZone/);
  });

  it("derives the runtime's seats from the one seat list, adding their machines", () => {
    const c = parseHubConfig({ dataDir: "/tmp/x", seatDriving: { pollWaitMs: 500 } }, "/");
    expect(c.seatDriving).toMatchObject({ pollWaitMs: 500 });
    const derived = runtimeSeats(c.agents, [
      { id: "claude-sub", kind: "subscription", agent: "claude-code", machine: "beelink", name: "Claude", models: ["sonnet"], maxConcurrent: 1 } as never,
      { id: "local-qwen", kind: "local", agent: "ollama", machine: "hub", name: "Qwen", models: ["qwen3"] } as never,
    ]);
    expect(derived.machines).toEqual([{ id: "hub", maxConcurrent: 4 }, { id: "beelink", maxConcurrent: 4 }]);
    expect(derived.seats).toEqual([
      { id: "claude-sub", provider: "claude-code", machine: "beelink", maxConcurrent: 1 },
      { id: "local-qwen", provider: "ollama", machine: "hub" },
    ]);
    expect(() => parseHubConfig({ dataDir: "/tmp/x", seatDriving: { pollWaitMs: 1 } }, "/")).toThrow(/seatDriving\.pollWaitMs/);
  });

  it("names providerLimits keys that match no seat's agent (stale-provider-limit)", () => {
    const c = parseHubConfig({ dataDir: "/tmp/x", agents: { providerLimits: { anthropic: 2, "claude-code": 1 } } }, "/");
    const seats = [{ id: "claude-sub", kind: "subscription", agent: "claude-code", machine: "beelink", name: "Claude", models: ["sonnet"] } as never];
    expect(staleProviderLimits(c.agents, seats)).toEqual(["anthropic"]);
    expect(staleProviderLimits(c.agents, [])).toEqual(["anthropic", "claude-code"]);
  });
});

describe("event stream backpressure", () => {
  it("drops a client that stops reading once its buffer passes the limit, and unsubscribes it", async () => {
    const bus = new InProcessEventBus({ validate: validateEvent });
    const token = DevTokenRequestAuth.newToken();
    const services = { list: async () => ({ ok: true, value: [] }) } as unknown as ServiceManagerPort;
    const server = createHubServer({
      services,
      auth: new DevTokenRequestAuth({ grants: [{ token, id: "dev-owner", namespaces: ["system"] }] }),
      bus,
      components: {},
      version: "test",
      sseMaxBufferBytes: 64 * 1024,
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const port = (server.address() as { port: number }).port;
    try {
      let closed = false;
      const req = httpRequest({ host: "127.0.0.1", port, path: "/api/events", headers: { authorization: `Bearer ${token}` } }, (res) => {
        res.pause(); // a client that never reads
        res.on("close", () => (closed = true));
      });
      req.on("error", () => (closed = true));
      req.end();
      await waitFor("subscribed", () => bus.subscriberCount === 1);
      const event = (i: number) => ({
        specVersion: 1 as const,
        id: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
        type: "service.health-changed" as const,
        time: new Date().toISOString(),
        namespace: "system",
        source: { kind: "service" as const, id: "service-manager" },
        payload: { serviceId: "x".repeat(60), previous: "healthy" as const, current: "unhealthy" as const },
      });
      for (let i = 0; i < 60_000 && bus.subscriberCount > 0; i += 1) {
        await bus.publish(event(i));
        if (i % 1000 === 0) await new Promise((r) => setImmediate(r));
      }
      await waitFor("unsubscribed", () => bus.subscriberCount === 0, 10_000);
      await waitFor("connection closed", () => closed, 10_000);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
    }
  });
});
