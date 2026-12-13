// Hub configuration file (JSON). Relative paths in it are resolved against
// the directory of the config file itself.
//
// {
//   "listen":  { "host": "127.0.0.1", "port": 7300,
//                "publicHosts": ["nova.example.ts.net"] },  // optional: Host names besides
//                                                 // loopback the hub answers to
//   "allowedOrigins": ["http://localhost:5173"],  // optional: browser origins (the console's)
//                                                 // that may call the API
//   "console": { "dir": "../../../apps/console/dist" },   // optional: the built console, served by the hub
//   "dataDir": "../../../.tmp/hub-data",          // service records + logs
//   "runtime": { "kind": "process", "workDir": "../../..", "stopGraceMs": 5000 },
//   "health":  { "intervalOverrideMs": 2000 },    // optional HealthPolicy overrides
//   "eventNamespace": "system",                   // namespace of service health events
//   "devAuthNamespaces": ["system"],              // what the dev principal may see
//   "agents": {                                   // background-agent runtime (#48); all optional
//     "machines": [{ "id": "hub", "maxConcurrent": 4 }],   // first = default machine
//                                                 // (its seats are the "seats" list below: one list)
//     "providerLimits": { "anthropic": 2 },
//     "dailyBackgroundBudgetCents": 1000,         // $10/day background pacing (spec 13)
//     "overCap": "defer",                         // or "refuse"
//     "timeZone": "America/New_York"              // the pacing day; default the machine's
//   },
//   "memory": { "root": "../../../.tmp/memory",   // memory files; default <dataDir>/memory
//               "device": "dev" },                // journal shard device id; default "hub"
//   "chat": { "root": "...",                      // sessions + message files; default <dataDir>/chat
//             "soulFile": "SOUL.md",              // optional SOUL/rules file, read for every reply
//             "contextBudgetTokens": 8000, "recentMessages": 12 },
//   "seats": { "default": "claude-sub", "list": [ ... ] },   // see core/seats/config.ts
//   "namespaces": { "personal/health": { "localOnly": true } },
//   "devices": { "heartbeatMs": 15000,            // optional: heartbeat interval asked of novad,
//                "offlineAfterMs": 50000,         // silence before a device reads offline,
//                "pairingTtlMs": 600000 },        // how long a pairing code lives
//   "seatDriving": { "pollWaitMs": 20000,         // optional: how long novad's seat poll is held open,
//                    "staleAfterMs": 35000,       // silence before a driving machine reads offline,
//                    "firstEventMs": 120000,      // longest a turn waits for its machine to start it,
//                    "idleMs": 600000 }           // longest a turn waits between two pieces of reply
//   "backup": {                                   // optional: backups (docs/plans/phase1-backup-restore.md)
//     "repository": "/mnt/backup/nova",           // the folder restic keeps the backups in; never logged
//     "passwordFile": "/home/me/.config/nova/backup-key",  // the repository key, in a file only you can
//                                                 // read (0600), outside every backed-up folder
//     "restic": "/usr/bin/restic",                // optional: the restic program; default the one
//                                                 // npm run restic:install installed, else the PATH's
//     "stateDir": "../../../.tmp/hub-backup",     // status + lock, read by novad's recovery page;
//                                                 // default: next to dataDir, "<dataDir>-backup"
//     "backupAt": "03:00", "proofAt": "03:30",    // nightly backup and restore-proof (HH:MM)
//     "timeZone": "America/New_York",             // default agents.timeZone, else the machine's
//     "keep": { "last": 5, "daily": 7, "weekly": 4, "monthly": 12 },   // retention (restic forget)
//     "afterDeleteMs": 60000                      // back up this long after a deletion; 0: off
//   }
// }
//
// Subscription seats are driven by novad on the paired machine whose name is
// the seat's "machine" (docs/plans/phase1-seat-driving.md); nothing to set here.
//
// "llm": the LLM gateway (see adapters/llm-litellm/src/config.ts). Seats of
// kind "local" whose first model it lists are connected to it. Without it, no
// local or API seat is connected, the picker picks none, and chat says so.
//
// Agent run records, checkpoints and the pacing ledger live in <dataDir>/agents/.
//
// Dev sign-in is deliberately NOT a config setting: it is switched on only by
// the --dev-auth command-line flag, so a config file can never ship it on.

