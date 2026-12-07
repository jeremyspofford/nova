// The hub's seat relay: implements SeatDriverPort by handing turns to the
// novad of the machine that holds the seat (docs/plans/phase1-seat-driving.md).
//
// novad pulls. Its signed poll says which seats its owner-written allow-list
// offers and which turns it runs; the answer carries commands (start-turn,
// stop-turn). Its signed event posts carry each turn's reply, numbered per
// turn. The hub routes (core/hub/server.ts, /api/device/seats/*) authenticate
// the device and call poll() and events() here with its device id.
//
// Which machine drives a seat: the paired device whose name is the seat's
// `machine` (case-insensitive). Two paired devices with that name: neither
// (machine-ambiguous). An offer counts only when its agent kind is the seat's.
//
// A start is sent in every answer until novad lists the turn as running or
// sends an event for it (at least once; novad ignores a turn id it has seen).
// A device that has not polled or posted for staleAfterMs is offline: its
// seats are not connected, and a turn waiting on it ends with an error.
//
// A turn novad took (it listed it, or sent an event of it) and runs no more
// ends with an error here: at once when novad was restarted (its poll's
// `instance` is new: whatever the one before had not posted is gone), else
// when novad has not listed it and nothing of it has come for lostAfterMs. Its
// last events can be on the way for a while after it is no longer listed.
//
// The prompt and the reply text are the owner's content: never in a log line,
// an error or a status.

import { randomBytes } from "node:crypto";
import { NovaInvalidInputError, NovaNotFoundError, NovaPermissionDeniedError, NovaRateLimitedError, NovaTimeoutError, NovaUnavailableError, type NovaError } from "@nova/contracts/errors/errors";
import { err, ok, type Result } from "@nova/contracts/errors/result";
import type { DrivenSeatStatus, SeatDriverPort, SeatProblem, SeatTurnRequest, SeatTurnStreamEvent } from "@nova/contracts/ports/seat-driver.port";
import type { ServiceHealth } from "@nova/contracts/schemas/common";
import type { SeatCommand, SeatEventsRequest, SeatEventsResponse, SeatOffer, SeatPollRequest, SeatPollResponse, SeatTurnEvent } from "@nova/contracts/schemas/seat-drive";

/** A seat the relay drives: its id, agent kind and machine name, from the seat list. */
export interface DrivenSeat {
  id: string;
  agent: string;
  machine: string;
}

export interface SeatRelayOptions {
  seats: DrivenSeat[];
  /** The paired device's name; undefined when the hub does not know the device. */
  deviceName: (deviceId: string) => Promise<string | undefined>;
  validate: {
    poll: (input: unknown) => Result<SeatPollRequest>;
    events: (input: unknown) => Result<SeatEventsRequest>;
  };
  /** Longest a poll is held open when there is nothing to send. Default 20 s. */
  pollWaitMs?: number;
  /** A device silent this long is offline. Default pollWaitMs + 15 s. */
  staleAfterMs?: number;
  /** Longest a turn waits for its first event. Default 120 s. */
  firstEventMs?: number;
  /** Longest a turn waits between two events once it has started. Default 10 minutes. */
  idleMs?: number;
  /** A turn novad no longer lists, and sends nothing of, is lost after this. Default 60 s (novad retries a failed post within 40 s). */
  lostAfterMs?: number;
  /** A usage limit reported without a time is assumed to lift after this. Default 1 hour. */
  defaultLimitMs?: number;
  /** Called when a seat is reported usage-limited (an offer or a turn). */
  onUsageLimit?: (seatId: string, until: Date) => void;
  now?: () => number;
  log?: (line: string) => void;
}

interface DeviceState {
  name: string | undefined;
  lastSeen: number;
  offers: Map<string, SeatOffer>;
  /** Commands to send in the next answer (stops). */
  queue: SeatCommand[];
  /** Starts not yet acknowledged: sent in every answer until they are. */
  pending: Map<string, SeatCommand>;
  /** Which run of novad polled last (null: it does not say); undefined before the first poll. */
  instance?: string | null;
  /** The runs before that one: a late poll of theirs is no restart. */
  gone: Set<string | null>;
  /** Wakes the poll held open now, if any. */
  wake?: (() => void) | undefined;
  polling: boolean;
}

