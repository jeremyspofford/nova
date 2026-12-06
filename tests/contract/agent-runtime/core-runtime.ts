// Opens core/agents AgentRuntime from a contract-suite config (shared by the real and the broken-runtime tests).
import { AgentRuntime } from "@nova/core/agents/runtime";
import { validateRun } from "@nova/shared/run-validator";
import type { RuntimeConfig } from "./suite.ts";

export function openCoreRuntime(c: RuntimeConfig, workers = c.workers): Promise<AgentRuntime> {
  return AgentRuntime.open({
    dataDir: c.dataDir, bus: c.bus, clock: c.clock, workers, machines: c.machines, validateRun,
    ...(c.seats ? { seats: c.seats } : {}), ...(c.workspaces ? { workspaces: c.workspaces } : {}),
    pacing: { dailyBackgroundCents: c.dailyBackgroundCents }, retainFinishedMs: c.retainFinishedMs,
    handoffRetry: { attempts: 5, baseMs: 1000 },
    // An abandoned call that never ends gives its slot back after 100 ms (real time), not 5 s.
    abortDrainMs: 100,
  });
}
