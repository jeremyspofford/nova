// Hub configuration file (JSON). Relative paths in it are resolved against
// the directory of the config file itself.
//
// {
//   "listen":  { "host": "127.0.0.1", "port": 7300,
//                "publicHosts": ["nova.example.ts.net"] },  // optional: Host names besides
//                                                 // loopback the hub answers to
//   "allowedOrigins": ["http://localhost:5173"],  // optional: browser origins (the console's)
//                                                 // that may call the API
//   "dataDir": "../../../.tmp/hub-data",          // service records + logs
//   "runtime": { "kind": "process", "workDir": "../../..", "stopGraceMs": 5000 },
//   "health":  { "intervalOverrideMs": 2000 },    // optional HealthPolicy overrides
//   "eventNamespace": "system",                   // namespace of service health events
//   "devAuthNamespaces": ["system"],              // what the dev principal may see
//   "agents": {                                   // background-agent runtime (#48); all optional
//     "machines": [{ "id": "hub", "maxConcurrent": 4 }],   // first = default machine
//     "seats": [{ "id": "claude-a", "provider": "anthropic", "machine": "hub", "maxConcurrent": 1 }],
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
//                "pairingTtlMs": 600000 }         // how long a pairing code lives
// }
//
// No LLM provider is configured here yet: the first adapter
// (adapters/llm-litellm/, Track B) brings its own "llm" setting. Until then
// every seat is "not connected", the picker picks none, and chat says so.
//
// Agent run records, checkpoints and the pacing ledger live in <dataDir>/agents/.
//
// Dev sign-in is deliberately NOT a config setting: it is switched on only by
// the --dev-auth command-line flag, so a config file can never ship it on.

import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { HealthPolicy } from "@nova/service-manager/health-policy";
import { parseSeatsConfig } from "../../seats/config.ts";
import type { SeatsConfig } from "../../seats/config.ts";
import type { MachineConfig, SeatConfig } from "../../agents/runtime.ts";

export interface AgentsConfig {
  machines: MachineConfig[];
  seats: SeatConfig[];
  providerLimits: Record<string, number>;
  dailyBackgroundBudgetCents: number;
  overCap: "defer" | "refuse";
  timeZone?: string;
}

export interface HubConfig {
  listen: { host: string; port: number; publicHosts: string[] };
  allowedOrigins: string[];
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
}

const IDENTIFIER = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const isCount = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 0;

function parseAgents(raw: unknown, problems: string[]): AgentsConfig {
  const a = (raw ?? {}) as Record<string, unknown>;
  for (const k of Object.keys(a)) {
    if (!["machines", "seats", "providerLimits", "dailyBackgroundBudgetCents", "overCap", "timeZone"].includes(k)) problems.push(`agents.${k} is not an agents setting`);
  }
  const machines = (a["machines"] ?? [{ id: "hub", maxConcurrent: 4 }]) as MachineConfig[];
  if (!Array.isArray(machines) || machines.length === 0) problems.push("agents.machines must list at least one machine");
  else for (const m of machines) {
    if (typeof m?.id !== "string" || !IDENTIFIER.test(m.id)) problems.push("agents.machines[].id must be a lower-case id");
    if (!isCount(m?.maxConcurrent)) problems.push(`agents.machines[${String(m?.id)}].maxConcurrent must be a whole number >= 0`);
  }
  const seats = (a["seats"] ?? []) as SeatConfig[];
  if (!Array.isArray(seats)) problems.push("agents.seats must be a list");
  else for (const s of seats) {
    if (typeof s?.id !== "string" || !IDENTIFIER.test(s.id)) problems.push("agents.seats[].id must be a lower-case id");
    if (typeof s?.provider !== "string" || s.provider === "") problems.push(`agents.seats[${String(s?.id)}].provider is required`);
    if (!Array.isArray(machines) || !machines.some((m) => m?.id === s?.machine)) problems.push(`agents.seats[${String(s?.id)}].machine must be one of agents.machines`);
    if (s?.maxConcurrent !== undefined && !isCount(s.maxConcurrent)) problems.push(`agents.seats[${String(s?.id)}].maxConcurrent must be a whole number >= 0`);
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
    machines, seats, providerLimits,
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
  if (o["llm"] !== undefined) problems.push('"llm": no LLM provider adapter exists in this build yet (the first, adapters/llm-litellm/, is coming); remove the setting');
  const devices = (o["devices"] ?? {}) as Record<string, unknown>;
  for (const [k, v] of Object.entries(devices)) {
    if (!["heartbeatMs", "offlineAfterMs", "pairingTtlMs"].includes(k)) problems.push(`unknown setting "devices.${k}"`);
    else if (typeof v !== "number" || !Number.isInteger(v) || v < 100) problems.push(`devices.${k} must be a whole number of milliseconds, at least 100`);
  }
  for (const k of Object.keys(o)) {
    if (!["listen", "allowedOrigins", "dataDir", "runtime", "health", "eventNamespace", "devAuthNamespaces", "memory", "agents", "chat", "seats", "namespaces", "llm", "devices"].includes(k)) {
      problems.push(`unknown setting "${k}"`);
    }
  }
  const agents = parseAgents(o["agents"], problems);
  if (problems.length > 0) throw new Error(`hub config is invalid:\n  - ${problems.join("\n  - ")}`);

  return {
    listen: { host: host as string, port: port as number, publicHosts: publicHosts as string[] },
    allowedOrigins: origins as string[],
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
  };
}

export function loadHubConfig(path: string): HubConfig {
  const abs = resolve(path);
  return parseHubConfig(JSON.parse(readFileSync(abs, "utf8")), dirname(abs));
}