import { readFileSync } from "node:fs";
import { basename, dirname, relative, resolve, sep } from "node:path";
import { repositoryProblem } from "@nova/adapter-backup-restic/backup";
import { parseLlmConfig, type LlmConfig } from "@nova/adapter-llm-litellm/config";
import type { HealthPolicy } from "@nova/service-manager/health-policy";
import { parseSeatsConfig } from "../../seats/config.ts";
import type { SeatsConfig } from "../../seats/config.ts";
import type { MachineConfig, SeatConfig } from "../../agents/runtime.ts";
import type { Seat } from "../../seats/seat.ts";

/** What chat assembles when chat.contextBudgetTokens is not set (core/context/assemble.ts). */
const DEFAULT_CONTEXT_BUDGET = 8000;
/** Default run limit of a machine that only the seat list names. */
export const SEAT_MACHINE_MAX_CONCURRENT = 4;

/**
 * The runtime's seats and machines from the one seat list (issue #21 item 7):
 * each seat is a runtime seat (provider = its agent); a seat's machine that
 * agents.machines does not list is added with the default run limit.
 */
export function runtimeSeats(agents: AgentsConfig, seats: readonly Seat[]): { machines: MachineConfig[]; seats: SeatConfig[] } {
  const machines = [...agents.machines];
  for (const s of seats) if (!machines.some((m) => m.id === s.machine)) machines.push({ id: s.machine, maxConcurrent: SEAT_MACHINE_MAX_CONCURRENT });
  return {
    machines,
    seats: seats.map((s) => ({ id: s.id, provider: s.agent, machine: s.machine, ...(s.maxConcurrent !== undefined ? { maxConcurrent: s.maxConcurrent } : {}) })),
  };
}

/**
 * agents.providerLimits keys that name no seat's provider (a seat's agent kind,
 * since the runtime's seats come from the one seat list): left over from
 * an older config, they limit nothing. The hub logs them with the code
 * stale-provider-limit.
 */
export function staleProviderLimits(agents: AgentsConfig, seats: readonly Seat[]): string[] {
  const providers = new Set(seats.map((s) => s.agent));
  return Object.keys(agents.providerLimits).filter((k) => !providers.has(k)).sort();
}

export interface AgentsConfig {
  machines: MachineConfig[];
  providerLimits: Record<string, number>;
  dailyBackgroundBudgetCents: number;
  overCap: "defer" | "refuse";
  timeZone?: string;
}

export interface HubConfig {
  listen: { host: string; port: number; publicHosts: string[] };
  allowedOrigins: string[];
  console?: { dir: string };
  dataDir: string;
  runtime: { kind: "process"; workDir: string; stopGraceMs?: number };
  health: Partial<HealthPolicy>;
  eventNamespace: string;
  devAuthNamespaces: string[];
  agents: AgentsConfig;
  memory: { root: string; device: string };
  chat: { root: string; soulFile?: string; contextBudgetTokens?: number; recentMessages?: number };
  seats: SeatsConfig;
  devices: { heartbeatMs?: number; offlineAfterMs?: number; pairingTtlMs?: number };
  seatDriving: { pollWaitMs?: number; staleAfterMs?: number; firstEventMs?: number; idleMs?: number };
  llm?: LlmConfig;
  backup?: BackupConfig;
  /** The config file this was read from (loadHubConfig); copied into each backup. */
  configFile?: string;
}

