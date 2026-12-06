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
//   only when the hub said it took it.

import type { SendResult } from "@nova/design-system";
import { settleSend } from "@nova/design-system";
import { achieved } from "./activity.ts";
import { problemOf } from "./api.ts";
import type { HubClient, HubProblem } from "./api.ts";
import { notSentReason, provenNotStored, SIGNED_OUT } from "./send.ts";
import type { Run, RunAction, RunView } from "./wire.ts";

/** A list older than this is not current (it is asked for at least every POLL_AWAY_MS). */
export const STALE_AFTER_MS = 35_000;
export const POLL_MS = 4_000;
export const POLL_AWAY_MS = 15_000;
const SOON_MS = 150;
const RETRY_MS = [1_000, 2_000, 5_000, 10_000, 20_000];

/** Why an action on a run did not happen: the hub refused it, or the hub was asked afterwards and it had not. */
export type ActionNote = { action: RunAction; problem: HubProblem } | { action: RunAction; notDone: true };

export interface ActivityState {
  /** Null until the hub has answered once. */
  views: readonly RunView[] | null;
  /** When `views` came (epoch ms). */
  fetchedAt: number;
  /** Why the last refresh failed. */
  problem: HubProblem | null;
  /** Actions on their way, or whose outcome is not known yet. By run. */
  ops: ReadonlyMap<string, { action: RunAction; phase: "sending" | "unknown" }>;
  notes: ReadonlyMap<string, ActionNote>;
}

const EMPTY: ActivityState = { views: null, fetchedAt: 0, problem: null, ops: new Map(), notes: new Map() };

export const answerKey = (runId: string) => `run:${runId}`;

/** It is not known whether the hub took the answer. */
export const ANSWER_UNKNOWN = "it may already have reached this run. Nova checks when the hub is back.";
export const ANSWER_UNKNOWN_MOVED = "the connection broke, and this run has moved on since. It may have your answer.";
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
  /** Answers the hub could not be asked about: the run as it was when the answer went out. */
  #unsettled = new Map<string, { updatedAt: string; question: string }>();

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

  /** Signed out: nothing is known. (Typed answers are the Composer's drafts, and stay.) */
  readonly reset = (): void => {
    this.#epoch++;
    clearTimeout(this.#soon);
    this.#soon = undefined;
    this.#state = EMPTY;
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
    this.#set({ views, fetchedAt: this.#now(), problem: null });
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
      if (run && !achieved(run, op.action)) notes.set(id, { action: op.action, notDone: true });
    }
    for (const [id, note] of notes) {
      const run = byId.get(id);
      if (!run || achieved(run, note.action)) notes.delete(id);
    }
    for (const [id, was] of this.#unsettled) {
      this.#unsettled.delete(id);
      const run = byId.get(id);
      // Still waiting, untouched since: the hub never took it. Otherwise it stays "Not confirmed".
      if (run?.status === "parked" && run.updatedAt === was.updatedAt) settleSend(answerKey(id), { notSent: ANSWER_NOT_TAKEN });
    }
    this.#set({ ops, notes });
  }

  /** The hub said what a run is now. */
  #patch(run: Run): void {
    this.#epoch++;
    const views = this.#state.views?.map((v): RunView => (v.run.id === run.id ? { run, worker: v.worker, doing: run.progress ?? run.goal, elapsedMs: v.elapsedMs, spentCents: run.budget.spentCents } : v)) ?? null;
    this.#set({ views });
  }

  #op(id: string, op: { action: RunAction; phase: "sending" | "unknown" } | null): void {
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
    this.#note(id, null);
    this.#op(id, { action, phase: "sending" });
    try {
      const run = await this.#client.controlAgent(id, action);
      this.#patch(run);
      this.#op(id, null);
    } catch (e) {
      const p = problemOf(e);
      this.#epoch++;
      if (provenNotStored(p)) {
        this.#op(id, null);
        if (p.kind === "signed-out") return this.#onProblem(p);
        this.#note(id, { action, problem: p });
      } else this.#op(id, { action, phase: "unknown" });
    }
    await this.refresh();
  };

  /** Sends the owner's answer to the question they were shown. */
  readonly answer = async (id: string, question: string, text: string): Promise<SendResult> => {
    let before: Run;
    try {
      before = (await this.#client.agent(id)).run;
    } catch (e) {
      const p = problemOf(e);
      this.#onProblem(p);
      // Nothing went out this time; an earlier answer may have.
      if (this.#unsettled.has(id)) return { unconfirmed: ANSWER_UNKNOWN };
      return this.#notSent(p);
    }
    if (before.status !== "parked" || before.parkedQuestion !== question) {
      void this.refresh();
      return { notSent: before.status !== "parked" ? NOT_WAITING : QUESTION_CHANGED };
    }
    this.#unsettled.delete(id);
    try {
      this.#patch(await this.#client.answerAgent(id, text));
      void this.refresh();
      return "sent";
    } catch (e) {
      const p = problemOf(e);
      if (provenNotStored(p)) {
        if (p.kind === "signed-out") this.#onProblem(p);
        else void this.refresh();
        return this.#notSent(p);
      }
    }
    // It may have arrived: ask.
    try {
      const now = (await this.#client.agent(id)).run;
      void this.refresh();
      return now.status === "parked" && now.updatedAt === before.updatedAt ? { notSent: ANSWER_NOT_TAKEN } : { unconfirmed: ANSWER_UNKNOWN_MOVED };
    } catch (e) {
      this.#epoch++;
      this.#unsettled.set(id, { updatedAt: before.updatedAt, question });
      this.#onProblem(problemOf(e));
      void this.refresh();
      return { unconfirmed: ANSWER_UNKNOWN };
    }
  };

  #notSent(p: HubProblem): SendResult {
    if (p.kind === "signed-out") return { notSent: notSentReason(p), cause: SIGNED_OUT };
    if (p.kind === "error" && p.status === 403) return { notSent: "only Nova's owner can answer a run. Your text is still here." };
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
