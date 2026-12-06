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
//      is an honest "no connection" error naming only a connected seat the
//      poster can see. Nova never makes up a reply;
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
// Every stream ends with exactly one "reply" or "error" event. An
// unexpected exception (a provider breaking its contract, a bug) still ends
// it with an "error" event and a "message.reply-failed" line, and the seat in
// use is marked offline for a few minutes.

import { NovaConflictError, NovaInvalidInputError, NovaPermissionDeniedError, NovaRateLimitedError, NovaUnavailableError, NovaUpstreamError, type NovaError } from "@nova/contracts/errors/errors";
import { err, ok, type Result } from "@nova/contracts/errors/result";
import type { LlmPlacement, LlmProviderPort } from "@nova/contracts/ports/llm-provider.port";
import type { MemoryPort } from "@nova/contracts/ports/memory.port";
import type { Actor, Namespace } from "@nova/contracts/schemas/common";
import { assembleContext, type ContextReport } from "../context/assemble.ts";
import { plainTime } from "../seats/picker.ts";
import type { SeatRegistry } from "../seats/registry.ts";
import type { PickResult, Seat, SeatViewer } from "../seats/seat.ts";
import type { ChatStore } from "./store.ts";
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
  soul?: () => Promise<{ text: string; namespace?: Namespace } | undefined>;
  contextBudgetTokens?: number;
  recentMessages?: number;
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
}

/** A session as the API shows it: without the internal list of seats its reason may name. */
export type SessionView = Omit<ChatSession, "consideredSeats">;

/** What a posted message produces, in order. The last event is "reply" or "error". */
export type ChatEvent =
  | { type: "owner-message"; message: ChatMessageRecord }
  /** The session's seat was usage-limited: it moved to another seat, which answers this message. */
  | { type: "seat-changed"; from: string; to: string; reason: string }
  | { type: "seat"; seatId: string; label: string; machine: string; model: string }
  | { type: "context"; report: ContextReport }
  | { type: "text"; text: string }
  | { type: "reply"; message: ChatMessageRecord }
  | { type: "error"; error: NovaError };

const KIND_WORDS: Record<Seat["kind"], string> = { subscription: "a subscription seat", api: "an API seat", local: "a local model seat" };

const inScope = (ns: Namespace, scope: readonly Namespace[]) => scope.some((a) => ns === a || ns.startsWith(`${a}/`));

/** The view a caller picks seats in: the owner sees every seat; anyone else, the seats usable in its namespaces. */
export const viewerOf = (scope: readonly Namespace[], author: Actor): SeatViewer => ({ owner: author.kind === "owner", namespaces: scope });

/** How long a seat whose reply failed unexpectedly is left out. */
const UNEXPECTED_FAILURE_MS = 5 * 60 * 1000;
/** Used when a rate-limited provider does not say until when. */
const DEFAULT_LIMIT_MS = 60 * 60 * 1000;

export class ChatService {
  readonly #o: ChatServiceOptions;
  constructor(options: ChatServiceOptions) {
    this.#o = options;
  }

