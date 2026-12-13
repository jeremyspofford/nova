// The chat core: sessions on a seat, the owner's messages, and the seat's
// streamed replies.
//
// Posting a message:
//   1. the owner's message is stored (its own file + a content-free journal line);
//   2. the session's seat is checked (each check is re-run after a move, step 3):
//      - still registered;
//      - it runs where the session recorded (seatLocation). A seat whose
//        location changed since (the owner pointed the same seat id at a
//        cloud model, or the other way) is refused: Nova does not carry a
//        conversation across that change;
//      - privacy (#12), one sticky rule: a session that has ever used a
//        local-only scope (its namespace is or became local-only, or
//        local-only memory or SOUL fed one of its replies) is marked
//        `localOnly` on disk before anything is sent, and a localOnly
//        session never goes to a cloud seat, by this check or by a move;
//   3. a usage-limited seat (known before, or a rate limit the provider
//      answers before the first token) hands the session to another seat
//      (spec 13 #10: "work migrates to another seat and continues"): the
//      picker chooses among the seats the poster can see, a localOnly
//      session only among local seats. The session records the new seat and
//      why (seatReason), the journal notes "session.seat-changed", the stream
//      says "seat-changed" (from, to, reason), and the same message is
//      answered there. If no seat qualifies, the error says so honestly. A
//      rate limit after text has streamed fails that reply (it is not
//      stored); the next message moves;
//   4. the seat must be connected and have a provider; otherwise the reply
//      is an honest "no connection" error. Nova never makes up a reply;
//   5. placement (LLMProviderPort "Placement"): a local seat or a localOnly
//      session sends placement "local-only". Before sending, the seat's
//      model must be one the provider's models() reports as local; after the
//      reply, usage.model must be one too. A reply from any other model is
//      discarded (never stored; text already streamed to the owner's own
//      screen cannot be taken back), the error is recorded, and the seat is
//      marked offline until the hub restarts;
//   6. context is assembled (SOUL + recent window + memory slices). For a
//      cloud seat nothing from a local-only namespace goes in: retrieval
//      never reads a hit in a local-only namespace below the session's, a
//      SOUL file kept in one is left out, and no turn a local seat wrote
//      (seatLocation "local", or unknown) is sent;
//   7. the reply streams from the provider; once it has finished, it is
//      stored like any message, with the seat, where it ran, and usage. A
//      reply that fails part-way is not stored; the journal notes
//      "message.reply-failed".
//
// One Send, one message: a client may give each Send an id (`sendId`). A
// repeat of it (a browser silently repeats a POST whose connection broke
// before any answer) never stores or runs anything a second time. The id
// counts for one author in one session, and for one text:
// - the first copy still runs: the repeat joins it, from its first event;
// - it has finished: the stored message, then the stored reply, or an error
//   when no reply was stored;
// - other text under the same id, or a message deleted since: a conflict,
//   nothing stored.
// A turn with an id whose listener is gone runs on for a moment
// (repeatGraceMs), so the repeat still finds it; then it is stopped, as a
// turn without an id is at once. A new message by the same author in the same
// session stops it sooner: a seat takes one turn at a time, and the message
// just sent must not lose its answer to a reply nobody is waiting for.
//
// Stopping a reply (stopReply) names the message it answers, so it can never
// stop a later one. The work ends at its source (the turn's signal), what had
// been written is not stored, and the journal notes "message.reply-stopped".
// A reply already being stored when the stop comes is whole: it is kept.
//
// Why a reply failed is kept and shown long after, so its words say what
// happened when the message was sent, never how things are now: that is the
// seat's state, which the client asks for (/api/seats).
//
// What became of a message's reply (sendsRunning, replyStates) is told with
// the list, so a client never has to guess it from its own connection.
//
// Every stream ends with exactly one "reply" or "error" event. An
// unexpected exception (a provider breaking its contract, a bug) still ends
// it with an "error" event and a "message.reply-failed" line, and the seat in
// use is marked offline for a few minutes.

import { NovaConflictError, NovaInvalidInputError, NovaNotFoundError, NovaPermissionDeniedError, NovaRateLimitedError, NovaUnavailableError, NovaUpstreamError, type NovaError } from "@nova/contracts/errors/errors";
import { err, ok, type Result } from "@nova/contracts/errors/result";
import type { LlmPlacement, LlmProviderPort } from "@nova/contracts/ports/llm-provider.port";
import type { MemoryPort } from "@nova/contracts/ports/memory.port";
import type { Actor, Namespace } from "@nova/contracts/schemas/common";
import { assembleContext, type ContextReport } from "../context/assemble.ts";
import { plainTime } from "../seats/picker.ts";
import type { SeatRegistry } from "../seats/registry.ts";
import type { PickRequest, PickResult, Seat, SeatViewer } from "../seats/seat.ts";
import { parseMessage, serializeMessage } from "./message-file.ts";
import { SEND_GONE, type ChatStore } from "./store.ts";
import { Turn } from "./turn.ts";
import type { ChatMessageRecord, ChatSession } from "./types.ts";

/** Finds the provider that serves a seat; undefined when none is connected. */
export type ProviderResolver = (seat: Seat) => LlmProviderPort | undefined;

export interface ChatServiceOptions {
  store: ChatStore;
  seats: SeatRegistry;
  providers: ProviderResolver;
  memory?: MemoryPort;
  /**
   * The SOUL/rules text, read fresh for each reply. `namespace` is set when
   * the file is kept inside a memory namespace; a local-only one keeps it
   * from cloud seats.
   */
  soul?: () => Promise<{ text: string; namespace?: Namespace; localOnly?: boolean } | undefined>;
  contextBudgetTokens?: number;
  recentMessages?: number;
  /** How long a turn with a sendId runs on with nobody listening. Default 10 s. */
  repeatGraceMs?: number;
  now?: () => Date;
}

