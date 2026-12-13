import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { parse } from "yaml";
import { validateServiceManifest } from "@nova/shared/manifest-validator";

const ROOT = join(import.meta.dirname, "../../..");
/** Each port's current version: a manifest names the one it implements. */
const versions = JSON.parse(readFileSync(join(ROOT, "contracts/versions.json"), "utf8")) as Record<string, string>;

it.each([
  ["adapters/runtime-process/manifest.yaml", "service-runtime"],
  ["adapters/backup-restic/manifest.yaml", "backup"],
  ["services/service-manager/manifest.yaml", "service-manager"],
])("%s is a valid manifest implementing %s at its current version", (file, port) => {
  const r = validateServiceManifest(parse(readFileSync(join(ROOT, file), "utf8")));
  expect(r.ok ? [] : r.error.issues).toEqual([]);
  expect(r.ok && r.value.implements).toEqual([{ port, contractVersion: versions[`ports/${port}.port`] }]);
});
