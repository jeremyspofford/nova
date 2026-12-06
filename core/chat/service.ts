// The chat core: sessions fixed to a seat, the owner's messages, and the
// seat's streamed replies.
//
// Posting a message:
//   1. the owner's message is stored (its own file + a content-free journal line);
//   2. the session's seat is checked: still allowed for the namespace
//      (a local-only namespace never reaches a cloud seat, even if the policy
//      changed after the session was made), and not usage-limited;
//   3. the seat must be connected (the registry knows; a subscription seat is
//      not served through the provider port, so it is not connected until seat
//      driving lands) and have a provider. Otherwise the reply is an honest
//      "no connection" error that names only a connected seat that could take
//      over. Nova never makes up a reply;
//   4. context is assembled (SOUL + recent window + memory slices). For a
//      cloud seat nothing from a local-only namespace goes in (#12): the
//      session's own namespace is checked in step 2; memory retrieval never
//      reads a hit in a local-only namespace below it, drops a record that
//      reads back in one, and no such slice reaches the prompt; a SOUL file
//      kept in a local-only namespace is left out. The recent window is this
//      session's own messages, all in the session's namespace, so step 2
//      covers it. Chat has no attachments yet; when they come, they are
//      checked by their own namespace here too;
//   5. the reply streams from the provider; once it has finished, it is
//      stored like any message, with the seat and usage. A reply that fails
//      part-way is not stored; the journal notes "message.reply-failed".
//
// A rate-limited provider marks the seat usage-limited until the time it
// gave, so the picker skips it for new work. The session itself is not moved
// to another seat: sessions are fixed to their seat (#10); the error says
// which seat could take the work instead.

import { NovaInvalidInputError, NovaPermissionDeniedError, NovaRateLimitedError, NovaUnavailableError, type NovaError } from "@nova/contracts/errors/errors";
import { err, ok, type Result } from "@nova/contracts/errors/result";
import type { LlmProviderPort } from "@nova/contracts/ports/llm-provider.port";
import type { MemoryPort } from "@nova/contracts/ports/memory.port";
import type { Actor, Namespace } from "@nova/contracts/schemas/common";
import { assembleContext, type ContextReport } from "../context/assemble.ts";
import { plainTime } from "../seats/picker.ts";
import type { SeatRegistry } from "../seats/registry.ts";
import type { PickResult, Seat } from "../seats/seat.ts";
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
  soul?: () => Promise<{ path: string; text: string; namespace?: Namespace } | undefined>;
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

/** What a posted message produces, in order. The last event is "reply" or "error". */
export type ChatEvent =
  | { type: "owner-message"; message: ChatMessageRecord }
  | { type: "seat"; seatId: string; label: string; machine: string; model: string }
  | { type: "context"; report: ContextReport }
  | { type: "text"; text: string }
  | { type: "reply"; message: ChatMessageRecord }
  | { type: "error"; error: NovaError };

const KIND_WORDS: Record<Seat["kind"], string> = { subscription: "a subscription seat", api: "an API seat", local: "a local model seat" };

const inScope = (ns: Namespace, scope: readonly Namespace[]) => scope.some((a) => ns === a || ns.startsWith(`${a}/`));

export class ChatService {
  readonly #o: ChatServiceOptions;
  constructor(options: ChatServiceOptions) {
    this.#o = options;
  }

