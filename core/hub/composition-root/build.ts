// The composition root: the one place concrete adapters and Nova's own
// services are chosen and wired together (rule 1,
// docs/architecture/14-repo-structure-and-contracts.md). Everything else in
// core/ sees only ports.
//
// Wiring today:
//   service runtime  -> adapters/runtime-process (ProcessRuntime)
//   event bus        -> core/hub/event-bus (InProcessEventBus)
//   service manager  -> services/service-manager (ServiceManager, in-process)
//   device registry  -> core/devices (FileDeviceRegistry), schema validators from
//                       packages/shared/src/device-validator.ts
//   request auth     -> DenyAllRequestAuth, or DevTokenRequestAuth with --dev-auth
//                       (a random token per start, in <dataDir>/dev-auth-token, 0600)
//                       (Authentik, #27, will be wired here behind the same port)
//   agent runtime    -> core/agents (AgentRuntime), data in <dataDir>/agents, with the
//                       workers and workspace provider given to buildHub (none yet in
//                       production: LLM seat workers and a worktree provider arrive as
//                       adapters; agents-demo.dev.ts registers the demo count-files-worker.dev.ts)
//   memory           -> core/memory FileMemoryStore on config.memory.root, with the
//                       grep index (vector and Graphiti indexes join the indexes map)

import { mkdirSync, rmSync, writeFileSync, chmodSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { ProcessRuntime } from "@nova/adapter-runtime-process/process-runtime";
import type { AgentWorker } from "@nova/contracts/ports/agent-worker.port";
import type { RequestAuthPort } from "@nova/contracts/ports/request-auth.port";
import type { WorkspaceProviderPort } from "@nova/contracts/ports/workspace-provider.port";
import { ServiceManager } from "@nova/service-manager/service-manager";
import { DenyAllRequestAuth, DevTokenRequestAuth, isLoopback } from "../auth.ts";
import { InProcessEventBus } from "../event-bus.ts";
import { FileDeviceRegistry } from "../../devices/registry.ts";
import { deviceValidators } from "@nova/shared/device-validator";
import { validateEvent } from "@nova/shared/event-validator";
import { validateRun } from "@nova/shared/run-validator";
import { AgentRuntime } from "../../agents/runtime.ts";
import { createHubServer } from "../server.ts";
import { FileMemoryStore } from "../../memory/file-store.ts";
import { GrepIndex } from "../../memory/grep-index.ts";
import { memoryValidators } from "@nova/shared/memory-validator";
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
  /**
   * Called once with the dev sign-in token and the file it was written to,
   * so the caller can show it to the person who started the hub. The token
   * never goes through `log`.
   */
  onDevToken?: (token: string, file: string) => void;
}

/** Name of the dev sign-in token file inside the data directory. */
export const DEV_TOKEN_FILE = "dev-auth-token";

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
  readonly memory: FileMemoryStore;
  readonly devices: FileDeviceRegistry;
  /** The dev sign-in token, when --dev-auth is on. */
  readonly devToken?: string;
}

export async function buildHub(config: HubConfig, options: BuildOptions = {}): Promise<Hub> {
  const log = options.log ?? ((l: string) => console.log(l));

  const authLog = (l: string) => log(`hub: auth: ${l}`);
  let auth: RequestAuthPort = new DenyAllRequestAuth({ log: authLog });
  let devToken: string | undefined;
  const tokenFile = join(config.dataDir, DEV_TOKEN_FILE);
  if (options.devAuth) {
    const host = config.listen.host;
    if (!isLoopback(host) && host !== "localhost") {
      throw new Error(`--dev-auth needs the hub to listen on a loopback address, not "${host}"`);
    }
    devToken = DevTokenRequestAuth.newToken();
    mkdirSync(config.dataDir, { recursive: true });
    writeFileSync(tokenFile, `${devToken}\n`, { mode: 0o600 });
    chmodSync(tokenFile, 0o600); // the mode above applies only when the file is new
    auth = new DevTokenRequestAuth({ grants: [{ token: devToken, id: "dev-owner", namespaces: config.devAuthNamespaces }], log: authLog });
    log(`hub: DEV SIGN-IN IS ON: requests from this machine carrying the dev token are the owner (token file: ${tokenFile}). Never use this outside development.`);
    options.onDevToken?.(devToken, tokenFile);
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

  const devices = await FileDeviceRegistry.open({
    dataDir: config.dataDir,
    bus,
    eventNamespace: config.eventNamespace,
    validate: deviceValidators,
    ...config.devices,
    log: (l) => log(`devices: ${l}`),
  });

  // Every health change goes to the hub log as well (ids and statuses only).
  bus.subscribe({ namespaces: [config.eventNamespace], types: ["service.*", "device.*"] }, (e) => {
    log(`event: ${e.type} ${JSON.stringify(e.payload)}`);
  });

  const memory = await FileMemoryStore.open({
    root: config.memory.root,
    indexes: { grep: new GrepIndex() },
    bus,
    validate: memoryValidators,
    journal: { device: config.memory.device, agent: "hub", project: "memory", sessionId: `hub-${Date.now().toString(36)}` },
    log: (l) => log(l),
  });
  log(`hub: memory at ${config.memory.root} (${(await memory.health()).message})`);

  const server = createHubServer({
    services: manager,
    auth,
    bus,
    agents,
    memory,
    devices,
    components: { "service-manager": manager, runtime, "event-bus": bus, auth, memory, agents, devices },
    version: options.version ?? "0.0.0",
    publicHosts: config.listen.publicHosts,
    allowedOrigins: config.allowedOrigins,
    log: (l) => log(`hub: ${l}`),
  });

  let address: AddressInfo | undefined;
  return {
    bus,
    manager,
    runtime,
    agents,
    memory,
    devices,
    ...(devToken !== undefined ? { devToken } : {}),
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
      // Changes in progress finish (an update's health gate is cut short) before
      // the runtime stops everything, so no process starts after close().
      devices.close();
      await manager.close();
      await runtime.close();
      if (devToken !== undefined) rmSync(tokenFile, { force: true });
    },
  };
}
