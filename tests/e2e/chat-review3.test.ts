// PR #7 review 3: each finding as a test written before its fix. (Finding 1,
// the local-only fallback through the gateway, is in the contract suite:
// tests/contract/llm-provider/suite.ts and broken-variants.test.ts.)
//
// 2. A reader who cannot see a session's seat gets its seat fields (seatId,
//    agent, account, machine) and its messages' seat fields (seatId,
//    provenance.agentId, provenance.deviceId, usage.model) left out.
// 3. A session.json that cannot be served is counted in the list: the owner
//    sees the ids, another caller only the count in its namespaces.
// 4. The journal records the real actor role (owner, agent, system).
// 5. The SOUL file's namespace comes from the file actually read (no swap
//    between read and resolve); a hard-linked SOUL is withheld from cloud seats.
// 6. Seat labels are capped; reasons list at most a few seats and are
//    clipped, so creating or moving a session never fails on length.
// 7. A session moves under its own task and machine limit.
// 8. An unknown session id is not echoed unless it is a valid id.

import { linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { NovaUpstreamError } from "@nova/contracts/errors/errors";
import { err, ok } from "@nova/contracts/errors/result";
import type { LlmProviderPort } from "@nova/contracts/ports/llm-provider.port";
import type { Principal } from "@nova/contracts/ports/request-auth.port";
import type { JournalEntry } from "@nova/contracts/schemas/journal-entry";
import { ChatService, type ChatEvent } from "@nova/core/chat/service";
import { ChatStore } from "@nova/core/chat/store";
import { buildHub, type Hub } from "@nova/core/hub/composition-root/build";
import { parseHubConfig } from "@nova/core/hub/composition-root/config";
import { readSoulFile } from "@nova/core/hub/composition-root/soul";
import { sessionsRoute, type ChatRoutesOptions } from "@nova/core/hub/chat-routes";
import { parseSeatsConfig } from "@nova/core/seats/config";
import { SeatRegistry } from "@nova/core/seats/registry";
import type { NamespacePolicy, Seat } from "@nova/core/seats/seat";
import { validateJournalEntry } from "@nova/shared/memory-validator";
import { ReferenceOpenAiClient } from "../contract/llm-provider/reference-client.ts";
import { ScriptedUpstream, UPSTREAM_KEY } from "../contract/llm-provider/scripted-upstream.ts";

const OWNER = { kind: "owner" as const, id: "jeremy" };
const DEVICE = { kind: "device" as const, id: "device-1" };
const SCOPE = ["personal"];
const HEALTH = ["personal/health"];
const LOCAL_POLICY: Record<string, NamespacePolicy> = { "personal/health": { localOnly: true } };

const API_SEAT: Seat = {
  id: "claude-api", label: "Claude API", kind: "api", agent: "litellm", machine: "beelink", account: "nova-gateway",
  models: ["front-model"], capabilities: ["chat"], costClass: "front", location: "cloud",
};
const LOCAL_SEAT: Seat = {
  id: "local-qwen", label: "Qwen (local)", kind: "local", agent: "ollama", machine: "dell", account: "local",
  models: ["local-qwen"], capabilities: ["chat"], costClass: "cheap", location: "local",
};
const local = (id: string, machine: string, capabilities: string[], label = id): Seat => ({ ...LOCAL_SEAT, id, label, machine, capabilities });

let root: string;
let upstream: ScriptedUpstream;

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "nova-chat-r3-"));
  upstream = await ScriptedUpstream.start();
});
afterEach(async () => {
  await upstream.close();
  rmSync(root, { recursive: true, force: true });
});

interface SetupOptions {
  seats?: Seat[];
  defaultSeatId?: string;
  namespaces?: Record<string, NamespacePolicy>;
  logs?: string[];
}