  async createSession(scope: readonly Namespace[], author: Actor, input: CreateSessionInput): Promise<Result<{ session: ChatSession; pick: PickResult }>> {
    if (!inScope(input.namespace, scope)) {
      return err(new NovaPermissionDeniedError(`namespace "${input.namespace}" is outside what you may reach`, { reason: "namespace", namespace: input.namespace }));
    }
    // Budget: not passed. No gateway reports the budget caps yet (#23, Track B's adapter); the
    // picker skips its budget rules when the budget is absent, and the gateway enforces the caps either way.
    const pick = this.#o.seats.pick({
      task: { kind: input.task ?? "chat", pace: "interactive" },
      namespace: input.namespace,
      viewer: viewerOf(scope, author),
      ...(input.machine ? { machine: input.machine } : {}),
      ...(input.seat ? { override: input.seat } : {}),
    });
    // The pick's reason already names every seat it skipped and why (only seats this caller can see); errors carry no free-form details.
    if (!pick.chosen) return err(new NovaUnavailableError(pick.reason));
    const seat = pick.chosen;
    const r = await this.#o.store.createSession({
      namespace: input.namespace,
      project: input.project,
      machine: seat.machine,
      seatId: seat.id,
      agent: seat.agent,
      account: seat.account,
      createdBy: author,
      seatReason: pick.reason,
      consideredSeats: pick.considered.map((c) => c.seatId),
      seatLocation: seat.location,
      localOnly: this.#o.seats.isLocalOnly(input.namespace),
    });
    return r.ok ? ok({ session: r.value, pick }) : r;
  }

  /**
   * The session as this viewer may see it. The saved seatReason names the
   * seats its picker was given; a viewer who cannot see every one of them
   * gets a neutral reason that names only the session's own seat (which any
   * viewer of the session can see).
   */
  present(session: ChatSession, viewer: SeatViewer): SessionView {
    const { consideredSeats, ...rest } = session;
    const hidden = consideredSeats.some((id) => {
      const s = this.#o.seats.get(id);
      return s === undefined || !this.#o.seats.canSee(viewer, s);
    });
    if (viewer.owner || !hidden) return rest;
    const seat = this.#o.seats.get(session.seatId);
    return { ...rest, seatReason: `${seat?.label ?? session.seatId} on ${session.machine}: the seat this session is on.` };
  }

  /**
   * Checks and stores the owner's message, then returns the stream of what
   * follows. An Err means nothing was stored (bad input, unknown session).
   */
  async post(scope: readonly Namespace[], author: Actor, sessionId: string, text: unknown, signal?: AbortSignal): Promise<Result<AsyncIterable<ChatEvent>>> {
    const s = this.#o.store.getSession(scope, sessionId);
    if (!s.ok) return s;
    if (typeof text !== "string") return err(new NovaInvalidInputError("text must be a string", [{ path: "/text", message: "must be a string" }]));
    const session = s.value;
    const history = await this.#o.store.listMessages(session);
    if (!history.ok) return history;
    const owner = await this.#o.store.append(session, { role: "owner", text, author });
    if (!owner.ok) return owner;
    return ok(this.#reply(session, owner.value, history.value, viewerOf(scope, author), signal));
  }

  /** Wraps the reply so it always ends with exactly one "reply" or "error" event, whatever is thrown. */
  async *#reply(session: ChatSession, owner: ChatMessageRecord, history: ChatMessageRecord[], viewer: SeatViewer, signal: AbortSignal | undefined): AsyncGenerator<ChatEvent> {
    const state: { seatId?: string; ended: boolean } = { ended: false };
    try {
      for await (const e of this.#replyInner(session, owner, history, viewer, signal, state)) {
        if (e.type === "reply" || e.type === "error") state.ended = true;
        yield e;
        if (state.ended) return;
      }
      if (!state.ended) yield await this.#fail(session, new NovaUnavailableError("The reply ended without an answer. Your message is saved."));
    } catch (e) {
      if (state.ended) return;
      const code = errorCode(e);
      if (state.seatId !== undefined) this.#o.seats.markOffline(state.seatId, `its last reply failed unexpectedly (${code})`, new Date(this.#now().getTime() + UNEXPECTED_FAILURE_MS));
      yield await this.#fail(session, new NovaUnavailableError(`The reply failed unexpectedly (${code}). Your message is saved; the seat is left out for a few minutes.`));
    }
  }

  async #fail(session: ChatSession, error: NovaError): Promise<ChatEvent> {
    await this.#o.store.note(session, "system", "message.reply-failed").catch(() => undefined);
    return { type: "error", error };
  }

  async *#replyInner(start: ChatSession, owner: ChatMessageRecord, history: ChatMessageRecord[], viewer: SeatViewer, signal: AbortSignal | undefined, state: { seatId?: string }): AsyncGenerator<ChatEvent> {
    yield { type: "owner-message", message: owner };
    let session = start;
    const seats = this.#o.seats;
    const fail = (error: NovaError) => this.#fail(session, error);

    for (let attempt = 0; attempt <= seats.list().length; attempt++) {
      const seat = seats.get(session.seatId);
      if (!seat) {
        yield await fail(new NovaUnavailableError(`This session's seat "${session.seatId}" is no longer registered, so nothing can answer here. Your message is saved. Start a new session to pick another seat.`));
        return;
      }
      state.seatId = seat.id;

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
            `This session's seat, ${seat.label}, ran ${session.seatLocation === "local" ? "on your own machines" : "in the cloud"} when the session recorded it and now runs ${seat.location === "local" ? "on your own machines" : "in the cloud"}. Nova does not carry a conversation across that change, so nothing was sent. Your message is saved. Start a new session to go on.`,
          ),
        );
        return;
      }
      if (seat.location === "cloud" && session.localOnly) {
        const why = seats.isLocalOnly(session.namespace) ? `${session.namespace} is set local-only` : "this session has used local-only content";
        yield await fail(
          new NovaPermissionDeniedError(`${why} and this session's seat, ${seat.label}, runs in the cloud. A local-only session never goes to a cloud seat, so nothing was sent. Your message is saved. Start a new session to use a local seat.`, {
            reason: "permission",
            namespace: session.namespace,
          }),
        );
        return;
      }

      const availability = seats.availability(seat.id);
      if (availability.state === "usage-limited") {
        const moved = await this.#move(session, seat, `hit its usage limit and is free again at ${plainTime(availability.until)}`, viewer);
        if (!moved.ok) {
          yield await fail(moved.error);
          return;
        }
        session = moved.value.session;
        yield moved.value.event;
        continue;
      }
      if (availability.state === "offline") {
        yield await fail(this.#unavailable(session, seat, `is offline (${availability.reason})`, viewer));
        return;
      }
      const provider = seats.isConnected(seat.id) ? this.#o.providers(seat) : undefined;
      if (!provider) {
        yield await fail(this.#notConnected(session, seat, viewer));
        return;
      }
      const model = seat.models[0]!;
      const placement: LlmPlacement = seat.location === "local" || session.localOnly ? "local-only" : "any";
      let localModels: Set<string> | undefined;
      if (placement === "local-only") {
        const ms = await provider.models();
        if (!ms.ok) {
          yield await fail(ms.error);
          return;
        }
        localModels = new Set(ms.value.filter((m) => m.local === true).map((m) => m.id));
        if (!localModels.has(model)) {
          yield await fail(
            new NovaPermissionDeniedError(`${seat.label}'s model ${model} is not one its provider reports as local, and this work may only go to a local model, so nothing was sent. Your message is saved.`, { reason: "permission" }),
          );
          return;
        }
      }
      yield { type: "seat", seatId: seat.id, label: seat.label, machine: seat.machine, model };

      const soul = this.#o.soul ? await this.#o.soul() : undefined;
      const cloud = seat.location === "cloud";
      const ctx = await assembleContext({
        ...(soul ? { soul } : {}),
        history: history.map((m) => ({ id: m.id, role: m.role, text: m.text, ...(m.role === "agent" ? { from: m.seatLocation ?? ("local" as const) } : {}) })),
        message: { id: owner.id, text: owner.text },
        ...(this.#o.memory ? { memory: this.#o.memory } : {}),
        scope: { namespaces: [session.namespace] },
        ...(cloud ? { withhold: { admit: (ns: Namespace) => !seats.isLocalOnly(ns), namespaces: seats.localOnlyWithin(session.namespace), localTurns: true } } : {}),
        ...(this.#o.contextBudgetTokens !== undefined ? { budgetTokens: this.#o.contextBudgetTokens } : {}),
        ...(this.#o.recentMessages !== undefined ? { recentMessages: this.#o.recentMessages } : {}),
      });
      if (!ctx.ok) {
        yield await fail(ctx.error);
        return;
      }
      // Local-only content is about to feed this reply: the session is marked before anything is sent.
      const usedLocalOnly =
        ctx.value.report.included.some((i) => i.kind === "slice" && i.namespace !== undefined && seats.isLocalOnly(i.namespace)) ||
        (ctx.value.report.included.some((i) => i.kind === "soul") && soul?.namespace !== undefined && seats.isLocalOnly(soul.namespace));
      if (usedLocalOnly && !session.localOnly) {
        const m = await this.#o.store.updateSession(session, { localOnly: true }, "session.local-only");
        if (!m.ok) {
          yield await fail(m.error);
          return;
        }
        session = m.value;
      }
      yield { type: "context", report: ctx.value.report };

      const stream = await provider.stream({
        model,
        placement,
        messages: ctx.value.messages,
        attribution: { seatId: seat.id, sessionId: session.id, namespace: session.namespace, pace: "interactive" },
        ...(signal ? { signal } : {}),
      });
      if (!stream.ok) {
        if (stream.error instanceof NovaRateLimitedError) {
          const moved = await this.#rateLimited(session, seat, stream.error, viewer);
          if (!moved.ok) {
            yield await fail(moved.error);
            return;
          }
          session = moved.value.session;
          yield moved.value.event;
          continue;
        }
        yield await fail(stream.error);
        return;
      }
      let text = "";
      let next: { session: ChatSession } | undefined;
      for await (const e of stream.value) {
        if (e.type === "text") {
          text += e.text;
          yield { type: "text", text: e.text };
        } else if (e.type === "error") {
          if (e.error instanceof NovaRateLimitedError) {
            const moved = await this.#rateLimited(session, seat, e.error, viewer);
            if (text === "" && moved.ok) {
              yield moved.value.event;
              next = { session: moved.value.session };
              break;
            }
            // Text has streamed already (that reply is not stored), or no other seat qualifies.
            yield await fail(moved.ok ? this.#limitedError(seat, "hit its usage limit part-way through this reply, which was not saved; your next message goes to the seat it moved to", moved.value.session) : moved.error);
            return;
          }
          yield await fail(e.error);
          return;
        } else {
          if (localModels !== undefined && !localModels.has(e.usage.model)) {
            // The provider broke placement: the reply is dropped, and the seat is not used again until the owner looks.
            seats.markOffline(seat.id, "it answered local-only work from a model that is not local");
            yield await fail(
              new NovaUpstreamError(`${seat.label} answered from a model that is not local, though this work may only go to a local model. The reply was discarded and not saved, and ${seat.label} is marked offline. Your message is saved.`, { service: seat.agent }),
            );
            return;
          }
          const reply = await this.#o.store.append(session, { role: "agent", text, author: { kind: "agent", id: seat.id }, seatId: seat.id, seatLocation: seat.location, usage: e.usage });
          yield reply.ok ? { type: "reply", message: reply.value } : await fail(reply.error);
          return;
        }
      }
      if (next) {
        session = next.session;
        continue;
      }
      yield await fail(new NovaUnavailableError(`${seat.label}'s reply ended without finishing.`));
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
    const alt = this.#o.seats.pick({ task: { kind: "chat", pace: "interactive" }, namespace: session.namespace, viewer, localOnly: session.localOnly });
    if (!alt.chosen) {
      return err(this.#limitedError(from, `${why}. Your message is saved. No other seat can take this session right now${session.localOnly ? " (it is local-only, so only a local seat may)" : ""}: ${alt.reason}`, undefined));
    }
    const to = alt.chosen;
    const reason = `Moved from ${from.label} to ${to.label}: ${from.label} ${why}. ${alt.reason}`;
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

  /** Nothing serves the session's seat. Says so, and names a connected seat the poster can see that could take over, if any. */
  #notConnected(session: ChatSession, seat: Seat, viewer: SeatViewer): NovaError {
    const what = `This session's seat is ${seat.label}, ${KIND_WORDS[seat.kind]} on ${seat.machine}, and this hub has no connection to it, so nothing answered. Your message is saved.`;
    if (!this.#o.seats.visibleTo(viewer).some((s) => this.#o.seats.isConnected(s.id))) return new NovaUnavailableError(`No model seat is connected yet. ${what}`);
    return new NovaUnavailableError(`${what} This session stays on ${seat.label}.${this.#instead(session, viewer)}`);
  }

  /** The seat is offline: say why, and which seat could take the work instead (one the poster can see, and that the session allows). */
  #unavailable(session: ChatSession, seat: Seat, why: string, viewer: SeatViewer): NovaError {
    return new NovaUnavailableError(`${seat.label} ${why}. Your message is saved. This session stays on ${seat.label} while it is offline.${this.#instead(session, viewer)}`);
  }

  #instead(session: ChatSession, viewer: SeatViewer): string {
    const alt = this.#o.seats.pick({ task: { kind: "chat", pace: "interactive" }, namespace: session.namespace, viewer, localOnly: session.localOnly });
    return alt.chosen ? ` ${alt.chosen.label} could take it: start a new session to use it.` : " No other seat can take it right now.";
  }

  #now(): Date {
    return (this.#o.now ?? (() => new Date()))();
  }
}

/** A thrown value's code (ENOENT, RangeError, ...), never its message. */
function errorCode(e: unknown): string {
  const code = e !== null && typeof e === "object" ? (e as { code?: unknown }).code : undefined;
  if (typeof code === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(code)) return code;
  const name = e instanceof Error ? e.name : undefined;
  return typeof name === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(name) ? name : "error";
}
