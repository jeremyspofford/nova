import { describe, expect, it } from "vitest";
import { envelopeSchema } from "@nova/contracts/events/envelope";
import { KNOWN_EVENT_TYPES } from "@nova/contracts/events/known";
import { createEventValidator, validateEvent } from "./event-validator.ts";

const base = {
  specVersion: 1,
  time: "2026-12-05T14:03:00Z",
  namespace: "system",
  source: { kind: "service", id: "service-manager" },
};

const healthChanged = () => ({
  ...base,
  id: "evt-1",
  type: "service.health-changed",
  payload: { serviceId: "search-searxng", previous: "healthy", current: "unhealthy", missingCapabilities: ["search.extract"] },
});

const pinEvent = { ...base, id: "evt-9", type: "message.appended", payload: { text: "my PIN is 1234" } };

const SYNC_ID = "https://nova.invalid/packages/sync/events/sync-done.schema.json";
const syncSchema = (over: Record<string, unknown> = {}) => ({
  $id: SYNC_ID,
  allOf: [{ $ref: envelopeSchema.$id }],
  type: "object",
  required: ["type", "payload"],
  properties: {
    type: { const: "sync.done" },
    payload: { type: "object", additionalProperties: false, required: ["jobId"], properties: { jobId: { type: "string", pattern: "^[a-z0-9_-]+$" } } },
  },
  ...over,
});
const syncDone = { ...base, id: "evt-5", type: "sync.done", payload: { jobId: "job_1" } };

describe("validateEvent", () => {
  it("compiles a schema for every core event type", () => {
    expect([...KNOWN_EVENT_TYPES].sort()).toEqual(
      [
        "agent.finished", "agent.handoff", "agent.parked", "agent.spawned", "agent.status-changed",
        "device.health-changed", "device.paired", "device.pairing-claimed", "device.presence-changed", "device.unpaired",
        "memory.deleted", "memory.written", "service.health-changed",
      ],
    );
  });

  it("accepts a valid core event", () => {
    const r = validateEvent(healthChanged());
    expect(r.ok ? [] : r.error.issues).toEqual([]);
  });

  // ADR 0001, "Unknown event types fail closed".
  it("refuses an event type with no schema, even though the envelope accepts it", () => {
    const r = validateEvent(pinEvent);
    expect(r.ok).toBe(false);
    expect(!r.ok && r.error.code).toBe("invalid-input");
    expect(!r.ok && JSON.stringify(r.error.issues)).not.toContain("1234");
    for (const type of [undefined, null, 42, "", "__proto__", "constructor", "toString", "demo.something-happened"]) {
      expect(validateEvent({ ...pinEvent, type, payload: {} }).ok).toBe(false);
    }
    expect(validateEvent(null).ok).toBe(false);
    expect(validateEvent("service.health-changed").ok).toBe(false);
  });

  it("rejects a bad envelope", () => {
    const r = validateEvent({ ...healthChanged(), namespace: "Not A Namespace" });
    expect(r.ok).toBe(false);
    expect(!r.ok && r.error.issues.some((i) => i.path === "/namespace")).toBe(true);
  });

  it("rejects a core event with the wrong payload, or with text in it", () => {
    const e = healthChanged();
    const r = validateEvent({ ...e, payload: { ...e.payload, previous: "on-fire" } });
    expect(r.ok).toBe(false);
    expect(!r.ok && r.error.message).toContain("service.health-changed");
    expect(validateEvent({ ...e, payload: { ...e.payload, current: { status: "unhealthy", checkedAt: base.time, message: "PIN 4921" } } }).ok).toBe(false);
    expect(validateEvent({ ...e, payload: { ...e.payload, message: "connection refused" } }).ok).toBe(false);
  });

  it("validates the agent events, whose payloads point into the run schema", () => {
    const agentBase = { ...base, namespace: "personal", source: { kind: "core", id: "agents" } };
    const spawned = {
      ...agentBase,
      id: "evt-2",
      type: "agent.spawned",
      payload: { runId: "run-1", kind: "worker", approvalTier: 1, budget: { limitCents: 100, spentCents: 0 } },
    };
    const failed = {
      ...agentBase,
      id: "evt-3",
      type: "agent.finished",
      payload: { runId: "run-1", status: "failed", spentCents: 3, error: { code: "timeout", retryable: true } },
    };
    for (const e of [spawned, failed]) {
      const r = validateEvent(e);
      expect(r.ok ? [] : r.error.issues).toEqual([]);
    }
    expect(validateEvent({ ...spawned, payload: { ...spawned.payload, goal: "the owner's words" } }).ok).toBe(false);
    expect(validateEvent({ ...spawned, payload: { ...spawned.payload, runId: "run 1" } }).ok).toBe(false);
  });
});

