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
  seatId: string;
  /** The seat's agent, e.g. "claude-code". Journal shard key. */
  agent: string;
  /** The seat's account name. */
  account: string;
  createdAt: string;
  createdBy: Actor;
  /** Why this seat, in plain words, as the picker said at creation. */
  seatReason: string;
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
  usage?: LlmUsage;
  /** Content file, relative to the chat root. */
  path: string;
}
