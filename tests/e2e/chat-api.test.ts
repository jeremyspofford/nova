// The hub's chat and seat routes as wired by the composition root, with no
// LLM provider configured (none exists in this build): sessions, the honest
// "no model seat is connected yet" answer, seat reasons, real deletion.

import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildHub, type Hub } from "@nova/core/hub/composition-root/build";
import { loadHubConfig, parseHubConfig } from "@nova/core/hub/composition-root/config";

let dataDir: string;
let hub: Hub | undefined;

const devSeats = loadHubConfig(join(import.meta.dirname, "../../core/hub/composition-root/hub.dev.json"));

async function startHub(devAuth = true): Promise<Hub> {
  const raw = JSON.parse(readFileSync(join(import.meta.dirname, "../../core/hub/composition-root/hub.dev.json"), "utf8")) as Record<string, unknown>;
  const config = parseHubConfig({ ...raw, listen: { host: "127.0.0.1", port: 0 }, dataDir, memory: { device: "beelink" } }, process.cwd());
  hub = await buildHub(config, { devAuth, version: "0.1.0-test", log: () => {} });
  await hub.listen();
  return hub;
}

/** The hub's API with the dev sign-in token, as the console would call it. */
const api = (path: string, init: RequestInit = {}) =>
  fetch(new URL(path, hub!.url()), {
    ...init,
    headers: { ...(hub?.devToken ? { authorization: `Bearer ${hub.devToken}` } : {}), ...(init.headers as Record<string, string>) },
  });
const postJson = (path: string, body: unknown) => api(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

/** Parses a server-sent-events body into [event, data] pairs. */
function sse(text: string): [string, Record<string, unknown>][] {
  return text
    .split("\n\n")
    .filter((f) => f.trim() !== "")
    .map((f) => {
      const ev = /^event: (.*)$/m.exec(f)?.[1] ?? "";
      const data = /^data: (.*)$/m.exec(f)?.[1] ?? "{}";
      return [ev, JSON.parse(data) as Record<string, unknown>];
    });
}

function grep(dir: string, needle: string): string[] {
  const hits: string[] = [];
  const walk = (d: string) => {
    for (const n of readdirSync(d)) {
      const p = join(d, n);
      if (statSync(p).isDirectory()) walk(p);
      else if (readFileSync(p).includes(Buffer.from(needle))) hits.push(p);
    }
  };
  walk(dir);
  return hits;
}

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "nova-hub-chat-"));
});
afterEach(async () => {
  await hub?.close();
  hub = undefined;
  rmSync(dataDir, { recursive: true, force: true });
});

