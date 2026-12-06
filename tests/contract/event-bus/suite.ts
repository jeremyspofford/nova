// Contract suite for contracts/ports/event-bus.port.ts. Every event-bus
// implementation runs these identical cases:
//
//   eventBusContract("in-process", () => new InProcessEventBus({ validate: validateEvent }));
//
// Every event here is a core BaseEvent: publish() takes nothing else, and the
// bus refuses a type with no schema (ADR 0001, "Unknown event types fail closed").

import { describe, expect, it } from "vitest";
import type { BaseEvent, MemoryDeletedEvent, MemoryWrittenEvent } from "@nova/contracts/events/base-events";
import type { EventEnvelope } from "@nova/contracts/events/envelope";
import type { EventBusPort } from "@nova/contracts/ports/event-bus.port";
import { waitFor } from "../wait.ts";

let seq = 0;
const envelope = (namespace: string) => {
  seq += 1;
  return {
    specVersion: 1 as const,
    id: `evt-${seq}`,
    time: "2026-12-05T14:03:00Z",
    namespace,
    source: { kind: "core" as const, id: "contract-suite" },
  };
};

/** A `memory.written` event; `recordId` doubles as a sequence marker in the ordering cases. */
export function written(namespace: string, recordId = `mem_${seq}`): MemoryWrittenEvent {
  return { ...envelope(namespace), type: "memory.written", payload: { recordId } };
}

export function deleted(namespace: string, recordId = `mem_${seq}`): MemoryDeletedEvent {
  return { ...envelope(namespace), type: "memory.deleted", payload: { recordId, state: "deleted" } };
}

/** A payload field of a delivered event, read without assuming its type. */
function field(e: BaseEvent, key: string): unknown {
  return Object.entries(e.payload).find(([k]) => k === key)?.[1];
}

