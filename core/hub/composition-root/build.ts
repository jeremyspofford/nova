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
//   memory           -> core/memory FileMemoryStore on config.memory.root, with the
//                       grep index (vector and Graphiti indexes join the indexes map)
//   seats            -> core/seats SeatRegistry from config.seats / config.namespaces
//   chat             -> core/chat ChatStore on config.chat.root + ChatService
//   LLM providers    -> NONE yet. No LLMProviderPort adapter exists in this build
//                       (adapters/llm-litellm/ is Track B's); every seat resolves to
//                       "not connected", the picker picks none, and chat says so
//                       honestly, never with a made-up reply. The adapter is wired
//                       here, from config (BuildOptions.providers hands one in until then).
//   seat connectivity-> a seat is connected when a provider serves it. A subscription
//                       seat never is yet: it is driven as an agent (Claude Code, Codex),
//                       not served through LLMProviderPort, and seat driving has not landed.

import { mkdirSync, rmSync, writeFileSync, chmodSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { join, relative, sep } from "node:path";
import { ProcessRuntime } from "@nova/adapter-runtime-process/process-runtime";
import type { RequestAuthPort } from "@nova/contracts/ports/request-auth.port";
import { ServiceManager } from "@nova/service-manager/service-manager";
import { DenyAllRequestAuth, DevTokenRequestAuth, isLoopback } from "../auth.ts";
import { InProcessEventBus } from "../event-bus.ts";
import { FileDeviceRegistry } from "../../devices/registry.ts";
import { deviceValidators } from "@nova/shared/device-validator";
import { validateEvent } from "@nova/shared/event-validator";
import { createHubServer } from "../server.ts";
import { FileMemoryStore } from "../../memory/file-store.ts";
import { GrepIndex } from "../../memory/grep-index.ts";
import { memoryValidators } from "@nova/shared/memory-validator";
import type { HubConfig } from "./config.ts";
import { readFile, realpath } from "node:fs/promises";
import type { LlmProviderPort } from "@nova/contracts/ports/llm-provider.port";
import { validateJournalEntry } from "@nova/shared/memory-validator";
import { ChatService, type ProviderResolver } from "../../chat/service.ts";
import { ChatStore } from "../../chat/store.ts";
import { SeatRegistry } from "../../seats/registry.ts";
import type { Seat } from "../../seats/seat.ts";

export interface BuildOptions {
  /** Switch on dev sign-in. Only honoured when the hub listens on a loopback address. */
  devAuth?: boolean;
  version?: string;
  log?: (line: string) => void;
  /**
   * Called once with the dev sign-in token and the file it was written to,
   * so the caller can show it to the person who started the hub. The token
   * never goes through `log`.
   */
  onDevToken?: (token: string, file: string) => void;
  /**
   * The LLM provider for a seat, until an adapter is wired here from config.
   * Absent: no seat is connected. Tests hand in the reference client.
   */
  providers?: ProviderResolver;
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
  readonly memory: FileMemoryStore;
  readonly seats: SeatRegistry;
  readonly chat: ChatService;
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

  // No provider adapter exists yet; this is where adapters/llm-litellm/ is wired from config.
  const provided = options.providers ?? ((_seat: Seat): LlmProviderPort | undefined => undefined);
  // A subscription seat is not served through the provider port (it is driven as an agent), so it is not connected until seat driving lands.
  const providers = (seat: Seat): LlmProviderPort | undefined => (seat.kind === "subscription" ? undefined : provided(seat));
  const seats = new SeatRegistry({ ...config.seats, connected: (s) => providers(s) !== undefined });
  const chatStore = await ChatStore.open({ root: config.chat.root, validateJournal: validateJournalEntry, log: (l) => log(l) });
  const soulFile = config.chat.soulFile;
  // Both sides through realpath: a SOUL file reached by a symlink, or a memory root that is one, is still found in its namespace.
  const memoryRootReal = await realpath(config.memory.root);
  const chat = new ChatService({
    store: chatStore,
    seats,
    providers,
    memory,
    ...(soulFile ? { soul: async () => {
      // Read fresh for each reply, so a hand edit applies at once. A missing or unreadable file is left out (the context report says so), never fatal.
      // Logged by error code only: an error's message carries the path.
      const text = await readFile(soulFile, "utf8").catch((e: unknown) => {
        log(`hub: the SOUL file could not be read (${errorCode(e)}); replies go without it`);
        return undefined;
      });
      if (text === undefined) return undefined;
      // Where the file really is, resolved each time (a link can be repointed). If it cannot be resolved now, the SOUL is left out:
      // its namespace is unknown, so it might be local-only.
      const real = await realpath(soulFile).catch((e: unknown) => {
        log(`hub: the SOUL file could not be resolved (${errorCode(e)}); replies go without it`);
        return undefined;
      });
      if (real === undefined) return undefined;
      const namespace = namespaceOfFile(memoryRootReal, real);
      return { text, ...(namespace ? { namespace } : {}) };
    } } : {}),
    ...(config.chat.contextBudgetTokens !== undefined ? { contextBudgetTokens: config.chat.contextBudgetTokens } : {}),
    ...(config.chat.recentMessages !== undefined ? { recentMessages: config.chat.recentMessages } : {}),
  });
  const connected = seats.list().filter((s) => seats.isConnected(s.id)).length;
  log(`hub: chat at ${config.chat.root}; ${seats.list().length} seat(s), default ${seats.defaultSeatId ?? "none"}, ${connected} connected to a model provider`);

  const server = createHubServer({
    services: manager,
    auth,
    bus,
    memory,
    chat: { chat, store: chatStore, seats },
    devices,
    components: { "service-manager": manager, runtime, "event-bus": bus, auth, memory, devices },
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
    memory,
    seats,
    chat,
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
      // Changes in progress finish (an update's health gate is cut short) before
      // the runtime stops everything, so no process starts after close().
      devices.close();
      await manager.close();
      await runtime.close();
      if (devToken !== undefined) rmSync(tokenFile, { force: true });
    },
  };
}

/** A thrown error's code (ENOENT, EACCES, ...), or "error": never its message, which can hold a path. */
function errorCode(e: unknown): string {
  const code = e !== null && typeof e === "object" ? (e as { code?: unknown }).code : undefined;
  return typeof code === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(code) ? code : "error";
}

/**
 * The memory namespace a file is kept in (both paths already through
 * realpath): its folder relative to the memory root (e.g. "personal/health", or deeper; local-only is inherited, so the
 * whole folder path is checked). Undefined for a file outside the memory root
 * or directly in it.
 */
function namespaceOfFile(memoryRoot: string, file: string): string | undefined {
  const rel = relative(memoryRoot, file);
  if (rel === "" || rel.startsWith("..") || rel.startsWith(sep)) return undefined;
  const dirs = rel.split(sep).slice(0, -1);
  return dirs.length > 0 ? dirs.join("/").toLowerCase() : undefined;
}