async function setup(o: SetupOptions = {}) {
  const chatRoot = join(root, "chat");
  const store = await ChatStore.open({ root: chatRoot, validateJournal: validateJournalEntry, ...(o.logs ? { log: (l: string) => o.logs!.push(l) } : {}) });
  const seatList = o.seats ?? [API_SEAT, LOCAL_SEAT];
  const client = new ReferenceOpenAiClient({ baseUrl: upstream.url, apiKey: UPSTREAM_KEY, localModels: ["local-qwen"] });
  const seats = new SeatRegistry({ seats: seatList, defaultSeatId: o.defaultSeatId ?? seatList[0]!.id, namespaces: o.namespaces ?? LOCAL_POLICY, connected: () => true });
  const chat = new ChatService({ store, seats, providers: () => client });
  const routes: ChatRoutesOptions = { chat, store, seats, maxBodyBytes: 64 * 1024, log: () => {} };
  return { store, seats, chat, chatRoot, routes };
}

async function drain(r: Awaited<ReturnType<ChatService["post"]>>): Promise<ChatEvent[]> {
  if (!r.ok) throw r.error;
  const out: ChatEvent[] = [];
  for await (const e of r.value) out.push(e);
  return out;
}

function journalLines(dir: string): JournalEntry[] {
  const out: JournalEntry[] = [];
  const walk = (d: string) => {
    for (const n of readdirSync(d)) {
      const p = join(d, n);
      if (statSync(p).isDirectory()) walk(p);
      else if (n.endsWith(".jsonl")) out.push(...readFileSync(p, "utf8").trim().split("\n").map((l) => JSON.parse(l) as JournalEntry));
    }
  };
  walk(join(dir, ".journal"));
  return out;
}

function fakeRes() {
  const r = { status: 0, body: "", writes: [] as string[] };
  const res = {
    writableFinished: false,
    writeHead(status: number) {
      r.status = status;
      return res;
    },
    write(text: string) {
      r.writes.push(text);
      return true;
    },
    end(text?: string) {
      r.body = text ?? "";
      res.writableFinished = true;
    },
    on() {
      return res;
    },
  };
  return { res: res as unknown as ServerResponse, r };
}

function jsonReq(body: unknown): IncomingMessage {
  return Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), { headers: { "content-type": "application/json" } }) as unknown as IncomingMessage;
}

const principal = (kind: Principal["kind"], namespaces: string[]): Principal => ({ id: kind === "owner" ? "jeremy" : `${kind}-1`, kind, via: "test", namespaces });

