// Shapes as the real dev hub sends them (captured from npm run hub -- --dev-auth,
// core/hub/composition-root/hub.dev.json). Used by the console's tests only.
import type { HubClient } from "../api.ts";
import type { ChatMessage, Seat, Session } from "../wire.ts";

export const NO_SEAT =
  "No model seat is connected yet. This session's seat is Claude (subscription), a subscription seat on beelink, and this hub has no connection to it, so nothing answered. Your message is saved.";

export const session: Session = {
  id: "s-1",
  namespace: "personal",
  project: "general",
  machine: "beelink",
  seatId: "claude-sub",
  agent: "claude-code",
  account: "owner-claude",
  task: "chat",
  createdAt: "2026-12-06T05:20:00.000Z",
  seatReason: "Claude (subscription) is the default seat and is available.",
  seatLocation: "cloud",
  localOnly: false,
};

/** A session as the hub shows it to a reader who cannot see its seat (chat.present: no seat fields, seatHidden, a neutral reason). */
export const hiddenSession: Session = {
  id: "s-h",
  namespace: "personal",
  project: "health",
  task: "chat",
  createdAt: "2026-12-06T05:24:00.000Z",
  seatReason: "This session is on a seat you cannot see.",
  seatLocation: "local",
  localOnly: true,
  seatHidden: true,
};

/** The hub's 409-style conflict, as the stream's final error (core/chat/service.ts). */
export const LOCATION_CHANGED =
  "This session's seat, Qwen (local), ran on your own machines when the session recorded it and now runs in the cloud. Nova does not carry a conversation across that change, so nothing was sent. Your message is saved. Start a new session to go on.";

/** The hub's seat-changed reason (core/chat/service.ts #move). */
export const MOVED =
  "Moved from Claude (subscription) to Qwen (local): Claude (subscription) hit its usage limit and is free again at 14:00. Qwen (local) is the cheapest available seat.";

export const seats: Seat[] = [
  { id: "claude-sub", label: "Claude (subscription)", kind: "subscription", agent: "claude-code", machine: "beelink", account: "owner-claude", models: ["claude-sonnet"], capabilities: ["chat", "code"], costClass: "front", location: "cloud", availability: { state: "available" }, isDefault: true, connected: false },
  { id: "codex-sub", label: "Codex (subscription)", kind: "subscription", agent: "codex", machine: "dell", account: "owner-chatgpt", models: ["gpt-codex"], capabilities: ["chat", "code"], costClass: "front", location: "cloud", availability: { state: "usage-limited", until: "2027-01-01T00:00:00.000Z" }, isDefault: false, connected: false },
  { id: "local-qwen", label: "Qwen (local)", kind: "local", agent: "ollama", machine: "dell", account: "local", models: ["qwen3-14b"], capabilities: ["chat"], costClass: "cheap", location: "local", availability: { state: "available" }, isDefault: false, connected: false },
];

export const ownerMessage: ChatMessage = { id: "m-1", sessionId: "s-1", role: "owner", text: "What changed on the hub today?", createdAt: "2026-12-06T05:21:00.000Z" };

export const encoder = new TextEncoder();

/** A body that delivers these chunks, then ends (or errors, to simulate a dropped connection). */
export function body(chunks: string[], opts: { failAtEnd?: boolean } = {}): ReadableStream<Uint8Array> {
  let i = 0;
  return new ReadableStream({
    pull(c) {
      if (i < chunks.length) c.enqueue(encoder.encode(chunks[i++]!));
      else if (opts.failAtEnd) c.error(new TypeError("network error"));
      else c.close();
    },
  });
}

export const sse = (event: string, data: unknown) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

/** The background-run calls of a fake hub that runs none. */
export const noRuns: Pick<HubClient, "agents" | "agent" | "controlAgent" | "answerAgent" | "agentEvents"> = {
  agents: async () => [],
  agent: () => Promise.reject(new Error("not used")),
  controlAgent: () => Promise.reject(new Error("not used")),
  answerAgent: () => Promise.reject(new Error("not used")),
  // Stays open and quiet until aborted.
  async *agentEvents(signal) {
    yield "open";
    await new Promise<void>((done) => signal.addEventListener("abort", () => done()));
  },
};