export interface BackupConfig {
  repository: string;
  passwordFile: string;
  /** The restic program, when it is not the installed one. */
  restic?: string;
  stateDir: string;
  backupAt: string;
  proofAt: string;
  timeZone: string;
  keep: { last?: number; daily?: number; weekly?: number; monthly?: number };
  afterDeleteMs: number;
}

const CLOCK = /^([01]\d|2[0-3]):[0-5]\d$/;

function parseBackup(raw: unknown, baseDir: string, dataDir: string, agentsTz: string | undefined, problems: string[]): BackupConfig | undefined {
  if (raw === undefined) return undefined;
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    problems.push("backup must be an object");
    return undefined;
  }
  const b = raw as Record<string, unknown>;
  for (const k of Object.keys(b)) {
    if (!["repository", "passwordFile", "restic", "stateDir", "backupAt", "proofAt", "timeZone", "keep", "afterDeleteMs"].includes(k)) problems.push(`unknown setting "backup.${k}"`);
  }
  // The repository location can hold a credential (a remote's URL): it is never echoed back.
  if (typeof b["repository"] !== "string" || b["repository"] === "") problems.push("backup.repository is required (where the backup engine keeps the repository)");
  else {
    const problem = repositoryProblem(b["repository"]);
    if (problem) problems.push(problem);
  }
  if (typeof b["passwordFile"] !== "string" || b["passwordFile"] === "") problems.push("backup.passwordFile is required (a file holding the repository key, readable only by you)");
  if (b["restic"] !== undefined && (typeof b["restic"] !== "string" || b["restic"] === "")) problems.push("backup.restic must be a path");
  if (b["stateDir"] !== undefined && (typeof b["stateDir"] !== "string" || b["stateDir"] === "")) problems.push("backup.stateDir must be a path");
  for (const k of ["backupAt", "proofAt"]) if (b[k] !== undefined && (typeof b[k] !== "string" || !CLOCK.test(b[k] as string))) problems.push(`backup.${k} must be a time of day, HH:MM`);
  const tz = b["timeZone"] ?? agentsTz ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz as string });
  } catch {
    problems.push("backup.timeZone must be an IANA time zone, e.g. America/New_York");
  }
  const keep = (b["keep"] ?? { last: 5, daily: 7, weekly: 4, monthly: 12 }) as Record<string, unknown>;
  if (typeof keep !== "object" || Array.isArray(keep)) problems.push("backup.keep must be an object");
  else for (const [k, v] of Object.entries(keep)) {
    if (!["last", "daily", "weekly", "monthly"].includes(k)) problems.push(`unknown setting "backup.keep.${k}"`);
    else if (!isCount(v)) problems.push(`backup.keep.${k} must be a whole number >= 0`);
  }
  const afterDeleteMs = b["afterDeleteMs"] ?? 60_000;
  if (!isCount(afterDeleteMs)) problems.push("backup.afterDeleteMs must be a whole number of milliseconds >= 0");
  if (typeof b["repository"] !== "string" || typeof b["passwordFile"] !== "string") return undefined;
  const dataAbs = resolve(baseDir, dataDir);
  return {
    repository: b["repository"],
    passwordFile: resolve(baseDir, b["passwordFile"]),
    ...(typeof b["restic"] === "string" ? { restic: resolve(baseDir, b["restic"]) } : {}),
    stateDir: typeof b["stateDir"] === "string" ? resolve(baseDir, b["stateDir"]) : resolve(dirname(dataAbs), `${basename(dataAbs)}-backup`),
    backupAt: typeof b["backupAt"] === "string" ? b["backupAt"] : "03:00",
    proofAt: typeof b["proofAt"] === "string" ? b["proofAt"] : "03:30",
    timeZone: tz as string,
    keep: keep as BackupConfig["keep"],
    afterDeleteMs: afterDeleteMs as number,
  };
}

const IDENTIFIER = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const isCount = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 0;