describe("review 3, finding 2: seat fields are left out for a reader who cannot see the seat", () => {
  it("session and message fields name no hidden seat, agent, account, machine or model; the owner sees them all", async () => {
    // Made while personal/health was not local-only, on the cloud seat, with a reply from it.
    const first = await setup({ namespaces: {} });
    const c = await first.chat.createSession(SCOPE, OWNER, { namespace: "personal/health", project: "general", seat: "claude-api" });
    if (!c.ok) throw c.error;
    upstream.script({ kind: "reply", chunks: ["cloud answer"], inputTokens: 1, outputTokens: 1 });
    const ev = await drain(await first.chat.post(SCOPE, OWNER, c.value.session.id, "hello"));
    expect(ev.at(-1)?.type).toBe("reply");

    // The owner then set personal/health local-only: a device scoped to it cannot see the cloud seat.
    const { routes } = await setup({ namespaces: LOCAL_POLICY });
    const device = principal("device", HEALTH);
    const hidden = ["claude-api", "Claude API", "litellm", "nova-gateway", "beelink", "front-model"];
    const expectHidden = (text: string) => {
      for (const n of hidden) expect(text, `"${n}" was shown`).not.toContain(n);
    };

    const one = fakeRes();
    await sessionsRoute({} as IncomingMessage, one.res, [c.value.session.id], "GET", device, routes);
    expect(one.r.status).toBe(200);
    expectHidden(one.r.body);
    expect((JSON.parse(one.r.body) as { seatHidden?: boolean }).seatHidden).toBe(true);
    const list = fakeRes();
    await sessionsRoute({} as IncomingMessage, list.res, [], "GET", device, routes);
    expectHidden(list.r.body);
    const msgs = fakeRes();
    await sessionsRoute({} as IncomingMessage, msgs.res, [c.value.session.id, "messages"], "GET", device, routes);
    expect(msgs.r.status).toBe(200);
    expectHidden(msgs.r.body);
    expect(msgs.r.body).toContain("cloud answer");

    // Posting streams events: none of them names the hidden seat or its machine either.
    const posted = fakeRes();
    await sessionsRoute(jsonReq({ text: "again" }), posted.res, [c.value.session.id, "messages"], "POST", device, routes);
    expect(posted.r.status).toBe(200);
    expect(posted.r.writes.join("")).toContain("event: owner-message");
    expectHidden(posted.r.writes.join(""));

    const asOwner = fakeRes();
    await sessionsRoute({} as IncomingMessage, asOwner.res, [c.value.session.id, "messages"], "GET", principal("owner", SCOPE), routes);
    for (const n of ["claude-api", "front-model", "beelink"]) expect(asOwner.r.body).toContain(n);
  });

  it("a seat that is no longer registered is hidden from a non-owner too", async () => {
    const first = await setup({ seats: [LOCAL_SEAT, local("gone-seat", "dell", ["chat"], "Gone seat")] });
    const c = await first.chat.createSession(SCOPE, OWNER, { namespace: "personal", project: "general", seat: "gone-seat" });
    if (!c.ok) throw c.error;
    const { chat, seats } = await setup({ seats: [LOCAL_SEAT] });
    const v = chat.present(c.value.session, { owner: false, namespaces: SCOPE });
    expect(JSON.stringify(v)).not.toContain("gone-seat");
    expect(v.seatHidden).toBe(true);
    expect(chat.present(c.value.session, { owner: true, namespaces: SCOPE }).seatId).toBe("gone-seat");
    void seats;
  });
});

describe("#32: why a message got no answer names no seat its sender cannot see", () => {
  const errorOf = async (chat: ChatService, id: string, author: typeof OWNER | typeof DEVICE) => {
    const last = (await drain(await chat.post(SCOPE, author, id, "hello"))).at(-1)!;
    if (last.type !== "error") throw new Error(`ended with ${last.type}`);
    return JSON.stringify(last.error.toWire());
  };
  it("a seat that is no longer registered: not its id", async () => {
    const first = await setup({ seats: [LOCAL_SEAT, local("gone-seat", "dell", ["chat"], "Gone seat")] });
    const c = await first.chat.createSession(SCOPE, OWNER, { namespace: "personal", project: "general", seat: "gone-seat" });
    if (!c.ok) throw c.error;
    const { chat } = await setup({ seats: [LOCAL_SEAT] });
    expect(await errorOf(chat, c.value.session.id, DEVICE)).not.toContain("gone-seat");
    expect(await errorOf(chat, c.value.session.id, OWNER)).toContain("gone-seat");
  });
  it("a hidden seat's model, and whatever its provider says", async () => {
    const { seats, store } = await setup({ seats: [{ ...LOCAL_SEAT, models: ["secret-model"] }] });
    seats.canSee = (viewer) => viewer === undefined || viewer.owner;
    const chat = new ChatService({ store, seats, providers: () => new ReferenceOpenAiClient({ baseUrl: upstream.url, apiKey: UPSTREAM_KEY, localModels: ["local-qwen"] }) });
    const c = await chat.createSession(SCOPE, OWNER, { namespace: "personal", project: "general" });
    if (!c.ok) throw c.error;
    const id = c.value.session.id;
    expect(await errorOf(chat, id, DEVICE)).not.toContain("secret-model");
    expect(await errorOf(chat, id, OWNER)).toContain("secret-model");
    const says = new NovaUpstreamError("secret-model on local-qwen broke", { service: "ollama" });
    const broken = (o: { models?: boolean; midway?: boolean }): LlmProviderPort =>
      ({
        models: async () => (o.models ? err(says) : ok([{ id: "secret-model", provider: "x", local: true }])),
        stream: async () =>
          o.midway
            ? ok(
                (async function* () {
                  yield { type: "text" as const, text: "half" };
                  yield { type: "error" as const, error: says };
                })(),
              )
            : err(says),
      }) as unknown as LlmProviderPort;
    for (const o of [{ models: true }, {}, { midway: true }]) {
      const b = new ChatService({ store, seats, providers: () => broken(o) });
      const told = await errorOf(b, id, DEVICE);
      for (const n of ["secret-model", "local-qwen", "ollama"]) expect(told).not.toContain(n);
      expect(await errorOf(b, id, OWNER)).toContain("secret-model");
    }
  });
});