type TurnEnd = { type: "done" } | { type: "error"; error: NovaError };

interface Turn {
  id: string;
  seatId: string;
  deviceId: string;
  nextSeq: number;
  /** novad said it spawned the CLI (or any event came). */
  started: boolean;
  events: SeatTurnStreamEvent[];
  ended: boolean;
  /** The hub asked the device to stop it (a stop-turn command; the record is kept a while so a late event is answered with a stop). */
  stopRequested: boolean;
  notify?: (() => void) | undefined;
  lastEventAt: number;
  /** Since when novad has not listed it. */
  unlistedAt?: number | undefined;
}

const PROBLEM_WORDS: Record<SeatProblem, string> = {
  "cli-missing": "its CLI is not installed at the path its machine allows",
  "not-signed-in": "its CLI is not signed in on its machine",
  "cli-failed": "its CLI failed on its last run",
  "unsupported-agent": "novad on its machine cannot drive that kind of agent yet",
  "cli-unsupported": "its CLI on its machine is too old for novad's read-only settings, or its version could not be read",
  "cli-unsafe": "its CLI on its machine can be changed by other users (the file or its folder)",
  "machine-offline": "its machine is offline (novad has not been heard from)",
  "not-offered": "no paired machine of that name offers it (novad's seat list on the machine does not include it, or the machine is not paired)",
  "agent-mismatch": "its machine offers that seat for a different agent",
  "machine-ambiguous": "more than one paired machine has that name",
};

/** Plain words for why a driven seat cannot answer, used in the seat picker's reasons. */
export function problemWords(problem: SeatProblem): string {
  return PROBLEM_WORDS[problem];
}

/** The same when it is told why a message was not answered, which is read later: what held then. */
const PROBLEM_THEN: Record<SeatProblem, string> = {
  "cli-missing": "its CLI was not installed at the path its machine allows",
  "not-signed-in": "its CLI was not signed in on its machine",
  "cli-failed": "its CLI had failed on the run before",
  "unsupported-agent": "novad on its machine could not drive that kind of agent",
  "cli-unsupported": "its CLI on its machine was too old for novad's read-only settings, or its version could not be read",
  "cli-unsafe": "its CLI on its machine could be changed by other users (the file or its folder)",
  "machine-offline": "its machine was offline (novad had not been heard from)",
  "not-offered": "no paired machine of that name offered it (novad's seat list on the machine did not include it, or the machine was not paired)",
  "agent-mismatch": "its machine offered that seat for a different agent",
  "machine-ambiguous": "more than one paired machine had that name",
};
export const problemThen = (problem: SeatProblem): string => PROBLEM_THEN[problem];

export const failedWords = (code: Extract<SeatTurnEvent, { type: "failed" }>["code"]): string => FAILED_WORDS[code];
const FAILED_WORDS: Record<Extract<SeatTurnEvent, { type: "failed" }>["code"], string> = {
  "cli-missing": "its CLI was not installed at the allowed path",
  "not-signed-in": "its CLI was not signed in",
  "cli-failed": "its CLI stopped with an error",
  "bad-output": "its CLI's output could not be read",
  refused: "its machine did not allow that seat or project",
  busy: "it was busy with another turn",
  stopped: "the turn was stopped",
  timeout: "the turn took too long",
  "cli-unsupported": "its CLI was too old for novad's read-only settings, or its version could not be read",
  "cli-unsafe": "its CLI could be changed by other users on its machine",
  "output-too-long": "its CLI's output was longer than novad accepts",
};

export class SeatRelay implements SeatDriverPort {
  readonly #o: SeatRelayOptions;
  readonly #seats = new Map<string, DrivenSeat>();
  readonly #devices = new Map<string, DeviceState>();
  readonly #turns = new Map<string, Turn>();
  /** Usage limits the relay was told about, by seat: until (ms). */
  readonly #limits = new Map<string, number>();
  readonly #pollWaitMs: number;
  readonly #staleMs: number;
  readonly #firstMs: number;
  readonly #idleMs: number;
  readonly #defaultLimitMs: number;
  readonly #lostMs: number;
  readonly #log: (line: string) => void;