  async createSession(scope: readonly Namespace[], author: Actor, input: CreateSessionInput): Promise<Result<{ session: ChatSession; pick: PickResult }>> {
    if (!inScope(input.namespace, scope)) {
      return err(new NovaPermissionDeniedError(`namespace "${input.namespace}" is outside what you may reach`, { reason: "namespace", namespace: input.namespace }));
    }
    const pick = this.#o.seats.pick({ task: { kind: input.task ?? "chat", pace: "interactive" }, namespace: input.namespace, ...(input.machine ? { machine: input.machine } : {}), ...(input.seat ? { override: input.seat } : {}) });
    // The pick's reason already names every seat it skipped and why; errors carry no free-form details.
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
    });
    return r.ok ? ok({ session: r.value, pick }) : r;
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
    return ok(this.#reply(session, owner.value, history.value, signal));
  }

  async *#reply(session: ChatSession, owner: ChatMessageRecord, history: ChatMessageRecord[], signal: AbortSignal | undefined): AsyncGenerator<ChatEvent> {
    yield { type: "owner-message", message: owner };
    const fail = async (error: NovaError): Promise<ChatEvent> => {
      await this.#o.store.note(session, "system", "message.reply-failed");
      return { type: "error", error };
    };

    const seat = this.#o.seats.get(session.seatId);
    if (!seat) {
      yield await fail(new NovaUnavailableError(`This session's seat "${session.seatId}" is no longer registered, so nothing can answer here. Your message is saved. Start a new session to pick another seat.`));
      return;
    }
    if (seat.location === "cloud" && this.#o.seats.isLocalOnly(session.namespace)) {
      yield await fail(
        new NovaPermissionDeniedError(
          `${session.namespace} is set local-only and this session's seat, ${seat.label}, runs in the cloud. A local-only namespace never goes to a cloud seat, so nothing was sent. Your message is saved. Start a new session to use a local seat.`,
          { reason: "permission", namespace: session.namespace },
        ),
      );
      return;
    }
    const availability = this.#o.seats.availability(seat.id);
    if (availability.state !== "available") {
      yield await fail(this.#unavailable(session, seat, availability.state === "usage-limited" ? `hit its usage limit and is free again at ${plainTime(availability.until)}` : `is offline (${availability.reason})`, availability.state === "usage-limited" ? availability.until : undefined));
      return;
    }
    const provider = this.#o.seats.isConnected(seat.id) ? this.#o.providers(seat) : undefined;
    if (!provider) {
      yield await fail(this.#notConnected(session, seat));
      return;
    }
    const model = seat.models[0]!;
    yield { type: "seat", seatId: seat.id, label: seat.label, machine: seat.machine, model };

    const soul = this.#o.soul ? await this.#o.soul() : undefined;
    const ctx = await assembleContext({
      ...(soul ? { soul } : {}),
      history: history.map((m) => ({ id: m.id, role: m.role, text: m.text })),
      message: { id: owner.id, text: owner.text },
      ...(this.#o.memory ? { memory: this.#o.memory } : {}),
      scope: { namespaces: [session.namespace] },
      ...(seat.location === "cloud" ? { withhold: { admit: (ns: Namespace) => !this.#o.seats.isLocalOnly(ns), namespaces: this.#o.seats.localOnlyWithin(session.namespace) } } : {}),
      ...(this.#o.contextBudgetTokens !== undefined ? { budgetTokens: this.#o.contextBudgetTokens } : {}),
      ...(this.#o.recentMessages !== undefined ? { recentMessages: this.#o.recentMessages } : {}),
    });
    if (!ctx.ok) {
      yield await fail(ctx.error);
      return;
    }
    yield { type: "context", report: ctx.value.report };

    const stream = await provider.stream({
      model,
      messages: ctx.value.messages,
      attribution: { seatId: seat.id, sessionId: session.id, namespace: session.namespace, pace: "interactive" },
      ...(signal ? { signal } : {}),
    });
    if (!stream.ok) {
      yield await fail(this.#providerError(session, seat, stream.error));
      return;
    }
    let text = "";
    for await (const e of stream.value) {
      if (e.type === "text") {
        text += e.text;
        yield { type: "text", text: e.text };
      } else if (e.type === "error") {
        yield await fail(this.#providerError(session, seat, e.error));
        return;
      } else {
        const reply = await this.#o.store.append(session, { role: "agent", text, author: { kind: "agent", id: seat.id }, seatId: seat.id, usage: e.usage });
        yield reply.ok ? { type: "reply", message: reply.value } : await fail(reply.error);
        return;
      }
    }
    yield await fail(new NovaUnavailableError(`${seat.label}'s reply ended without finishing.`));
  }

  #providerError(session: ChatSession, seat: Seat, e: NovaError): NovaError {
    if (e instanceof NovaRateLimitedError) {
      const until = new Date(this.#now().getTime() + (e.retryAfterMs ?? 60 * 60 * 1000));
      this.#o.seats.markUsageLimited(seat.id, until);
      return this.#unavailable(session, seat, `hit its usage limit${e.retryAfterMs === undefined ? " (it did not say until when; Nova will try it again in an hour)" : ""} and is free again at ${plainTime(until.toISOString())}`, until.toISOString());
    }
    return e;
  }

  /** Nothing serves the session's seat. Says so, and names a connected seat that could take over, if any. */
  #notConnected(session: ChatSession, seat: Seat): NovaError {
    const what = `This session's seat is ${seat.label}, ${KIND_WORDS[seat.kind]} on ${seat.machine}, and this hub has no connection to it, so nothing answered. Your message is saved.`;
    if (!this.#o.seats.list().some((s) => this.#o.seats.isConnected(s.id))) return new NovaUnavailableError(`No model seat is connected yet. ${what}`);
    const alt = this.#o.seats.pick({ task: { kind: "chat", pace: "interactive" }, namespace: session.namespace });
    const instead = alt.chosen ? ` ${alt.chosen.label} could take it: start a new session to use it.` : " No other seat can take it right now.";
    return new NovaUnavailableError(`${what} This session stays on ${seat.label} (sessions are fixed to their seat).${instead}`);
  }

  /** The seat cannot answer now: say why, and which seat could take the work instead (the picker only names a connected one). */
  #unavailable(session: ChatSession, seat: Seat, why: string, until: string | undefined): NovaError {
    const alt = this.#o.seats.pick({ task: { kind: "chat", pace: "interactive" }, namespace: session.namespace });
    const instead = alt.chosen ? ` ${alt.chosen.label} could take it: start a new session to use it.` : " No other seat can take it right now.";
    const message = `${seat.label} ${why}. Your message is saved. This session stays on ${seat.label} (sessions are fixed to their seat).${instead}`;
    if (until !== undefined) return new NovaRateLimitedError(message, Math.max(0, new Date(until).getTime() - this.#now().getTime()));
    return new NovaUnavailableError(message);
  }

  #now(): Date {
    return (this.#o.now ?? (() => new Date()))();
  }
}
