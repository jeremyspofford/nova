// Contract suite for contracts/ports/workspace-provider.port.ts. Every
// workspace provider (a git-worktree adapter, a sandbox adapter) runs these
// identical cases:
//
//   workspaceProviderContract("git-worktree", () => new GitWorktreeProvider({ ... }));
//
// Each obligation is also exported as a check returning its violations, so
// tests/contract/workspace-provider/broken.test.ts can prove a bad provider fails.

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { WorkspaceProviderPort } from "@nova/contracts/ports/workspace-provider.port";

export type MakeProvider = () => WorkspaceProviderPort | Promise<WorkspaceProviderPort>;

const req = (runId: string) => ({ runId, namespace: "personal", purpose: `agent run ${runId}` });

/** acquire is idempotent per run: a resumed run keeps its workspace. */
export async function checkIdempotentAcquire(make: MakeProvider): Promise<string[]> {
  const p = await make();
  const a = await p.acquire(req("run-a"));
  const again = await p.acquire(req("run-a"));
  if (!a.ok || !again.ok) return ["acquire failed"];
  return JSON.stringify(again.value) === JSON.stringify(a.value) ? [] : ["acquiring again for the same run gave a different workspace"];
}

/** Two runs never share a path or a ref. */
export async function checkSeparateRuns(make: MakeProvider): Promise<string[]> {
  const p = await make();
  const a = await p.acquire(req("run-a"));
  const b = await p.acquire(req("run-b"));
  if (!a.ok || !b.ok) return ["acquire failed"];
  const v: string[] = [];
  if (a.value.path === b.value.path) v.push("two runs got the same path");
  if (a.value.ref === b.value.ref) v.push("two runs got the same ref");
  return v;
}

/** release is idempotent and accepts an unknown ref. */
export async function checkRelease(make: MakeProvider): Promise<string[]> {
  const p = await make();
  const a = await p.acquire(req("run-a"));
  if (!a.ok) return ["acquire failed"];
  const v: string[] = [];
  if (!(await p.release(a.value.ref)).ok) v.push("release failed");
  if (!(await p.release(a.value.ref)).ok) v.push("releasing twice failed");
  if (!(await p.release("never-issued")).ok) v.push("releasing an unknown ref failed");
  return v;
}

/**
 * release() keeps work the run left that nobody took: a file the run wrote
 * in its workspace is there again when the run's workspace is acquired after
 * the release (the owner has neither accepted nor discarded it).
 */
export async function checkReleaseKeepsChanges(make: MakeProvider): Promise<string[]> {
  const p = await make();
  const a = await p.acquire(req("run-keep"));
  if (!a.ok) return ["acquire failed"];
  const file = "left-by-the-run.txt";
  const text = "work nobody took yet\n";
  try {
    writeFileSync(join(a.value.path, file), text);
  } catch {
    return ["the workspace path cannot be written to"];
  }
  if (!(await p.release(a.value.ref)).ok) return ["release failed"];
  const again = await p.acquire(req("run-keep"));
  if (!again.ok) return ["acquiring the run's workspace again after release failed"];
  let found: string | undefined;
  try {
    found = readFileSync(join(again.value.path, file), "utf8");
  } catch {
    found = undefined;
  }
  return found === text ? [] : ["release threw away changes nobody took"];
}

/** Reports a known health status. */
export async function checkHealth(make: MakeProvider): Promise<string[]> {
  const p = await make();
  const h = await p.health();
  return ["healthy", "degraded", "unhealthy", "unknown"].includes(h.status) ? [] : [`health status ${String(h.status)} is not one the port knows`];
}

export function workspaceProviderContract(name: string, make: MakeProvider): void {
  describe(`workspace provider contract: ${name}`, () => {
    it("acquire is idempotent per run: a resumed run keeps its workspace", async () => expect(await checkIdempotentAcquire(make)).toEqual([]));
    it("two runs never share a path", async () => expect(await checkSeparateRuns(make)).toEqual([]));
    it("release is idempotent and accepts an unknown ref", async () => expect(await checkRelease(make)).toEqual([]));
    it("release keeps changes nobody took", async () => expect(await checkReleaseKeepsChanges(make)).toEqual([]));
    it("reports health", async () => expect(await checkHealth(make)).toEqual([]));
  });
}
