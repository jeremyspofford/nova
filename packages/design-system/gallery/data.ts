// Content for the review screens. Only machines and sessions the repo's docs
// or git/GitHub verify (README "Content" lists the sources):
// - the Dell (Dell XPS 8960): docs/spec/13-build-vs-integrate-map-v3.md
//   (glossary); Claude Code runs on it: docs/spec/15-...md (Track A table).
// - the Beelink is the hub: docs/spec/10-nova-in-plain-words.md ("The shape").
// No other machine, and no Codex session, is shown: the docs do not say what
// machine Codex runs on or what state any other machine is in.
// Session events are real work from this build (Phase 0, 2026-12-05, times in
// ET), taken from git and GitHub: PR numbers, CI and review times. Nothing here
// is an invented duration, latency or result.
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
      { id: "dell-claude-contracts", agent: "Claude", project: "nova", title: "Contracts scaffolding (PR #2)", namespace: "personal", status: "idle", meta: "22:22", updated: "2026-12-05T22:22" },
    ],
  },
  { machine: "Beelink", machineStatus: "Hub · online", machineState: "live", sessions: [] },
];

export const conversationSessionId = "dell-claude-design";

export const hubFooter = { live: "Hub: Beelink · online", offline: "Hub: Beelink · not answering" };

/**
 * Quiet metadata for a session whose state is unknown or not responding: the
 * last time it was seen to change (from `updated`), never "now".
 */
export const lastSeen = (updated: string): string => `last seen ${updated.slice(11, 16)}`;