export interface CreateSessionInput {
  namespace: Namespace;
  project: string;
  /** Limit the pick to this machine. */
  machine?: string;
  /** The seat the owner asked for. */
  seat?: string;
  /** Task kind for the picker. Default "chat". */
  task?: string;
  /** The client's id for this Start: a repeat by the same author (a browser's silent one) gets the session the first made. Remembered until the hub restarts. */
  startId?: string;
}

/**
 * What became of the reply to an owner message that has none stored. `unheard`:
 * nobody is connected to it, so a new message of the same sender in the session
 * ends it. `error`: why there is none, if the hub still knows. stopped: someone
 * stopped it (known until the hub restarts). deleted: there was one, and it was deleted.
 */
export type ReplyState = { state: "running"; unheard?: true } | { state: "none"; error?: NovaError } | { state: "stopped" } | { state: "deleted" };

/** The session fields that name its seat. Left out for a reader who cannot see that seat. */
type SeatFields = "seatId" | "agent" | "account" | "machine" | "pinnedMachine";

/**
 * A session as the API shows it: without the internal list of seats its
 * reason may name. For a reader who cannot see the session's seat (or the
 * seat is no longer registered), the seat fields are left out, `seatHidden`
 * is true and seatReason is a neutral sentence.
 */
export type SessionView = Omit<ChatSession, "consideredSeats" | SeatFields> & Partial<Pick<ChatSession, SeatFields>> & { seatHidden?: true };

/**
 * A message as the API shows it. For a reader who cannot see the seat that
 * wrote it, or the session's seat, the fields naming a seat, machine or
 * model are left out: seatId, provenance.agentId, provenance.deviceId,
 * usage.model (all optional in the shapes the API serves). A seat that
 * authored the message (provenance.author kind "agent") is named by the
 * fixed placeholder HIDDEN_SEAT instead: author is required.
 */
export type MessageView = Omit<ChatMessageRecord, "usage"> & { usage?: Omit<NonNullable<ChatMessageRecord["usage"]>, "model"> & { model?: string } };

/** Stands in for a seat id a reader may not see, where the shape requires an id (provenance.author.id). */
export const HIDDEN_SEAT = "hidden-seat";

/** Longest seatReason stored on a session; a longer one is cut (labels and reasons can be long, a session must still be made). */
export const MAX_REASON_CHARS = 2000;
const clip = (text: string): string => (text.length <= MAX_REASON_CHARS ? text : `${text.slice(0, MAX_REASON_CHARS - 3)}...`);

/** What a posted message produces, in order. The last event is "reply" or "error". */
export type ChatEvent =
  | { type: "owner-message"; message: ChatMessageRecord }
  /** The session's seat was usage-limited: it moved to another seat, which answers this message. */
  | { type: "seat-changed"; from: string; to: string; reason: string }
  | { type: "seat"; seatId: string; label: string; machine: string; model: string }
  | { type: "context"; report: ContextReport }
  | { type: "text"; text: string }
  | { type: "reply"; message: ChatMessageRecord }
  /** stopped: not a failure, someone stopped the reply (stopReply). */
  | { type: "error"; error: NovaError; stopped?: true };

/** A stream event as the API shows it (ChatService.presentEvent). */
export type ChatEventView =
  | ChatEvent
  | { type: "owner-message" | "reply"; message: MessageView }
  /** The seat (or a seat of the move) is one the viewer cannot see: nothing names it. */
  | { type: "seat" | "seat-changed"; seatHidden: true };

const KIND_WORDS: Record<Seat["kind"], string> = { subscription: "a subscription seat", api: "an API seat", local: "a local model seat" };

const inScope = (ns: Namespace, scope: readonly Namespace[]) => scope.some((a) => ns === a || ns.startsWith(`${a}/`));

/** The view a caller picks seats in: the owner sees every seat; anyone else, the seats usable in its namespaces. */
export const viewerOf = (scope: readonly Namespace[], author: Actor): SeatViewer => ({ owner: author.kind === "owner", namespaces: scope });

/** How long a seat whose reply failed unexpectedly is left out. */
const UNEXPECTED_FAILURE_MS = 5 * 60 * 1000;
/** Used when a rate-limited provider does not say until when. */
const DEFAULT_LIMIT_MS = 60 * 60 * 1000;
/** A client's id for one Send. */
export const SEND_ID = /^[A-Za-z0-9_-]{16,64}$/;
/** How many failed replies are remembered, so a repeat of the Send hears the same reason. */
const FAILURES_KEPT = 200;
/** How many Starts with an id are remembered. */
const STARTS_KEPT = 200;
/** How long a new message waits for an abandoned reply to stop. */
const STOP_WAIT_MS = 5000;
const STOPPED = "The reply was stopped, and the part already written was not saved. Your message is saved.";
/**
 * What became of stopping a reply. finished: the whole reply was stored before
 * the stop came. none: no reply was being written, none is stored. stopping:
 * it was told to stop and has not ended yet.
 */
export type StopState = "stopped" | "finished" | "none" | "stopping";

/** One reply being written. */
interface Answering {
  sessionId: string;
  /** Who sent the message being answered: kept here, so it is known even once that message is deleted. */
  author: Actor;
  stop: AbortController;
  seatId?: string;
  /** Its last event is in. */
  ended: boolean;
  over: Promise<void>;
}