  constructor(options: SeatRelayOptions) {
    this.#o = options;
    for (const s of options.seats) this.#seats.set(s.id, { ...s });
    this.#pollWaitMs = options.pollWaitMs ?? 20_000;
    this.#staleMs = options.staleAfterMs ?? this.#pollWaitMs + 15_000;
    this.#firstMs = options.firstEventMs ?? 120_000;
    this.#idleMs = options.idleMs ?? 600_000;
    this.#defaultLimitMs = options.defaultLimitMs ?? 3_600_000;
    this.#lostMs = options.lostAfterMs ?? 60_000;
    this.#log = options.log ?? (() => {});
  }

  #now(): number {
    return (this.#o.now ?? Date.now)();
  }

  // ---- what novad calls (through the hub's signed device routes) ----

  /** A device's poll: records its offers and acknowledgements, then answers with commands (holding the poll open while there are none). */
  async poll(deviceId: string, body: unknown, signal?: AbortSignal): Promise<Result<SeatPollResponse>> {
    const v = this.#o.validate.poll(body);
    if (!v.ok) return v;
    const name = await this.#o.deviceName(deviceId);
    const d = this.#device(deviceId);
    d.name = name;
    d.lastSeen = this.#now();
    const before = new Map(d.offers);
    d.offers = new Map();
    for (const offer of v.value.offers) {
      d.offers.set(offer.seatId, offer);
      if (offer.state === "usage-limited") this.#limit(offer.seatId, new Date(offer.until).getTime(), deviceId);
    }
    if (!sameOffers(before, d.offers)) this.#log(`seats: device ${deviceId} offers ${[...d.offers.values()].map((o) => `${o.seatId}=${o.state}${o.state === "unavailable" ? `(${o.problem})` : ""}`).join(", ") || "nothing"}`);
    const running = new Set(v.value.running);
    for (const id of running) {
      d.pending.delete(id);
      const t = this.#turns.get(id);
      // A turn the hub does not know, or one already ended here: stop it.
      if (!t || t.deviceId !== deviceId || t.ended) d.queue.push({ kind: "stop-turn", turnId: id });
    }
    this.#endLost(deviceId, d, running, v.value.instance ?? null);
    // A pending start this device no longer runs and never answered is still sent (at least once).
    let commands = this.#take(d);
    if (commands.length === 0 && !signal?.aborted) {
      d.wake?.(); // one poll at a time per device: an older one held open answers now, empty
      d.polling = true;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(done, this.#pollWaitMs);
        function done() {
          clearTimeout(timer);
          signal?.removeEventListener("abort", done);
          resolve();
        }
        d.wake = done;
        signal?.addEventListener("abort", done, { once: true });
      });
      d.wake = undefined;
      d.polling = false;
      d.lastSeen = this.#now();
      commands = this.#take(d);
    }
    return ok({ commands });
  }

  /** A device posting turn events, in order. Answers with the turns it should stop. */
  async events(deviceId: string, body: unknown): Promise<Result<SeatEventsResponse>> {
    const v = this.#o.validate.events(body);
    if (!v.ok) return v;
    const d = this.#device(deviceId);
    d.lastSeen = this.#now();
    const stop = new Set<string>();
    for (const e of v.value.events) {
      d.pending.delete(e.turnId);
      const t = this.#turns.get(e.turnId);
      if (!t || t.deviceId !== deviceId) {
        stop.add(e.turnId);
        continue;
      }
      if (t.ended) {
        if (e.type === "text") stop.add(e.turnId);
        continue;
      }
      if (e.seq < t.nextSeq) continue; // seen
      t.lastEventAt = this.#now();
      if (e.seq > t.nextSeq) {
        // Part of the reply was lost on the way: the turn ends with an error, never as a complete reply.
        this.#log(`seats: turn ${t.id} on ${t.seatId}: event ${t.nextSeq} never came (got ${e.seq}); ending the turn`);
        t.events.push({ type: "error", error: new NovaUnavailableError("Part of the seat's reply was lost on the way from its machine; the turn was ended.") });
        this.#stop(t);
        stop.add(t.id);
        t.notify?.();
        continue;
      }
      t.nextSeq = e.seq + 1;
      this.#apply(t, e);
    }
    return ok({ stop: [...stop].slice(0, 64) });
  }

  /** Ends the device's turns that its novad took and no longer runs (see the top). */
  #endLost(deviceId: string, d: DeviceState, running: ReadonlySet<string>, instance: string | null): void {
    if (d.gone.has(instance)) return;
    const restarted = d.instance !== undefined && d.instance !== instance;
    if (restarted) d.gone.add(d.instance!);
    d.instance = instance;
    for (const t of this.#turns.values()) {
      // A start novad has not taken yet is sent again instead.
      if (t.deviceId !== deviceId || t.ended || d.pending.has(t.id)) continue;
      if (running.has(t.id)) t.unlistedAt = undefined;
      else t.unlistedAt ??= this.#now();
      if (t.unlistedAt === undefined) continue;
      // novad lists at most 64: one left out of a full list may be running.
      const lost = running.size < 64 && this.#now() - Math.max(t.unlistedAt, t.lastEventAt) >= this.#lostMs;
      if (!restarted && !lost) continue;
      this.#log(`seats: turn ${t.id} on ${t.seatId} is not running on device ${deviceId} any more (${restarted ? "novad restarted" : "nothing came of it"}); ending it`);
      t.events.push({ type: "error", error: new NovaUnavailableError(restarted ? "novad on the seat's machine was restarted before the reply finished, so the reply was lost." : "The seat's machine stopped running the turn before the reply finished, so the reply was lost.") });
      this.#end(t);
      t.notify?.();
    }
  }

  #apply(t: Turn, e: SeatTurnEvent): void {
    t.started = true;
    switch (e.type) {
      case "started":
        break;
      case "text":
        t.events.push({ type: "text", text: e.text });
        break;
      case "done":
        t.events.push({ type: "done", usage: e.usage });
        this.#end(t);
        break;
      case "usage-limited": {
        const until = e.until !== undefined ? new Date(e.until).getTime() : this.#now() + this.#defaultLimitMs;
        this.#limit(t.seatId, until, t.deviceId);
        t.events.push({ type: "error", error: this.#limitedError(t.seatId) });
        this.#end(t);
        break;
      }
      case "failed":
        t.events.push({ type: "error", error: this.#failedError(t.seatId, e.code) });
        this.#end(t);
        break;
    }
    t.notify?.();
  }

  // ---- SeatDriverPort ----

  async seats(): Promise<Result<DrivenSeatStatus[]>> {
    return ok([...this.#seats.keys()].map((id) => this.status(id)!));
  }

  /** A seat's status now (undefined for a seat the relay does not drive). */
  status(seatId: string): DrivenSeatStatus | undefined {
    const seat = this.#seats.get(seatId);
    if (!seat) return undefined;
    const found = this.#driver(seat);
    if ("problem" in found) return { seatId, state: "not-connected", problem: found.problem, projects: [] };
    const offer = found.offer;
    const limit = this.#limitUntil(seatId);
    if (limit !== undefined) return { seatId, state: "usage-limited", until: new Date(limit).toISOString(), projects: offer.projects };
    if (offer.state === "unavailable") return { seatId, state: "unavailable", problem: offer.problem, projects: offer.projects };
    if (offer.state === "usage-limited") return { seatId, state: "available", projects: offer.projects }; // its time has passed
    return { seatId, state: "available", projects: offer.projects };
  }

  /** A seat is connected when a machine drives it now (whatever its state there). */
  isConnected(seatId: string): boolean {
    const s = this.status(seatId);
    return s !== undefined && s.state !== "not-connected";
  }

  /** Why a seat is not connected, in plain words naming its machine; undefined when it is (or the relay does not drive it). */
  whyNotConnected(seatId: string): string | undefined {
    const s = this.status(seatId);
    const machine = this.#seats.get(seatId)?.machine;
    if (s?.state !== "not-connected" || machine === undefined) return undefined;
    switch (s.problem) {
      case "not-offered":
        return `no paired machine named ${machine} offers it`;
      case "machine-offline":
        return `its machine ${machine} is offline`;
      case "machine-ambiguous":
        return `more than one paired machine is named ${machine}`;
      case "agent-mismatch":
        return `${machine} offers it for a different agent`;
      default:
        return problemWords(s.problem);
    }
  }

  /** It is on a turn: it takes one at a time. */
  isBusy(seatId: string): boolean {
    return [...this.#turns.values()].some((t) => t.seatId === seatId && !t.ended);
  }

  async turn(request: SeatTurnRequest): Promise<Result<AsyncIterable<SeatTurnStreamEvent>>> {
    const seat = this.#seats.get(request.seatId);
    if (!seat) return err(new NovaNotFoundError("no driven seat by that id"));
    if (typeof request.prompt !== "string" || request.prompt === "") return err(new NovaInvalidInputError("the prompt is empty", [{ path: "/prompt", message: "must not be empty" }]));
    if (request.prompt.length > 400_000) return err(new NovaInvalidInputError("the prompt is too long for one turn", [{ path: "/prompt", message: "at most 400000 characters" }]));
    const found = this.#driver(seat);
    if ("problem" in found) return err(new NovaUnavailableError(`The seat could not answer: ${problemThen(found.problem)}.`));
    if (this.#limitUntil(seat.id) !== undefined) return err(this.#limitedError(seat.id));
    const { offer, deviceId } = found;
    if (offer.state === "unavailable") return err(new NovaUnavailableError(`The seat could not answer: ${problemThen(offer.problem)}.`));
    if (!offer.projects.includes(request.project)) {
      return err(new NovaPermissionDeniedError("The seat's machine did not allow this project for it (it was not in novad's seat list there).", { reason: "permission" }));
    }
    if (this.isBusy(seat.id)) return err(new NovaUnavailableError("The seat was busy with another turn."));
    if (request.signal?.aborted) return err(new NovaUnavailableError("The turn was stopped before it started."));

    const id = `turn-${base32(randomBytes(13))}`;
    const t: Turn = { id, seatId: seat.id, deviceId, nextSeq: 0, started: false, events: [], ended: false, stopRequested: false, lastEventAt: this.#now() };
    this.#turns.set(id, t);
    const d = this.#device(deviceId);
    d.pending.set(id, { kind: "start-turn", turnId: id, seatId: seat.id, project: request.project, prompt: request.prompt });
    d.wake?.();
    this.#log(`seats: turn ${id} on ${seat.id} sent to device ${deviceId}`);

    // Wait for the first event of any kind (novad's "started" counts, and so
    // does a gap, which ends the turn at once), then for the first reply
    // event: a failure before any text is an Err result.
    const first = await this.#next(t, this.#firstMs, request.signal, () => t.started || t.events.length > 0);
    const giveUp = (error: NovaError): Result<never> => {
      this.#stop(t);
      this.#forget(t);
      return err(error);
    };
    if (first === "timeout") return giveUp(new NovaTimeoutError("The seat's machine did not start the turn in time.", this.#firstMs));
    if (first === "aborted") return giveUp(new NovaUnavailableError("The turn was stopped."));
    if (first === "quiet") return giveUp(new NovaUnavailableError("The seat's machine went quiet before the turn started."));
    const reply = await this.#next(t, this.#idleMs, request.signal);
    if (reply === "timeout") return giveUp(new NovaTimeoutError("The seat's machine started the turn but sent no reply in time.", this.#idleMs));
    if (reply === "aborted") return giveUp(new NovaUnavailableError("The turn was stopped."));
    if (reply === "quiet") return giveUp(new NovaUnavailableError("The seat's machine went quiet after it started the turn."));
    const head = t.events[0]!;
    if (head.type === "error") {
      t.events.shift();
      this.#forget(t);
      return err(head.error);
    }
    return ok(this.#stream(t, request.signal));
  }

  async health(): Promise<ServiceHealth> {
    const checkedAt = new Date(this.#now()).toISOString();
    const total = this.#seats.size;
    const connected = [...this.#seats.keys()].filter((id) => this.isConnected(id)).length;
    return { status: "healthy", checkedAt, message: `${connected} of ${total} driven seat(s) connected` };
  }

  // ---- internals ----

  async *#stream(t: Turn, signal: AbortSignal | undefined): AsyncGenerator<SeatTurnStreamEvent> {
    try {
      for (;;) {
        while (t.events.length > 0) {
          const e = t.events.shift()!;
          yield e;
          if (e.type !== "text") {
            this.#forget(t);
            return;
          }
        }
        const r = await this.#next(t, this.#idleMs, signal);
        if (r === "event") continue;
        this.#stop(t);
        this.#forget(t);
        yield {
          type: "error",
          error:
            r === "aborted"
              ? new NovaUnavailableError("The turn was stopped.")
              : r === "quiet"
                ? new NovaUnavailableError("The seat's machine went quiet part-way through the reply.")
                : new NovaTimeoutError("The seat stopped answering part-way through the reply.", this.#idleMs),
        };
        return;
      }
    } finally {
      // The consumer stopped reading (or the stream ended): a turn still running is stopped, and forgotten.
      if (!t.ended) this.#stop(t);
      this.#forget(t);
    }
  }

  /** Waits for an event on the turn (by default one for the stream; `ready` says otherwise): "event", or why not. */
  #next(t: Turn, limitMs: number, signal: AbortSignal | undefined, ready: () => boolean = () => t.events.length > 0): Promise<"event" | "timeout" | "aborted" | "quiet"> {
    if (ready()) return Promise.resolve("event");
    if (signal?.aborted) return Promise.resolve("aborted");
    return new Promise((resolve) => {
      const started = this.#now();
      const check = setInterval(() => {
        const d = this.#devices.get(t.deviceId);
        if (!d || (!d.polling && this.#now() - d.lastSeen > this.#staleMs)) finish("quiet");
        else if (this.#now() - started > limitMs) finish("timeout");
      }, Math.max(20, Math.min(1000, Math.floor(this.#staleMs / 4))));
      const onAbort = () => finish("aborted");
      const finish = (r: "event" | "timeout" | "aborted" | "quiet") => {
        clearInterval(check);
        signal?.removeEventListener("abort", onAbort);
        t.notify = undefined;
        resolve(r);
      };
      t.notify = () => {
        if (ready()) finish("event");
      };
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  /** Ends the turn here and asks its device to stop it. */
  #stop(t: Turn): void {
    if (t.ended) return;
    this.#end(t);
    t.stopRequested = true;
    const d = this.#devices.get(t.deviceId);
    if (d) {
      const wasPending = d.pending.delete(t.id);
      if (!wasPending) d.queue.push({ kind: "stop-turn", turnId: t.id });
      d.wake?.();
    }
    this.#log(`seats: turn ${t.id} on ${t.seatId} stopped by the hub`);
  }

  #end(t: Turn): void {
    t.ended = true;
  }

  /** Drops a finished turn's record (kept a while if a stop is still owed). */
  #forget(t: Turn): void {
    t.ended = true;
    if (!t.stopRequested) this.#turns.delete(t.id);
    else setTimeout(() => this.#turns.delete(t.id), this.#staleMs).unref?.();
  }

  /** How many turns the relay still keeps a record of (running, or ended with a stop still owed). */
  trackedTurns(): number {
    return this.#turns.size;
  }

  #take(d: DeviceState): SeatCommand[] {
    const out = [...d.queue, ...d.pending.values()].slice(0, 64);
    d.queue = [];
    return out;
  }

  #device(deviceId: string): DeviceState {
    let d = this.#devices.get(deviceId);
    if (!d) {
      d = { name: undefined, lastSeen: 0, offers: new Map(), queue: [], pending: new Map(), gone: new Set(), polling: false };
      this.#devices.set(deviceId, d);
    }
    return d;
  }

  #online(d: DeviceState): boolean {
    return d.polling || this.#now() - d.lastSeen <= this.#staleMs;
  }

  /** The device that drives the seat now, with its offer; or why none does. */
  #driver(seat: DrivenSeat): { deviceId: string; offer: SeatOffer } | { problem: SeatProblem } {
    const named = [...this.#devices.entries()].filter(([, d]) => d.name !== undefined && d.name.toLowerCase() === seat.machine.toLowerCase());
    const online = named.filter(([, d]) => this.#online(d));
    if (online.length > 1) return { problem: "machine-ambiguous" };
    if (online.length === 0) return { problem: named.some(([, d]) => d.offers.has(seat.id)) ? "machine-offline" : "not-offered" };
    const [deviceId, d] = online[0]!;
    const offer = d.offers.get(seat.id);
    if (!offer) return { problem: "not-offered" };
    if (offer.agent !== seat.agent) return { problem: "agent-mismatch" };
    return { deviceId, offer };
  }

  #limit(seatId: string, untilMs: number, deviceId: string): void {
    const seat = this.#seats.get(seatId);
    if (!seat || !Number.isFinite(untilMs) || untilMs <= this.#now()) return;
    if (!this.#boundTo(seat, deviceId)) {
      this.#log(`seats: ignored a usage limit for ${seatId} from device ${deviceId}: it is not the seat's machine`);
      return;
    }
    const before = this.#limits.get(seatId);
    if (before === untilMs) return;
    this.#limits.set(seatId, untilMs);
    this.#log(`seats: ${seatId} is usage-limited until ${new Date(untilMs).toISOString()}`);
    this.#o.onUsageLimit?.(seatId, new Date(untilMs));
  }

  /**
   * Whether the device is bound to the seat's machine: its paired name is the
   * seat's machine, and no other device of that name is online (two would be
   * machine-ambiguous). Whether the seat's machine is online does not matter:
   * another paired device never speaks for it.
   */
  #boundTo(seat: DrivenSeat, deviceId: string): boolean {
    const machine = seat.machine.toLowerCase();
    const d = this.#devices.get(deviceId);
    if (d?.name === undefined || d.name.toLowerCase() !== machine) return false;
    return ![...this.#devices.entries()].some(([id, o]) => id !== deviceId && o.name !== undefined && o.name.toLowerCase() === machine && this.#online(o));
  }

  #limitUntil(seatId: string): number | undefined {
    const until = this.#limits.get(seatId);
    if (until === undefined) return undefined;
    if (until > this.#now()) return until;
    this.#limits.delete(seatId);
    return undefined;
  }

  #limitedError(seatId: string): NovaRateLimitedError {
    const until = this.#limitUntil(seatId);
    return new NovaRateLimitedError(
      until !== undefined ? `The seat hit its usage limit; it was to be free again at ${new Date(until).toISOString()}.` : "The seat hit its usage limit.",
      until !== undefined ? Math.max(0, until - this.#now()) : undefined,
    );
  }

  #failedError(seatId: string, code: Extract<SeatTurnEvent, { type: "failed" }>["code"]): NovaError {
    const words = `The seat could not answer: ${FAILED_WORDS[code]}.`;
    if (code === "refused") return new NovaPermissionDeniedError(words, { reason: "permission" });
    if (code === "timeout") return new NovaTimeoutError(words, this.#idleMs);
    void seatId;
    return new NovaUnavailableError(words);
  }
}

function sameOffers(a: Map<string, SeatOffer>, b: Map<string, SeatOffer>): boolean {
  if (a.size !== b.size) return false;
  for (const [k, v] of a) if (JSON.stringify(v) !== JSON.stringify(b.get(k))) return false;
  return true;
}

const ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";
function base32(bytes: Uint8Array): string {
  let out = "";
  let bits = 0;
  let value = 0;
  for (const b of bytes) {
    value = (value << 8) | b;
    bits += 8;
    while (bits >= 5) {
      out += ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += ALPHABET[(value << (5 - bits)) & 31];
  return out;
}
