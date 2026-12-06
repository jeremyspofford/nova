// The data schemas (memory record, journal entry, run, error wire form,
// events) checked against real-shaped examples. Each example is typed with
// its generated TS type, so typecheck also proves the generated types accept
// what the schema accepts.

import { Ajv2020 } from "ajv/dist/2020.js";
import addFormatsModule from "ajv-formats";
import { describe, expect, it } from "vitest";
import { baseEventsSchema, type BaseEvent } from "../../contracts/events/base-events.ts";
import { envelopeSchema, type EventEnvelope } from "../../contracts/events/envelope.ts";
import { commonSchema } from "../../contracts/schemas/common.ts";
import { journalEntrySchema, type JournalEntry } from "../../contracts/schemas/journal-entry.ts";
import { memoryRecordSchema, type DeletionState, type LiveMemoryRecord, type MemoryRecord } from "../../contracts/schemas/memory-record.ts";
import { novaErrorSchema } from "../../contracts/schemas/nova-error.ts";
import { runSchema, type Run } from "../../contracts/schemas/run.ts";
import { NovaBudgetExceededError } from "../../contracts/errors/errors.ts";

const ajv = new Ajv2020({ allErrors: true, strict: true, strictTypes: false, strictRequired: false });
addFormatsModule.default(ajv);
for (const s of [commonSchema, novaErrorSchema, envelopeSchema]) ajv.addSchema(s);
const validate = {
  memory: ajv.compile(memoryRecordSchema),
  journal: ajv.compile(journalEntrySchema),
  run: ajv.compile(runSchema),
  event: ajv.compile(baseEventsSchema),
  error: ajv.getSchema(novaErrorSchema.$id)!,
};

const errorsOf = (v: (typeof validate)[keyof typeof validate], x: unknown): string[] =>
  v(x) ? [] : (v.errors ?? []).map((e) => `${e.instancePath} ${e.message}`);

const live: LiveMemoryRecord = {
  id: "mem_01JF3K2",
  namespace: "personal",
  path: "people/katie.md",
  title: "Katie",
  body: "Prefers Apple Home. Birthday 14 March.",
  tags: ["family"],
  provenance: {
    source: { kind: "conversation", ref: "journal:dell/claude/nova/2026-12-05#41" },
    createdAt: "2026-12-05T14:03:00Z",
    observedAt: "2026-11-30T09:00:00-05:00",
    namespace: "personal",
    author: { kind: "agent", id: "claude@dell" },
    agentId: "claude",
    deviceId: "dell-xps-8960",
  },
  updatedAt: "2026-12-05T14:03:00Z",
  deletion: { state: "active" },
};

const deleting: MemoryRecord = {
  id: "mem_01JF3K2",
  namespace: "personal",
  deletion: {
    state: "deleting",
    requestedAt: "2026-12-06T08:00:00Z",
    requestedBy: { kind: "owner", id: "jeremy" },
    pending: ["index", "graph", "backups"],
  },
};

const deleted: MemoryRecord = {
  id: "mem_01JF3K2",
  namespace: "personal",
  deletion: {
    state: "deleted",
    requestedAt: "2026-12-06T08:00:00Z",
    requestedBy: { kind: "owner", id: "jeremy" },
    completedAt: "2026-12-06T08:00:09Z",
    pending: [],
  },
};