describe("hub chat API", () => {
  it("the dev config has the seats the live demo needs", () => {
    expect(devSeats.seats.defaultSeatId).toBe("claude-sub");
    expect(devSeats.seats.usageLimitedUntil).toHaveProperty("codex-sub");
    expect(devSeats.seats.namespaces).toEqual({ "personal/health": { localOnly: true } });
  });

  it("is behind sign-in", async () => {
    await startHub(false);
    for (const [path, method] of [["/api/seats", "GET"], ["/api/sessions", "GET"], ["/api/sessions", "POST"], ["/api/sessions/s-1/messages", "POST"], ["/api/sessions/s-1/messages/m-1", "DELETE"]] as const) {
      expect((await api(path, { method })).status).toBe(401);
    }
  });

  it("a message body must be JSON (415 otherwise), so a cross-site form cannot post one", async () => {
    await startHub();
    const { session } = (await (await postJson("/api/sessions", { namespace: "personal", project: "general" })).json()) as { session: { id: string } };
    const body = JSON.stringify({ text: "hi" });
    expect((await api(`/api/sessions/${session.id}/messages`, { method: "POST", headers: { "content-type": "text/plain" }, body })).status).toBe(415);
    expect((await api("/api/sessions", { method: "POST", body: new Blob([JSON.stringify({ namespace: "personal", project: "general" })]) })).status).toBe(415);
    const messages = (await (await api(`/api/sessions/${session.id}/messages`)).json()) as { messages: unknown[] };
    expect(messages.messages).toEqual([]);
  });

  it("session, message, honest no-seat answer, delete: the whole round trip", async () => {
    await startHub();
    const created = await postJson("/api/sessions", { namespace: "personal", project: "general" });
    expect(created.status).toBe(201);
    const { session, pick } = (await created.json()) as { session: { id: string; seatId: string; machine: string }; pick: { reason: string } };
    expect(session).toMatchObject({ seatId: "claude-sub", machine: "beelink" });
    expect(pick.reason).toBe("Claude (subscription) on beelink: it is your Default Seat and it is free to take this.");

    const posted = await postJson(`/api/sessions/${session.id}/messages`, { text: "Remind me: the Dell is node 8950-chat-api." });
    expect(posted.status).toBe(200);
    expect(posted.headers.get("content-type")).toContain("text/event-stream");
    const events = sse(await posted.text());
    expect(events.map(([e]) => e)).toEqual(["owner-message", "error"]);
    const error = events[1]![1]["error"] as { code: string; message: string };
    expect(error.code).toBe("unavailable");
    expect(error.message).toBe("No model seat is connected yet. This session's seat is Claude (subscription), a subscription seat on beelink, and this hub has no connection to it, so nothing answered. Your message is saved.");

    const messages = (await (await api(`/api/sessions/${session.id}/messages`)).json()) as { messages: { id: string; role: string; text: string }[] };
    expect(messages.messages.map((m) => [m.role, m.text])).toEqual([["owner", "Remind me: the Dell is node 8950-chat-api."]]);
    expect(grep(dataDir, "8950-chat-api")).toHaveLength(1);

    const del = await api(`/api/sessions/${session.id}/messages/${messages.messages[0]!.id}`, { method: "DELETE" });
    expect(del.status).toBe(200);
    expect(grep(dataDir, "8950-chat-api")).toEqual([]);
    expect(((await (await api(`/api/sessions/${session.id}/messages`)).json()) as { messages: unknown[] }).messages).toEqual([]);
    expect((await api(`/api/sessions/${session.id}/messages/${messages.messages[0]!.id}`, { method: "DELETE" })).status).toBe(404);
  });

  it("GET /api/seats shows availability, connection, and the picker's reasons", async () => {
    await startHub();
    const all = (await (await api("/api/seats")).json()) as { defaultSeat: string; seats: { id: string; availability: { state: string }; connected: boolean }[]; pick: null };
    expect(all.defaultSeat).toBe("claude-sub");
    expect(all.pick).toBeNull();
    expect(all.seats.map((s) => [s.id, s.availability.state, s.connected])).toEqual([
      ["claude-sub", "available", false],
      ["codex-sub", "usage-limited", false],
      ["local-qwen", "available", false],
    ]);

    const health = (await (await api("/api/seats?namespace=personal/health&seat=claude-sub")).json()) as { pick: { seatId: string; reason: string; override: { honoured: boolean }; considered: { seatId: string; reason: string }[]; localOnly: boolean } };
    expect(health.pick.seatId).toBe("local-qwen");
    expect(health.pick.localOnly).toBe(true);
    expect(health.pick.override.honoured).toBe(false);
    expect(health.pick.reason).toBe(
      "You asked for Claude (subscription), but personal/health is set local-only and Claude (subscription) runs in the cloud; a local-only namespace never goes to a cloud seat. Using Qwen (local) instead. Qwen (local) on dell: Qwen (local) is the first seat in your order that can.",
    );
    expect(health.pick.considered.find((c) => c.seatId === "codex-sub")?.reason).toContain("local-only");

    const codex = (await (await api("/api/seats?namespace=personal&seat=codex-sub")).json()) as { pick: { seatId: string; reason: string } };
    expect(codex.pick.seatId).toBe("claude-sub");
    expect(codex.pick.reason).toBe("You asked for Codex (subscription), but it hit its usage limit and is free again at 2027-01-01 00:00 UTC. Using Claude (subscription) instead. Claude (subscription) on beelink: it is your Default Seat and it is free to take this.");

    // Signed in, not allowed: a namespace outside the principal's is 403 (main's rule since #5).
    expect((await api("/api/seats?namespace=client")).status).toBe(403);
  });

  it("is scoped to the principal's namespaces and checks its input", async () => {
    await startHub();
    expect((await postJson("/api/sessions", { namespace: "client/acme", project: "acme" })).status).toBe(403);
    const bad = await postJson("/api/sessions", { namespace: "personal", project: "Not An Id", extra: 1 });
    expect(bad.status).toBe(400);
    expect((await api("/api/sessions/s-nope/messages")).status).toBe(404);
    const created = (await (await postJson("/api/sessions", { namespace: "personal", project: "general" })).json()) as { session: { id: string } };
    expect((await postJson(`/api/sessions/${created.session.id}/messages`, { text: "" })).status).toBe(400);
    expect((await postJson(`/api/sessions/${created.session.id}/messages`, { text: 5 })).status).toBe(400);
    const list = (await (await api("/api/sessions")).json()) as { sessions: { id: string }[] };
    expect(list.sessions.map((s) => s.id)).toEqual([created.session.id]);
  });
});
