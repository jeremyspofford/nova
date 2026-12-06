import { describe, expect, it } from "vitest";
import type { BaseEvent } from "@nova/contracts/events/base-events";
import { envelopeSchema } from "@nova/contracts/events/envelope";
import { createEventValidator, validateEvent } from "@nova/shared/event-validator";
import { InProcessEventBus } from "@nova/core/hub/event-bus";
import { waitFor } from "../wait.ts";
import { eventBusContract } from "./suite.ts";

eventBusContract("in-process (core/hub)", () => new InProcessEventBus({ validate: validateEvent, onHandlerError: () => {} }));

describe("in-process bus with a registered extension type", () => {
  const base = { specVersion: 1, time: "2026-12-05T14:03:00Z", namespace: "personal", source: { kind: "service", id: "sync" } };

  it("delivers the extension type only after registration, and only with its closed payload", async () => {
    const validator = createEventValidator();
    const bus = new InProcessEventBus({ validate: validator.validate, onHandlerError: () => {} });
    const got: unknown[] = [];
    bus.subscribe({ namespaces: ["personal"] }, (e) => void got.push(e.payload));
    const done = { ...base, id: "evt-1", type: "sync.done", payload: { jobId: "job_1" } };
    // An extension type is not a BaseEvent; a JavaScript publisher (or a cast) is the only way in.
    const publish = (e: unknown) => bus.publish(e as BaseEvent);

    expect((await publish(done)).ok).toBe(false);
    const reg = validator.register("sync.done", {
      $id: "https://nova.invalid/packages/sync/events/sync-done.schema.json",
      allOf: [{ $ref: envelopeSchema.$id }],
      type: "object",
      required: ["type", "payload"],
      properties: {
        type: { const: "sync.done" },
        payload: { type: "object", additionalProperties: false, required: ["jobId"], properties: { jobId: { type: "string" } } },
      },
    });
    expect(reg.ok).toBe(true);
    expect((await publish(done)).ok).toBe(true);
    expect((await publish({ ...done, id: "evt-2", payload: { jobId: "job_1", text: "my PIN is 1234" } })).ok).toBe(false);
    expect((await publish({ ...done, id: "evt-3", type: "message.appended", payload: { text: "my PIN is 1234" } })).ok).toBe(false);
    await waitFor("one delivery", () => got.length === 1);
    expect(got).toEqual([{ jobId: "job_1" }]);
  });
});
