// Contract suite for contracts/ports/workspace-provider.port.ts. Every
// workspace provider (a git-worktree adapter, a sandbox adapter) runs these
// identical cases:
//
//   workspaceProviderContract("git-worktree", () => new GitWorktreeProvider({ ... }));

import { describe, expect, it } from "vitest";
import type { WorkspaceProviderPort } from "@nova/contracts/ports/workspace-provider.port";

export function workspaceProviderContract(name: string, make: () => WorkspaceProviderPort | Promise<WorkspaceProviderPort>): void {
  describe(`workspace provider contract: ${name}`, () => {
    const req = (runId: string) => ({ runId, namespace: "personal", purpose: `test ${runId}` });

    it("acquire is idempotent per run: a resumed run keeps its workspace", async () => {
      const p = await make();
      const a = await p.acquire(req("run-a"));
      const again = await p.acquire(req("run-a"));
      expect(a.ok && again.ok).toBe(true);
      if (a.ok && again.ok) expect(again.value).toEqual(a.value);
    });

    it("two runs never share a path", async () => {
      const p = await make();
      const a = await p.acquire(req("run-a"));
      const b = await p.acquire(req("run-b"));
      if (!a.ok || !b.ok) throw new Error("acquire failed");
      expect(a.value.path).not.toBe(b.value.path);
      expect(a.value.ref).not.toBe(b.value.ref);
    });

    it("release is idempotent and accepts an unknown ref", async () => {
      const p = await make();
      const a = await p.acquire(req("run-a"));
      if (!a.ok) throw new Error("acquire failed");
      expect((await p.release(a.value.ref)).ok).toBe(true);
      expect((await p.release(a.value.ref)).ok).toBe(true);
      expect((await p.release("never-issued")).ok).toBe(true);
    });

    it("reports health", async () => {
      const p = await make();
      const h = await p.health();
      expect(["healthy", "degraded", "unhealthy", "unknown"]).toContain(h.status);
    });
  });
}