function parseAgents(raw: unknown, problems: string[]): AgentsConfig {
  const a = (raw ?? {}) as Record<string, unknown>;
  for (const k of Object.keys(a)) {
    if (k === "seats") problems.push('agents.seats is gone: list every seat once under "seats.list" (the runtime takes its seats from there; add "maxConcurrent" to a seat for its run limit)');
    else if (!["machines", "providerLimits", "dailyBackgroundBudgetCents", "overCap", "timeZone"].includes(k)) problems.push(`agents.${k} is not an agents setting`);
  }
  const machines = (a["machines"] ?? [{ id: "hub", maxConcurrent: 4 }]) as MachineConfig[];
  if (!Array.isArray(machines) || machines.length === 0) problems.push("agents.machines must list at least one machine");
  else for (const m of machines) {
    if (typeof m?.id !== "string" || !IDENTIFIER.test(m.id)) problems.push("agents.machines[].id must be a lower-case id");
    if (!isCount(m?.maxConcurrent)) problems.push(`agents.machines[${String(m?.id)}].maxConcurrent must be a whole number >= 0`);
  }
  const providerLimits = (a["providerLimits"] ?? {}) as Record<string, number>;
  if (typeof providerLimits !== "object" || Array.isArray(providerLimits) || Object.values(providerLimits).some((v) => !isCount(v))) {
    problems.push("agents.providerLimits must map provider -> whole number");
  }
  const daily = a["dailyBackgroundBudgetCents"] ?? 1000;
  if (!isCount(daily)) problems.push("agents.dailyBackgroundBudgetCents must be a whole number of cents >= 0");
  const overCap = a["overCap"] ?? "defer";
  if (overCap !== "defer" && overCap !== "refuse") problems.push('agents.overCap must be "defer" or "refuse"');
  const tz = a["timeZone"];
  if (tz !== undefined) {
    try {
      new Intl.DateTimeFormat("en-CA", { timeZone: tz as string });
    } catch {
      problems.push("agents.timeZone must be an IANA time zone, e.g. America/New_York");
    }
  }
  return {
    machines, providerLimits,
    dailyBackgroundBudgetCents: daily as number,
    overCap: overCap as "defer" | "refuse",
    ...(typeof tz === "string" ? { timeZone: tz } : {}),
  };
}

const HEALTH_KEYS = new Set([
  "defaultIntervalMs", "intervalOverrideMs", "failureThreshold", "startupGraceMs", "retryBaseMs",
  "retryMaxMs", "jitter", "promoteAfter", "updateTimeoutMs", "gateIntervalMs",
]);

