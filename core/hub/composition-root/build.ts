// The composition root: the one place concrete adapters and Nova's own
// services are chosen and wired together (rule 1,
// docs/architecture/14-repo-structure-and-contracts.md). Everything else in
// core/ sees only ports.
//
// Wiring today:
//   service runtime  -> adapters/runtime-process (ProcessRuntime)
//   event bus        -> core/hub/event-bus (InProcessEventBus)
//   service manager  -> services/service-manager (ServiceManager, in-process)
//   request auth     -> DenyAllRequestAuth, or DevLoopbackRequestAuth with --dev-auth
//                       (Authentik, #27, will be wired here behind the same port)
//   agent runtime    -> core/agents (AgentRuntime), data in <dataDir>/agents, with the
//                       workers and workspace provider given to buildHub (none yet in
//                       production: LLM seat workers and a worktree provider arrive as
//                       adapters; tools/dev/agents-demo.ts registers a demo worker)

import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { ProcessRuntime } from "@nova/adapter-runtime-process/process-runtime";
import type { AgentWorker } from "@nova/contracts/ports/agent-worker.port";
import type { RequestAuthPort } from "@nova/contracts/ports/request-auth.port";
import type { WorkspaceProviderPort } from "@nova/contracts/ports/workspace-provider.port";
import { ServiceManager } from "@nova/service-manager/service-manager";
import { DenyAllRequestAuth, DevLoopbackRequestAuth, isLoopback } from "../auth.ts";
import { InProcessEventBus } from "../event-bus.ts";
import { validateEvent } from "@nova/shared/event-validator";
import { validateRun } from "@nova/shared/run-validator";
import { AgentRuntime } from "../../agents/runtime.ts";
import { createHubServer } from "../server.ts";
import type { HubConfig } from "./config.ts";

export interface BuildOptions {
  /** Switch on dev sign-in. Only honoured when the hub listens on a loopback address. */
  devAuth?: boolean;
  version?: string;
  log?: (line: string) => void;
  /** Background-agent workers to register. */
  workers?: AgentWorker[];
  /** Isolation for workers that require a workspace; without one they are refused. */
  workspaces?: WorkspaceProviderPort;
}

export interface Hub {
  /** Starts listening; resolves with the address. */
  listen(): Promise<AddressInfo>;
  /** Stops accepting requests, stops health polling, stops every service process. */
  close(): Promise<void>;
  url(): string;
  readonly bus: InProcessEventBus;
  readonly manager: ServiceManager;
  readonly runtime: ProcessRuntime;
  readonly agents: AgentRuntime;
}

export async function buildHub(config: HubConfig, options: BuildOptions = {}): Promise<Hub> {
  const log = options.log ?? ((l: string) => console.log(l));

  let auth: RequestAuthPort = new DenyAllRequestAuth();
  if (options.devAuth) {
    const host = config.listen.host;
    if (!isLoopback(host) && host !== "localhost") {
      throw new Error(`--dev-auth needs the hub to listen on a loopback address, not "${host}"`);
    }
    auth = new DevLoopbackRequestAuth({ namespaces: config.devAuthNamespaces });
    log("hub: DEV SIGN-IN IS ON: every request from this machine is treated as the owner. Never use this outside development.");
  }

  const bus = new InProcessEventBus({
    validate: validateEvent,
    onHandlerError: (i) => log(`hub: event handler for ${i.eventType} failed: ${String(i.error)}`),
  });
  const runtime = new ProcessRuntime({
    workDir: config.runtime.workDir,
    logDir: join(config.dataDir, "logs"),
    ...(config.runtime.stopGraceMs !== undefined ? { stopGraceMs: config.runtime.stopGraceMs } : {}),
  });
  const manager = await ServiceManager.open({
    dataDir: config.dataDir,
    runtime,
    bus,
    policy: config.health,
    eventNamespace: config.eventNamespace,
    log: (l) => log(`service-manager: ${l}`),
  });

  const agents = await AgentRuntime.open({
    dataDir: join(config.dataDir, "agents"),
    bus,
    workers: options.workers ?? [],
    machines: config.agents.machines,
    seats: config.agents.seats,
    providerLimits: config.agents.providerLimits,
    pacing: {
      dailyBackgroundCents: config.agents.dailyBackgroundBudgetCents,
      overCap: config.agents.overCap,
      ...(config.agents.timeZone ? { timeZone: config.agents.timeZone } : {}),
    },
    ...(options.workspaces ? { workspaces: options.workspaces } : {}),
    validateRun,
    log: (l) => log(`agents: ${l}`),
  });

  // Every health change goes to the hub log as well.
  bus.subscribe({ namespaces: [config.eventNamespace], types: ["service.*"] }, (e) => {
    log(`event: ${e.type} ${JSON.stringify(e.payload)}`);
  });

  const server = createHubServer({
    services: manager,
    auth,
    bus,
    agents,
    components: { "service-manager": manager, runtime, "event-bus": bus, auth, agents },
    version: options.version ?? "0.0.0",
    log: (l) => log(`hub: ${l}`),
  });

  let address: AddressInfo | undefined;
  return {
    bus,
    manager,
    runtime,
    agents,
    listen: () =>
      new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(config.listen.port, config.listen.host, () => {
          address = server.address() as AddressInfo;
          resolve(address);
        });
      }),
    url: () => {
      if (!address) throw new Error("hub is not listening");
      const host = address.family === "IPv6" ? `[${address.address}]` : address.address;
      return `http://${host}:${address.port}`;
    },
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
      await agents.close();
      manager.close();
      await runtime.close();
    },
  };
}
