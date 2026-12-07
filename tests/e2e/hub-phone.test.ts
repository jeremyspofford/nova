// Pairing the owner's phone, over HTTP on a real hub (core/hub/server.ts,
// PairedPhoneAuth): the owner at the hub's machine lets it in, it is then the
// owner, and what someone else on the tailnet, a paired machine, the phone
// itself or an old backup can't do.

import { cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { request as httpRequest, type IncomingHttpHeaders, type IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildHub, type Hub } from "@nova/core/hub/composition-root/build";
import { parseHubConfig } from "@nova/core/hub/composition-root/config";
import { carryDeviceUnpairings } from "@nova/core/devices/restore-deletions";
import { newTestDevice, report, signedRequest, type TestDevice } from "../contract/device-registry/suite.ts";

const NAME = "nova.example.ts.net";
/** What `tailscale serve` adds (ipn/ipnlocal/serve.go); it passes the Host on. */
const SERVED = { host: NAME, "x-forwarded-host": NAME, "x-forwarded-proto": "https", "x-forwarded-for": "100.64.0.7", "tailscale-user-login": "owner@example.com" };

let dir: string;
let hub: Hub;
let port: number;
let lines: string[];
const codes: string[] = [];

async function start(devAuth = true, dataDir = join(dir, "data")): Promise<void> {
  const config = parseHubConfig({ listen: { host: "127.0.0.1", port: port || 0, publicHosts: [NAME] }, dataDir, devAuthNamespaces: ["system", "personal"] }, dir);
  hub = await buildHub(config, { devAuth, version: "test", log: (l) => void lines.push(l) });
  port = (await hub.listen()).port;
}
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "nova-phone-"));
  lines = [];
  port = 0;
  codes.length = 0;
  await start();
});
afterEach(async () => {
  await hub.close();
  // Whatever a case did: the code and the dev token are in no log line and no file of the registry.
  const text = lines.join("\n") + readFileSync(join(dir, "data/devices/devices.json"), { encoding: "utf8", flag: "a+" });
  for (const c of codes) for (const s of [c, c.replace("-", "")]) expect(text).not.toContain(s);
  rmSync(dir, { recursive: true, force: true });
});

interface Ask {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
}
const open = (path: string, o: Ask = {}): Promise<IncomingMessage> =>
  new Promise((resolve, reject) => {
    const r = httpRequest({ host: "127.0.0.1", port, path, method: o.method ?? "GET", headers: { ...(o.body !== undefined ? { "content-type": "application/json" } : {}), ...o.headers } }, resolve);
    r.on("error", reject);
    r.end(o.body);
  });
async function ask(path: string, o: Ask = {}): Promise<{ status: number; headers: IncomingHttpHeaders; body: any }> {
  const res = await open(path, o);
  let text = "";
  for await (const c of res) text += String(c);
  return { status: res.statusCode!, headers: res.headers, body: text ? JSON.parse(text) : undefined };
}
const desk = (path: string, o: Ask & { json?: unknown } = {}) =>
  ask(path, { ...o, ...(o.json !== undefined ? { body: JSON.stringify(o.json) } : {}), headers: { authorization: `Bearer ${hub.devToken}`, ...o.headers } });
/** The headers of a request the phone signs and sends through `tailscale serve`. */
const signed = (dev: TestDevice, id: string, method: string, path: string, json?: unknown) => ({
  ...SERVED,
  authorization: signedRequest(dev, `device:${id}`, method, path, json).headers["authorization"] as string,
});
const phone = (dev: TestDevice, id: string, path: string, method = "GET", json?: unknown) =>
  ask(path, { method, headers: signed(dev, id, method, path, json), ...(json !== undefined ? { body: JSON.stringify(json) } : {}) });

async function begin(kind?: "phone"): Promise<{ id: string; code: string; body: any }> {
  const r = await desk("/api/pairings", { method: "POST", ...(kind ? { json: { kind } } : {}) });
  expect(r.status).toBe(201);
  codes.push(r.body.code);
  return { id: r.body.pairing.pairingId, code: r.body.code, body: r.body };
}
const claim = (code: string, dev: TestDevice, o: { kind?: string | undefined; name?: string } = { kind: "phone" }) =>
  ask("/api/device/claim", {
    method: "POST",
    headers: SERVED,
    body: JSON.stringify({ code, publicKey: dev.publicKey, name: o.name ?? "iPhone", platform: { os: "ios", arch: "unknown" }, nonce: "AAAAAAAAAAAAAAAAAAAAAA", ...(o.kind ? { kind: o.kind } : {}) }),
  });
