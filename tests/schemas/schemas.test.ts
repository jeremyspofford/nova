// The data schemas (memory record, journal entry, run, error wire form,
// events) checked against real-shaped examples. Each example is typed with
// its generated TS type, so typecheck also proves the generated types accept
// what the schema accepts.

import { Ajv2020 } from "ajv/dist/2020.js";
import addFormatsModule from "ajv-formats";
import { describe, expect, it } from "vitest";
import { baseEventsSchema, type BaseEvent } from "../../contracts/events/base-events.ts";
import { envelopeSchema, type EventEnvelope } from "../../contracts/events/envelope.ts";
import { eventSchemaRef, isKnownEventType, KNOWN_EVENT_SCHEMA_REFS, KNOWN_EVENT_TYPES, type KnownEventType } from "../../contracts/events/known.ts";
import { commonSchema } from "../../contracts/schemas/common.ts";
import { journalEntrySchema, type JournalEntry } from "../../contracts/schemas/journal-entry.ts";
import { memoryRecordSchema, type DeletedState, type DeletionState, type LiveMemoryRecord, type MemoryRecord } from "../../contracts/schemas/memory-record.ts";
import { novaErrorSchema, type NovaErrorWire } from "../../contracts/schemas/nova-error.ts";
import { runSchema, type Run } from "../../contracts/schemas/run.ts";
import {
  ERROR_DETAIL_KEYS,
  NovaBudgetExceededError,
  NovaConflictError,
  NovaInvalidInputError,
  NovaNotFoundError,
  NovaNotSupportedError,
  NovaPermissionDeniedError,
  NovaRateLimitedError,
  NovaTimeoutError,
  NovaUnavailableError,
  NovaUpstreamError,
  type NovaErrorCode,
} from "../../contracts/errors/errors.ts";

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
      // @ts-expect-error a deletion still in progress has something pending
      { id: "m", namespace: "personal", deletion: { state: "deleting", requestedAt: "2026-12-06T08:00:00Z", requestedBy: by, pending: [] } } satisfies MemoryRecord,
    ];
    for (const r of bad) expect(validate.memory(r)).toBe(false);
    const narrow = (s: DeletionState): string => (s.state === "deleted" ? s.completedAt : s.pending.join(","));
    expect(narrow((deleted as { deletion: DeletionState }).deletion)).toBe("2026-12-06T08:00:09Z");
  });

  // Review 2 of PR #2 (B1): the tombstone's discriminant is nested
  // (deletion.state), so TS cannot narrow on it. The tombstone declares every
  // live-only field as `never`, so a deleted record that keeps content does
  // not typecheck, including the `{ ...live, deletion }` spread.
  it("the generated type rejects a deleted record that keeps live content", () => {
    const gone: DeletedState = {
      state: "deleted",
      requestedAt: "2026-12-06T08:00:00Z",
      requestedBy: { kind: "owner", id: "jeremy" },
      completedAt: "2026-12-06T08:00:09Z",
      pending: [],
    };
    const bad: unknown[] = [
      // @ts-expect-error a tombstone keeps no body
      { id: "m", namespace: "personal", body: "PIN 1234", deletion: gone } satisfies MemoryRecord,
      // @ts-expect-error a tombstone keeps no title
      { id: "m", namespace: "personal", title: "PIN 1234", deletion: gone } satisfies MemoryRecord,
      // @ts-expect-error a tombstone keeps no path
      { id: "m", namespace: "personal", path: "notes/pin.md", deletion: gone } satisfies MemoryRecord,
      // @ts-expect-error a tombstone keeps no provenance
      { id: "m", namespace: "personal", provenance: live.provenance, deletion: gone } satisfies MemoryRecord,
      // @ts-expect-error a tombstone keeps no tags
      { id: "m", namespace: "personal", tags: ["pin"], deletion: gone } satisfies MemoryRecord,
      // @ts-expect-error marking a live record deleted does not drop its content
      { ...live, deletion: gone } satisfies MemoryRecord,
    ];
    for (const r of bad) expect(validate.memory(r)).toBe(false);
    const ok: MemoryRecord = { id: "m", namespace: "personal", deletion: gone };
    expect(errorsOf(validate.memory, ok)).toEqual([]);
  });

  it("the tombstone names every live-only field, so a new live field cannot slip through it", () => {
    const defs = memoryRecordSchema.$defs;
    const liveKeys = Object.keys(defs.LiveMemoryRecord.properties).sort();
    expect(Object.keys(defs.DeletedMemoryRecord.properties).sort()).toEqual(liveKeys);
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
    kind: "message.appended",
    ref: { kind: "message", id: "msg_000041", path: "messages/sess_7/msg_000041.md" },
  };

  it("accepts an entry", () => expect(errorsOf(validate.journal, entry)).toEqual([]));

  it("accepts an entry without a ref, and a ref without a path", () => {
    const { ref: _ref, ...bare } = entry;
    expect(errorsOf(validate.journal, bare)).toEqual([]);
    expect(errorsOf(validate.journal, { ...entry, ref: { kind: "memory", id: "mem_01JF3K2" } })).toEqual([]);
  });

  // ADR 0001: the journal holds no content, ever. No field of any name can carry text.
  it.each(["content", "text", "body", "message", "note", "summary", "title"])("rejects an entry carrying a %s field", (field) => {
    expect(validate.journal({ ...entry, [field]: "my bank PIN is 4921" })).toBe(false);
  });

  it.each(["content", "text", "body", "title"])("rejects a ref carrying a %s field", (field) => {
    expect(validate.journal({ ...entry, ref: { ...entry.ref, [field]: "my bank PIN is 4921" } })).toBe(false);
  });

  it("requires a kind", () => {
    const { kind: _kind, ...noKind } = entry;
    expect(validate.journal(noKind)).toBe(false);
  });

  it.each<[string, Partial<Record<keyof JournalEntry, unknown>>]>([
    ["a bad shard date", { shard: { ...entry.shard, date: "2026-13-01" } }],
    ["a shard missing its project key", { shard: { device: "d", agent: "a", date: "2026-12-05" } }],
    ["a negative seq", { seq: -1 }],
    ["an unknown role", { role: "user" }],
    ["a time without an offset", { time: "2026-12-05T14:02:58" }],
    ["a kind with spaces", { kind: "message.appended my bank PIN is 4921" }],
    ["a kind that is a sentence", { kind: "my bank PIN is 4921" }],
    ["a kind without a dot", { kind: "message" }],
    ["an upper-case kind", { kind: "Message.Appended" }],
    ["a kind over 64 characters", { kind: `message.${"a".repeat(60)}` }],
    ["a session id with spaces", { sessionId: "PIN is 4921" }],
    ["a ref of an unknown kind", { ref: { kind: "note", id: "n1" } }],
    ["a ref id with spaces", { ref: { kind: "message", id: "PIN is 4921" } }],
    ["a ref path with spaces", { ref: { kind: "message", id: "m1", path: "messages/PIN is 4921.md" } }],
    ["a ref path that climbs out", { ref: { kind: "message", id: "m1", path: "../secrets.md" } }],
    ["an absolute ref path", { ref: { kind: "message", id: "m1", path: "/etc/passwd" } }],
    ["a ref path over 256 characters", { ref: { kind: "message", id: "m1", path: `${"a".repeat(254)}.md` } }],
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

  it("accepts a parked run with its question, and a finished subagent", () => {
    const parked = { ...worker, status: "parked", parkedQuestion: "Which account should pay?" } satisfies Run;
    const done = { ...worker, kind: "subagent", parentRunId: "run_80", status: "cancelled", finishedAt: "2026-12-05T15:00:00Z" } satisfies Run;
    expect(errorsOf(validate.run, parked)).toEqual([]);
    expect(errorsOf(validate.run, done)).toEqual([]);
  });

  // Type-level, as for deletion states: `npm run typecheck` fails if any
  // expected-error directive below stops being an error, and each value is
  // also run through the schema so both layers agree.
  it("the generated type rejects what the schema rejects for runs", () => {
    const { finishedAt: _f, ...open } = { ...worker, finishedAt: "x" };
    const bad: unknown[] = [
      // @ts-expect-error a running run has no finish time
      { ...open, status: "running", finishedAt: "2026-12-05T15:00:00Z" } satisfies Run,
      // @ts-expect-error a finished run needs a finish time
      { ...open, status: "succeeded" } satisfies Run,
      // @ts-expect-error a subagent needs its parent
      { ...open, kind: "subagent" } satisfies Run,
      // @ts-expect-error a parked run needs its question
      { ...open, status: "parked" } satisfies Run,
      // @ts-expect-error only a parked run has a question
      { ...open, status: "queued", parkedQuestion: "Which account should pay?" } satisfies Run,
      // @ts-expect-error a paused run says why
      { ...open, status: "paused" } satisfies Run,
      // @ts-expect-error only a paused run has a pause reason
      { ...open, status: "running", pauseReason: "owner" } satisfies Run,
      // @ts-expect-error a failed run carries its error
      { ...open, status: "failed", finishedAt: "2026-12-05T15:00:00Z" } satisfies Run,
      // @ts-expect-error only a failed run has an error
      { ...open, status: "succeeded", finishedAt: "2026-12-05T15:00:00Z", error: { code: "timeout", message: "slow", retryable: true } } satisfies Run,
      // @ts-expect-error only a finished run has a summary
      { ...open, status: "running", summary: "half done" } satisfies Run,
      // @ts-expect-error only a subagent has a parent
      { ...open, kind: "worker", parentRunId: "run_80" } satisfies Run,
      // @ts-expect-error only a parked run carries a question
      { ...open, status: "running", parkedQuestion: "Which account should pay?" } satisfies Run,
      // @ts-expect-error a finished run has no open question
      { ...open, status: "succeeded", finishedAt: "2026-12-05T15:00:00Z", parkedQuestion: "Which account should pay?" } satisfies Run,
    ];
    for (const r of bad) expect(validate.run(r)).toBe(false);
    const finishedAt = (r: Run): string | undefined => (r.status === "succeeded" ? r.finishedAt.slice(0, 10) : undefined);
    expect(finishedAt({ ...open, status: "succeeded", finishedAt: "2026-12-05T15:00:00Z" })).toBe("2026-12-05");
  });

  it.each<[string, Record<string, unknown>]>([
    ["a subagent with no parent", { kind: "subagent" }],
    ["a parked run with no question", { status: "parked" }],
    ["a running run with a parked question", { parkedQuestion: "Which account should pay?" }],
    ["a finished run with a parked question", { status: "failed", finishedAt: "2026-12-05T15:00:00Z", parkedQuestion: "Which account should pay?" }],
    ["a finished run with no finish time", { status: "failed" }],
    ["a running run with a finish time", { finishedAt: "2026-12-05T15:00:00Z" }],
    ["a spawner ref that is text, not an id", { spawnedBy: { kind: "session", ref: "my secret chat" } }],
    ["a machine id that is text", { machine: "the box under my desk" }],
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
      payload: { serviceId: "search-searxng", previous: "healthy", current: "degraded", missingCapabilities: ["search.extract"] },
    },
    {
      ...base,
      type: "agent.spawned",
      payload: { runId: "run_88", kind: "worker", approvalTier: 1, budget: { limitCents: 500, spentCents: 0 } },
    },
    {
      ...base,
      type: "agent.finished",
      payload: { runId: "run_88", status: "failed", spentCents: 480, error: { code: new NovaBudgetExceededError("cap", 500, 480).code, retryable: false } },
    },
    { ...base, type: "memory.written", payload: { recordId: "mem_1" } },
    { ...base, type: "memory.deleted", payload: { recordId: "mem_1", state: "deleted" } },
    { ...base, type: "agent.status-changed", payload: { runId: "run_88", previous: "running", current: "paused", pauseReason: "owner" } },
    { ...base, type: "agent.parked", payload: { runId: "run_88", spawnedBy: { kind: "session", ref: "chat-42" } } },
    { ...base, type: "agent.handoff", payload: { runId: "run_88", to: { kind: "session", ref: "chat-42" }, kind: "finished", status: "succeeded", spentCents: 12 } },
    { ...base, type: "device.pairing-claimed", payload: { pairingId: "pair-k7qm3xwd2a" } },
    { ...base, type: "device.paired", payload: { deviceId: "dev-0123456789", pairingId: "pair-k7qm3xwd2a" } },
    { ...base, type: "device.unpaired", payload: { deviceId: "dev-0123456789", by: "owner" } },
    { ...base, type: "device.presence-changed", payload: { deviceId: "dev-0123456789", previous: "offline", current: "online" } },
    { ...base, type: "device.health-changed", payload: { deviceId: "dev-0123456789", previous: "unknown", current: "healthy" } },
  ];

  // Device events carry ids and statuses only: no machine name, mesh address or pairing code.
  it.each<[string, Record<string, unknown>]>([
    ["device.paired", { deviceId: "dev-0123456789", pairingId: "pair-k7qm3xwd2a", name: "Katie's iPad" }],
    ["device.pairing-claimed", { pairingId: "pair-k7qm3xwd2a", code: "K7QM-3XWD" }],
    ["device.presence-changed", { deviceId: "dev-0123456789", previous: "offline", current: "online", address: "100.64.0.7" }],
  ])("a %s event refuses extra fields", (type, payload) => {
    expect(validate.event({ ...base, type, payload })).toBe(false);
  });

  it.each(events.map((e) => [e.type, e] as const))("accepts %s", (_t, e) => {
    expect(errorsOf(validate.event, e)).toEqual([]);
  });

  // ADR 0001 applied to events: a memory path is free text the owner or an
  // agent chose (it can read "notes/my bank PIN is 4921.md"), and so is
  // provenance.source.ref, so neither may outlive the memory in an event.
  it.each<[string, Record<string, unknown>]>([
    ["path and provenance", { path: "notes/my bank PIN is 4921.md", provenance: live.provenance }],
    ["path", { path: "notes/my bank PIN is 4921.md" }],
    ["provenance", { provenance: live.provenance }],
    ["title", { title: "Katie" }],
  ])("a memory.written event cannot carry the memory's %s", (_n, extra) => {
    expect(validate.event({ ...events[3], payload: { recordId: "mem_1", ...extra } })).toBe(false);
  });

  it.each([3, 4])("a memory event's record id cannot carry text (event %i)", (i) => {
    const e = events[i]!;
    expect(validate.event({ ...e, payload: { ...e.payload, recordId: "my bank PIN is 4921" } })).toBe(false);
  });

  // Review 2 of PR #2 (B2): the event type REPLACES the envelope's open
  // `payload` rather than intersecting with it, so an extra payload field
  // does not typecheck for any event type, and the schema rejects it too.
  it("the generated type rejects an extra payload field on every event type", () => {
    const pin = "my bank PIN is 4921";
    const bad: unknown[] = [
      // @ts-expect-error service.health-changed payload is closed
      { ...base, type: "service.health-changed", payload: { serviceId: "search-searxng", previous: "healthy", current: "healthy", note: pin } } satisfies BaseEvent,
      // @ts-expect-error agent.spawned payload is closed
      { ...base, type: "agent.spawned", payload: { runId: "run_88", kind: "worker", approvalTier: 1, budget: { limitCents: 500, spentCents: 0 }, note: pin } } satisfies BaseEvent,
      // @ts-expect-error agent.finished payload is closed
      { ...base, type: "agent.finished", payload: { runId: "run_88", status: "succeeded", spentCents: 1, note: pin } } satisfies BaseEvent,
      // @ts-expect-error memory.written payload is closed
      { ...base, type: "memory.written", payload: { recordId: "mem_1", body: pin, title: "PIN" } } satisfies BaseEvent,
      // @ts-expect-error memory.deleted payload is closed
      { ...base, type: "memory.deleted", payload: { recordId: "mem_1", state: "deleted", body: pin } } satisfies BaseEvent,
      // @ts-expect-error agent.status-changed payload is closed
      { ...base, type: "agent.status-changed", payload: { runId: "run_88", previous: "running", current: "paused", reason: pin } } satisfies BaseEvent,
      // @ts-expect-error agent.parked payload is closed
      { ...base, type: "agent.parked", payload: { runId: "run_88", spawnedBy: { kind: "session", ref: "chat-42" }, question: pin } } satisfies BaseEvent,
      // @ts-expect-error agent.handoff payload is closed
      { ...base, type: "agent.handoff", payload: { runId: "run_88", to: { kind: "session", ref: "chat-42" }, kind: "finished", status: "succeeded", spentCents: 1, summary: pin } } satisfies BaseEvent,
      // @ts-expect-error device.pairing-claimed payload is closed
      { ...base, type: "device.pairing-claimed", payload: { pairingId: "pair-1", code: pin } } satisfies BaseEvent,
      // @ts-expect-error device.paired payload is closed
      { ...base, type: "device.paired", payload: { deviceId: "dev-1", pairingId: "pair-1", name: pin } } satisfies BaseEvent,
      // @ts-expect-error device.unpaired payload is closed
      { ...base, type: "device.unpaired", payload: { deviceId: "dev-1", by: "owner", note: pin } } satisfies BaseEvent,
      // @ts-expect-error device.presence-changed payload is closed
      { ...base, type: "device.presence-changed", payload: { deviceId: "dev-1", previous: "offline", current: "online", note: pin } } satisfies BaseEvent,
      // @ts-expect-error device.health-changed payload is closed
      { ...base, type: "device.health-changed", payload: { deviceId: "dev-1", previous: "unknown", current: "healthy", note: pin } } satisfies BaseEvent,
    ];
    expect(bad).toHaveLength(events.length);
    for (const e of bad) expect(validate.event(e)).toBe(false);
  });

  // Review 2 of PR #2 (B3): the run record holds the goal, summary and error
  // text and is deleted with the run; events carry the run id only (ADR 0001).
  it("agent events carry no free text: goal, summary and error text stay in the run record", () => {
    const spawned = events[1]!;
    const finished = events[2]!;
    const bad: unknown[] = [
      // @ts-expect-error agent.spawned carries no goal
      { ...base, type: "agent.spawned", payload: { runId: "run_88", kind: "worker", goal: "Research", approvalTier: 1, budget: { limitCents: 500, spentCents: 0 } } } satisfies BaseEvent,
      // @ts-expect-error agent.finished carries no summary
      { ...base, type: "agent.finished", payload: { runId: "run_88", status: "succeeded", spentCents: 1, summary: "Found it" } } satisfies BaseEvent,
      // @ts-expect-error agent.finished's error carries no message
      { ...base, type: "agent.finished", payload: { runId: "run_88", status: "failed", spentCents: 1, error: { code: "timeout", retryable: true, message: "PIN 4921" } } } satisfies BaseEvent,
      // @ts-expect-error a failed run says why, by code
      { ...base, type: "agent.finished", payload: { runId: "run_88", status: "failed", spentCents: 1 } } satisfies BaseEvent,
      // @ts-expect-error a run that did not fail has no error
      { ...base, type: "agent.finished", payload: { runId: "run_88", status: "succeeded", spentCents: 1, error: { code: "timeout", retryable: true } } } satisfies BaseEvent,
    ];
    for (const e of bad) expect(validate.event(e)).toBe(false);
    expect(validate.event({ ...finished, payload: { ...finished.payload, error: { code: "timeout", retryable: true, details: { timeoutMs: 1 } } } })).toBe(false);
    expect(validate.event({ ...spawned, payload: { ...spawned.payload, runId: "my bank PIN is 4921" } })).toBe(false);
    expect(validate.event({ ...finished, payload: { ...finished.payload, runId: "my bank PIN is 4921" } })).toBe(false);
  });

  // Review 4 of PR #2: agent.spawned follows the run record's rule, a
  // subagent names the coordinator run it reports to.
  it("agent.spawned for a subagent needs its parent run", () => {
    const spawned = events[1]!;
    const sub = { ...base, type: "agent.spawned", payload: { runId: "run_89", kind: "subagent", parentRunId: "run_88", approvalTier: 1, budget: { limitCents: 100, spentCents: 0 } } } satisfies BaseEvent;
    expect(errorsOf(validate.event, sub)).toEqual([]);
    const bad: unknown[] = [
      // @ts-expect-error a subagent needs its parent
      { ...base, type: "agent.spawned", payload: { runId: "run_89", kind: "subagent", approvalTier: 1, budget: { limitCents: 100, spentCents: 0 } } } satisfies BaseEvent,
    ];
    for (const e of bad) expect(validate.event(e)).toBe(false);
    expect(validate.event({ ...spawned, payload: { ...spawned.payload, kind: "subagent" } })).toBe(false);
  });

  it.each<[string, Record<string, unknown>]>([
    ["an id", { id: "my bank PIN is 4921" }],
    ["a correlation id", { correlationId: "my bank PIN is 4921" }],
    ["a causation id", { causationId: "my bank PIN is 4921" }],
    ["a source id", { source: { kind: "core", id: "my bank PIN is 4921" } }],
  ])("the envelope's identifiers cannot carry text: %s", (_n, patch) => {
    expect(validate.event({ ...events[3], ...patch })).toBe(false);
  });

  it("accepts identifier-shaped envelope ids", () => {
    const e = { ...events[3], id: "01JF3K2ZQ8", correlationId: "run_88", causationId: "evt-0", source: { kind: "agent", id: "claude@dell" } };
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

  // Review 3 of PR #2 (N10): a health event carries statuses and capability
  // ids only. A health message is free text (it can quote a failing request),
  // so it stays out of the append-only event log.
  it("service.health-changed carries no free text", () => {
    const e = events[0]!;
    const bad: unknown[] = [
      // @ts-expect-error no health message in the event
      { ...base, type: "service.health-changed", payload: { serviceId: "search-searxng", previous: "healthy", current: "unhealthy", message: "GET /?q=my bank PIN 4921 refused" } } satisfies BaseEvent,
      // @ts-expect-error current is a status, not a ServiceHealth with a message
      { ...base, type: "service.health-changed", payload: { serviceId: "search-searxng", previous: "healthy", current: { status: "unhealthy", checkedAt: "2026-12-05T14:10:00Z", message: "PIN 4921" } } } satisfies BaseEvent,
    ];
    for (const x of bad) expect(validate.event(x)).toBe(false);
    for (const caps of [["my bank PIN 4921"], ["search"], Array.from({ length: 65 }, (_, i) => `search.c${i}`)]) {
      expect(validate.event({ ...e, payload: { ...e.payload, missingCapabilities: caps } })).toBe(false);
    }
  });

  // Review 4 of PR #2 (blocking): an event type with no registered payload
  // schema must fail closed. The envelope alone accepts any payload, so it is
  // only the base; the bus validates against the type's own schema and
  // refuses a type that has none (ADR 0001).
  describe("unknown event types fail closed", () => {
    const pinEvent = { ...base, type: "message.appended", payload: { text: "my PIN is 1234" } };
    const validateEnvelope = ajv.getSchema(envelopeSchema.$id)!;

    /** What a bus validator must do: look the type's schema up, refuse when there is none. */
    function busAccepts(e: unknown, registered?: ReadonlyMap<string, string>): boolean {
      const ref = eventSchemaRef((e as { type?: unknown } | null)?.type, registered);
      if (ref === undefined) return false;
      return ajv.getSchema(ref)!(e) as boolean;
    }

    it("the envelope alone accepts any payload, so it is not enough to publish", () => {
      expect(validateEnvelope(pinEvent)).toBe(true);
    });

    it("an event type with no schema is refused", () => {
      expect(isKnownEventType("message.appended")).toBe(false);
      expect(eventSchemaRef("message.appended")).toBeUndefined();
      expect(busAccepts(pinEvent)).toBe(false);
      for (const t of [undefined, null, 42, "", "__proto__", "constructor", "toString"]) expect(eventSchemaRef(t)).toBeUndefined();
    });

    it("KNOWN_EVENT_TYPES is the generated BaseEvent union, each with its own schema", () => {
      expect([...KNOWN_EVENT_TYPES].sort()).toEqual(events.map((e) => e.type).sort());
      expect(KNOWN_EVENT_TYPES).toHaveLength(baseEventsSchema.oneOf.length);
      for (const e of events) {
        expect(busAccepts(e)).toBe(true);
        for (const other of KNOWN_EVENT_TYPES.filter((t) => t !== e.type)) {
          expect(ajv.getSchema(KNOWN_EVENT_SCHEMA_REFS[other])!(e)).toBe(false);
        }
      }
      const t: KnownEventType = "agent.spawned";
      expect(isKnownEventType(t)).toBe(true);
    });

    it("a known type still fails on a payload that is not its own", () => {
      expect(busAccepts({ ...events[3], payload: { recordId: "mem_1", text: "my PIN is 1234" } })).toBe(false);
    });

    it("an extension type is accepted only through its registered schema, and cannot shadow a core type", () => {
      const ext = new Ajv2020({ strict: true, strictTypes: false, strictRequired: false });
      addFormatsModule.default(ext);
      for (const sch of [commonSchema, envelopeSchema]) ext.addSchema(sch);
      ext.addSchema({
        $id: "https://nova.invalid/packages/sync/events/sync-done.schema.json",
        allOf: [{ $ref: envelopeSchema.$id }],
        type: "object",
        properties: { type: { const: "sync.done" }, payload: { type: "object", additionalProperties: false, required: ["jobId"], properties: { jobId: { type: "string", pattern: "^[a-z0-9_-]+$" } } } },
      });
      const registered = new Map([["sync.done", "https://nova.invalid/packages/sync/events/sync-done.schema.json"], ["agent.spawned", "https://nova.invalid/evil.json"]]);
      expect(eventSchemaRef("sync.done", registered)).toBe(registered.get("sync.done"));
      expect(eventSchemaRef("agent.spawned", registered)).toBe(KNOWN_EVENT_SCHEMA_REFS["agent.spawned"]);
      const done = { ...base, type: "sync.done", payload: { jobId: "job_1" } };
      const check = (e: unknown): boolean => ext.getSchema(eventSchemaRef((e as { type: string }).type, registered)!)!(e) as boolean;
      expect(check(done)).toBe(true);
      expect(check({ ...done, payload: { jobId: "job_1", text: "my PIN is 1234" } })).toBe(false);
      expect(eventSchemaRef("message.appended", registered)).toBeUndefined();
    });

    it("a raw envelope does not typecheck as a publishable event", () => {
      const raw: EventEnvelope = pinEvent;
      // @ts-expect-error a raw envelope is not a BaseEvent: publishers take BaseEvent
      const publishable: BaseEvent = raw;
      // @ts-expect-error an unknown type is not a BaseEvent even written inline
      const inline: BaseEvent = { ...base, type: "message.appended", payload: { text: "my PIN is 1234" } };
      expect([publishable, inline].every((e) => busAccepts(e))).toBe(false);
    });
  });

  it("the error wire form rejects unknown codes", () => {
    expect(validate.error({ code: "teapot", message: "x", retryable: false })).toBe(false);
  });
});

describe("permissions", () => {
  const permissions = ajv.compile({ $ref: "https://nova.invalid/contracts/schemas/common.schema.json#/$defs/Permissions" });
  const withScope = (scope: string[]): object => ({ files: { read: [], write: [] }, network: { egress: [] }, secrets: { scope } });

  it("accepts secret references", () => {
    expect(errorsOf(permissions as never, withScope(["tavily/api-key", "telegram/bot-token", "smtp/main.password"]))).toEqual([]);
  });

  // Review 2 of PR #2 (N5): a scope entry is a reference ("<service>/<name>"),
  // so a raw credential pasted into the list fails.
  it.each(["tvly-0123456789abcdef", "sk-ant-api03-abcdefghij", "ghp_0123456789abcdefghij", "hunter2", "Tavily/API Key", "tavily/", "/api-key", "tavily//key"])(
    "rejects the scope entry %j",
    (ref) => {
      expect(permissions(withScope([ref]))).toBe(false);
    },
  );
});

// Review 3 of PR #2 (N9): the wire `details` fail closed in the schema too,
// with the same per-code keys as ERROR_DETAIL_RULES.
describe("error wire details", () => {
  type Branch = { properties: { code: { const?: string; enum?: string[] }; details: false | { properties: Record<string, unknown> } } };
  const detailProps = Object.keys(novaErrorSchema.properties.details.properties);

  it("the schema and ERROR_DETAIL_RULES allow the same keys for every code", () => {
    const fromSchema: Record<string, string[]> = {};
    for (const b of novaErrorSchema.oneOf as unknown as Branch[]) {
      const codes = b.properties.code.const !== undefined ? [b.properties.code.const] : b.properties.code.enum!;
      const d = b.properties.details;
      const allowed = d === false ? [] : detailProps.filter((k) => d.properties[k] !== false);
      for (const c of codes) fromSchema[c] = allowed;
    }
    const fromRules = Object.fromEntries(Object.entries(ERROR_DETAIL_KEYS).map(([c, k]) => [c, [...k].sort()]));
    expect(Object.fromEntries(Object.entries(fromSchema).map(([c, k]) => [c, [...k].sort()]))).toEqual(fromRules);
  });

  const errors = [
    new NovaTimeoutError("t", 5000),
    new NovaUnavailableError("u"),
    new NovaNotFoundError("n"),
    new NovaPermissionDeniedError("p", { reason: "approval-tier", requiredTier: 2, heldTier: 1 }),
    new NovaPermissionDeniedError("p", { reason: "namespace", namespace: "client/acme" }),
    new NovaBudgetExceededError("b", 500, 512),
    new NovaInvalidInputError("i", [{ path: "/q", message: "too short" }]),
    new NovaConflictError("c"),
    new NovaRateLimitedError("r", 1200),
    new NovaUpstreamError("x", { service: "tavily", status: 502, summary: "bad gateway" }),
    new NovaNotSupportedError("s", "search.extract"),
  ];
  it.each(errors.map((e) => [e.code, e] as const))("what a %s error serialises is valid", (_c, e) => {
    expect(errorsOf(validate.error, e.toWire())).toEqual([]);
  });

  it.each(Object.keys(ERROR_DETAIL_KEYS) as NovaErrorCode[])("a %s error with a key it does not allow is rejected", (code) => {
    expect(validate.error({ code, message: "m", retryable: false, details: { note: "PIN 4921" } })).toBe(false);
    for (const k of detailProps.filter((p) => !ERROR_DETAIL_KEYS[code].includes(p))) {
      expect(validate.error({ code, message: "m", retryable: false, details: { [k]: 1 } })).toBe(false);
    }
  });

  it.each<[string, Record<string, unknown>]>([
    ["a namespace sentence", { code: "permission-denied", details: { reason: "namespace", namespace: "my bank PIN 4921" } }],
    ["a service sentence", { code: "upstream-error", details: { cause: { service: "said PIN 4921" } } }],
    ["a capability sentence", { code: "not-supported", details: { capability: "PIN 4921" } }],
    ["an extra cause field", { code: "upstream-error", details: { cause: { service: "tavily", body: "PIN 4921" } } }],
    ["an extra issue field", { code: "invalid-input", details: { issues: [{ path: "/q", message: "m", value: "PIN 4921" }] } }],
  ])("rejects %s", (_n, patch) => {
    expect(validate.error({ message: "m", retryable: false, ...patch })).toBe(false);
  });

  it("the generated type rejects another code's detail keys", () => {
    // @ts-expect-error timeout details cannot carry a capability
    const bad: NovaErrorWire = { code: "timeout", message: "m", retryable: true, details: { capability: "search.extract" } };
    // @ts-expect-error unavailable carries no details
    const bad2: NovaErrorWire = { code: "unavailable", message: "m", retryable: true, details: {} };
    expect(validate.error(bad)).toBe(false);
    expect(validate.error(bad2)).toBe(false);
  });
});
