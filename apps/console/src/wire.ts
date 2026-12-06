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

export interface Session {
  id: string;
  namespace: string;
  project: string;
  machine: string;
  seatId: string;
  agent: string;
  account: string;
  createdAt: string;
  /** Why this seat, in plain words, as the picker said at creation. */
  seatReason: string;
}

export interface ChatMessage {
  id: string;
  sessionId: string;
  role: "owner" | "agent";
  text: string;
  createdAt: string;
  seatId?: string;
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
  status: "healthy" | "degraded" | "unhealthy";
  version: string;
}

/** The events of POST /api/sessions/:id/messages, in order: owner-message, seat, context, text..., then reply or error. */
export type ChatStreamEvent =
  | { type: "owner-message"; message: ChatMessage }
  | { type: "seat"; seatId: string; label: string; machine: string; model: string }
  | { type: "context"; report: unknown }
  | { type: "text"; text: string }
  | { type: "reply"; message: ChatMessage }
  | { type: "error"; error: WireError };
