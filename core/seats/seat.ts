// Seats (#10, docs/spec/13-build-vs-integrate-map-v3.md): the agents and
// models Nova can hand work to. A seat is one way of getting an answer: a
// subscription agent on a machine (Claude Code on the Beelink, signed in to
// the owner's Claude account), an API model through the LLM gateway (#23),
// or a local model. Nova never builds an agent; a seat is something that
// already exists, registered here.

import type { Namespace } from "@nova/contracts/schemas/common";

/** How the seat is reached. */
export type SeatKind = "subscription" | "api" | "local";

/** Budget class from the "Approval tiers + budget caps" row: $10 cheap / $70 front / $30 frontier a month. */
export type CostClass = "cheap" | "front" | "frontier";

export const COST_CLASSES: readonly CostClass[] = ["cheap", "front", "frontier"];

export interface Seat {
  /** Stable id, e.g. "claude-sub". */
  id: string;
  /** What the owner calls it, e.g. "Claude (subscription)". */
  label: string;
  kind: SeatKind;
  /** The agent or runtime behind it, e.g. "claude-code", "codex", "litellm", "ollama". Journal shard key. */
  agent: string;
  /** The machine it runs on (an identifier, e.g. "beelink"). */
  machine: string;
  /** Which account it is signed in to, as a name (never a credential), e.g. "owner-claude-max". */
  account: string;
  /** Models it can use; the first is its default. */
  models: string[];
  /** Kinds of task it is set up for, e.g. ["chat", "code"]. */
  capabilities: string[];
  costClass: CostClass;
  /** Where the data goes: "local" stays on the owner's machines; "cloud" leaves them. */
  location: "local" | "cloud";
  /** Most background runs at once on this seat (the agent runtime's slot limit). Default 1. */
  maxConcurrent?: number;
}

/** Metered seats spend money through the gateway and count against the budget caps; subscription and local seats do not. */
export const isMetered = (s: Seat): boolean => s.kind === "api";

export type SeatAvailability =
  | { state: "available" }
  /** Hit its usage limit (a subscription window, a provider rate limit); free again at `until`. */
  | { state: "usage-limited"; until: string }
  /** Not usable; `until` when the mark lifts by itself (absent: until marked online or the hub restarts). */
  | { state: "offline"; reason: string; until?: string };

export interface BudgetLine {
  spentCents: number;
  limitCents: number;
}

/** What the gateway (#23) reports about the budget caps. Absent when no gateway is connected. */
export interface BudgetState {
  /** Monthly cap per cost class. */
  classes: Partial<Record<CostClass, BudgetLine>>;
  /** The $100 global monthly cap. */
  global?: BudgetLine;
  /** Background pacing ($10/day). Interactive work is never paced. */
  backgroundToday?: BudgetLine;
}

/** Per-namespace policy that limits where its work may go. */
export interface NamespacePolicy {
  /** Never sent to a cloud seat, silently or otherwise (#12). */
  localOnly: boolean;
}

export interface TaskSpec {
  /** A capability name, e.g. "chat". */
  kind: string;
  pace?: "interactive" | "background";
}

/**
 * Who is asking. The picker is given only the seats this viewer may see, so
 * no reason or list it writes can name another (the owner sees every seat;
 * any other principal only the seats usable in at least one of its
 * namespaces: a cloud seat is not usable in a local-only namespace).
 */
export interface SeatViewer {
  owner: boolean;
  namespaces: readonly Namespace[];
}

export interface PickRequest {
  task: TaskSpec;
  namespace: Namespace;
  /** Whose view the pick is made in. Absent: the owner's (every seat). Every route and chat call passes it. */
  viewer?: SeatViewer;
  /** The work has used a local-only scope (a local-only session, #12): no cloud seat may take it. */
  localOnly?: boolean;
  /** Limit to seats on this machine (sessions per machine, #8). */
  machine?: string;
  /** The seat the owner asked for. */
  override?: string;
  /** The reason is stored and read later: it does not say how busy a seat is now. */
  kept?: boolean;
  /** Budget as the gateway reports it; absent means not known (no gateway connected). */
  budget?: BudgetState;
}

export type SeatVerdict = "chosen" | "eligible" | "skipped";

export interface ConsideredSeat {
  seatId: string;
  verdict: SeatVerdict;
  /** Plain words: why it was chosen, why it could have been, or why it was skipped. */
  reason: string;
}

export interface OverrideOutcome {
  /** The seat asked for; absent when no seat the caller can see has that id (the asked value is never echoed). */
  seatId?: string;
  honoured: boolean;
  reason: string;
}

export interface PickResult {
  /** The seat to use, or null when none can take the work. */
  chosen: Seat | null;
  /** One or two plain sentences the owner can read: which seat and why. */
  reason: string;
  /** Every seat the viewer can see, in the owner's order, with its verdict. */
  considered: ConsideredSeat[];
  /** Present when the owner asked for a seat. */
  override?: OverrideOutcome;
}
