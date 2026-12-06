// The hub's /api/memory routes as wired by the composition root: behind
// request auth, scoped to the principal's namespaces, provenance stamped by
// the hub.

import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { LiveMemoryRecord } from "@nova/contracts/schemas/memory-record";
import { buildHub, type Hub } from "@nova/core/hub/composition-root/build";
import { parseHubConfig } from "@nova/core/hub/composition-root/config";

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

  it("is scoped to the principal's namespaces, and provenance cannot be supplied", async () => {
    await startHub();
    const out = await post({ namespace: "client/acme", body: "Acme's VPN uses WireGuard." });
    expect(out.status).toBe(401);
    expect(((await out.json()) as { error: { details: { reason: string } } }).error.details.reason).toBe("namespace");
    const forged = await post({ namespace: "personal", body: "x", provenance: { author: { kind: "agent", id: "someone-else" } } });
    expect(forged.status).toBe(400);
    expect((await api("/api/memory?namespace=client")).status).toBe(401);
    expect((await api("/api/memory/search")).status).toBe(400);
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