describe("review 3, finding 3: a session.json that cannot be served is counted, never a silent gap", () => {
  it("the owner sees the count and the ids; another caller sees only the count in its namespaces", async () => {
    const chatRoot = join(root, "chat");
    const bad: [string, string][] = [
      ["s-bad-personal", JSON.stringify({ id: "s-bad-personal", namespace: "personal" })],
      ["s-bad-work", JSON.stringify({ id: "s-bad-work", namespace: "work" })],
      ["s-junk", "{not json"],
    ];
    for (const [id, text] of bad) {
      mkdirSync(join(chatRoot, "sessions", id), { recursive: true });
      writeFileSync(join(chatRoot, "sessions", id, "session.json"), text);
    }
    const { routes } = await setup({ seats: [LOCAL_SEAT] });

    const owner = fakeRes();
    await sessionsRoute({} as IncomingMessage, owner.res, [], "GET", principal("owner", ["personal", "work"]), routes);
    const ob = JSON.parse(owner.r.body) as { sessions: unknown[]; unreadable: number; unreadableIds?: string[] };
    expect(ob.unreadable).toBe(3);
    expect(ob.unreadableIds).toEqual(["s-bad-personal", "s-bad-work", "s-junk"]);

    const device = fakeRes();
    await sessionsRoute({} as IncomingMessage, device.res, [], "GET", principal("device", ["personal"]), routes);
    const db = JSON.parse(device.r.body) as { unreadable: number; unreadableIds?: string[] };
    expect(db.unreadable).toBe(1); // the junk file's namespace is unknown: only the owner is told of it
    expect(db.unreadableIds).toBeUndefined();
    expect(device.r.body).not.toContain("s-bad");
  });
});

describe("review 3, finding 4: the journal records the real actor role", () => {
  it("a device's session and message are journalled as system, with the device as actor; the reply as agent", async () => {
    const { chat, chatRoot } = await setup({ seats: [LOCAL_SEAT] });
    const c = await chat.createSession(SCOPE, DEVICE, { namespace: "personal", project: "general" });
    if (!c.ok) throw c.error;
    upstream.script({ kind: "reply", chunks: ["ok"], inputTokens: 1, outputTokens: 1 });
    await drain(await chat.post(SCOPE, DEVICE, c.value.session.id, "hello"));
    const lines = journalLines(chatRoot);
    const created = lines.find((l) => l.kind === "session.created");
    expect(created?.role).toBe("system");
    expect(created?.actor).toEqual({ kind: "device", id: "device-1" });
    const appended = lines.filter((l) => l.kind === "message.appended");
    expect(appended.map((l) => l.role)).toEqual(["system", "agent"]);
    expect(appended[0]?.actor).toEqual({ kind: "device", id: "device-1" });

    const o = await chat.createSession(SCOPE, OWNER, { namespace: "personal", project: "general" });
    if (!o.ok) throw o.error;
    expect(journalLines(chatRoot).filter((l) => l.kind === "session.created").map((l) => l.role)).toEqual(["system", "owner"]);
  });
});