describe("agent runtime events (core types)", () => {
  const agentBase = { ...base, id: "evt-7", namespace: "personal", source: { kind: "core", id: "agent-runtime" } };

  it("refuses to register an extension that would replace an agent event", () => {
    const r = createEventValidator().register("agent.handoff", syncSchema({ properties: { type: { const: "agent.handoff" }, payload: { type: "object", additionalProperties: false } } }));
    expect(!r.ok && r.error.code).toBe("conflict");
  });

  it("checks agent.handoff payloads, finished and parked forms", () => {
    const e = { ...agentBase, type: "agent.handoff" };
    const to = { kind: "session", ref: "chat-1" };
    const failure = { code: "timeout", retryable: true };
    expect(validateEvent({ ...e, payload: { runId: "r1", to, kind: "finished", status: "succeeded", spentCents: 3 } }).ok).toBe(true);
    expect(validateEvent({ ...e, payload: { runId: "r1", to, kind: "finished", status: "failed", spentCents: 3, error: failure } }).ok).toBe(true);
    expect(validateEvent({ ...e, payload: { runId: "r1", to, kind: "parked", spentCents: 0 } }).ok).toBe(true);
    // a parked handoff carries no status; a finished one needs its spend; a failed one its error code, and only a failed one
    expect(validateEvent({ ...e, payload: { runId: "r1", to, kind: "parked", status: "failed" } }).ok).toBe(false);
    expect(validateEvent({ ...e, payload: { runId: "r1", to, kind: "finished", status: "succeeded" } }).ok).toBe(false);
    expect(validateEvent({ ...e, payload: { runId: "r1", to, kind: "finished", status: "failed", spentCents: 3 } }).ok).toBe(false);
    expect(validateEvent({ ...e, payload: { runId: "r1", to, kind: "finished", status: "succeeded", spentCents: 3, error: failure } }).ok).toBe(false);
    // no words: the summary and the question live in the run record (ADR 0001)
    expect(validateEvent({ ...e, payload: { runId: "r1", to, kind: "finished", status: "succeeded", spentCents: 3, summary: "done" } }).ok).toBe(false);
    expect(validateEvent({ ...e, payload: { runId: "r1", to, kind: "parked", question: "Which repo?" } }).ok).toBe(false);
    expect(validateEvent({ ...e, payload: { runId: "r1", to: { kind: "session", ref: "my secret chat" }, kind: "parked" } }).ok).toBe(false);
  });

  it("requires parentRunId on a subagent's agent.spawned", () => {
    const e = { ...agentBase, type: "agent.spawned" };
    const p = { runId: "run-2", kind: "subagent", approvalTier: 1, budget: { limitCents: 10, spentCents: 0 } };
    expect(validateEvent({ ...e, payload: p }).ok).toBe(false);
    expect(validateEvent({ ...e, payload: { ...p, parentRunId: "run-1" } }).ok).toBe(true);
  });
});

