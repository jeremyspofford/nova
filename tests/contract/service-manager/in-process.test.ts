// The Service Manager (services/service-manager/) on the process runtime,
// the in-process event bus and a scratch data directory, through its port's
// contract suite.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProcessRuntime } from "@nova/adapter-runtime-process/process-runtime";
import type { ServiceHealthChangedPayload } from "@nova/contracts/events/base-events";
import { InProcessEventBus } from "@nova/core/hub/event-bus";
import { ServiceManager } from "@nova/service-manager/service-manager";
import { validateEvent } from "@nova/shared/event-validator";
import { processFixtures } from "../service-runtime/process-fixtures.ts";
import { serviceManagerContract } from "./suite.ts";

export const FAST_POLICY = {
  intervalOverrideMs: 100,
  retryBaseMs: 50,
  retryMaxMs: 400,
  failureThreshold: 2,
  startupGraceMs: 3000,
  promoteAfter: 2,
  updateTimeoutMs: 3000,
  gateIntervalMs: 50,
  jitter: 0,
};

serviceManagerContract("in-process (services/service-manager on runtime-process)", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "nova-sm-contract-"));
  const runtime = new ProcessRuntime({ stopGraceMs: 2000 });
  const bus = new InProcessEventBus({ validate: validateEvent });
  const events: ServiceHealthChangedPayload[] = [];
  bus.subscribe({ namespaces: ["system"], types: ["service.health-changed"] }, (e) => {
    if (e.type === "service.health-changed") events.push(e.payload);
  });
  const manager = await ServiceManager.open({ dataDir, runtime, bus, policy: FAST_POLICY, log: () => {} });
  return {
    manager,
    fixtures: processFixtures,
    events: () => [...events],
    cleanup: async () => {
      await manager.close();
      await runtime.close();
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
});
