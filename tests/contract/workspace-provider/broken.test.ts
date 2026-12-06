// The workspace-provider contract suite catches bad providers: each one here
// breaks one obligation on purpose, and the matching check must say so.

import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { NovaNotFoundError } from "@nova/contracts/errors/errors";
import { err, ok } from "@nova/contracts/errors/result";
import type { WorkspaceLease, WorkspaceProviderPort, WorkspaceRequest } from "@nova/contracts/ports/workspace-provider.port";
import type { ServiceHealth } from "@nova/contracts/schemas/common";
import { checkHealth, checkIdempotentAcquire, checkRelease, checkReleaseKeepsChanges, checkSeparateRuns } from "./suite.ts";

const healthy = async (): Promise<ServiceHealth> => ({ status: "healthy", checkedAt: new Date().toISOString() });

/** A provider with one obligation overridden. */
function provider(over: Partial<WorkspaceProviderPort>): WorkspaceProviderPort {
  let n = 0;
  const leases = new Map<string, WorkspaceLease>();
  return {
    acquire: async (r: WorkspaceRequest) => {
      let l = leases.get(r.runId);
      if (!l) leases.set(r.runId, (l = { ref: `ws-${++n}`, path: `/tmp/ws/${r.runId}` }));
      return ok({ ...l });
    },
    release: async () => ok(undefined),
    health: healthy,
    ...over,
  };
}

describe("the workspace provider contract suite fails bad providers", () => {
  it("a provider that hands a resumed run a fresh workspace", async () => {
    let n = 0;
    const p = () => provider({ acquire: async (r) => ok({ ref: `ws-${++n}`, path: `/tmp/ws/${r.runId}-${n}` }) });
    expect(await checkIdempotentAcquire(p)).toEqual(["acquiring again for the same run gave a different workspace"]);
  });

  it("a provider that puts every run in the same directory", async () => {
    let n = 0;
    const p = () => provider({ acquire: async () => ok({ ref: `ws-${++n}`, path: "/tmp/ws/shared" }) });
    expect(await checkSeparateRuns(p)).toEqual(["two runs got the same path"]);
  });

  it("a provider whose release refuses a ref it does not know", async () => {
    const released = new Set<string>();
    const p = () => provider({
      release: async (ref) => {
        if (released.has(ref) || !ref.startsWith("ws-")) return err(new NovaNotFoundError(`no workspace ${ref}`));
        released.add(ref);
        return ok(undefined);
      },
    });
    expect(await checkRelease(p)).toEqual(["releasing twice failed", "releasing an unknown ref failed"]);
  });

  it("a provider whose release deletes the workspace with the work nobody took", async () => {
    const root = mkdtempSync(join(tmpdir(), "nova-broken-ws-"));
    try {
      const p = () => {
        const paths = new Map<string, string>();
        return provider({
          acquire: async (r) => {
            const path = join(root, r.runId);
            mkdirSync(path, { recursive: true });
            paths.set(`ws-${r.runId}`, path);
            return ok({ ref: `ws-${r.runId}`, path });
          },
          release: async (ref) => {
            const path = paths.get(ref);
            if (path) rmSync(path, { recursive: true, force: true });
            return ok(undefined);
          },
        });
      };
      expect(await checkReleaseKeepsChanges(p)).toEqual(["release threw away changes nobody took"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("a provider reporting a health status the port does not know", async () => {
    const p = () => provider({ health: async () => ({ status: "fine", checkedAt: new Date().toISOString() }) as unknown as ServiceHealth });
    expect(await checkHealth(p)).toEqual(["health status fine is not one the port knows"]);
  });
});
