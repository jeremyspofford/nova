// Reads the "seats" and "namespaces" parts of the hub config into registry
// options. Every problem is collected and reported together, in plain words.
//
//   "seats": {
//     "default": "claude-sub",
//     "list": [                                                  // label: plain text, one line, at most 64 characters
//       { "id": "claude-sub", "label": "Claude (subscription)", "kind": "subscription",
//         "agent": "claude-code", "machine": "beelink", "account": "owner-claude",
//         "models": ["claude-sonnet"], "capabilities": ["chat", "code"],
//         "costClass": "front", "location": "cloud",
//         "usageLimitedUntil": "2027-01-01T00:00:00Z",         // optional: a limit known at start
//         "maxConcurrent": 1 }                                 // optional: background runs at once (default 1)
//
// One seat list for chat and the background-agent runtime: the runtime's
// seats are derived from it (provider = the seat's agent). A subscription
// seat is driven by the novad of the paired machine whose name is the
// seat's "machine" (docs/plans/phase1-seat-driving.md).
//     ]
//   },
//   "namespaces": { "personal/health": { "localOnly": true } }

import { COST_CLASSES, type NamespacePolicy, type Seat } from "./seat.ts";
import type { SeatRegistryOptions } from "./registry.ts";

/** The seats as configured. Connectivity is not configuration: the composition root adds it from the providers it wires. */
export type SeatsConfig = Omit<SeatRegistryOptions, "connected">;

const IDENTIFIER = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const NAMESPACE = /^[a-z0-9]+(-[a-z0-9]+)*(\/[a-z0-9]+(-[a-z0-9]+)*)*$/;
const SEAT_KEYS = ["id", "label", "kind", "agent", "machine", "account", "models", "capabilities", "costClass", "location", "usageLimitedUntil", "maxConcurrent"];

/** Longest seat label: it is named in reasons the owner reads. */
export const MAX_LABEL_CHARS = 64;
/** Plain text on one line: no control characters (newlines, tabs, escapes). */
const PLAIN = /^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+$/u;

const strings = (v: unknown): v is string[] => Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === "string" && x !== "");

export function parseSeatsConfig(seatsRaw: unknown, namespacesRaw: unknown, problems: string[]): SeatsConfig {
  const o = (seatsRaw ?? {}) as Record<string, unknown>;
  if (typeof o !== "object" || Array.isArray(o)) {
    problems.push("seats must be an object { default?, list }");
    return { seats: [] };
  }
  for (const k of Object.keys(o)) if (!["default", "list"].includes(k)) problems.push(`unknown setting "seats.${k}"`);
  const list = o["list"] ?? [];
  const seats: Seat[] = [];
  const usageLimitedUntil: Record<string, string> = {};
  if (!Array.isArray(list)) problems.push("seats.list must be a list");
  else {
    list.forEach((raw: unknown, i) => {
      const at = `seats.list[${i}]`;
      const s = (raw ?? {}) as Record<string, unknown>;
      for (const k of Object.keys(s)) if (!SEAT_KEYS.includes(k)) problems.push(`unknown setting "${at}.${k}"`);
      const id = s["id"];
      const before = problems.length;
      if (typeof id !== "string" || !IDENTIFIER.test(id)) problems.push(`${at}.id must be an identifier like "claude-sub"`);
      if (typeof s["label"] !== "string" || s["label"].trim() === "") problems.push(`${at}.label is required`);
      else if (s["label"].length > MAX_LABEL_CHARS || !PLAIN.test(s["label"])) problems.push(`${at}.label must be plain text on one line, at most ${MAX_LABEL_CHARS} characters`);
      if (!["subscription", "api", "local"].includes(s["kind"] as string)) problems.push(`${at}.kind must be subscription, api or local`);
      for (const k of ["agent", "machine"]) if (typeof s[k] !== "string" || !IDENTIFIER.test(s[k] as string)) problems.push(`${at}.${k} must be an identifier`);
      if (typeof s["account"] !== "string" || s["account"] === "") problems.push(`${at}.account is required (an account name, never a credential)`);
      if (!strings(s["models"])) problems.push(`${at}.models must list at least one model`);
      if (!strings(s["capabilities"])) problems.push(`${at}.capabilities must list at least one task kind, e.g. ["chat"]`);
      if (!COST_CLASSES.includes(s["costClass"] as never)) problems.push(`${at}.costClass must be cheap, front or frontier`);
      if (!["local", "cloud"].includes(s["location"] as string)) problems.push(`${at}.location must be local or cloud`);
      if (s["kind"] === "local" && s["location"] === "cloud") problems.push(`${at}: a local seat cannot have location cloud`);
      // Owner decision item D3: a driven (subscription) seat sends the prompt to its agent's cloud service, so it is never local.
      if (s["kind"] === "subscription" && s["location"] === "local") problems.push(`${at}: a subscription seat is driven through its agent's cloud service, so its location must be cloud`);
      const until = s["usageLimitedUntil"];
      if (until !== undefined && (typeof until !== "string" || Number.isNaN(new Date(until).getTime()))) problems.push(`${at}.usageLimitedUntil must be a date-time`);
      const max = s["maxConcurrent"];
      if (max !== undefined && (typeof max !== "number" || !Number.isInteger(max) || max < 0)) problems.push(`${at}.maxConcurrent must be a whole number >= 0`);
      if (problems.length > before) return;
      seats.push({
        id: id as string,
        label: s["label"] as string,
        kind: s["kind"] as Seat["kind"],
        agent: s["agent"] as string,
        machine: s["machine"] as string,
        account: s["account"] as string,
        models: s["models"] as string[],
        capabilities: s["capabilities"] as string[],
        costClass: s["costClass"] as Seat["costClass"],
        location: s["location"] as Seat["location"],
        ...(typeof max === "number" ? { maxConcurrent: max } : {}),
      });
      if (typeof until === "string") usageLimitedUntil[id as string] = new Date(until).toISOString();
    });
  }
  const ids = new Set<string>();
  for (const s of seats) {
    if (ids.has(s.id)) problems.push(`seat "${s.id}" is listed twice`);
    ids.add(s.id);
  }
  const def = o["default"];
  if (def !== undefined && (typeof def !== "string" || !seats.some((s) => s.id === def))) problems.push(`seats.default "${String(def)}" is not one of the listed seats`);

  const namespaces: Record<string, NamespacePolicy> = {};
  const n = (namespacesRaw ?? {}) as Record<string, unknown>;
  if (typeof n !== "object" || Array.isArray(n)) problems.push("namespaces must be an object keyed by namespace");
  else {
    for (const [ns, p] of Object.entries(n)) {
      if (!NAMESPACE.test(ns)) problems.push(`namespaces: "${ns}" is not a namespace`);
      const pol = (p ?? {}) as Record<string, unknown>;
      for (const k of Object.keys(pol)) if (k !== "localOnly") problems.push(`unknown setting "namespaces.${ns}.${k}"`);
      if (typeof pol["localOnly"] !== "boolean") problems.push(`namespaces.${ns}.localOnly must be true or false`);
      else namespaces[ns] = { localOnly: pol["localOnly"] };
    }
  }

  return { seats, ...(typeof def === "string" ? { defaultSeatId: def } : {}), namespaces, usageLimitedUntil };
}
