// The hub's /api/memory routes as wired by the composition root: behind
// request auth, scoped to the principal's namespaces, provenance stamped by
// the hub.

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { LiveMemoryRecord } from "@nova/contracts/schemas/memory-record";
import { buildHub, type Hub } from "@nova/core/hub/composition-root/build";
import { parseHubConfig } from "@nova/core/hub/composition-root/config";
import { stampProvenance } from "@nova/core/hub/server";

let dataDir: string;
let hub: Hub | undefined;

async function startHub(devAuth = true, extra: Record<string, unknown> = {}): Promise<Hub> {
  const config = parseHubConfig({ listen: { host: "127.0.0.1", port: 0 }, dataDir, devAuthNamespaces: ["system", "personal"], memory: { device: "beelink" }, ...extra }, process.cwd());
  hub = await buildHub(config, { devAuth, version: "0.1.0-test", log: () => {} });
  await hub.listen();
  return hub;
}

const api = (path: string, init: RequestInit = {}) =>
  fetch(new URL(path, hub!.url()), {
    ...init,
    headers: { ...(hub?.devToken ? { authorization: `Bearer ${hub.devToken}` } : {}), ...(init.headers as Record<string, string>) },
  });
const post = (body: unknown) => api("/api/memory", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "nova-hub-memory-"));
});
afterEach(async () => {
  await hub?.close();
  hub = undefined;
  rmSync(dataDir, { recursive: true, force: true });
});