describe("memory record", () => {
  it.each([["live", live], ["deleting", deleting], ["deleted", deleted]])("accepts a %s record", (_n, r) => {
    expect(errorsOf(validate.memory, r)).toEqual([]);
  });

  it("a deleted record cannot keep its content (real deletion)", () => {
    expect(validate.memory({ ...deleted, body: live.body })).toBe(false);
    expect(validate.memory({ ...deleted, title: "Katie" })).toBe(false);
    expect(validate.memory({ ...deleted, provenance: live.provenance })).toBe(false);
  });

  it("a live record needs provenance", () => {
    const { provenance: _p, ...rest } = live;
    expect(validate.memory(rest)).toBe(false);
  });

  it("'deleted' means nothing pending and a completion time; 'deleting' means something pending", () => {
    const d = (deleted as { deletion: object }).deletion;
    expect(validate.memory({ ...deleted, deletion: { ...d, pending: ["backups"] } })).toBe(false);
    expect(validate.memory({ ...deleted, deletion: { ...d, completedAt: undefined } })).toBe(false);
    const g = (deleting as { deletion: object }).deletion;
    expect(validate.memory({ ...deleting, deletion: { ...g, pending: [] } })).toBe(false);
  });

  // Type-level: the generated DeletionState is a discriminated union, so the
  // states the schema rejects do not typecheck either (`npm run typecheck`
  // fails if any @ts-expect-error below stops being an error). Each value is
  // also run through the schema to prove both layers agree.
  it("the generated type rejects what the schema rejects for deletion states", () => {
    const by = { kind: "owner", id: "jeremy" } as const;
    const bad: unknown[] = [
      // @ts-expect-error a deleted record needs a completion time
      { id: "m", namespace: "personal", deletion: { state: "deleted", requestedAt: "2026-12-06T08:00:00Z", requestedBy: by, pending: [] } } satisfies MemoryRecord,
      // @ts-expect-error a deleted record has nothing pending
      { id: "m", namespace: "personal", deletion: { state: "deleted", requestedAt: "2026-12-06T08:00:00Z", requestedBy: by, completedAt: "2026-12-06T08:00:09Z", pending: ["backups"] } } satisfies MemoryRecord,
      // @ts-expect-error a deletion still in progress has no completion time
      { id: "m", namespace: "personal", deletion: { state: "deleting", requestedAt: "2026-12-06T08:00:00Z", requestedBy: by, completedAt: "2026-12-06T08:00:09Z", pending: ["index"] } } satisfies MemoryRecord,
    ];
    for (const r of bad) expect(validate.memory(r)).toBe(false);
    const narrow = (s: DeletionState): string => (s.state === "deleted" ? s.completedAt : s.pending.join(","));
    expect(narrow((deleted as { deletion: DeletionState }).deletion)).toBe("2026-12-06T08:00:09Z");
  });

  it.each(["/etc/passwd", "../other-namespace/x.md", "a/../../x.md", "notes/.."])("rejects the path %j", (path) => {
    expect(validate.memory({ ...live, path })).toBe(false);
  });

  it("accepts dotted file names that are not '..' segments", () => {
    expect(errorsOf(validate.memory, { ...live, path: "notes/..hidden/a..b.md" })).toEqual([]);
  });
});

describe("journal entry", () => {
  const entry: JournalEntry = {
    id: "je_000041",
    shard: { device: "dell-xps-8960", agent: "claude", project: "nova", date: "2026-12-05" },
    seq: 41,
    time: "2026-12-05T14:02:58Z",
    namespace: "personal",
    sessionId: "sess_7",
    role: "owner",
    content: "Katie prefers Apple Home.",
  };

  it("accepts an entry", () => expect(errorsOf(validate.journal, entry)).toEqual([]));

  it.each<[string, Partial<Record<keyof JournalEntry, unknown>>]>([
    ["a bad shard date", { shard: { ...entry.shard, date: "2026-13-01" } }],
    ["a shard missing its project key", { shard: { device: "d", agent: "a", date: "2026-12-05" } }],
    ["a negative seq", { seq: -1 }],
    ["an unknown role", { role: "user" }],
    ["a time without an offset", { time: "2026-12-05T14:02:58" }],
  ])("rejects %s", (_n, patch) => {
    expect(validate.journal({ ...entry, ...patch })).toBe(false);
  });
});