const confirm = (id: string, dev: TestDevice, headers: Record<string, string> = {}) => desk(`/api/pairings/${id}/confirm`, { method: "POST", json: { fingerprint: dev.fingerprint }, headers });
async function pairPhone(name = "iPhone"): Promise<{ dev: TestDevice; id: string }> {
  const dev = newTestDevice();
  const p = await begin("phone");
  expect((await claim(p.code, dev, { kind: "phone", name })).status).toBe(201);
  const c = await confirm(p.id, dev);
  expect(c.status).toBe(200);
  return { dev, id: c.body.deviceId };
}
async function pairMachine(name: string): Promise<{ dev: TestDevice; id: string }> {
  const dev = newTestDevice();
  const p = await begin();
  expect((await claim(p.code, dev, { kind: undefined, name })).status).toBe(201);
  return { dev, id: (await confirm(p.id, dev)).body.deviceId };
}

describe("a paired phone", () => {
  it("is the owner: reads, writes, streams, through `tailscale serve`", async () => {
    const { dev, id } = await pairPhone();
    expect((await phone(dev, id, "/api/sessions")).status).toBe(200);
    expect((await phone(dev, id, "/health")).status).toBe(200);
    const w = await phone(dev, id, "/api/memory", "POST", { namespace: "personal", body: "Milk on Friday." });
    expect(w.status).toBe(201);
    expect(w.body.provenance.author).toEqual({ kind: "owner", id });
    const found = await phone(dev, id, `/api/memory/search?q=${encodeURIComponent("Friday's")}&namespace=personal`);
    expect(found.status).toBe(200);
    const events = await open("/api/events?types=device.*", { headers: signed(dev, id, "GET", "/api/events?types=device.*") });
    expect(events.statusCode).toBe(200);
    expect(events.headers["content-type"]).toContain("text/event-stream");
    events.destroy();
    expect((await desk("/api/devices")).body.devices).toMatchObject([{ deviceId: id, kind: "phone", name: "iPhone", lastSeenAt: expect.any(String) }]);
  });

  it("stays in across hub restarts, with or without the dev sign-in; the dev token does not", async () => {
    const { dev, id } = await pairPhone();
    const old = hub.devToken!;
    await hub.close();
    await start();
    expect((await phone(dev, id, "/api/sessions")).status).toBe(200);
    expect((await ask("/api/sessions", { headers: { authorization: `Bearer ${old}` } })).status).toBe(401);
    await hub.close();
    await start(false);
    expect((await phone(dev, id, "/api/sessions")).status).toBe(200);
    expect((await ask("/api/sessions")).status).toBe(401);
  });

  it("the hub keeps nothing that signs in: only its public key", async () => {
    const { dev, id } = await pairPhone();
    await phone(dev, id, "/api/sessions");
    const file = JSON.parse(readFileSync(join(dir, "data/devices/devices.json"), "utf8"));
    expect(Object.keys(file.devices[0]).sort()).toEqual(["deviceId", "fingerprint", "health", "kind", "name", "pairedAt", "platform", "presence", "publicKey"].sort());
  });

  it("a request is good once, as it was signed: no replay, no other address, method or body", async () => {
    const { dev, id } = await pairPhone();
    const json = { namespace: "personal", body: "Once." };
    const headers = signed(dev, id, "POST", "/api/memory", json);
    const send = () => ask("/api/memory", { method: "POST", headers, body: JSON.stringify(json) });
    expect((await send()).status).toBe(201);
    const again = await send();
    expect(again.status).toBe(401);
    expect(again.body.refusal.reason).toBe("replay");
    for (const [path, o] of [
      ["/api/memory?x=1", { method: "POST", body: JSON.stringify(json) }],
      ["/api/memory", { method: "POST", body: JSON.stringify({ ...json, body: "Twice." }) }],
      ["/api/memory", { method: "GET" }],
    ] as const) {
      const r = await ask(path, { ...o, headers: signed(dev, id, "POST", "/api/memory", json) });
      expect(r.status).toBe(401);
      expect(r.body.refusal.reason).toBe("bad-signature");
    }
    expect((await phone(dev, id, "/api/memory")).body.records).toHaveLength(1);
  });

  it("a wrong clock is told the hub's time, not that it was removed", async () => {
    const { dev, id } = await pairPhone();
    const r = await ask("/api/sessions", { headers: { ...SERVED, authorization: signedRequest(dev, `device:${id}`, "GET", "/api/sessions", undefined, { ts: Date.now() - 600_000 }).headers["authorization"] as string } });
    expect(r.body.refusal).toMatchObject({ reason: "clock-skew", hubTime: expect.any(String) });
  });

  it("another site, another name and the public internet get nothing, whatever they carry", async () => {
    const { dev, id } = await pairPhone();
    const good = () => signed(dev, id, "GET", "/api/sessions");
    expect((await ask("/api/sessions", { headers: { ...good(), origin: "https://evil.example" } })).status).toBe(403);
    expect((await ask("/api/sessions", { headers: { ...good(), "sec-fetch-site": "cross-site" } })).status).toBe(403);
    expect((await ask("/api/sessions", { headers: { ...good(), host: "evil.example" } })).status).toBe(421);
    expect((await ask("/api/sessions", { headers: { ...good(), "tailscale-funnel-request": "?1" } })).status).toBe(403);
    // Nothing a browser sends by itself signs anyone in.
    const r = await ask("/api/sessions", { headers: { ...SERVED, cookie: "a=b" } });
    expect(r.status).toBe(401);
    expect(r.headers["set-cookie"]).toBeUndefined();
  });
});

