// The hub's HTTP shapes as the console reads them (core/hub/README.md,
// core/hub/chat-routes.ts). The console never imports core: these are the
// wire forms, kept to the fields the console uses. Session and seat shapes
// are TS types in core, not contract schemas yet (STATE.md owner question 7),
// so they are restated here.

/** The shared error wire form (contracts/errors). */
export interface WireError {
  code: string;
  message: string;
  retryable: boolean;
  details?: Record<string, unknown>;
}

/**
 * A session as the hub shows it to this caller. A caller who cannot see the
 * session's seat gets no seat fields (seatId, agent, account, machine,
 * pinnedMachine), `seatHidden: true` and a neutral seatReason.
 */
export interface Session {
  id: string;
  namespace: string;
  project: string;
  machine?: string;
  seatId?: string;
  agent?: string;
  account?: string;
  /** The task kind the session was made for, e.g. "chat". */
  task?: string;
  createdAt: string;
  /** Why this seat, in plain words, as the picker said at creation or when the session moved seat. */
  seatReason: string;
  /** Where the seat ran when the session recorded it; a seat whose location changed since is refused (conflict). */
  seatLocation?: "local" | "cloud";
  /** The session has used a local-only scope: it never goes to a cloud seat. */
  localOnly?: boolean;
  /** The caller cannot see this session's seat: the seat fields are left out. */
  seatHidden?: true;
}

/** GET /api/sessions. `unreadable` counts session files the hub could not serve; the owner also gets their ids. */
export interface SessionsList {
  sessions: Session[];
  unreadable: number;
  unreadableIds?: string[];
}

/** The author id the hub uses for a seat the caller cannot see. */
export const HIDDEN_SEAT = "hidden-seat";

export interface ChatMessage {
  id: string;
  sessionId: string;
  role: "owner" | "agent";
  text: string;
  createdAt: string;
  /** Left out when the caller cannot see the seat that wrote it. */
  seatId?: string;
  /** Who wrote it; a seat the caller cannot see is { kind: "agent", id: "hidden-seat" }. */
  provenance?: { author?: { kind: string; id: string } };
  /** The id this console made for the Send (send.ts); the hub shows it only to whoever sent the message. */
  sendId?: string;
  /** For a reply: it stopped at the longest one the model may write. */
  cutShort?: boolean;
  /** For a reply: the message it answers. */
  inReplyTo?: string;
  /** For an owner message with no stored reply, in the hub's list: whether one is being written now (unheard: nobody is connected to it, so a new message here ends it), none is coming (and why, while the hub remembers), it was stopped, or it was deleted. */
  reply?: { state: "running"; unheard?: true } | { state: "none"; error?: WireError } | { state: "stopped" } | { state: "deleted" };
}

export type Availability =
  | { state: "available" }
  | { state: "usage-limited"; until: string }
  | { state: "offline"; reason: string };

export interface Seat {
  id: string;
  label: string;
  kind: "subscription" | "api" | "local";
  agent: string;
  machine: string;
  account: string;
  models: string[];
  capabilities: string[];
  costClass: string;
  location: "local" | "cloud";
  availability: Availability;
  isDefault: boolean;
  /** Whether this hub has a model provider connected for the seat. */
  connected: boolean;
  /** It is on a turn now; it takes one at a time. */
  busy?: boolean;
}

export interface ConsideredSeat {
  seatId: string;
  verdict: "chosen" | "eligible" | "skipped";
  reason: string;
}

export interface Pick {
  seatId: string | null;
  reason: string;
  considered: ConsideredSeat[];
  override?: { seatId: string; honoured: boolean; reason: string };
  localOnly?: boolean;
}

export interface SeatsResponse {
  defaultSeat: string | null;
  seats: Seat[];
  pick: Pick | null;
}

export interface Health {
  status: "healthy" | "degraded" | "unhealthy" | "unknown";
  version: string;
}

/** A move to another seat (the session's seat hit its usage limit). Hidden: the caller cannot see one of the seats, so nothing names them. */
export type SeatMove = { seatHidden: false; from: string; to: string; reason: string } | { seatHidden: true };

/**
 * The events of POST /api/sessions/:id/messages, in order: owner-message,
 * seat-changed? (one per move), seat, context, text..., then exactly one
 * reply or error.
 */
export type ChatStreamEvent =
  | { type: "owner-message"; message: ChatMessage }
  | { type: "seat-changed"; move: SeatMove }
  | { type: "seat"; seatHidden: false; seatId: string; label: string; machine: string; model: string }
  | { type: "seat"; seatHidden: true }
  | { type: "context"; report: unknown }
  | { type: "text"; text: string }
  | { type: "reply"; message: ChatMessage }
  /** stopped: no failure, someone stopped the reply. */
  | { type: "error"; error: WireError; stopped?: true };

// ---- Background runs (contracts/ports/agent-runtime.port.ts RunView, contracts/schemas/run)

export type RunStatus = "queued" | "running" | "paused" | "parked" | "succeeded" | "failed" | "cancelled";

export interface Run {
  id: string;
  kind: "subagent" | "worker" | "scheduled" | "idle";
  status: RunStatus;
  goal: string;
  /** The coordinator run, for a subagent. */
  parentRunId?: string;
  spawnedBy: { kind: "session" | "schedule" | "proactive-loop" | "run"; ref: string };
  namespace: string;
  budget: { limitCents: number; spentCents: number };
  machine?: string;
  seat?: string;
  checkpointRef?: string;
  summary?: string;
  error?: WireError;
  parkedQuestion?: string;
  progress?: string;
  pauseReason?: "owner" | "preempted" | "paced";
  createdAt: string;
  updatedAt: string;
  finishedAt?: string;
}

export interface RunWaiting {
  /** A RunWaitCode; a string here, since a newer hub may know more. */
  code: string;
  machine?: string;
  seat?: string;
  provider?: string;
  worker?: string;
  until?: string;
}

export interface RunView {
  run: Run;
  worker: string;
  doing: string;
  /** Since the run was created, when the hub answered (to its end, for a finished run). */
  elapsedMs: number;
  spentCents: number;
  waiting?: RunWaiting;
}

export type RunAction = "pause" | "resume" | "stop";

/** A device paired with the hub (contracts/schemas/device.schema.json), as far as the phones page reads it. */
export interface Device {
  deviceId: string;
  kind?: "machine" | "phone";
  name: string;
  pairedAt: string;
  lastSeenAt?: string;
}

/** A pairing (contracts/schemas/pairing.schema.json). `claim` from the moment a device gave the code. */
export interface Pairing {
  pairingId: string;
  state: "open" | "claimed" | "confirmed" | "cancelled" | "expired";
  expiresAt: string;
  claim?: { name: string; fingerprint: string };
}