/** The promise, or undefined as soon as the signal aborts, whatever becomes of the promise. */
async function unless<T>(signal: AbortSignal, p: Promise<T>): Promise<T | undefined> {
  let gone = () => {};
  try {
    return await Promise.race([p, new Promise<undefined>((r) => (signal.aborted ? r(undefined) : signal.addEventListener("abort", (gone = () => r(undefined)), { once: true })))]);
  } finally {
    signal.removeEventListener("abort", gone);
    p.catch(() => {});
  }
}

/** The same events, until the signal aborts: nothing that comes after counts, and a source that does not end by itself is not waited for. */
async function* untilAborted<T>(events: AsyncIterable<T>, signal: AbortSignal): AsyncGenerator<T> {
  const it = events[Symbol.asyncIterator]();
  let done = false;
  try {
    for (;;) {
      const r = await unless(signal, it.next());
      if (!r || signal.aborted) return;
      if (r.done) {
        done = true;
        return;
      }
      yield r.value;
    }
  } finally {
    if (!done) {
      const closing = Promise.resolve(it.return?.()).catch(() => {});
      if (!signal.aborted) await closing;
    }
  }
}

/** Adds to a set that keeps only the newest. */
function remember(set: Set<string>, id: string): void {
  set.add(id);
  if (set.size > FAILURES_KEPT) set.delete(set.values().next().value!);
}

const sendKey = (sessionId: string, author: Actor, sendId: string) => JSON.stringify([sessionId, author.kind, author.id, sendId]);

export class ChatService {
  readonly #o: ChatServiceOptions;
  /** The Sends with an id being stored or answered now, by who, where and which. */
  readonly #turns = new Map<string, Promise<Result<Turn>>>();
  /** The running turns of those Sends, by the owner message's id. */
  readonly #running = new Map<string, Turn>();
  /** Why the latest failed replies failed, by the owner message's id. */
  readonly #failures = new Map<string, NovaError>();
  /** The owner messages whose reply was stopped. */
  readonly #stopped = new Set<string>();
  /** The replies being written now, by the owner message's id (a Send with an id or not). */
  readonly #answering = new Map<string, Answering>();
  /** Starts with an id, by who and which. */
  readonly #starts = new Map<string, { asked: string; made: Promise<Result<{ session: ChatSession; pick: PickResult }>> }>();
  constructor(options: ChatServiceOptions) {
    this.#o = options;
  }