describe("review 3, finding 5: the SOUL file's namespace is the file actually read", () => {
  it("a link repointed between open and resolve: the text and its namespace come from the same file", async () => {
    const memRoot = join(root, "memory");
    mkdirSync(join(memRoot, "personal", "health"), { recursive: true });
    writeFileSync(join(memRoot, "personal", "health", "SOUL.md"), "SECRETSOUL");
    writeFileSync(join(root, "public-SOUL.md"), "PUBLICSOUL");
    const link = join(root, "SOUL-link.md");
    symlinkSync(join(memRoot, "personal", "health", "SOUL.md"), link);
    const r = await readSoulFile(link, memRoot, () => {}, {
      afterOpen: async () => {
        unlinkSync(link);
        symlinkSync(join(root, "public-SOUL.md"), link);
      },
    });
    expect(r?.text).toBe("SECRETSOUL");
    expect(r?.namespace).toBe("personal/health");
  });

  it("a hard-linked SOUL file is withheld from a cloud seat, with a log code; a local seat gets it", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "nova-hub-r3-"));
    let hub: Hub | undefined;
    try {
      const memRoot = join(dataDir, "memory");
      mkdirSync(join(memRoot, "personal", "health"), { recursive: true });
      writeFileSync(join(memRoot, "personal", "health", "SOUL.md"), "SOULMARK be kind");
      const hard = join(dataDir, "SOUL.md"); // outside the memory root, the same file as the local-only one
      linkSync(join(memRoot, "personal", "health", "SOUL.md"), hard);
      const logs: string[] = [];
      const raw = JSON.parse(readFileSync(join(import.meta.dirname, "../../core/hub/composition-root/hub.dev.json"), "utf8")) as Record<string, unknown>;
      const config = parseHubConfig({ ...raw, listen: { host: "127.0.0.1", port: 0 }, dataDir, memory: { device: "beelink", root: memRoot }, chat: { soulFile: hard }, seats: { default: "claude-api", list: [{ ...API_SEAT }, { ...LOCAL_SEAT }] } }, process.cwd());
      const client = new ReferenceOpenAiClient({ baseUrl: upstream.url, apiKey: UPSTREAM_KEY, localModels: ["local-qwen"] });
      hub = await buildHub(config, { devAuth: true, version: "0.1.0-test", log: (l) => logs.push(l), providers: () => client });
      const cloud = await hub.chat.createSession(SCOPE, OWNER, { namespace: "personal", project: "general" });
      if (!cloud.ok) throw cloud.error;
      upstream.script({ kind: "reply", chunks: ["ok"], inputTokens: 1, outputTokens: 1 }, { kind: "reply", chunks: ["ok"], inputTokens: 1, outputTokens: 1 });
      await drain(await hub.chat.post(SCOPE, OWNER, cloud.value.session.id, "hello"));
      const bodies = () => upstream.requests.filter((r) => r.path === "/v1/chat/completions").map((r) => JSON.stringify(r.body));
      expect(bodies().at(-1)).not.toContain("SOULMARK");
      expect(logs.join("\n")).toContain("soul-hardlinked");
      expect(logs.filter((l) => l.includes("SOUL")).join("\n")).not.toContain(dataDir);

      const loc = await hub.chat.createSession(SCOPE, OWNER, { namespace: "personal", project: "general", seat: "local-qwen" });
      if (!loc.ok) throw loc.error;
      await drain(await hub.chat.post(SCOPE, OWNER, loc.value.session.id, "hello"));
      expect(bodies().at(-1)).toContain("SOULMARK");
    } finally {
      await hub?.close();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});

