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
// Dev sign-in is deliberately NOT a config setting: it is switched on only by
// the --dev-auth command-line flag, so a config file can never ship it on.

import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { HealthPolicy } from "@nova/service-manager/health-policy";
import { parseSeatsConfig } from "../../seats/config.ts";
import type { SeatsConfig } from "../../seats/config.ts";

export interface HubConfig {
  listen: { host: string; port: number; publicHosts: string[] };
  allowedOrigins: string[];
  dataDir: string;
  runtime: { kind: "process"; workDir: string; stopGraceMs?: number };
  health: Partial<HealthPolicy>;
  eventNamespace: string;
  devAuthNamespaces: string[];
  memory: { root: string; device: string };
  chat: { root: string; soulFile?: string; contextBudgetTokens?: number; recentMessages?: number };
  seats: SeatsConfig;
  devices: { heartbeatMs?: number; offlineAfterMs?: number; pairingTtlMs?: number };
}

const IDENTIFIER = /^[a-z0-9]+(-[a-z0-9]+)*$/;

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
    if (!["listen", "allowedOrigins", "dataDir", "runtime", "health", "eventNamespace", "devAuthNamespaces", "memory", "chat", "seats", "namespaces", "llm", "devices"].includes(k)) {
      problems.push(`unknown setting "${k}"`);
    }
  }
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
