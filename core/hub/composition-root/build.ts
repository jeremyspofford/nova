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
//                       behind PairedPhoneAuth: a paired phone's signed requests are the owner's,
//                       with or without --dev-auth, in the namespaces devAuthNamespaces names
//   agent runtime    -> core/agents (AgentRuntime), data in <dataDir>/agents, with the
//                       workers and workspace provider given to buildHub (none yet in
//                       production: LLM seat workers and a worktree provider arrive as
//                       adapters; agents-demo.dev.ts registers the demo count-files-worker.dev.ts)
//   memory           -> core/memory FileMemoryStore on config.memory.root, with the
//                       grep index (vector and Graphiti indexes join the indexes map)
//   seats            -> core/seats SeatRegistry from config.seats / config.namespaces
//   chat             -> core/chat ChatStore on config.chat.root + ChatService
//   LLM providers    -> adapters/llm-litellm (LiteLlmProvider) when config.llm is set: it
//                       serves the local seats whose model it lists, and says when the
//                       gateway or Ollama is down (the seat is offline until it is back).
//                       Without it no local or API seat is connected, and chat says so
//                       honestly, never with a made-up reply. No cloud model is reachable.
//                       (BuildOptions.providers: tests hand in their own.)
//   seat driving     -> core/seats SeatRelay (SeatDriverPort): subscription seats are run by
//                       the novad of the paired machine whose name is the seat's machine,
//                       over its signed /api/device/seats/* routes; validators from
//                       packages/shared/src/seat-drive-validator.ts. Chat reaches a driven
//                       seat through DrivenSeatProvider (an LLMProviderPort over the relay).
//   seat connectivity-> an API or local seat is connected when a provider serves it; a
//                       subscription seat when its machine's novad is polling and offers it.
//                       What the machine reports (CLI missing, usage limit) is the seat's
//                       availability, and the picker says why in plain words.
//   backup           -> core/backup BackupService when config.backup is set; the engine from
//                       installedBackupEngine (restic, adapters/backup-restic/),
//                       or BuildOptions.backupEngine (tests hand in the reference repository).
//                       The hub takes <stateDir>/data.lock (core/backup/lock.ts) before it opens
//                       any store and holds it until close(): it does not start while a restore
//                       holds it or one was interrupted, and a restore refuses while it runs.