describe("review 3, finding 6: seat labels are capped and reasons never fail on length", () => {
  it("the config refuses a label over 64 characters or one that is not plain text", () => {
    const seat = (label: string) => ({ ...LOCAL_SEAT, label });
    for (const [label, ok] of [["x".repeat(64), true], ["x".repeat(65), false], ["two\nlines", false], ["tab\there", false]] as const) {
      const problems: string[] = [];
      parseSeatsConfig({ list: [seat(label)] }, {}, problems);
      expect(problems.length === 0, JSON.stringify(label)).toBe(ok);
    }
  });

  it("with huge labels and many seats, creating and moving a session still works, and the reason is bounded", async () => {
    const big = (i: number, caps = ["chat"]) => local(`seat-${i}`, "dell", caps, `${"L".repeat(3000)}-${i}`);
    const many = Array.from({ length: 30 }, (_, i) => big(i));
    const { chat, seats, chatRoot } = await setup({ seats: many });
    const c = await chat.createSession(SCOPE, OWNER, { namespace: "personal", project: "general" });
    expect(c.ok, c.ok ? "" : c.error.message).toBe(true);
    if (!c.ok) return;
    seats.markUsageLimited(c.value.session.seatId, new Date(Date.now() + 3_600_000));
    upstream.script({ kind: "reply", chunks: ["ok"], inputTokens: 1, outputTokens: 1 });
    const ev = await drain(await chat.post(SCOPE, OWNER, c.value.session.id, "hello"));
    expect(ev.at(-1)?.type, JSON.stringify(ev.at(-1))).toBe("reply");
    const onDisk = JSON.parse(readFileSync(join(chatRoot, "sessions", c.value.session.id, "session.json"), "utf8")) as { seatReason: string };
    expect(onDisk.seatReason.length).toBeLessThanOrEqual(2000);

    for (const s of many) seats.markOffline(s.id, "down");
    const none = seats.pick({ task: { kind: "chat" }, namespace: "personal" });
    expect(none.chosen).toBeNull();
    expect(none.reason).toMatch(/and \d+ more/);
  });
});

describe("review 3, finding 7: a session moves under its own task and machine limit", () => {
  it("a code session limited to the dell moves only to a dell seat set up for code", async () => {
    const seatList = [local("dell-chat", "dell", ["chat"]), local("beelink-code", "beelink", ["code"]), local("dell-code", "dell", ["code"]), local("dell-code-2", "dell", ["code"])];
    const { chat, seats, chatRoot } = await setup({ seats: seatList });
    const c = await chat.createSession(SCOPE, OWNER, { namespace: "personal", project: "general", task: "code", machine: "dell" });
    if (!c.ok) throw c.error;
    expect(c.value.session.seatId).toBe("dell-code");
    seats.markUsageLimited("dell-code", new Date(Date.now() + 3_600_000));
    upstream.script({ kind: "reply", chunks: ["ok"], inputTokens: 1, outputTokens: 1 });
    const ev = await drain(await chat.post(SCOPE, OWNER, c.value.session.id, "hello"));
    const moved = ev.find((e) => e.type === "seat-changed");
    expect(moved?.type === "seat-changed" && moved.to).toBe("dell-code-2");
    const onDisk = JSON.parse(readFileSync(join(chatRoot, "sessions", c.value.session.id, "session.json"), "utf8")) as { task: string; pinnedMachine?: string };
    expect(onDisk.task).toBe("code");
    expect(onDisk.pinnedMachine).toBe("dell");
  });
});

describe("review 3, finding 8: an unknown session id is not echoed", () => {
  it("a fixed message and code; the id only when it is a valid id", async () => {
    const { store, routes } = await setup({ seats: [LOCAL_SEAT] });
    const evil = "<script>alert(1)</script>";
    const r = store.getSession(SCOPE, evil);
    expect(!r.ok && r.error.code).toBe("not-found");
    expect(!r.ok && r.error.message).not.toContain("script");
    const f = fakeRes();
    await sessionsRoute({} as IncomingMessage, f.res, [evil], "GET", principal("owner", SCOPE), routes);
    expect(f.r.status).toBe(404);
    expect(f.r.body).not.toContain("script");
    const valid = store.getSession(SCOPE, "s-no-such");
    expect(!valid.ok && valid.error.message).toContain("s-no-such");
  });
});