describe("hub memory API", () => {
  it("is behind sign-in", async () => {
    await startHub(false);
    for (const [path, method] of [["/api/memory", "GET"], ["/api/memory", "POST"], ["/api/memory/search?q=x", "GET"], ["/api/memory/m-1", "DELETE"]] as const) {
      expect((await api(path, { method })).status).toBe(401);
    }
  });

  it("write, search, hand-edit, delete: the whole round trip", async () => {
    await startHub();
    const a = await post({ namespace: "personal", title: "The Dell is tailnet node 8950", tags: ["hardware"], body: "The Dell XPS 8960 is tailnet node 8950." });
    expect(a.status).toBe(201);
    const dell = (await a.json()) as LiveMemoryRecord;
    expect(dell.provenance).toMatchObject({ source: { kind: "owner-edit", ref: "hub-api" }, namespace: "personal", author: { kind: "owner", id: "dev-owner" } });
    const b = (await (await post({ namespace: "personal", title: "Beelink is the always-on hub", body: "The Beelink mini PC is the always-on hub." })).json()) as LiveMemoryRecord;

    const search = (await (await api("/api/memory/search?q=tailnet")).json()) as { hits: { record: { id: string } }[] };
    expect(search.hits.map((h) => h.record.id)).toEqual([dell.id]);

    const file = join(dataDir, "memory", "personal", dell.path);
    writeFileSync(file, readFileSync(file, "utf8").replace("8950.", "8950. It sits under the desk."));
    const edited = (await (await api("/api/memory/search?q=under%20the%20desk")).json()) as { hits: { record: { id: string } }[] };
    expect(edited.hits.map((h) => h.record.id)).toEqual([dell.id]);

    const del = await api(`/api/memory/${b.id}`, { method: "DELETE" });
    expect(del.status).toBe(200);
    expect(((await del.json()) as { deletion: { state: string } }).deletion.state).toBe("deleted");
    expect((await api(`/api/memory/${b.id}`)).status).toBe(404);
    expect(existsSync(join(dataDir, "memory", "personal", b.path))).toBe(false);
    const after = (await (await api("/api/memory/search?q=Beelink")).json()) as { hits: unknown[] };
    expect(after.hits).toEqual([]);
    const list = (await (await api("/api/memory")).json()) as { records: { id: string }[] };
    expect(list.records.map((r) => r.id)).toEqual([dell.id]);
  });

  it("ids are per namespace: an id held by two reachable namespaces is a 409 until ?namespace= names one", async () => {
    const put = (ns: string, body: string) => {
      const dir = join(dataDir, "memory", ns, "2026", "12");
      mkdirSync(dir, { recursive: true });
      const prov = { source: { kind: "owner-edit", ref: "hub-api" }, createdAt: "2026-12-05T14:03:00Z", namespace: ns, author: { kind: "owner", id: "dev-owner" } };
      writeFileSync(join(dir, "pin.md"), `---\nid: pin\nprovenance: ${JSON.stringify(prov)}\n---\n\n${body}\n`);
      return join(dir, "pin.md");
    };
    const mine = put("personal", "PARENTPIN");
    const kids = put("personal/kids", "KIDSPIN");
    await startHub();
    expect((await api("/api/memory/pin")).status).toBe(409);
    const k = await api("/api/memory/pin?namespace=personal/kids");
    expect(k.status).toBe(200);
    expect(((await k.json()) as LiveMemoryRecord).body).toContain("KIDSPIN");
    expect((await api("/api/memory/pin?namespace=client")).status).toBe(403);
    expect((await api("/api/memory/pin", { method: "DELETE" })).status).toBe(409);
    expect(existsSync(mine) && existsSync(kids)).toBe(true);
    const del = await api("/api/memory/pin?namespace=personal", { method: "DELETE" });
    expect(del.status).toBe(200);
    expect(existsSync(mine)).toBe(false);
    expect(existsSync(kids)).toBe(true);
    expect((await api("/api/memory/pin")).status).toBe(200);
  });

  it("is scoped to the principal's namespaces, and provenance cannot be supplied", async () => {
    await startHub();
    const out = await post({ namespace: "client/acme", body: "Acme's VPN uses WireGuard." });
    expect(out.status).toBe(403);
    expect(((await out.json()) as { error: { details: { reason: string } } }).error.details.reason).toBe("namespace");
    const forged = await post({ namespace: "personal", body: "x", provenance: { author: { kind: "agent", id: "someone-else" } } });
    expect(forged.status).toBe(400);
    expect((await api("/api/memory?namespace=client")).status).toBe(403);
    expect((await api("/api/memory/search")).status).toBe(400);
  });

  it("the hub stamps provenance: a caller cannot claim a source, only an observedAt that is not in the future", async () => {
    await startHub();
    const claimed = await post({ namespace: "personal", body: "x", source: { kind: "agent-run", ref: "run-123" } });
    expect(claimed.status).toBe(400);
    const future = await post({ namespace: "personal", body: "x", observedAt: new Date(Date.now() + 24 * 3600_000).toISOString() });
    expect(future.status).toBe(400);
    const bad = await post({ namespace: "personal", body: "x", observedAt: "last tuesday" });
    expect(bad.status).toBe(400);
    const ok = await post({ namespace: "personal", body: "An email from last year.", observedAt: "2025-03-01T09:00:00Z" });
    expect(ok.status).toBe(201);
    const rec = (await ok.json()) as LiveMemoryRecord;
    expect(rec.provenance).toMatchObject({ source: { kind: "owner-edit", ref: "hub-api" }, observedAt: "2025-03-01T09:00:00Z", author: { kind: "owner", id: "dev-owner" } });
  });

  it("the stamped source kind follows who is signed in", () => {
    const now = new Date("2026-12-06T12:00:00Z");
    const p = (kind: "owner" | "device" | "service") => stampProvenance({ kind, id: `${kind}-1`, via: "test", namespaces: ["personal"] }, "personal", undefined, now);
    expect(p("owner").source).toEqual({ kind: "owner-edit", ref: "hub-api" });
    expect(p("device").source).toEqual({ kind: "capture", ref: "hub-api" });
    expect(p("service").source).toEqual({ kind: "connector", ref: "hub-api" });
    expect(p("device")).toMatchObject({ createdAt: "2026-12-06T12:00:00.000Z", namespace: "personal", author: { kind: "device", id: "device-1" } });
  });

  it("an update keeps the original provenance, records the edit, merges omitted fields and clears null ones", async () => {
    await startHub();
    const a = (await (await post({ namespace: "personal", title: "Flight", tags: ["travel"], body: "Flight on 3 March", observedAt: "2025-03-01T09:00:00Z" })).json()) as LiveMemoryRecord;
    const u = await post({ id: a.id, namespace: "personal", body: "Flight on 4 March" });
    expect(u.status).toBe(200);
    const up = (await u.json()) as LiveMemoryRecord;
    expect(up.provenance).toEqual(a.provenance);
    expect(up.title).toBe("Flight");
    expect(up.tags).toEqual(["travel"]);
    expect(up.lastEdit).toMatchObject({ author: { kind: "owner", id: "dev-owner" }, source: { kind: "owner-edit", ref: "hub-api" } });
    const c = (await (await post({ id: a.id, namespace: "personal", body: "Flight", title: null, tags: null, observedAt: null })).json()) as LiveMemoryRecord;
    expect([c.title, c.tags, c.provenance.observedAt, c.provenance.createdAt]).toEqual([undefined, undefined, undefined, a.provenance.createdAt]);
  });

  it("an update with a stale expectedContentSha256 is a 409 and leaves a hand edit alone", async () => {
    await startHub();
    const a = (await (await post({ namespace: "personal", body: "original" })).json()) as LiveMemoryRecord;
    const file = join(dataDir, "memory", "personal", a.path);
    writeFileSync(file, readFileSync(file, "utf8").replace("original", "hand edited"));
    const stale = await post({ id: a.id, namespace: "personal", body: "from the api", expectedContentSha256: a.contentSha256 });
    expect(stale.status).toBe(409);
    expect(readFileSync(file, "utf8")).toContain("hand edited");
  });

  it("the console's allowed origin may delete (DELETE is in the CORS preflight answer)", async () => {
    await startHub(true, { allowedOrigins: ["http://localhost:5173"] });
    const pre = await api("/api/memory/m-1", {
      method: "OPTIONS",
      headers: { origin: "http://localhost:5173", "access-control-request-method": "DELETE", "access-control-request-headers": "authorization" },
    });
    expect(pre.status).toBe(204);
    expect(pre.headers.get("access-control-allow-methods")).toContain("DELETE");
  });
});