describe("run", () => {
  const worker: Run = {
    id: "run_88",
    kind: "worker",
    status: "running",
    goal: "Research Langfuse vs Opik self-hosting",
    spawnedBy: { kind: "session", ref: "sess_7" },
    namespace: "personal",
    approvalTier: 1,
    budget: { limitCents: 500, spentCents: 37 },
    machine: "hub",
    seat: "claude-max",
    checkpointRef: "ckpt/run_88/0003",
    createdAt: "2026-12-05T14:10:00Z",
    updatedAt: "2026-12-05T14:22:00Z",
  };

  it("accepts a running worker", () => expect(errorsOf(validate.run, worker)).toEqual([]));

  it("accepts a subagent with a parent and a finished run with a finish time", () => {
    expect(errorsOf(validate.run, { ...worker, kind: "subagent", parentRunId: "run_80" })).toEqual([]);
    expect(errorsOf(validate.run, { ...worker, status: "succeeded", finishedAt: "2026-12-05T15:00:00Z" })).toEqual([]);
  });

  it.each<[string, Record<string, unknown>]>([
    ["a subagent with no parent", { kind: "subagent" }],
    ["a parked run with no question", { status: "parked" }],
    ["a finished run with no finish time", { status: "failed" }],
    ["a running run with a finish time", { finishedAt: "2026-12-05T15:00:00Z" }],
    ["tier 4", { approvalTier: 4 }],
    ["an unknown kind", { kind: "daemon" }],
    ["fractional cents", { budget: { limitCents: 1.5, spentCents: 0 } }],
    ["a missing budget", { budget: undefined }],
  ])("rejects %s", (_n, patch) => {
    expect(validate.run(JSON.parse(JSON.stringify({ ...worker, ...patch })))).toBe(false);
  });
});

describe("events", () => {
  const base: Omit<EventEnvelope, "type" | "payload"> = {
    specVersion: 1,
    id: "evt_1",
    time: "2026-12-05T14:10:00Z",
    namespace: "personal",
    source: { kind: "core", id: "agents" },
  };
  const events: BaseEvent[] = [
    {
      ...base,
      type: "service.health-changed",
      payload: { serviceId: "search-searxng", previous: "healthy", current: { status: "unhealthy", checkedAt: "2026-12-05T14:10:00Z", message: "connection refused" } },
    },
    {
      ...base,
      type: "agent.spawned",
      payload: { runId: "run_88", kind: "worker", goal: "Research", approvalTier: 1, budget: { limitCents: 500, spentCents: 0 } },
    },
    {
      ...base,
      type: "agent.finished",
      payload: { runId: "run_88", status: "failed", spentCents: 480, error: new NovaBudgetExceededError("cap", 500, 480).toWire() },
    },
    { ...base, type: "memory.written", payload: { recordId: "mem_1", path: "people/katie.md", provenance: live.provenance } },
    { ...base, type: "memory.deleted", payload: { recordId: "mem_1", state: "deleted" } },
  ];

  it.each(events.map((e) => [e.type, e] as const))("accepts %s", (_t, e) => {
    expect(errorsOf(validate.event, e)).toEqual([]);
  });

  it("a memory.deleted event cannot carry what was deleted", () => {
    expect(validate.event({ ...events[4], payload: { recordId: "mem_1", state: "deleted", path: "people/katie.md" } })).toBe(false);
  });

  it.each<[string, Record<string, unknown>]>([
    ["an unknown event type", { type: "agent.exploded" }],
    ["a payload of the wrong event", { type: "memory.deleted" }],
    ["a malformed type", { type: "Agent.Spawned" }],
    ["no namespace", { namespace: undefined }],
    ["an extra envelope field", { priority: "high" }],
  ])("rejects %s", (_n, patch) => {
    expect(validate.event(JSON.parse(JSON.stringify({ ...events[1], ...patch })))).toBe(false);
  });

  it("the error wire form rejects unknown codes", () => {
    expect(validate.error({ code: "teapot", message: "x", retryable: false })).toBe(false);
  });
});