import { mkdirSync, rmSync, writeFileSync, chmodSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { ProcessRuntime } from "@nova/adapter-runtime-process/process-runtime";
import { MODEL_SERVER } from "@nova/adapter-llm-litellm/gateway-settings";
import { readKeyFile } from "@nova/adapter-llm-litellm/key";
import { LiteLlmProvider } from "@nova/adapter-llm-litellm/provider";
import type { AgentWorker } from "@nova/contracts/ports/agent-worker.port";
import type { RequestAuthPort } from "@nova/contracts/ports/request-auth.port";
import type { WorkspaceProviderPort } from "@nova/contracts/ports/workspace-provider.port";
import { ServiceManager } from "@nova/service-manager/service-manager";
import { DenyAllRequestAuth, DevTokenRequestAuth, isLoopback, PairedPhoneAuth } from "../auth.ts";
import { InProcessEventBus } from "../event-bus.ts";
import { FileDeviceRegistry } from "../../devices/registry.ts";
import { deviceValidators } from "@nova/shared/device-validator";
import { validateEvent } from "@nova/shared/event-validator";
import { validateRun } from "@nova/shared/run-validator";
import { AgentRuntime } from "../../agents/runtime.ts";
import { readConsole } from "../console-files.ts";
import { createHubServer } from "../server.ts";
import { FileMemoryStore } from "../../memory/file-store.ts";
import { GrepIndex } from "../../memory/grep-index.ts";
import { memoryValidators } from "@nova/shared/memory-validator";
import { runtimeSeats, staleProviderLimits, type HubConfig } from "./config.ts";
import { realpath } from "node:fs/promises";
import { readSoulFile } from "./soul.ts";
import type { LlmProviderPort } from "@nova/contracts/ports/llm-provider.port";
import { validateJournalEntry } from "@nova/shared/memory-validator";
import { ChatService, type ProviderResolver } from "../../chat/service.ts";
import { ChatStore } from "../../chat/store.ts";
import { SeatRegistry } from "../../seats/registry.ts";
import type { Seat, SeatAvailability } from "../../seats/seat.ts";
import { problemWords, SeatRelay } from "../../seats/relay.ts";
import { DrivenSeatProvider } from "../../seats/driven-provider.ts";
import { seatDriveValidators } from "@nova/shared/seat-drive-validator";
import { validateBackupStatus } from "@nova/shared/backup-status-validator";
import { hubKeyIn } from "../../backup/empty.ts";
import { BackupService } from "../../backup/service.ts";
import { acquireDataLock, type DataLock } from "../../backup/lock.ts";
import { restoreInterrupted } from "../../backup/restore.ts";
import { removeRestoringLeftovers, removeStagingLeftovers } from "../../backup/folders.ts";
import { backupSettingProblems, cannotWrite, chosenEngine, diskFull, hubBackupSources, hubSchemaCheck, installedBackupEngine, soulOutsideBackup, startsEmpty, type BackupEngineFactory } from "./backup.ts";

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
  /**
   * The LLM provider for a seat, instead of the one config.llm sets up. Tests
   * hand in the reference client.
   */
  providers?: ProviderResolver;
  /** The backup engine for config.backup. Default: the installed one (restic). Tests hand in the reference repository. */
  backupEngine?: BackupEngineFactory;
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
  readonly seats: SeatRegistry;
  readonly chat: ChatService;
  readonly devices: FileDeviceRegistry;
  readonly seatRelay: SeatRelay;
  /** Backups, when config.backup is set. */
  readonly backup?: BackupService;
  /** The dev sign-in token, when --dev-auth is on. */
  readonly devToken?: string;
}

export async function buildHub(config: HubConfig, options: BuildOptions = {}): Promise<Hub> {
  const log = options.log ?? ((l: string) => console.log(l));
  // Backups first: a hub with bad backup settings does not start, and the data
  // lock is taken before any store opens: not while a restore holds it, not
  // after one was interrupted, and never two hubs on one data folder.
  let lock: DataLock | undefined;
  if (config.backup) {
    const problems = backupSettingProblems(config);
    if (problems.length > 0) throw new Error(`backup settings are invalid:\n  - ${problems.join("\n  - ")}`);
    const taken = acquireDataLock(config.backup.stateDir, "hub", log);
    if (!taken.ok) throw new Error(`the hub does not start: ${taken.error.message}`);
    lock = taken.value;
    if (restoreInterrupted(config.backup.stateDir)) {
      lock.release();
      throw new Error("the hub does not start: a restore was interrupted; put it back first: npm run hub:restore -- --recover");
    }
    const [a, b] = [removeStagingLeftovers(config.backup.stateDir), removeRestoringLeftovers(hubBackupSources(config))];
    if (a.removed + b.removed > 0) log(`backup: removed ${a.removed + b.removed} leftover(s) of an earlier restore`);
    if (a.left + b.left > 0) log(`backup: ${a.left + b.left} leftover(s) of an earlier restore hold plain text and could not be removed (see health)`);
  }
  try {
    return await buildHubLocked(config, options, log, lock);
  } catch (e) {
    lock?.release();
    throw e;
  }
}