describe("removing a phone", () => {
  it("locks it out at once, the streams it has open too; another phone's stay", async () => {
    const a = await pairPhone();
    const b = await pairPhone("Old iPhone");
    const streamOf = (p: { dev: TestDevice; id: string }) => open("/api/events", { headers: signed(p.dev, p.id, "GET", "/api/events") });
    const [mine, others] = [await streamOf(a), await streamOf(b)];
    let othersOpen = true;
    others.on("close", () => (othersOpen = false)).resume();
    const cut = new Promise<void>((done) => mine.on("close", done).on("error", () => {}).resume());
    expect((await desk(`/api/devices/${a.id}/unpair`, { method: "POST" })).status).toBe(200);
    await cut;
    const r = await phone(a.dev, a.id, "/api/sessions");
    expect(r.status).toBe(401);
    expect(r.body.refusal.reason).toBe("unknown-device");
    expect(othersOpen).toBe(true);
    expect((await phone(b.dev, b.id, "/api/sessions")).status).toBe(200);
    others.destroy();
    await hub.close();
    await start();
    expect((await phone(a.dev, a.id, "/api/sessions")).status).toBe(401);
  });

  it("holds when a backup from before is put back", async () => {
    const { dev, id } = await pairPhone();
    await phone(dev, id, "/api/sessions");
    const before = join(dir, "backup");
    cpSync(join(dir, "data/devices"), before, { recursive: true });
    await desk(`/api/devices/${id}/unpair`, { method: "POST" });
    await hub.close();
    expect(await carryDeviceUnpairings([join(dir, "data/devices")], before)).toBe(1);
    rmSync(join(dir, "data/devices"), { recursive: true });
    cpSync(before, join(dir, "data/devices"), { recursive: true });
    await start();
    expect((await phone(dev, id, "/api/sessions")).status).toBe(401);
    expect((await desk("/api/devices")).body.devices).toEqual([]);
  });

  it("the phone can take itself off", async () => {
    const { dev, id } = await pairPhone();
    expect((await phone(dev, id, "/api/device/unpair", "POST")).status).toBe(200);
    expect((await phone(dev, id, "/api/sessions")).status).toBe(401);
  });
});

