import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll } from "vitest";
import { FileMemoryStore } from "@nova/core/memory/file-store";
import { GrepIndex } from "@nova/core/memory/grep-index";
import { memoryValidators } from "@nova/shared/memory-validator";
import { memoryContract } from "./suite.ts";

const roots: string[] = [];
afterAll(() => roots.forEach((r) => rmSync(r, { recursive: true, force: true })));

memoryContract("file store (core/memory) + grep index", async (bus) => {
  const root = mkdtempSync(join(tmpdir(), "nova-memory-contract-"));
  roots.push(root);
  return FileMemoryStore.open({
    root,
    indexes: { grep: new GrepIndex() },
    bus,
    validate: memoryValidators,
    journal: { device: "dell-xps-8960", agent: "hub", project: "memory", sessionId: "contract-suite" },
  });
});
