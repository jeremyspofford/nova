import { describe, expect, it } from "vitest";
import { validateRun } from "./run-validator.ts";

const run = () => ({
  id: "run-1",
  kind: "worker",
  status: "paused",
  pauseReason: "preempted",
  progress: "counted 3 of 6 files",
  goal: "count files",
  spawnedBy: { kind: "session", ref: "chat-1" },
  namespace: "personal",
  approvalTier: 1,
  budget: { limitCents: 100, spentCents: 3 },
  createdAt: "2026-12-05T14:00:00Z",
  updatedAt: "2026-12-05T14:01:00Z",
});

describe("validateRun", () => {
  it("accepts a valid run with progress and a pause reason", () => {
    const r = validateRun(run());
    expect(r.ok ? [] : r.error.issues).toEqual([]);
  });

  it("rejects an unknown pause reason and a finished run without finishedAt", () => {
    expect(validateRun({ ...run(), pauseReason: "tired" }).ok).toBe(false);
    expect(validateRun({ ...run(), status: "succeeded" }).ok).toBe(false);
  });
});