export function parseHubConfig(raw: unknown, baseDir: string): HubConfig {
  const problems: string[] = [];
  const o = (raw ?? {}) as Record<string, unknown>;
  const listen = (o["listen"] ?? {}) as Record<string, unknown>;
  const host = listen["host"] ?? "127.0.0.1";
  const port = listen["port"] ?? 7300;
  if (typeof host !== "string" || host === "") problems.push("listen.host must be a non-empty string");
  if (typeof port !== "number" || !Number.isInteger(port) || port < 0 || port > 65535) problems.push("listen.port must be 0-65535");
  const publicHosts = listen["publicHosts"] ?? [];
  if (!Array.isArray(publicHosts) || publicHosts.some((h) => typeof h !== "string" || !/^[A-Za-z0-9.-]+(:\d{1,5})?$/.test(h))) {
    problems.push('listen.publicHosts must be a list of host names, e.g. "nova.example.ts.net" or "nova.lan:7300"');
  }
  for (const k of Object.keys(listen)) if (!["host", "port", "publicHosts"].includes(k)) problems.push(`unknown setting "listen.${k}"`);
  const origins = o["allowedOrigins"] ?? [];
  if (!Array.isArray(origins) || origins.some((x) => typeof x !== "string" || !/^https?:\/\/[A-Za-z0-9.[\]:-]+$/.test(x))) {
    problems.push('allowedOrigins must be a list of origins, e.g. "http://localhost:5173" (scheme://host[:port], no path)');
  }
  const consoleDir = (o["console"] as { dir?: unknown } | null | undefined)?.dir;
  if (o["console"] !== undefined && (typeof consoleDir !== "string" || consoleDir === "" || Object.keys(o["console"] as object).length !== 1)) problems.push('console must be { "dir": the folder of the built console }');
  if (typeof o["dataDir"] !== "string" || o["dataDir"] === "") problems.push("dataDir is required");
  const runtime = (o["runtime"] ?? { kind: "process" }) as Record<string, unknown>;
  if (runtime["kind"] !== "process") problems.push('runtime.kind must be "process" (the only runtime so far)');
  if (runtime["stopGraceMs"] !== undefined && typeof runtime["stopGraceMs"] !== "number") problems.push("runtime.stopGraceMs must be a number");
  const health = (o["health"] ?? {}) as Record<string, unknown>;
  for (const [k, v] of Object.entries(health)) {
    if (!HEALTH_KEYS.has(k)) problems.push(`health.${k} is not a health policy setting`);
    else if (typeof v !== "number" || v < 0) problems.push(`health.${k} must be a non-negative number`);
  }
  const ns = o["eventNamespace"] ?? "system";
  if (typeof ns !== "string") problems.push("eventNamespace must be a string");
  const devNs = o["devAuthNamespaces"] ?? [ns];
  if (!Array.isArray(devNs) || devNs.some((n) => typeof n !== "string")) problems.push("devAuthNamespaces must be a list of namespaces");
  const memory = (o["memory"] ?? {}) as Record<string, unknown>;
  if (memory["root"] !== undefined && (typeof memory["root"] !== "string" || memory["root"] === "")) problems.push("memory.root must be a path");
  const device = memory["device"] ?? "hub";
  if (typeof device !== "string" || !IDENTIFIER.test(device)) problems.push("memory.device must be an identifier like \"beelink\"");
  for (const k of Object.keys(memory)) if (!["root", "device"].includes(k)) problems.push(`unknown setting "memory.${k}"`);
  const chat = (o["chat"] ?? {}) as Record<string, unknown>;
  for (const k of Object.keys(chat)) if (!["root", "soulFile", "contextBudgetTokens", "recentMessages"].includes(k)) problems.push(`unknown setting "chat.${k}"`);
  for (const k of ["root", "soulFile"]) if (chat[k] !== undefined && (typeof chat[k] !== "string" || chat[k] === "")) problems.push(`chat.${k} must be a path`);
  for (const k of ["contextBudgetTokens", "recentMessages"]) {
    if (chat[k] !== undefined && (typeof chat[k] !== "number" || !Number.isInteger(chat[k]) || (chat[k] as number) < 1)) problems.push(`chat.${k} must be a whole number above 0`);
  }
  const seats = parseSeatsConfig(o["seats"], o["namespaces"], problems);
  const llm = parseLlmConfig(o["llm"], baseDir, problems);
  if (llm) {
    // Tokens are estimated at four characters each; some text takes twice that, and the reply needs its room too.
    const budget = typeof chat["contextBudgetTokens"] === "number" ? chat["contextBudgetTokens"] : DEFAULT_CONTEXT_BUDGET;
    for (const m of llm.models) {
      if (m.contextTokens < budget * 2 + m.maxTokens) problems.push(`llm.models: ${m.id} needs contextTokens of at least ${budget * 2 + m.maxTokens} (twice chat.contextBudgetTokens, plus maxTokens)`);
      if (seats.seats.some((s) => s.location === "cloud" && s.models.includes(m.id))) problems.push(`llm.models: ${m.id} runs on this machine, so a seat that names it must have location local`);
    }
    // The key must not end up in a backup.
    for (const root of [o["dataDir"], memory["root"], chat["root"]]) {
      if (typeof root === "string" && !relative(resolve(baseDir, root), llm.keyFile).startsWith(`..${sep}`)) problems.push("llm.keyFile must be outside the hub's data, memory and chat folders (they are backed up)");
    }
  }
  const devices = (o["devices"] ?? {}) as Record<string, unknown>;
  for (const [k, v] of Object.entries(devices)) {
    if (!["heartbeatMs", "offlineAfterMs", "pairingTtlMs"].includes(k)) problems.push(`unknown setting "devices.${k}"`);
    else if (typeof v !== "number" || !Number.isInteger(v) || v < 100) problems.push(`devices.${k} must be a whole number of milliseconds, at least 100`);
  }
  const seatDriving = (o["seatDriving"] ?? {}) as Record<string, unknown>;
  for (const [k, v] of Object.entries(seatDriving)) {
    if (!["pollWaitMs", "staleAfterMs", "firstEventMs", "idleMs"].includes(k)) problems.push(`unknown setting "seatDriving.${k}"`);
    else if (typeof v !== "number" || !Number.isInteger(v) || v < 50) problems.push(`seatDriving.${k} must be a whole number of milliseconds, at least 50`);
  }
  for (const k of Object.keys(o)) {
    if (!["listen", "allowedOrigins", "console", "dataDir", "runtime", "health", "eventNamespace", "devAuthNamespaces", "memory", "agents", "chat", "seats", "namespaces", "llm", "devices", "seatDriving", "backup"].includes(k)) {
      problems.push(`unknown setting "${k}"`);
    }
  }
  const agents = parseAgents(o["agents"], problems);
  const backup = typeof o["dataDir"] === "string" ? parseBackup(o["backup"], baseDir, o["dataDir"], agents.timeZone, problems) : undefined;
  if (problems.length > 0) throw new Error(`hub config is invalid:\n  - ${problems.join("\n  - ")}`);

  return {
    listen: { host: host as string, port: port as number, publicHosts: publicHosts as string[] },
    allowedOrigins: origins as string[],
    ...(typeof consoleDir === "string" ? { console: { dir: resolve(baseDir, consoleDir) } } : {}),
    dataDir: resolve(baseDir, o["dataDir"] as string),
    runtime: {
      kind: "process",
      workDir: resolve(baseDir, typeof runtime["workDir"] === "string" ? runtime["workDir"] : "."),
      ...(typeof runtime["stopGraceMs"] === "number" ? { stopGraceMs: runtime["stopGraceMs"] } : {}),
    },
    health: health as Partial<HealthPolicy>,
    eventNamespace: ns as string,
    devAuthNamespaces: devNs as string[],
    agents,
    memory: {
      root: typeof memory["root"] === "string" ? resolve(baseDir, memory["root"]) : resolve(baseDir, o["dataDir"] as string, "memory"),
      device: device as string,
    },
    chat: {
      root: typeof chat["root"] === "string" ? resolve(baseDir, chat["root"]) : resolve(baseDir, o["dataDir"] as string, "chat"),
      ...(typeof chat["soulFile"] === "string" ? { soulFile: resolve(baseDir, chat["soulFile"]) } : {}),
      ...(typeof chat["contextBudgetTokens"] === "number" ? { contextBudgetTokens: chat["contextBudgetTokens"] } : {}),
      ...(typeof chat["recentMessages"] === "number" ? { recentMessages: chat["recentMessages"] } : {}),
    },
    seats,
    devices: devices as HubConfig["devices"],
    seatDriving: seatDriving as HubConfig["seatDriving"],
    ...(llm ? { llm } : {}),
    ...(backup ? { backup } : {}),
  };
}

export function loadHubConfig(path: string): HubConfig {
  const abs = resolve(path);
  return { ...parseHubConfig(JSON.parse(readFileSync(abs, "utf8")), dirname(abs)), configFile: abs };
}
