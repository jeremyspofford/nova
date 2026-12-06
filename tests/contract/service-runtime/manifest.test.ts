import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { parse } from "yaml";
import { validateServiceManifest } from "@nova/shared/manifest-validator";

it("adapters/runtime-process/manifest.yaml is a valid manifest implementing service-runtime 1.0.0", () => {
  const raw = parse(readFileSync(join(import.meta.dirname, "../../../adapters/runtime-process/manifest.yaml"), "utf8"));
  const r = validateServiceManifest(raw);
  expect(r.ok ? [] : r.error.issues).toEqual([]);
  expect(r.ok && r.value.implements).toEqual([{ port: "service-runtime", contractVersion: "1.0.0" }]);
});
