// What the console knows about background runs, and what it has asked the
// hub to do to them. No React here: App.tsx subscribes, tests drive it.
//
// - The hub's list is the only truth. Events hold no content (ADR 0001), so
//   one only means "ask again". Progress and spend have no events: the list is
//   also asked for on a timer while it is looked at.
// - A list is never shown as current once it is not: a failed refresh, or one
//   too old (the device slept), makes `stale`.
// - An answer that started before something this device did to a run says
//   nothing about it and is thrown away (#epoch).
// - A pause, resume or stop is refused only when that is proven (a 4xx in the
//   hub's words); done only when the hub said so. Anything else is `unknown`
//   until the next list says which state the run is in.
// - An answer to a run's question, likewise, and its text leaves the field
//   only when the hub said it took it. An answer the hub may or may not have
//   is watched (#lost) until the run moves on from its question.
// - A typed answer belongs to the question it was typed under (#typed): it is
//   never sent to another one unless the owner says it still fits.

import type { SendResult } from "@nova/design-system";
import { discardDraft, keptDraft, settleSend } from "@nova/design-system";
import { achieved, isFinished } from "./activity.ts";
import { problemOf } from "./api.ts";
import type { HubClient, HubProblem } from "./api.ts";
import { notSentReason, provenNotStored, SIGNED_OUT } from "./send.ts";
import type { Run, RunAction, RunView } from "./wire.ts";

/** A list older than this is not current (it is asked for with every refresh of the console, 10 s apart). */
export const STALE_AFTER_MS = 35_000;
export const POLL_MS = 4_000;
const SOON_MS = 150;
/** A pause or resume this soon after the last one is the second tap of a double tap. */
const DOUBLE_TAP_MS = 700;
const RETRY_MS = [1_000, 2_000, 5_000, 10_000, 20_000];

/** Why an action on a run did not happen: the hub refused it, or the hub was asked afterwards and it had not. */
export type ActionNote = { action: RunAction; problem: HubProblem } | { action: RunAction; notDone: HubProblem };

export interface ActivityState {
  /** Null until the hub has answered once. */
  views: readonly RunView[] | null;
  /** When `views` was asked for, and when it came (epoch ms). */
  askedAt: number;
  fetchedAt: number;
  /** Why the last refresh failed. */
  problem: HubProblem | null;
  /** Actions on their way, or whose outcome is not known yet. By run. */
  ops: ReadonlyMap<string, { action: RunAction; phase: "sending" | "unknown"; problem?: HubProblem }>;
  notes: ReadonlyMap<string, ActionNote>;
}

const EMPTY: ActivityState = { views: null, askedAt: 0, fetchedAt: 0, problem: null, ops: new Map(), notes: new Map() };

/**
 * A question a run asked. The words alone don't tell (the same ones may be
 * asked twice), and the hub gives questions no id; a run that has not changed
 * since still asks the same one. A run may change without asking anew (a
 * subagent's spend added to it): then the owner is asked once too often.
 */
export interface Asked {
  question: string;
  updatedAt: string;
}
export const askedBy = (run: Run): Asked | null => (run.status === "parked" && run.parkedQuestion !== undefined ? { question: run.parkedQuestion, updatedAt: run.updatedAt } : null);
/** Whether the run asks in the same words: the same question, or (`updatedAt` can't tell) the same again. */
const asks = (run: Run | undefined, asked: Asked) => run?.status === "parked" && run.parkedQuestion === asked.question;
const same = (a: Asked | null | undefined, b: Asked | null | undefined) => !!a && !!b && a.question === b.question && a.updatedAt === b.updatedAt;

/** In sessionStorage, next to the Composer's draft: the question it was typed under. */
const TYPED = "nova-asked:";
export const answerKey = (runId: string) => `run:${runId}`;

/** It is not known whether the hub took the answer. */
export const ANSWER_UNKNOWN = "it may already have reached this run. Nova checks when the hub is back.";
export const ANSWER_UNKNOWN_MOVED = "the connection broke, but this run has moved on since. It most likely has your answer.";
export const ANSWER_UNKNOWN_ASKS = "the connection broke, and this run is asking the same question. It may not have your answer.";
export const ANSWER_UNKNOWN_STOPPED = "the connection broke, and this run was stopped. It may not have seen your answer.";
export const ANSWER_UNKNOWN_GONE = "the connection broke, and this run isn't on the hub any more.";
export const ANSWER_NOT_TAKEN = "the connection broke before the hub took your answer. Your text is still here; send it again.";
export const NOT_WAITING = "this run isn't waiting for an answer any more. Your text is still here.";
export const QUESTION_CHANGED = "this run asks something else now. Read its question again; your text is still here.";

