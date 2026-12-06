import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { validateServiceRecord } from "./service-record-validator.ts";

const manifest = JSON.parse(
  readFileSync(join(import.meta.dirname, "../../../tests/fixtures/contracts/valid/service-manifest.service-manager.json"), "utf8"),
) as Record<string, unknown>;

const record = () => ({
  serviceId: "service-manager",
  state: "running",
  active: { version: "0.1.0", manifest, installedAt: "2026-12-05T14:00:00Z", status: "active" },
  history: [],
  health: { status: "unknown", checkedAt: "2026-12-05T14:00:00Z" },
  installedAt: "2026-12-05T14:00:00Z",
  updatedAt: "2026-12-05T14:00:00Z",
});

describe("validateServiceRecord", () => {
  it("accepts a valid record", () => {
    const r = validateServiceRecord(record());
    expect(r.ok ? [] : r.error.issues).toEqual([]);
  });

  it("rejects an unknown state and a broken embedded manifest", () => {
    const bad = { ...record(), state: "dancing" };
    (bad.active.manifest as Record<string, unknown>) = { ...manifest, kind: "gadget" };
    const r = validateServiceRecord(bad);
    expect(r.ok).toBe(false);
    const paths = r.ok ? [] : r.error.issues.map((i) => i.path);
    expect(paths).toContain("/state");
    expect(paths).toContain("/active/manifest/kind");
  });
});
