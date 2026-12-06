// Content for the review screens. Machines are the owner's real machines.
// Sessions and conversation events are real work from this build (Phase 0,
// 2026-12-05, times in ET), taken from git and GitHub: PR numbers, CI and
// review times. Nothing here is an invented duration, latency or result.
import type { SessionGroupData } from "../src/index.ts";

export const sessionGroups: SessionGroupData[] = [
  {
    machine: "Dell XPS 8960",
    machineStatus: "Online",
    machineState: "live",
    sessions: [
      { id: "dell-claude-design", agent: "Claude", project: "nova", title: "Design system — Graphite", namespace: "personal", status: "live", meta: "now", updated: "2026-12-05T22:51" },
      { id: "dell-claude-builder", agent: "Claude", project: "nova", title: "Phase 0 — Track A builder", namespace: "personal", status: "live", meta: "now", updated: "2026-12-05T22:50" },
      { id: "dell-claude-hub", agent: "Claude", project: "nova", title: "Hub skeleton (PR #4)", namespace: "personal", status: "idle", meta: "22:47", updated: "2026-12-05T22:47" },
      { id: "dell-codex-review", agent: "Codex", project: "nova", title: "Review PRs #1–#3", namespace: "personal", status: "idle", meta: "22:44", updated: "2026-12-05T22:44" },
      { id: "dell-claude-contracts", agent: "Claude", project: "nova", title: "Contracts scaffolding (PR #2)", namespace: "personal", status: "idle", meta: "22:22", updated: "2026-12-05T22:22" },
    ],
  },
  { machine: "Beelink", machineStatus: "Hub · online", machineState: "live", sessions: [] },
  { machine: "Work laptop", machineStatus: "Asleep", machineState: "off", sessions: [] },
  { machine: "iPhone", machineStatus: "Online", machineState: "live", sessions: [] },
];

export const conversationSessionId = "dell-claude-design";

export const hubFooter = { live: "Hub: Beelink · online", offline: "Hub: Beelink · not answering" };

/**
 * Quiet metadata for a session whose state is unknown or not responding: the
 * last time it was seen to change (from `updated`), never "now".
 */
export const lastSeen = (updated: string): string => `last seen ${updated.slice(11, 16)}`;