export class ActivityStore {
  #client: HubClient;
  #onProblem: (p: HubProblem) => void;
  #now: () => number;
  #state = EMPTY;
  #listeners = new Set<() => void>();
  #epoch = 0;
  #inflight: Promise<void> | null = null;
  #again = false;
  #soon: ReturnType<typeof setTimeout> | undefined;
  /** Answers the hub may or may not have: the question each went out for, and whether the owner was told "Not sent" meanwhile. */
  #lost = new Map<string, { asked: Asked; told: boolean }>();
  /** Answers being sent: their Composer is told by the send itself. */
  #answering = new Set<string>();
  /** The question each typed answer was typed under. */
  #typed = new Map<string, Asked>();
  /** When each run's last pause or resume was settled. */
  #toggled = new Map<string, number>();
  /** Counts the times the owner signed out on purpose. */
  #forgotten = 0;
  /** Counts sign-outs of any kind: what was asked before one changes nothing after it. */
  #session = 0;

  constructor(client: HubClient, onProblem: (p: HubProblem) => void, now: () => number = Date.now) {
    this.#client = client;
    this.#onProblem = onProblem;
    this.#now = now;
  }

  readonly subscribe = (f: () => void): (() => void) => {
    this.#listeners.add(f);
    return () => void this.#listeners.delete(f);
  };
  readonly get = (): ActivityState => this.#state;

  #set(p: Partial<ActivityState>): void {
    this.#state = { ...this.#state, ...p };
    for (const f of this.#listeners) f();
  }

  /** Signed out: nothing is known. Typed answers stay, and so does what there is to find out about them. */
  readonly reset = (): void => {
    this.#epoch++;
    this.#session++;
    clearTimeout(this.#soon);
    this.#soon = undefined;
    this.#state = EMPTY;
    this.#set({});
  };

  /** The owner throws a typed answer away. */
  readonly discard = (id: string): void => {
    discardDraft(answerKey(id));
    this.#lost.delete(id);
    this.#setTyped(id, null);
    this.#set({});
  };

  /** The owner signs out on purpose: what they typed is thrown away (the drafts themselves by clearDrafts). */
  readonly forget = (): void => {
    this.#forgotten++;
    this.#lost.clear();
    this.#typed.clear();
    try {
      for (const k of Object.keys(sessionStorage)) if (k.startsWith(TYPED)) sessionStorage.removeItem(k);
    } catch {
      // Nothing stored.
    }
    this.reset();
  };

  #setTyped(id: string, asked: Asked | null): void {
    if (asked) this.#typed.set(id, asked);
    else this.#typed.delete(id);
    try {
      if (asked) sessionStorage.setItem(TYPED + id, JSON.stringify(asked));
      else sessionStorage.removeItem(TYPED + id);
    } catch {
      // Storage blocked: known while this page lives.
    }
  }