  async createSession(scope: readonly Namespace[], author: Actor, input: CreateSessionInput): Promise<Result<{ session: ChatSession; pick: PickResult }>> {
    const { startId, ...asked } = input;
    if (startId === undefined) return this.#create(scope, author, asked);
    const key = JSON.stringify([author.kind, author.id, startId]);
    const words = JSON.stringify([asked.namespace, asked.project, asked.machine, asked.seat, asked.task]);
    const had = this.#starts.get(key);
    if (had) return had.asked === words ? had.made : err(new NovaConflictError("Another session was already started under this startId, so this one was not."));
    const made = this.#create(scope, author, asked);
    this.#starts.set(key, { asked: words, made });
    if (this.#starts.size > STARTS_KEPT) this.#starts.delete(this.#starts.keys().next().value!);
    // Only a session that was made is remembered.
    void made.then(
      (r) => void (r.ok || this.#starts.delete(key)),
      () => this.#starts.delete(key),
    );
    return made;
  }

  async #create(scope: readonly Namespace[], author: Actor, input: CreateSessionInput): Promise<Result<{ session: ChatSession; pick: PickResult }>> {
    if (!inScope(input.namespace, scope)) {
      return err(new NovaPermissionDeniedError(`namespace "${input.namespace}" is outside what you may reach`, { reason: "namespace", namespace: input.namespace }));
    }
    // Budget: not passed. No gateway reports the budget caps yet (#23: it serves local models only); the
    // picker skips its budget rules when the budget is absent, and the gateway enforces the caps either way.
    const task = input.task ?? "chat";
    const pick = this.#o.seats.pick({
      task: { kind: task, pace: "interactive" },
      namespace: input.namespace,
      viewer: viewerOf(scope, author),
      ...(input.machine ? { machine: input.machine } : {}),
      ...(input.seat ? { override: input.seat } : {}),
      kept: true,
    });
    // The pick's reason already names every seat it skipped and why (only seats this caller can see); errors carry no free-form details.
    if (!pick.chosen) return err(new NovaUnavailableError(pick.reason));
    const seat = pick.chosen;
    const r = await this.#o.store.createSession({
      namespace: input.namespace,
      project: input.project,
      machine: seat.machine,
      task,
      ...(input.machine ? { pinnedMachine: input.machine } : {}),
      seatId: seat.id,
      agent: seat.agent,
      account: seat.account,
      createdBy: author,
      seatReason: clip(pick.reason),
      consideredSeats: pick.considered.map((c) => c.seatId),
      seatLocation: seat.location,
      localOnly: this.#o.seats.isLocalOnly(input.namespace),
    });
    return r.ok ? ok({ session: r.value, pick }) : r;
  }

  /** Whether the viewer may see this seat: the owner sees every seat; anyone else, only registered seats usable in its namespaces. */
  #sees(viewer: SeatViewer, seatId: string | undefined): boolean {
    if (viewer.owner || seatId === undefined) return true;
    const s = this.#o.seats.get(seatId);
    return s !== undefined && this.#o.seats.canSee(viewer, s);
  }

  /**
   * The session as this viewer may see it. A viewer who cannot see the
   * session's own seat gets no seat fields (seatId, agent, account, machine,
   * pinnedMachine), `seatHidden: true` and a neutral reason. A viewer who can
   * see it but not every seat the saved seatReason may name gets a neutral
   * reason that names only the session's own seat.
   */
  present(session: ChatSession, viewer: SeatViewer): SessionView {
    const { consideredSeats, ...rest } = session;
    if (viewer.owner) return rest;
    if (!this.#sees(viewer, session.seatId)) {
      const { seatId: _s, agent: _a, account: _c, machine: _m, pinnedMachine: _p, ...bare } = rest;
      return { ...bare, seatReason: "This session is on a seat you cannot see.", seatHidden: true };
    }
    if (consideredSeats.every((id) => this.#sees(viewer, id))) return rest;
    const seat = this.#o.seats.get(session.seatId);
    return { ...rest, seatReason: `${seat?.label ?? session.seatId} on ${session.machine}: the seat this session is on.` };
  }

  /** The Sends and messages being answered now. Asked for before the list of messages, so a reply stored in between is never missed (replyStates). */
  sendsRunning(): ReadonlySet<string> {
    return new Set([...this.#turns.keys(), ...this.#answering.keys()]);
  }

  /**
   * What became of the reply to each owner message in `messages` that has none,
   * by message id. `before`: sendsRunning() as it was before the list was read.
   * Why a reply failed is told to whoever sent the message, and to the owner.
   * `deleted`: the messages whose reply was deleted (ChatStore.repliesDeleted).
   */
  replyStates(messages: readonly ChatMessageRecord[], before: ReadonlySet<string>, reader: { kind: string; id: string }, deleted: ReadonlySet<string> = new Set()): Map<string, ReplyState> {
    const answered = new Set<string>();
    let last: string | undefined;
    for (const m of messages) {
      if (m.role === "owner") last = m.id;
      else if (m.inReplyTo !== undefined) answered.add(m.inReplyTo);
      // Stored before replies named their message: it answers the one before it.
      else if (last !== undefined) answered.add(last);
    }
    const out = new Map<string, ReplyState>();
    for (const m of messages) {
      if (m.role !== "owner" || answered.has(m.id)) continue;
      const author = m.provenance.author;
      const own = reader.kind === author.kind && reader.id === author.id;
      const key = m.sendId !== undefined ? sendKey(m.sessionId, author, m.sendId) : undefined;
      if (before.has(m.id) || this.#answering.has(m.id) || (key !== undefined && (before.has(key) || this.#turns.has(key)))) {
        out.set(m.id, { state: "running", ...(own && this.#running.get(m.id)?.abandoned ? { unheard: true } : {}) });
        continue;
      }
      if (deleted.has(m.id)) {
        out.set(m.id, { state: "deleted" });
        continue;
      }
      if (this.#stopped.has(m.id)) {
        out.set(m.id, { state: "stopped" });
        continue;
      }
      const error = reader.kind === "owner" || own ? this.#failures.get(m.id) : undefined;
      out.set(m.id, { state: "none", ...(error ? { error } : {}) });
    }
    return out;
  }

  /** Who sent the message whose reply is being written now, in this session; undefined when none is. */
  answeringAuthor(session: ChatSession, messageId: string): Actor | undefined {
    const a = this.#answering.get(messageId);
    return a && a.sessionId === session.id ? { ...a.author } : undefined;
  }

  /** Stops the reply to this message of the session, if one is being written, and waits for it to have ended. */
  async stopReply(session: ChatSession, messageId: string): Promise<Result<{ state: StopState }>> {
    const a = this.#answering.get(messageId);
    if (a && a.sessionId === session.id) {
      if (!a.ended) a.stop.abort();
      // Its turn, too: what the list says of it next must be what is answered here.
      const over = Promise.all([a.over, this.#running.get(messageId)?.ended]);
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([over, new Promise<void>((r) => (timer = setTimeout(r, STOP_WAIT_MS)))]);
      clearTimeout(timer);
      if (!a.ended) return ok({ state: "stopping" });
    }
    const l = await this.#o.store.listMessages(session);
    if (!l.ok) return l;
    if (l.value.some((m) => m.role === "agent" && m.inReplyTo === messageId)) return ok({ state: "finished" });
    if (this.#stopped.has(messageId) && (a || l.value.some((m) => m.id === messageId))) return ok({ state: "stopped" });
    return l.value.some((m) => m.id === messageId && m.role === "owner") ? ok({ state: "none" }) : err(new NovaNotFoundError("no message with that id to reply to in this session"));
  }

  /** Stops the author's replies in this session that nobody listens to any more, and waits for them to have stopped. */
  async #endAbandoned(session: ChatSession, author: Actor, own?: string): Promise<void> {
    const mine = JSON.stringify([session.id, author.kind, author.id]).slice(0, -1);
    for (const [key, started] of this.#turns) {
      if (key === own || !key.startsWith(`${mine},`)) continue;
      const t = await started;
      if (!t.ok || !t.value.abandoned) continue;
      t.value.stop(new NovaUnavailableError("A newer message was sent before this reply finished, so the reply was stopped and not saved. Your message is saved."));
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([t.value.ended, new Promise<void>((r) => (timer = setTimeout(r, STOP_WAIT_MS)))]);
      clearTimeout(timer);
    }
  }

  /** The seat as the viewer may read about it in a message: a seat it cannot see keeps its id (for bookkeeping) but no name, machine or agent. */
  #shown(viewer: SeatViewer, seat: Seat): Seat {
    return this.#sees(viewer, seat.id) ? seat : { ...seat, label: "this session's seat", machine: "a machine you cannot see", agent: HIDDEN_SEAT };
  }

  /** A message as this viewer may see it (see MessageView). */
  presentMessage(session: ChatSession, message: ChatMessageRecord, viewer: SeatViewer): MessageView {
    if (this.#sees(viewer, session.seatId) && this.#sees(viewer, message.seatId)) return message;
    const { seatId: _s, usage, provenance, ...rest } = message;
    const { agentId: _a, deviceId: _d, ...prov } = provenance;
    const out: MessageView = { ...rest, provenance: prov.author.kind === "agent" ? { ...prov, author: { kind: "agent", id: HIDDEN_SEAT } } : prov };
    if (usage) {
      const { model: _m, ...u } = usage;
      out.usage = u;
    }
    return out;
  }

  /** A stream event as this viewer may see it: messages as presentMessage, and seat names only for seats the viewer can see. */
  presentEvent(session: ChatSession, e: ChatEvent, viewer: SeatViewer): ChatEventView {
    if (viewer.owner) return e;
    if (e.type === "owner-message" || e.type === "reply") return { type: e.type, message: this.presentMessage(session, e.message, viewer) };
    if (e.type === "seat" && !this.#sees(viewer, e.seatId)) return { type: "seat", seatHidden: true };
    if (e.type === "seat-changed" && (!this.#sees(viewer, e.from) || !this.#sees(viewer, e.to))) return { type: "seat-changed", seatHidden: true };
    return e;
  }

  /**
   * Checks and stores the owner's message, then returns the stream of what
   * follows. An Err means nothing was stored (bad input, unknown session).
   * `sendId`: the client's id for this Send (see "One Send, one message").
   */
  async post(scope: readonly Namespace[], author: Actor, sessionId: string, text: unknown, signal?: AbortSignal, sendId?: unknown): Promise<Result<AsyncIterable<ChatEvent>>> {
    const s = this.#o.store.getSession(scope, sessionId);
    if (!s.ok) return s;
    if (typeof text !== "string") return err(new NovaInvalidInputError("text must be a string", [{ path: "/text", message: "must be a string" }]));
    if (sendId !== undefined) {
      if (typeof sendId !== "string" || !SEND_ID.test(sendId)) return err(new NovaInvalidInputError("sendId is not valid", [{ path: "/sendId", message: "must be 16 to 64 letters, digits, - or _" }]));
      return this.#postOnce(scope, author, s.value, text, sendId, signal);
    }
    const session = s.value;
    const history = await this.#o.store.listMessages(session);
    if (!history.ok) return history;
    const owner = await this.#o.store.append(session, { role: "owner", text, author });
    if (!owner.ok) return owner;
    return ok(this.#reply(session, owner.value, history.value, viewerOf(scope, author), signal, () => this.#endAbandoned(session, author)));
  }

  async #postOnce(scope: readonly Namespace[], author: Actor, session: ChatSession, text: string, sendId: string, signal: AbortSignal | undefined): Promise<Result<AsyncIterable<ChatEvent>>> {
    const key = sendKey(session.id, author, sendId);
    // Set with nothing awaited in between: of two copies at once, one starts the turn and the other joins it.
    const running = this.#turns.get(key);
    if (!running) {
      const started = this.#startTurn(viewerOf(scope, author), author, session, text, sendId, () => this.#turns.delete(key));
      this.#turns.set(key, started);
      const t = await started;
      if (t.ok) return ok(t.value.listen(signal));
      this.#turns.delete(key);
      return t;
    }
    const t = await running;
    if (!t.ok) return t;
    if (t.value.text !== text) return err(otherText());
    const turn = t.value;
    const now = await this.#o.store.listMessages(session);
    if (!now.ok) return now;
    if (!now.value.some((m) => m.id === turn.messageId)) return err(new NovaConflictError(SEND_GONE));
    return ok(turn.listen(signal));
  }

  /** The turn for a Send: what is already stored for it, or the message stored now and its reply running. `ended` is called when it is over. */
  async #startTurn(viewer: SeatViewer, author: Actor, session: ChatSession, text: string, sendId: string, ended: () => void): Promise<Result<Turn>> {
    const history = await this.#o.store.listMessages(session);
    if (!history.ok) return history;
    const grace = this.#o.repeatGraceMs ?? 10_000;
    const before = history.value.find((m) => m.role === "owner" && m.sendId === sendId && m.provenance.author.kind === author.kind && m.provenance.author.id === author.id);
    if (before) {
      // Compared as the file would hold it: line ends can change on disk.
      const { path, ...onDisk } = before;
      const same = parseMessage(serializeMessage({ ...onDisk, text }), path);
      if (!same.ok || same.message.text !== before.text) return err(otherText());
      const reply = history.value.find((m) => m.role === "agent" && m.inReplyTo === before.id);
      const last: ChatEvent = reply
        ? { type: "reply", message: reply }
        : { type: "error", error: this.#failures.get(before.id) ?? new NovaUnavailableError("This message was already saved, and no reply to it was stored. Nova does not run the same message twice."), ...(this.#stopped.has(before.id) ? { stopped: true as const } : {}) };
      const turn = new Turn(text, before.id, grace);
      void turn.run(
        (async function* (): AsyncGenerator<ChatEvent> {
          yield { type: "owner-message", message: before };
          yield last;
        })(),
      ).finally(ended);
      return ok(turn);
    }
    const owner = await this.#o.store.append(session, { role: "owner", text, author, sendId });
    if (!owner.ok) return owner;
    const turn = new Turn(text, owner.value.id, grace);
    this.#running.set(owner.value.id, turn);
    const reply = this.#reply(session, owner.value, history.value, viewer, turn.signal, () => this.#endAbandoned(session, author, sendKey(session.id, author, sendId)));
    const keep = (e: ChatEvent) => {
      if (e.type !== "error") return;
      this.#failures.set(owner.value.id, e.error);
      if (this.#failures.size > FAILURES_KEPT) this.#failures.delete(this.#failures.keys().next().value!);
    };
    void turn
      .run(
        (async function* () {
          for await (const event of reply) {
            // Stopped here on purpose: that is the reason, not what the seat said about being stopped.
            const e: ChatEvent = event.type === "error" && turn.stopped && !event.stopped ? { type: "error", error: turn.stopped } : event;
            keep(e);
            yield e;
          }
        })(),
      )
      .finally(() => {
        this.#running.delete(owner.value.id);
        ended();
      });
    return ok(turn);
  }

  /** Wraps the reply so it always ends with exactly one "reply" or "error" event, whatever is thrown. */
  async *#reply(session: ChatSession, owner: ChatMessageRecord, history: ChatMessageRecord[], viewer: SeatViewer, signal: AbortSignal | undefined, ready: () => Promise<void>): AsyncGenerator<ChatEvent> {
    let over = () => {};
    const a: Answering = { sessionId: session.id, author: owner.provenance.author, stop: new AbortController(), ended: false, over: new Promise((r) => (over = r)) };
    this.#answering.set(owner.id, a);
    const stopped = (): ChatEvent => {
      remember(this.#stopped, owner.id);
      return { type: "error", error: new NovaUnavailableError(STOPPED), stopped: true };
    };
    const either = signal ? AbortSignal.any([signal, a.stop.signal]) : a.stop.signal;
    try {
      for await (const e of this.#replyInner(session, owner, history, viewer, either, a, ready)) {
        if (e.type === "reply" || e.type === "error") a.ended = true;
        // Stopped or failed as the journal has it: #fail chose both at once.
        yield e.type === "error" && e.stopped ? stopped() : e;
        if (a.ended) return;
      }
      if (!a.ended) yield await this.#fail(session, new NovaUnavailableError("The reply ended without an answer. Your message is saved."));
    } catch (e) {
      if (a.ended) return;
      if (a.stop.signal.aborted) {
        await this.#fail(session, new NovaUnavailableError(STOPPED), "message.reply-stopped");
        yield stopped();
        return;
      }
      const code = errorCode(e);
      if (a.seatId !== undefined) this.#o.seats.markOffline(a.seatId, `its last reply failed unexpectedly (${code})`, new Date(this.#now().getTime() + UNEXPECTED_FAILURE_MS));
      yield await this.#fail(session, new NovaUnavailableError(`The reply failed unexpectedly (${code}). Your message is saved; the seat was left out for a few minutes after it.`));
    } finally {
      a.ended = true;
      this.#answering.delete(owner.id);
      over();
    }
  }

  /** The journal's line and the event say the same: stopped, or failed. */
  async #fail(session: ChatSession, error: NovaError, kind: "message.reply-failed" | "message.reply-stopped" = "message.reply-failed"): Promise<ChatEvent> {
    await this.#o.store.note(session, "system", kind).catch(() => undefined);
    return { type: "error", error, ...(kind === "message.reply-stopped" ? { stopped: true as const } : {}) };
  }

  async *#replyInner(start: ChatSession, owner: ChatMessageRecord, history: ChatMessageRecord[], viewer: SeatViewer, signal: AbortSignal, state: Answering, ready: () => Promise<void>): AsyncGenerator<ChatEvent> {
    yield { type: "owner-message", message: owner };
    await unless(signal, ready());
    let session = start;
    const seats = this.#o.seats;
    const fail = (error: NovaError) => this.#fail(session, error, state.stop.signal.aborted ? "message.reply-stopped" : undefined);
    const cancelled = () => fail(new NovaUnavailableError("The reply was stopped before it finished. Your message is saved."));

    for (let attempt = 0; attempt <= seats.list().length; attempt++) {
      if (signal.aborted) {
        yield await cancelled();
        return;
      }
      const seat = seats.get(session.seatId);
      if (!seat) {
        yield await fail(new NovaUnavailableError(`This session's seat${viewer.owner ? ` "${session.seatId}"` : ""} was no longer registered when this was sent, so nothing answered. Your message is saved.`));
        return;
      }
      state.seatId = seat.id;
      // What the poster may read about this seat: its own name, or a neutral one when the poster cannot see it.
      const shown = this.#shown(viewer, seat);
      const hidden = !this.#sees(viewer, seat.id);
      // Its provider's own words may name it, its model or its service.
      const said = (e: NovaError) => (hidden ? new NovaUnavailableError("This session's seat could not answer. Your message is saved.") : e);

      // Privacy, sticky: a namespace set local-only after the session was made marks it now.
      if (!session.localOnly && seats.isLocalOnly(session.namespace)) {
        const m = await this.#o.store.updateSession(session, { localOnly: true }, "session.local-only");
        if (!m.ok) {
          yield await fail(m.error);
          return;
        }
        session = m.value;
      }
      if (seat.location !== session.seatLocation) {
        yield await fail(
          new NovaConflictError(
            `When this was sent, this session's seat, ${shown.label}, ran ${seat.location === "local" ? "on your own machines" : "in the cloud"}; it ran ${session.seatLocation === "local" ? "on your own machines" : "in the cloud"} when the session recorded it. Nova does not carry a conversation across that change, so nothing was sent. Your message is saved.`,
          ),
        );
        return;
      }
      if (seat.location === "cloud" && session.localOnly) {
        const why = seats.isLocalOnly(session.namespace) ? `${session.namespace} was set local-only` : "this session had used local-only content";
        yield await fail(
          new NovaPermissionDeniedError(`When this was sent, ${why} and this session's seat, ${shown.label}, ran in the cloud. A local-only session never goes to a cloud seat, so nothing was sent. Your message is saved.`, {
            reason: "permission",
            namespace: session.namespace,
          }),
        );
        return;
      }

      const availability = seats.availability(seat.id);
      if (availability.state === "usage-limited") {
        const moved = await this.#move(session, shown, `hit its usage limit and is free again at ${plainTime(availability.until)}`, viewer);
        if (!moved.ok) {
          yield await fail(moved.error);
          return;
        }
        session = moved.value.session;
        yield moved.value.event;
        continue;
      }
      if (availability.state === "offline") {
        yield await fail(new NovaUnavailableError(`${shown.label} was offline when this was sent, so nothing answered. Your message is saved.`));
        return;
      }
      const provider = seats.isConnected(seat.id) ? this.#o.providers(seat) : undefined;
      if (!provider) {
        yield await fail(new NovaUnavailableError(`When this was sent, the hub had no connection to ${shown.label}, ${KIND_WORDS[seat.kind]} on ${shown.machine}, so nothing answered. Your message is saved.`));
        return;
      }
      const model = seat.models[0]!;
      const placement: LlmPlacement = seat.location === "local" || session.localOnly ? "local-only" : "any";
      let localModels: Set<string> | undefined;
      if (placement === "local-only") {
        const ms = await unless(signal, provider.models());
        if (!ms) {
          yield await cancelled();
          return;
        }
        if (!ms.ok) {
          yield await fail(said(ms.error));
          return;
        }
        localModels = new Set(ms.value.filter((m) => m.local === true).map((m) => m.id));
        if (!localModels.has(model)) {
          yield await fail(
            new NovaPermissionDeniedError(`${shown.label}'s model${hidden ? "" : ` ${model}`} was not one its provider reported as local, and this work could only go to a local model, so nothing was sent. Your message is saved.`, { reason: "permission" }),
          );
          return;
        }
      }
      yield { type: "seat", seatId: seat.id, label: seat.label, machine: seat.machine, model };

      const soul = this.#o.soul ? await this.#o.soul() : undefined;
      const cloud = seat.location === "cloud";
      const assembled = assembleContext({
        ...(soul ? { soul } : {}),
        history: history.map((m) => ({ id: m.id, role: m.role, text: m.text, ...(m.role === "agent" ? { from: m.seatLocation ?? ("local" as const) } : {}) })),
        message: { id: owner.id, text: owner.text },
        ...(this.#o.memory ? { memory: this.#o.memory } : {}),
        scope: { namespaces: [session.namespace] },
        ...(cloud ? { withhold: { admit: (ns: Namespace) => !seats.isLocalOnly(ns), namespaces: seats.localOnlyWithin(session.namespace), localTurns: true } } : {}),
        ...(this.#o.contextBudgetTokens !== undefined ? { budgetTokens: this.#o.contextBudgetTokens } : {}),
        ...(this.#o.recentMessages !== undefined ? { recentMessages: this.#o.recentMessages } : {}),
      });
      const ctx = await unless(signal, assembled);
      if (!ctx) {
        yield await cancelled();
        return;
      }
      if (!ctx.ok) {
        yield await fail(ctx.error);
        return;
      }
      // Local-only content is about to feed this reply: the session is marked before anything is sent.
      const usedLocalOnly =
        ctx.value.report.included.some((i) => i.kind === "slice" && i.namespace !== undefined && seats.isLocalOnly(i.namespace)) ||
        (ctx.value.report.included.some((i) => i.kind === "soul") && (soul?.localOnly === true || (soul?.namespace !== undefined && seats.isLocalOnly(soul.namespace))));
      if (usedLocalOnly && !session.localOnly) {
        const m = await this.#o.store.updateSession(session, { localOnly: true }, "session.local-only");
        if (!m.ok) {
          yield await fail(m.error);
          return;
        }
        session = m.value;
      }
      yield { type: "context", report: ctx.value.report };

      const opening = provider.stream({
        model,
        placement,
        messages: ctx.value.messages,
        attribution: { seatId: seat.id, sessionId: session.id, namespace: session.namespace, project: session.project, pace: "interactive" },
        signal,
      });
      const stream = await unless(signal, opening);
      if (!stream || signal.aborted) {
        // Opened after all: closed again.
        void opening.then((r) => (r.ok ? r.value[Symbol.asyncIterator]().return?.() : undefined)).catch(() => {});
        yield await cancelled();
        return;
      }
      if (!stream.ok) {
        if (stream.error instanceof NovaRateLimitedError) {
          const moved = await this.#rateLimited(session, shown, stream.error, viewer);
          if (!moved.ok) {
            yield await fail(moved.error);
            return;
          }
          session = moved.value.session;
          yield moved.value.event;
          continue;
        }
        yield await fail(said(stream.error));
        return;
      }
      let text = "";
      let next: { session: ChatSession } | undefined;
      for await (const e of untilAborted(stream.value, signal)) {
        if (e.type === "text") {
          text += e.text;
          yield { type: "text", text: e.text };
        } else if (e.type === "error") {
          if (e.error instanceof NovaRateLimitedError) {
            const moved = await this.#rateLimited(session, shown, e.error, viewer);
            if (text === "" && moved.ok) {
              yield moved.value.event;
              next = { session: moved.value.session };
              break;
            }
            // Text has streamed already (that reply is not stored), or no other seat qualifies.
            yield await fail(moved.ok ? this.#limitedError(shown, "hit its usage limit part-way through this reply, which was not saved; the session then moved to another seat", moved.value.session) : moved.error);
            return;
          }
          yield await fail(said(e.error));
          return;
        } else {
          if (localModels !== undefined && !localModels.has(e.usage.model)) {
            // The provider broke placement: the reply is dropped, and the seat is not used again until the owner looks.
            seats.markOffline(seat.id, "it answered local-only work from a model that is not local");
            yield await fail(
              new NovaUpstreamError(`${shown.label} answered from a model that is not local, though this work could only go to a local model. The reply was discarded and not saved, and ${shown.label} was marked offline. Your message is saved.`, { service: shown.agent }),
            );
            return;
          }
          const reply = await this.#o.store.append(session, { role: "agent", text, author: { kind: "agent", id: seat.id }, seatId: seat.id, seatLocation: seat.location, usage: e.usage, ...(e.finishReason === "length" ? { cutShort: true as const } : {}), inReplyTo: owner.id });
          yield reply.ok ? { type: "reply", message: reply.value } : await fail(reply.error);
          return;
        }
      }
      if (signal.aborted) {
        yield await cancelled();
        return;
      }
      if (next) {
        session = next.session;
        continue;
      }
      yield await fail(new NovaUnavailableError(`${shown.label}'s reply ended without finishing.`));
      return;
    }
    yield await fail(new NovaUnavailableError("The session moved seat too many times for one message. Your message is saved."));
  }

  /** A provider's rate limit: the seat is marked usage-limited (clamped), and the session moves. */
  #rateLimited(session: ChatSession, seat: Seat, e: NovaRateLimitedError, viewer: SeatViewer): Promise<Result<{ session: ChatSession; event: ChatEvent }>> {
    const ms = e.retryAfterMs;
    const known = ms !== undefined && Number.isFinite(ms) && ms >= 0;
    this.#o.seats.markUsageLimited(seat.id, new Date(this.#now().getTime() + (known ? ms : DEFAULT_LIMIT_MS)));
    const a = this.#o.seats.availability(seat.id);
    const until = a.state === "usage-limited" ? a.until : this.#now().toISOString();
    return this.#move(session, seat, `hit its usage limit${known ? "" : " (it did not say until when; Nova will try it again in an hour)"} and is free again at ${plainTime(until)}`, viewer);
  }

  /**
   * Hands the session to another seat (spec 13 #10). Only seats the poster can
   * see, and only local ones for a localOnly session. The session records the
   * new seat and why; the journal notes "session.seat-changed".
   */
  async #move(session: ChatSession, from: Seat, why: string, viewer: SeatViewer): Promise<Result<{ session: ChatSession; event: ChatEvent }>> {
    const alt = this.#o.seats.pick(this.#movePick(session, viewer));
    if (!alt.chosen) {
      const a = this.#o.seats.availability(from.id);
      const until = a.state === "usage-limited" ? `, until ${plainTime(a.until)}` : "";
      return err(this.#limitedError(from, `was at its usage limit when this was sent${until}. Your message is saved. No other seat could take this session then${session.localOnly ? " (local-only: only a local seat may)" : ""}.`, undefined));
    }
    const to = alt.chosen;
    const reason = clip(`Moved from ${from.label} to ${to.label}: ${from.label} ${why}. ${alt.reason}`);
    const u = await this.#o.store.updateSession(
      session,
      {
        seatId: to.id,
        machine: to.machine,
        agent: to.agent,
        account: to.account,
        seatLocation: to.location,
        seatReason: reason,
        consideredSeats: [...new Set([...session.consideredSeats, ...alt.considered.map((c) => c.seatId), from.id])],
      },
      "session.seat-changed",
    );
    if (!u.ok) return u;
    return ok({ session: u.value, event: { type: "seat-changed", from: from.id, to: to.id, reason } });
  }

  /** A rate-limited error about a seat; `message` is the whole text when `movedTo` is undefined. */
  #limitedError(seat: Seat, message: string, movedTo: ChatSession | undefined): NovaError {
    const a = this.#o.seats.availability(seat.id);
    const ms = a.state === "usage-limited" ? Math.max(0, new Date(a.until).getTime() - this.#now().getTime()) : undefined;
    const text = movedTo ? `${seat.label} ${message}. Your message is saved.` : `${seat.label} ${message}`;
    return new NovaRateLimitedError(text, ms);
  }

  /** The pick for a seat to take over this session: its own task kind and machine limit, the viewer's view, local seats only for a localOnly session. */
  #movePick(session: ChatSession, viewer: SeatViewer): PickRequest {
    return { task: { kind: session.task, pace: "interactive" }, namespace: session.namespace, viewer, localOnly: session.localOnly, kept: true, ...(session.pinnedMachine ? { machine: session.pinnedMachine } : {}) };
  }

  #now(): Date {
    return (this.#o.now ?? (() => new Date()))();
  }
}

const otherText = () => new NovaConflictError("A message with other text was already sent under this sendId, so this one was not saved.");

/** A thrown value's code (ENOENT, RangeError, ...), never its message. */
function errorCode(e: unknown): string {
  const code = e !== null && typeof e === "object" ? (e as { code?: unknown }).code : undefined;
  if (typeof code === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(code)) return code;
  const name = e instanceof Error ? e.name : undefined;
  return typeof name === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(name) ? name : "error";
}