describe("extension event registration", () => {
  it("accepts a registered extension type only through its own schema", () => {
    const v = createEventValidator();
    expect(v.validate(syncDone).ok).toBe(false);
    const r = v.register("sync.done", syncSchema());
    expect(r.ok ? "ok" : r.error.message).toBe("ok");
    expect(v.registered.get("sync.done")).toBe(SYNC_ID);
    expect(v.validate(syncDone).ok).toBe(true);
    expect(v.validate({ ...syncDone, payload: { jobId: "job_1", text: "my PIN is 1234" } }).ok).toBe(false);
    expect(v.validate(pinEvent).ok).toBe(false);
  });

  it("keeps registrations per validator", () => {
    const v = createEventValidator();
    expect(v.register("sync.done", syncSchema()).ok).toBe(true);
    expect(createEventValidator().validate(syncDone).ok).toBe(false);
    expect(validateEvent(syncDone).ok).toBe(false);
  });

  it("refuses to replace a core type", () => {
    const v = createEventValidator();
    const schema = syncSchema({ properties: { type: { const: "agent.spawned" }, payload: { type: "object", additionalProperties: false } } });
    const r = v.register("agent.spawned", schema);
    expect(!r.ok && r.error.code).toBe("conflict");
    expect(v.registered.size).toBe(0);
  });

  it("refuses a duplicate type or a duplicate $id", () => {
    const v = createEventValidator();
    expect(v.register("sync.done", syncSchema()).ok).toBe(true);
    const again = v.register("sync.done", syncSchema({ $id: "https://nova.invalid/other.json" }));
    expect(!again.ok && again.error.code).toBe("conflict");
    const sameId = v.register("sync.started", syncSchema({ properties: { type: { const: "sync.started" }, payload: { type: "object", additionalProperties: false } } }));
    expect(!sameId.ok && sameId.error.code).toBe("conflict");
    expect([...v.registered.keys()]).toEqual(["sync.done"]);
  });

  it("refuses a schema whose payload is not closed", () => {
    const open = [
      { type: "object", properties: { jobId: { type: "string" } } },
      { type: "object", additionalProperties: true },
      { type: "object", additionalProperties: { type: "string" } },
      { type: "object", additionalProperties: false, properties: { detail: { type: "object" } } },
      { type: "object", additionalProperties: false, properties: { items: { type: "array", items: { type: "object", properties: {} } } } },
      { type: "object", additionalProperties: false, patternProperties: { "^x": { type: "string" } } },
      { $ref: "https://nova.invalid/elsewhere.json" },
      true,
    ];
    for (const payload of open) {
      const v = createEventValidator();
      const r = v.register("sync.done", syncSchema({ properties: { type: { const: "sync.done" }, payload } }));
      expect(r.ok, JSON.stringify(payload)).toBe(false);
      expect(!r.ok && r.error.code).toBe("invalid-input");
      expect(v.validate(syncDone).ok).toBe(false);
    }
  });

  it("accepts a closed payload declared under $defs", () => {
    const v = createEventValidator();
    const schema = syncSchema({
      properties: { type: { const: "sync.done" }, payload: { $ref: "#/$defs/Payload" } },
      $defs: { Payload: { type: "object", additionalProperties: false, required: ["jobId"], properties: { jobId: { type: "string" } } } },
    });
    expect(v.register("sync.done", schema).ok).toBe(true);
    expect(v.validate(syncDone).ok).toBe(true);
    expect(v.validate({ ...syncDone, payload: { jobId: "j", note: "x" } }).ok).toBe(false);
  });

  it("refuses a schema that does not compose the envelope, does not fix its type, or names a bad type", () => {
    const v = createEventValidator();
    expect(v.register("sync.done", syncSchema({ allOf: [] })).ok).toBe(false);
    expect(v.register("sync.done", syncSchema({ properties: { type: { const: "sync.other" }, payload: { type: "object", additionalProperties: false } } })).ok).toBe(false);
    expect(v.register("sync.done", syncSchema({ $id: "not a uri" })).ok).toBe(false);
    expect(v.register("sync.done", syncSchema({ required: ["type"] })).ok).toBe(false);
    expect(v.register("Not A Type", syncSchema()).ok).toBe(false);
    expect(v.register("sync.done", "schema" as never).ok).toBe(false);
    expect(v.registered.size).toBe(0);
  });
});