  #typedFor(id: string): Asked | null {
    const known = this.#typed.get(id);
    if (known) return known;
    try {
      const a: unknown = JSON.parse(sessionStorage.getItem(TYPED + id) ?? "null");
      if (typeof a !== "object" || a === null || typeof (a as Asked).question !== "string" || typeof (a as Asked).updatedAt !== "string") return null;
      this.#typed.set(id, a as Asked);
      return a as Asked;
    } catch {
      return null;
    }
  }

  /** The answer field went from `was` to `text`, under `shown` (what the run asks on screen). The first word typed ties the text to that question. */
  readonly draftChanged = (id: string, was: string, text: string, shown: Asked | null): void => {
    if (text === "") this.#setTyped(id, null);
    else if (was === "") this.#setTyped(id, shown);
  };

  /** Whether the text in the field was typed under this question, so it can be sent as it is. */
  readonly fits = (id: string, shown: Asked): boolean => same(this.#typedFor(id), shown);
  /** The owner read the question on screen and says the text answers it. */
  readonly stillFits = (id: string, shown: Asked): void => {
    this.#setTyped(id, shown);
    this.#set({});
  };

  /** Asks the hub for the list. Resolves after an answer (or failure) to a request made after this call. */
  readonly refresh = (): Promise<void> => {
    if (this.#inflight) {
      this.#again = true;
      return this.#inflight;
    }
    this.#inflight = (async () => {
      try {
        do {
          this.#again = false;
          await this.#ask();
        } while (this.#again);
      } finally {
        this.#inflight = null;
      }
    })();
    return this.#inflight;
  };

  async #ask(): Promise<void> {
    const epoch = this.#epoch;
    const askedAt = this.#now();
    let views: RunView[];
    try {
      views = await this.#client.agents();
    } catch (e) {
      if (epoch !== this.#epoch) return;
      const problem = problemOf(e);
      this.#set({ problem });
      this.#onProblem(problem);
      return;
    }
    if (epoch !== this.#epoch) {
      // Asked before this device changed something (or signed out): the caller who changed it asks again.
      return;
    }
    this.#settle(views);
    this.#set({ views, askedAt, fetchedAt: this.#now(), problem: null });
  }

  /** What was unknown, by what the hub says now. */
  #settle(views: readonly RunView[]): void {
    const ops = new Map(this.#state.ops);
    const notes = new Map(this.#state.notes);
    const byId = new Map(views.map((v) => [v.run.id, v.run]));
    for (const [id, op] of ops) {
      if (op.phase !== "unknown") continue;
      ops.delete(id);
      const run = byId.get(id);
      if (run) notes.set(id, { action: op.action, notDone: op.problem ?? { kind: "offline" } });
    }
    for (const [id, note] of notes) {
      const run = byId.get(id);
      // Done after all, or the run ended: nothing is left to pause or stop.
      if (!run || isFinished(run) || achieved(run, note.action)) notes.delete(id);
    }
    for (const [id, lost] of this.#lost) {
      if (this.#answering.has(id)) continue;
      const run = byId.get(id);
      const r = this.#fate(lost.asked, run);
      if (asks(run, lost.asked)) {
        // Watched on: it may be on its way yet.
        if (!lost.told) settleSend(answerKey(id), r, keptDraft(answerKey(id)));
        lost.told = true;
      } else {
        this.#lost.delete(id);
        settleSend(answerKey(id), r, keptDraft(answerKey(id)));
      }
    }
    this.#set({ ops, notes });
  }

  /** What became of a lost answer to `asked`, by the run as it is now. */
  #fate(asked: Asked, run: Run | undefined): { notSent: string } | { unconfirmed: string } {
    if (!run) return { unconfirmed: ANSWER_UNKNOWN_GONE };
    if (same(askedBy(run), asked)) return { notSent: ANSWER_NOT_TAKEN };
    if (asks(run, asked)) return { unconfirmed: ANSWER_UNKNOWN_ASKS };
    return { unconfirmed: run.status === "cancelled" ? ANSWER_UNKNOWN_STOPPED : ANSWER_UNKNOWN_MOVED };
  }

  /** The hub said what a run is now. */
  #patch(run: Run): void {
    this.#epoch++;
    const views = this.#state.views?.map((v): RunView => (v.run.id === run.id ? { run, worker: v.worker, doing: run.progress ?? run.goal, elapsedMs: v.elapsedMs, spentCents: run.budget.spentCents } : v)) ?? null;
    this.#set({ views });
  }

  #op(id: string, op: { action: RunAction; phase: "sending" | "unknown"; problem?: HubProblem } | null): void {
    const ops = new Map(this.#state.ops);
    if (op) ops.set(id, op);
    else ops.delete(id);
    this.#set({ ops });
  }

  #note(id: string, note: ActionNote | null): void {
    const notes = new Map(this.#state.notes);
    if (note) notes.set(id, note);
    else notes.delete(id);
    this.#set({ notes });
  }

  readonly dismiss = (id: string): void => this.#note(id, null);

  readonly control = async (id: string, action: RunAction): Promise<void> => {
    if (this.#state.ops.has(id)) return;
    // Pause becomes Resume under the finger.
    if (action !== "stop" && this.#now() - (this.#toggled.get(id) ?? -Infinity) < DOUBLE_TAP_MS) return;
    const session = this.#session;
    this.#note(id, null);
    this.#op(id, { action, phase: "sending" });
    try {
      const run = await this.#client.controlAgent(id, action);
      if (session !== this.#session) return;
      this.#patch(run);
      this.#op(id, null);
      if (action !== "stop") this.#toggled.set(id, this.#now());
    } catch (e) {
      const p = problemOf(e);
      if (session !== this.#session) return;
      this.#epoch++;
      if (provenNotStored(p)) {
        this.#op(id, null);
        if (p.kind === "signed-out") return this.#onProblem(p);
        this.#note(id, { action, problem: p });
      } else this.#op(id, { action, phase: "unknown", problem: p });
    }
    await this.refresh();
  };

  /** Sends the owner's answer, to the question it was typed under. */
  readonly answer = async (id: string, text: string): Promise<SendResult> => {
    const session = this.#session;
    this.#answering.add(id);
    try {
      const r = await this.#answer(id, text);
      // Signed out meanwhile, on purpose or not: what is shown next starts from the hub.
      if (r === "sent" && session === this.#session) this.#setTyped(id, null);
      return r;
    } finally {
      // After the Composer knows: from here on the list says what became of it.
      setTimeout(() => {
        this.#answering.delete(id);
        if (session === this.#session) void this.refresh();
      }, 0);
    }
  };

  async #answer(id: string, text: string): Promise<SendResult> {
    const forgotten = this.#forgotten;
    const asked = this.#typedFor(id);
    let before: Run;
    try {
      before = (await this.#client.agent(id)).run;
    } catch (e) {
      const p = problemOf(e);
      this.#onProblem(p);
      // Nothing went out this time; an earlier answer may have.
      if (this.#lost.has(id)) return { unconfirmed: ANSWER_UNKNOWN };
      return this.#notSent(p);
    }
    // Thrown away on signing out: it must not go out under the next sign-in.
    if (forgotten !== this.#forgotten) return "sent";
    if (!asked || !same(askedBy(before), asked)) {
      const lost = this.#lost.get(id);
      if (lost) {
        // The earlier one, then.
        if (!asks(before, lost.asked)) {
          this.#lost.delete(id);
          return this.#fate(lost.asked, before);
        }
      }
      return { notSent: before.status !== "parked" ? NOT_WAITING : QUESTION_CHANGED };
    }
    try {
      const run = await this.#client.answerAgent(id, text);
      this.#lost.delete(id);
      this.#patch(run);
      return "sent";
    } catch (e) {
      const p = problemOf(e);
      if (provenNotStored(p)) {
        if (p.kind === "signed-out") this.#onProblem(p);
        // Refused because the run no longer waits, after an earlier answer was lost: that one, most likely.
        if (p.kind === "error" && p.status === 409 && this.#lost.delete(id)) return { unconfirmed: ANSWER_UNKNOWN_MOVED };
        return this.#notSent(p);
      }
    }
    if (forgotten !== this.#forgotten) return "sent";
    // It may have arrived: ask, and go on asking (#settle).
    const lost = { asked, told: false };
    this.#lost.set(id, lost);
    this.#epoch++;
    try {
      const { run } = await this.#client.agent(id);
      if (asks(run, asked)) lost.told = true;
      else this.#lost.delete(id);
      return this.#fate(asked, run);
    } catch (e) {
      const p = problemOf(e);
      this.#onProblem(p);
      if (p.kind === "error" && p.status === 404) {
        this.#lost.delete(id);
        return { unconfirmed: ANSWER_UNKNOWN_GONE };
      }
      return { unconfirmed: ANSWER_UNKNOWN };
    }
  }

  #notSent(p: HubProblem): SendResult {
    if (p.kind === "signed-out") return { notSent: notSentReason(p), cause: SIGNED_OUT };
    if (p.kind === "error" && p.status === 403) return { notSent: "only Nova's owner can answer a run. Your text is still here.", cause: SIGNED_OUT };
    if (p.kind === "error" && p.status === 404) return { notSent: "this run isn't on the hub any more. Your text is still here." };
    if (p.kind === "error" && p.status === 409) return { notSent: NOT_WAITING };
    return { notSent: notSentReason(p) };
  }

  /** Several events at once (a coordinator and its subagents) are one refresh. */
  #refreshSoon(): void {
    this.#soon ??= setTimeout(() => {
      this.#soon = undefined;
      void this.refresh();
    }, SOON_MS);
  }

  /** Follows the hub's events until `signal` aborts, connecting again when the stream drops. */
  async follow(signal: AbortSignal): Promise<void> {
    for (let tries = 0; !signal.aborted; tries++) {
      try {
        for await (const e of this.#client.agentEvents(signal)) {
          if (signal.aborted) return;
          if (e === "change") tries = 0;
          // Also on connecting: what happened while there was no stream.
          this.#refreshSoon();
        }
      } catch (e) {
        if (signal.aborted) return;
        const p = problemOf(e);
        if (p.kind === "signed-out") return this.#onProblem(p);
      }
      const wait = RETRY_MS[Math.min(tries, RETRY_MS.length - 1)]!;
      await new Promise<void>((done) => {
        const t = setTimeout(done, wait);
        signal.addEventListener("abort", () => (clearTimeout(t), done()), { once: true });
      });
    }
  }
}
