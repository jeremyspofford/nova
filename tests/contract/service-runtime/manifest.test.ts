import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { parse } from "yaml";
import { validateServiceManifest } from "@nova/shared/manifest-validator";

const ROOT = join(import.meta.dirname, "../../..");

it.each([
  ["adapters/runtime-process/manifest.yaml", "service-runtime"],
  ["adapters/backup-restic/manifest.yaml", "backup"],
  ["services/service-manager/manifest.yaml", "service-manager"],
])("%s is a valid manifest implementing %s 1.0.0", (file, port) => {
  const r = validateServiceManifest(parse(readFileSync(join(ROOT, file), "utf8")));
  expect(r.ok ? [] : r.error.issues).toEqual([]);
  expect(r.ok && r.value.implements).toEqual([{ port, contractVersion: "1.0.0" }]);
});