async function buildHubLocked(config: HubConfig, options: BuildOptions, log: (l: string) => void, lock: DataLock | undefined): Promise<Hub> {
  let backup: BackupService | undefined;
  const beganEmpty = startsEmpty(config);
  if (config.backup) {
    const b = config.backup;
    const soulFile = soulOutsideBackup(config);
    backup = new BackupService({
      ...chosenEngine((options.backupEngine ?? installedBackupEngine)(b)),
      diskFull: () => diskFull(b.repository),
      cannotWrite: () => cannotWrite(b.repository),
      sources: () => hubBackupSources(config),
      stateDir: b.stateDir,
      schedule: { backupAt: b.backupAt, proofAt: b.proofAt, timeZone: b.timeZone },
      retention: b.keep,
      afterDeleteMs: b.afterDeleteMs,
      ...(config.configFile ? { hubConfigFile: config.configFile } : {}),
      ...(soulFile ? { soulFile } : {}),
      validateStatus: validateBackupStatus,
      schemaCheck: hubSchemaCheck,
      log,
    });
  }

  const authLog = (l: string) => log(`hub: auth: ${l}`);
  let signIn: RequestAuthPort = new DenyAllRequestAuth({ log: authLog });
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
    signIn = new DevTokenRequestAuth({ grants: [{ token: devToken, id: "dev-owner", namespaces: config.devAuthNamespaces }], log: authLog });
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

  for (const key of staleProviderLimits(config.agents, config.seats.seats)) {
    log(`hub: agents.providerLimits.${key} names no seat's agent in seats.list; it limits nothing (stale-provider-limit)`);
  }
  const agents = await AgentRuntime.open({
    dataDir: join(config.dataDir, "agents"),
    bus,
    workers: options.workers ?? [],
    ...runtimeSeats(config.agents, config.seats.seats),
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
  const auth = new PairedPhoneAuth({ devices, namespaces: () => config.devAuthNamespaces, otherwise: signIn });
  backup?.hubKey(hubKeyIn(join(config.dataDir, "devices")), beganEmpty);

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

  const llmConfig = options.providers ? undefined : config.llm;
  const llm = llmConfig
    ? new LiteLlmProvider({ url: llmConfig.url, key: () => readKeyFile(llmConfig.keyFile), ollamaUrl: llmConfig.ollamaUrl, models: llmConfig.models, modelServer: MODEL_SERVER })
    : undefined;
  const servedByLlm = (seat: Seat) => seat.kind === "local" && llmConfig?.models.some((m) => m.id === seat.models[0]) === true;
  const provided = options.providers ?? ((seat: Seat): LlmProviderPort | undefined => (servedByLlm(seat) ? llm : undefined));
  // Subscription seats are agents run by their machine's novad (the relay), never served by an LLM provider.
  let seatsRef: SeatRegistry | undefined;
  const seatRelay = new SeatRelay({
    seats: config.seats.seats.filter((s) => s.kind === "subscription").map((s) => ({ id: s.id, agent: s.agent, machine: s.machine })),
    deviceName: async (id) => {
      const r = await devices.getDevice(id);
      // A phone drives no seat, whatever it is named.
      return r.ok && r.value.kind !== "phone" ? r.value.name : undefined;
    },
    validate: seatDriveValidators,
    ...config.seatDriving,
    onUsageLimit: (id, until) => seatsRef?.markUsageLimited(id, until),
    log: (l) => log(`hub: ${l}`),
  });
  const driven = new Map(
    config.seats.seats.filter((s) => s.kind === "subscription").map((s) => [s.id, new DrivenSeatProvider({ driver: seatRelay, seatId: s.id, models: s.models })]),
  );
  const providers = (seat: Seat): LlmProviderPort | undefined => (seat.kind === "subscription" ? driven.get(seat.id) : provided(seat));
  const reportedAvailability = (seat: Seat): SeatAvailability | undefined => {
    if (seat.kind !== "subscription") {
      const why = servedByLlm(seat) ? llm?.whyNot(seat.models[0]!) : undefined;
      return why !== undefined ? { state: "offline", reason: why } : undefined;
    }
    const st = seatRelay.status(seat.id);
    return st?.state === "unavailable" ? { state: "offline", reason: problemWords(st.problem) } : undefined;
  };
  const seats = new SeatRegistry({
    ...config.seats,
    connected: (s) => (s.kind === "subscription" ? seatRelay.isConnected(s.id) : provided(s) !== undefined),
    whyNotConnected: (s) => (s.kind === "subscription" ? seatRelay.whyNotConnected(s.id) : llm && s.kind === "local" ? `the hub's model settings do not list ${s.models[0]}` : undefined),
    reportedAvailability,
    busy: (s) => seatRelay.isBusy(s.id),
  });
  seatsRef = seats;
  const chatStore = await ChatStore.open({ root: config.chat.root, validateJournal: validateJournalEntry, log: (l) => log(l) });
  const soulFile = config.chat.soulFile;
  // Both sides through realpath: a SOUL file reached by a symlink, or a memory root that is one, is still found in its namespace.
  const memoryRootReal = await realpath(config.memory.root);
  const chat = new ChatService({
    store: chatStore,
    seats,
    providers,
    memory,
    // Read fresh for each reply, so a hand edit applies at once. The file is opened once and its namespace taken from the open
    // file itself (soul.ts): a link repointed meanwhile cannot pair one file's text with another's namespace. A hard-linked
    // file is withheld from cloud seats. A missing or unreadable file is left out (logged by code), never fatal.
    ...(soulFile ? { soul: () => readSoulFile(soulFile, memoryRootReal, log) } : {}),
    ...(config.chat.contextBudgetTokens !== undefined ? { contextBudgetTokens: config.chat.contextBudgetTokens } : {}),
    ...(config.chat.recentMessages !== undefined ? { recentMessages: config.chat.recentMessages } : {}),
  });
  const connected = seats.list().filter((s) => seats.isConnected(s.id)).length;
  log(`hub: chat at ${config.chat.root}; ${seats.list().length} seat(s), default ${seats.defaultSeatId ?? "none"}, ${connected} connected to a model provider`);

  const consoleFiles = config.console ? readConsole(config.console.dir) : undefined;
  if (config.console && !consoleFiles) log(`hub: the console is not built, so it is not served (npm run build -w @nova/console, then start the hub again)`);

  const server = createHubServer({
    ...(consoleFiles ? { console: consoleFiles } : {}),
    services: manager,
    auth,
    bus,
    agents,
    memory,
    chat: { chat, store: chatStore, seats },
    devices,
    seatRelay,
    ...(backup ? { backup, onDeleted: () => backup.noteDeletion() } : {}),
    components: { "service-manager": manager, runtime, "event-bus": bus, auth, memory, agents, devices, seats: seatRelay, ...(backup ? { backup } : {}) },
    version: options.version ?? "0.0.0",
    publicHosts: config.listen.publicHosts,
    allowedOrigins: config.allowedOrigins,
    log: (l) => log(`hub: ${l}`),
  });

  if (backup) await backup.start();
  // In the background: the hub starts whether or not the gateway is up.
  llm?.start();

  let address: AddressInfo | undefined;
  return {
    ...(backup ? { backup } : {}),
    bus,
    manager,
    runtime,
    agents,
    memory,
    seats,
    chat,
    devices,
    seatRelay,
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
      // No request can ask for one any more; a running backup gets its time while the rest shuts down.
      const backupDone = backup?.close() ?? Promise.resolve(true);
      await agents.close();
      // Changes in progress finish (an update's health gate is cut short) before
      // the runtime stops everything, so no process starts after close().
      devices.close();
      llm?.close();
      await manager.close();
      await runtime.close();
      if (devToken !== undefined) rmSync(tokenFile, { force: true });
      if (await backupDone) lock?.release();
      else {
        // Still reading the data: the lock stays until it ends, or until this process does (a dead hub's lock is taken over).
        log("backup: still running after the wait; the data lock is kept until it ends");
        void backup!.idle().then(() => lock?.release());
      }
    },
  };
}
