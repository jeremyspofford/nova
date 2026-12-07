// Chat sessions and messages (#8, #10, #18).

import type { LlmUsage } from "@nova/contracts/ports/llm-provider.port";
import type { Actor, Namespace, Provenance } from "@nova/contracts/schemas/common";

/**
 * A conversation, fixed at creation to one machine, one seat (agent and
 * account), one project and one namespace (#10: "Sessions are fixed to the
 * target machine's agent/account").
 */
export interface ChatSession {
  id: string;
  namespace: Namespace;
  /** Project identifier, e.g. "nova" or "general". Journal shard key. */
  project: string;
  machine: string;
  /** The task kind the session was made for (the picker's task), e.g. "chat" or "code". A move picks under it too. */
  task: string;
  /** The machine the creator limited the pick to, if any. A move stays on it. */
  pinnedMachine?: string;
  seatId: string;
  /** The seat's agent, e.g. "claude-code". Journal shard key. */
  agent: string;
  /** The seat's account name. */
  account: string;
  createdAt: string;
  createdBy: Actor;
  /** Why this seat, in plain words, as the picker said at creation (or when the session moved seat). */
  seatReason: string;
  /**
   * The seats seatReason may name: those the picker was given (the view of
   * whoever made the pick). A reader who cannot see all of them is shown a
   * neutral reason instead. Never sent over the API.
   */
  consideredSeats: string[];
  /** Where the seat ran when it was recorded (creation, or a move to another seat). A seat whose location changed since is refused. */
  seatLocation: "local" | "cloud";
  /**
   * Sticky: the session has used a local-only scope. Its namespace was
   * local-only, or local-only memory or SOUL fed one of its replies. Once
   * set it is never cleared, and the session never goes to a cloud seat (#12).
   */
  localOnly: boolean;
}

export type MessageRole = "owner" | "agent";

export interface ChatMessageRecord {
  id: string;
  sessionId: string;
  role: MessageRole;
  text: string;
  createdAt: string;
  provenance: Provenance;
  /** For agent messages: which seat and model answered, and what it used. */
  seatId?: string;
  /** For agent messages: where the seat that wrote it ran. Read as "local" when absent: never sent to a cloud seat. */
  seatLocation?: "local" | "cloud";
  usage?: LlmUsage;
  /** For agent messages: the reply stopped at the longest one the model may write, so it is not whole. */
  cutShort?: true;
  /** For owner messages: the id the sending client made for this Send, if it made one. Shown only to whoever sent it. */
  sendId?: string;
  /** For agent messages: the message this answers. */
  inReplyTo?: string;
  /** Content file, relative to the chat root. */
  path: string;
}