describe("only the owner, at the hub's machine, lets a phone in", () => {
  it("knowing the code is not enough: until the desk confirms, the phone has nothing", async () => {
    const p = await begin("phone");
    const dev = newTestDevice();
    const c = await claim(p.code, dev);
    expect(c.status).toBe(201);
    for (const key of [`pairing:${p.id}`, `device:${p.id}`]) {
      for (const [method, path] of [["GET", "/api/sessions"], ["POST", `/api/pairings/${p.id}/confirm`]] as const) {
        const headers = { ...SERVED, authorization: signedRequest(dev, key, method, path, undefined).headers["authorization"] as string };
        expect((await ask(path, { method, headers })).status, `${key} ${path}`).toBe(401);
      }
    }
    expect((await desk("/api/devices")).body.devices).toEqual([]);
  });

  it("not through a proxy or a forwarder, even with the dev token", async () => {
    const p = await begin("phone");
    const dev = newTestDevice();
    await claim(p.code, dev);
    const forms: Record<string, string>[] = [SERVED, { host: NAME }, { "x-forwarded-for": "100.64.0.7" }, { "tailscale-user-login": "x" }, { forwarded: "for=1.2.3.4" }, { "x-real-ip": "1.2.3.4" }, { via: "1.1 proxy" }];
    for (const h of forms) {
      expect((await desk("/api/pairings", { method: "POST", json: { kind: "phone" }, headers: h })).status, JSON.stringify(h)).toBe(401);
      expect((await confirm(p.id, dev, h)).status, JSON.stringify(h)).toBe(401);
    }
    expect((await confirm(p.id, dev)).status).toBe(200);
  });

  it("not a phone that is already in: it can't add, confirm, list or remove devices, even itself by that way", async () => {
    const { dev, id } = await pairPhone();
    const p = await begin("phone");
    const other = newTestDevice();
    await claim(p.code, other);
    const tries: [string, string, unknown?][] = [
      ["POST", "/api/pairings", { kind: "phone" }],
      ["POST", "/api/pairings"],
      ["GET", "/api/pairings"],
      ["POST", `/api/pairings/${p.id}/confirm`, { fingerprint: other.fingerprint }],
      ["POST", `/api/pairings/${p.id}/cancel`],
      ["GET", "/api/devices"],
      ["POST", `/api/devices/${id}/unpair`],
    ];
    for (const [method, path, json] of tries) {
      expect((await phone(dev, id, path, method, json)).status, `${method} ${path}`).toBe(403);
      // Nor when it reaches the hub with no trace of a proxy.
      const headers = { authorization: signedRequest(dev, `device:${id}`, method, path, json).headers["authorization"] as string };
      expect((await ask(path, { method, headers, ...(json ? { body: JSON.stringify(json) } : {}) })).status, `${method} ${path}`).toBe(403);
    }
    expect((await confirm(p.id, other)).status).toBe(200);
  });

  it("an overheard code: whoever claims first is who the desk sees, and 'it doesn't match' ends it", async () => {
    const p = await begin("phone");
    const thief = newTestDevice();
    const mine = newTestDevice();
    expect((await claim(p.code, thief, { kind: "phone", name: "iPhone" })).status).toBe(201);
    expect((await claim(p.code, mine)).status).toBe(403);
    // Confirming with the phone's own fingerprint cancels: the keys differ.
    expect((await confirm(p.id, mine)).status).toBe(409);
    expect((await confirm(p.id, thief)).status).toBe(409);
    expect((await desk("/api/devices")).body.devices).toEqual([]);
  });

  it("two codes at once: the newer is the only one", async () => {
    const one = await begin("phone");
    const two = await begin("phone");
    expect((await claim(one.code, newTestDevice())).status).toBe(403);
    expect((await desk(`/api/pairings/${one.id}`)).body.state).toBe("cancelled");
    expect((await claim(two.code, newTestDevice())).status).toBe(201);
  });

  it("a flood of wrong codes neither gets in nor keeps the owner's phone out", async () => {
    const p = await begin("phone");
    for (let i = 0; i < 60; i++) expect((await claim(`${String(i).padStart(4, "0")}-XXXX`, newTestDevice())).status).toBe(403);
    expect(lines.filter((l) => l.includes("wrong or spent code"))).toHaveLength(1);
    expect((await claim(p.code, newTestDevice())).status).toBe(201);
  });

  it("the desk is given the addresses a phone can open, and a kind it knows", async () => {
    expect((await begin("phone")).body.addresses).toEqual([`https://${NAME}/`]);
    expect((await desk("/api/pairings", { method: "POST", json: { kind: "tablet" } })).status).toBe(400);
  });
});

describe("a paired machine (novad)", () => {
  it("gains none of the owner's powers, and works as before", async () => {
    const { dev, id } = await pairMachine("dell");
    for (const [method, path] of [["GET", "/api/sessions"], ["GET", "/api/memory"], ["GET", "/health"], ["GET", "/api/devices"], ["POST", "/api/pairings"]] as const) {
      expect((await phone(dev, id, path, method)).status, path).toBe(401);
    }
    expect((await phone(dev, id, "/api/device/heartbeat", "POST", report())).status).toBe(200);
  });

  it("can't use a phone's code, nor a phone a machine's", async () => {
    const p = await begin("phone");
    expect((await claim(p.code, newTestDevice(), { kind: undefined })).status).toBe(403);
    const m = await begin();
    expect((await claim(m.code, newTestDevice())).status).toBe(403);
  });

  it("a phone that calls itself one is still a phone: no reports, no seats", async () => {
    const { dev, id } = await pairPhone("dell");
    for (const path of ["/api/device/heartbeat", "/api/device/seats/poll", "/api/device/seats/events"]) {
      expect((await phone(dev, id, path, "POST", report())).status, path).toBe(403);
    }
  });
});