/** Publishes something that is not a BaseEvent, the way a JavaScript caller or a cast could. */
function publishUntyped(bus: EventBusPort, e: unknown) {
  return bus.publish(e as BaseEvent);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function eventBusContract(name: string, makeBus: () => EventBusPort | Promise<EventBusPort>): void {
  describe(`event bus contract: ${name}`, () => {
    it("rejects an invalid envelope with invalid-input and delivers nothing", async () => {
      const bus = await makeBus();
      const got: BaseEvent[] = [];
      bus.subscribe({ namespaces: ["personal"] }, (e) => void got.push(e));
      const r = await bus.publish({ ...written("personal"), namespace: "Bad Namespace" });
      expect(r.ok).toBe(false);
      expect(!r.ok && r.error.code).toBe("invalid-input");
      await sleep(30);
      expect(got).toEqual([]);
    });

    it("rejects a base event whose payload does not match its type", async () => {
      const bus = await makeBus();
      const r = await publishUntyped(bus, { ...written("system"), type: "service.health-changed", payload: { serviceId: "x" } });
      expect(!r.ok && r.error.code).toBe("invalid-input");
    });

    // ADR 0001, "Unknown event types fail closed": the envelope alone accepts any
    // payload, so a type with no schema is refused, never envelope-checked only.
    it("refuses an event type with no schema, even when its envelope is valid, and delivers nothing", async () => {
      const bus = await makeBus();
      const got: BaseEvent[] = [];
      bus.subscribe({ namespaces: ["personal"] }, (e) => void got.push(e));
      const { type: _t, payload: _p, ...rest } = written("personal");
      const pin: EventEnvelope = { ...rest, type: "message.appended", payload: { text: "my PIN is 1234" } };
      const r = await publishUntyped(bus, pin);
      expect(r.ok).toBe(false);
      expect(!r.ok && r.error.code).toBe("invalid-input");
      expect(!r.ok && JSON.stringify(r.error)).not.toContain("1234");
      for (const type of [undefined, 42, "", "__proto__", "toString", "demo.ping"]) {
        expect((await publishUntyped(bus, { ...rest, type, payload: {} })).ok).toBe(false);
      }
      await sleep(30);
      expect(got).toEqual([]);
    });

    it("refuses a known type carrying text in its payload", async () => {
      const bus = await makeBus();
      const r = await publishUntyped(bus, { ...written("personal"), payload: { recordId: "mem_1", text: "my PIN is 1234" } });
      expect(!r.ok && r.error.code).toBe("invalid-input");
    });

    it("rejects a malformed filter", async () => {
      const bus = await makeBus();
      expect(bus.subscribe({ namespaces: ["Not Valid"] }, () => {}).ok).toBe(false);
      expect(bus.subscribe({ namespaces: ["personal"], types: ["NOT A TYPE"] }, () => {}).ok).toBe(false);
    });

    it("delivers only events in the subscriber's namespaces, including sub-namespaces", async () => {
      const bus = await makeBus();
      const got: string[] = [];
      const sub = bus.subscribe({ namespaces: ["client"] }, (e) => void got.push(e.namespace));
      expect(sub.ok).toBe(true);
      for (const ns of ["client", "client/acme", "clientx", "personal"]) {
        expect((await bus.publish(written(ns))).ok).toBe(true);
      }
      await waitFor("two deliveries", () => got.length >= 2);
      await sleep(30);
      expect(got).toEqual(["client", "client/acme"]);
    });

    it("subscribing with no namespaces receives nothing", async () => {
      const bus = await makeBus();
      const got: BaseEvent[] = [];
      bus.subscribe({ namespaces: [] }, (e) => void got.push(e));
      await bus.publish(written("personal"));
      await sleep(30);
      expect(got).toEqual([]);
    });

    it("filters by exact type and by family", async () => {
      const bus = await makeBus();
      const exact: string[] = [];
      const family: string[] = [];
      bus.subscribe({ namespaces: ["personal"], types: ["memory.written"] }, (e) => void exact.push(e.type));
      bus.subscribe({ namespaces: ["personal"], types: ["memory.*"] }, (e) => void family.push(e.type));
      await bus.publish(written("personal"));
      await bus.publish(deleted("personal"));
      const { type: _t, payload: _p, ...rest } = written("personal");
      await bus.publish({ ...rest, type: "service.health-changed", payload: { serviceId: "demo", previous: "unknown", current: "healthy" } });
      await waitFor("family deliveries", () => family.length >= 2);
      await sleep(30);
      expect(exact).toEqual(["memory.written"]);
      expect(family).toEqual(["memory.written", "memory.deleted"]);
    });

    it("resolves publish before handlers run, and a slow handler does not block the publisher", async () => {
      const bus = await makeBus();
      let ran = false;
      bus.subscribe({ namespaces: ["personal"] }, async () => {
        await sleep(200);
        ran = true;
      });
      const started = Date.now();
      expect((await bus.publish(written("personal"))).ok).toBe(true);
      expect(Date.now() - started).toBeLessThan(150);
      expect(ran).toBe(false);
      await waitFor("handler", () => ran);
    });

    it("delivers in publish order, one at a time per subscriber", async () => {
      const bus = await makeBus();
      const got: unknown[] = [];
      let inFlight = 0;
      let maxInFlight = 0;
      bus.subscribe({ namespaces: ["personal"] }, async (e) => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await sleep(Math.random() * 10);
        got.push(field(e, "recordId"));
        inFlight -= 1;
      });
      for (let i = 0; i < 10; i++) await bus.publish(written("personal", `mem_${i}`));
      await waitFor("ten deliveries", () => got.length === 10);
      expect(got).toEqual(Array.from({ length: 10 }, (_, i) => `mem_${i}`));
      expect(maxInFlight).toBe(1);
    });

    it("isolates a failing handler from the publisher, other subscribers and its own later events", async () => {
      const bus = await makeBus();
      const bad: unknown[] = [];
      const good: unknown[] = [];
      bus.subscribe({ namespaces: ["personal"] }, (e) => {
        bad.push(field(e, "recordId"));
        throw new Error("handler blew up");
      });
      bus.subscribe({ namespaces: ["personal"] }, async (e) => {
        good.push(field(e, "recordId"));
        await Promise.reject(new Error("async blow-up"));
      });
      expect((await bus.publish(written("personal", "mem_1"))).ok).toBe(true);
      expect((await bus.publish(written("personal", "mem_2"))).ok).toBe(true);
      await waitFor("both deliveries to both", () => bad.length === 2 && good.length === 2);
      expect(bad).toEqual(["mem_1", "mem_2"]);
      expect(good).toEqual(["mem_1", "mem_2"]);
    });

    it("stops delivery after unsubscribe, and unsubscribe is idempotent", async () => {
      const bus = await makeBus();
      const got: string[] = [];
      const sub = bus.subscribe({ namespaces: ["personal"] }, (e) => void got.push(e.id));
      expect(sub.ok).toBe(true);
      if (!sub.ok) return;
      await bus.publish(written("personal"));
      await waitFor("first", () => got.length === 1);
      sub.value.unsubscribe();
      sub.value.unsubscribe();
      await bus.publish(written("personal"));
      await sleep(30);
      expect(got.length).toBe(1);
    });

    it("reports its own health", async () => {
      const bus = await makeBus();
      const h = await bus.health();
      expect(h.status).toBe("healthy");
      expect(typeof h.checkedAt).toBe("string");
    });
  });
}
