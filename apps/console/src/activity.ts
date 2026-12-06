// Background runs in plain words: what a run's state means, why it waits,
// which controls it takes, and how runs are grouped for the Activity view.
// Pure functions of the hub's answer (contracts/ports/agent-runtime.port.ts).

import type { Status } from "@nova/design-system";
import { clock } from "./view.ts";
import type { Run, RunAction, RunStatus, RunView, RunWaiting } from "./wire.ts";

const FINISHED: ReadonlySet<string> = new Set<RunStatus>(["succeeded", "failed", "cancelled"]);
export const isFinished = (run: Run): boolean => FINISHED.has(run.status);

/** What the owner may do to a run in its present state; the port refuses the rest (agent-runtime.port.ts). */
export function allowedActions(run: Run): RunAction[] {
  switch (run.status) {
    case "queued":
    case "running":
      return ["pause", "stop"];
    case "paused":
      // Only the owner's own pause is resumed by the owner; the others end by themselves, or can be made the owner's.
      return run.pauseReason === "owner" ? ["resume", "stop"] : ["pause", "stop"];
    case "parked":
      return ["stop"];
    default:
      return [];
  }
}

/** Whether the run is already as `action` would leave it. */
export function achieved(run: Run, action: RunAction): boolean {
  const heldByOwner = run.status === "paused" && run.pauseReason === "owner";
  return action === "pause" ? heldByOwner : action === "resume" ? !heldByOwner : isFinished(run);
}

/** A button's words. Pausing a run that is paused for now makes that the owner's: it no longer goes on by itself. */
export const actionWords = (run: Run, action: RunAction): string =>
  action === "pause" ? (run.status === "paused" ? "Keep paused" : "Pause") : action === "resume" ? "Resume" : "Stop";

// ---------------------------------------------------------------- Numbers

const two = (n: number) => String(n).padStart(2, "0");
/** "12s", "4m 05s", "2h 07m", "3d 04h". */
export function duration(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${two(s % 60)}s`;
  if (s < 86_400) return `${Math.floor(s / 3600)}h ${two(Math.floor((s % 3600) / 60))}m`;
  return `${Math.floor(s / 86_400)}d ${two(Math.floor((s % 86_400) / 3600))}h`;
}

const money = (cents: number) => `$${(cents / 100).toFixed(2)}`;
/** "$0.03 of $0.50" */
export const spend = (v: RunView): string => `${money(v.spentCents)} of ${money(v.run.budget.limitCents)}`;

// ---------------------------------------------------------------- Words

/** A seat's label, where this device knows it; its id otherwise. */
export type SeatName = (id: string) => string;

export interface RunWords {
  status: Status;
  /** A few words: a list row, the page's title. */
  short: string;
  /** The whole sentence, where `short` leaves something out. */
  long?: string;
  /** What it is doing, in the worker's words. */
  doing?: string;
}

const first = (t: string) => (t === "" ? t : t[0]!.toUpperCase() + t.slice(1));
const full = (t: string) => (/[.!?]$/.test(t) ? first(t) : `${first(t)}.`);

/** Why a queued run waits: a few words, and the sentence. Null for a code this console does not know. */
export function waitingWords(w: RunWaiting, seat: SeatName, now: Date): { short: string; long: string } | null {
  const machine = w.machine ?? "its machine";
  const seatName = w.seat !== undefined ? seat(w.seat) : "its seat";
  switch (w.code) {
    case "worker-unregistered":
      return { short: "its worker isn't set up", long: `The kind of worker it needs${w.worker ? ` (${w.worker})` : ""} isn't set up on this hub. It starts once it is, or you can stop it.` };
    case "machine-unknown":
      return { short: "its machine isn't set up", long: `The hub isn't set up to run work on ${machine}. It starts once it is, or you can stop it.` };
    case "seat-unknown":
      return w.seat !== undefined
        ? { short: "its seat isn't set up", long: `The seat it uses, ${seatName}, isn't set up on this hub. It starts once it is, or you can stop it.` }
        : { short: "no seat can take it", long: `No seat on ${machine} can take it. It starts once one can, or you can stop it.` };
    case "daily-budget":
      return { short: "today's budget is used up", long: "Today's budget for background work is used up. It starts by itself when the next day begins." };
    case "owner-live-work": {
      const what = w.seat !== undefined ? seatName : machine;
      return { short: `you're using ${what}`, long: `You're using ${what}, and your own work goes first. It starts by itself once you're done.` };
    }
    case "machine-full":
      return { short: `${machine} is busy`, long: `${first(machine)} is already running as much background work as it may. It starts by itself when there is room.` };
    case "seat-full":
      return { short: `${seatName} is busy`, long: `${first(seatName)} is already running as much background work as it may. It starts by itself when there is room.` };
    case "provider-full":
      return { short: "its provider is busy", long: `${w.provider ?? "Its provider"} is already running as much background work as it may. It starts by itself when there is room.` };
    case "seat-resting":
      return w.until
        ? { short: `seat rests until ${clock(w.until, now)}`, long: `${w.seat !== undefined ? seatName : "The seat it would use"} is at its usage limit until ${clock(w.until, now)}. It starts by itself after that.` }
        : { short: "seats are at their limit", long: "Every seat it could use is at its usage limit. It starts by itself when one is free again." };
    default:
      return null;
  }
}

const count = (n: string, word: string) => `${n} ${word}${n === "1" ? "" : "s"}`;

/** The runtime's own lines about a running run (core/agents runtime #view), as plain words; a worker's words are left as they are. */
function runningDoing(v: RunView): string | undefined {
  if (v.doing === "" || v.doing === v.run.goal) return undefined;
  if (v.doing === v.run.progress) return v.doing;
  let m = /^waiting for (\d+) subagent\(s\)/.exec(v.doing);
  if (m) return `waiting for ${count(m[1]!, "subagent")}`;
  m = /^stalled: holding its slot while (\d+) of its subagent\(s\)/.exec(v.doing);
  if (m) return `stuck: ${count(m[1]!, "subagent")} can't start until it gives way`;
  m = /^working; (\d+) subagent\(s\) wait for a slot$/.exec(v.doing);
  if (m) return `working, with ${count(m[1]!, "subagent")} waiting for room to start`;
  if (v.doing === "waiting for a free slot to continue") return "waiting for room to go on";
  return v.doing;
}

/** A run's question. The runtime's own one about usage limits names a seat id and an ISO time: both as the owner knows them. */
export const questionWords = (question: string, seat: SeatName, now: Date): string =>
  question.replace(/^(Every seat this run can use is at its usage limit \()(\S+) until (\S+)\)/, (_, start: string, id: string, until: string) => `${start}${seat(id)} until ${clock(until, now)})`);

export function runWords(v: RunView, seat: SeatName, now: Date): RunWords {
  const run = v.run;
  const progress = run.progress !== undefined ? { doing: run.progress } : {};
  switch (run.status) {
    case "running": {
      const doing = runningDoing(v);
      return { status: "live", short: "Running", ...(doing !== undefined ? { doing } : {}) };
    }
    case "queued": {
      const began = run.progress !== undefined || run.checkpointRef !== undefined;
      const w = v.waiting ? waitingWords(v.waiting, seat, now) : null;
      if (w) return { status: "idle", short: `Waiting: ${w.short}`, long: w.long, ...progress };
      if (v.waiting) return { status: "idle", short: "Waiting", long: full(v.doing), ...progress };
      if (v.doing === "waiting for its previous call to end") return { status: "idle", short: "Waiting to go on", long: "Its last step is still finishing. It goes on by itself after that.", ...progress };
      return { status: "idle", short: began ? "Waiting to go on" : "Waiting to start", ...progress };
    }
    case "paused":
      if (run.pauseReason === "preempted")
        return { status: "off", short: "Paused while you work", long: `You're using its machine${run.seat !== undefined ? " or its seat" : ""}, and your own work goes first. It goes on by itself once you're done.`, ...progress };
      if (run.pauseReason === "paced")
        return { status: "off", short: "Paused: today's budget is used up", long: "Today's budget for background work is used up. It goes on by itself when the next day begins.", ...progress };
      if (run.pauseReason === "owner") return { status: "off", short: "Paused by you", long: "It stays paused until you resume it.", ...progress };
      return { status: "off", short: "Paused", ...progress };
    case "parked":
      return { status: "attention", short: "Needs your answer", ...(run.parkedQuestion !== undefined ? { doing: questionWords(run.parkedQuestion, seat, now) } : {}) };
    case "succeeded":
      return { status: "idle", short: "Finished", ...(run.summary !== undefined ? { doing: run.summary } : {}) };
    case "cancelled":
      // The runtime's own words for who stopped it; the worker had no say.
      if (run.summary === undefined || run.summary === "stopped by the owner") return { status: "off", short: run.summary === undefined ? "Stopped" : "Stopped by you" };
      return { status: "off", short: "Stopped", doing: run.summary };
    case "failed": {
      const code = run.error?.code;
      const short = code === "budget-exceeded" ? "Stopped at its budget" : code === "timeout" ? "Ran out of time" : "Failed";
      return { status: "down", short, ...(run.error ? { doing: run.error.message } : {}) };
    }
    default:
      return { status: "off", short: "In a state this console doesn't know", doing: v.doing };
  }
}

/** One line for a list row. */
export const rowLine = (w: RunWords): string => (w.doing ? `${w.short} · ${w.doing}` : w.short);

export const kindWords: Record<string, string> = { worker: "A background job", scheduled: "A scheduled job", idle: "Nova's improvement loop", subagent: "A subagent" };
export const startedByWords: Record<string, string> = { session: "A chat session", schedule: "A schedule", "proactive-loop": "Nova, on its own", run: "Another run" };

// ---------------------------------------------------------------- Groups

/** A run with the subagents it started. */
export interface Family {
  view: RunView;
  children: RunView[];
}

export interface Groups {
  /** Families with a run that waits for the owner's answer. */
  answer: Family[];
  live: Family[];
  finished: Family[];
}

const rank = (v: RunView) => (v.run.status === "parked" ? 0 : isFinished(v.run) ? 2 : 1);

/** A run's subagents: those that need an answer, then those at work, then the finished. */
export const childrenOf = (views: readonly RunView[], id: string): RunView[] =>
  views.filter((v) => v.run.parentRunId === id).sort((a, b) => rank(a) - rank(b) || a.run.createdAt.localeCompare(b.run.createdAt));

/** Families by what they need. A subagent whose coordinator is not in the list stands on its own. */
export function groupRuns(views: readonly RunView[]): Groups {
  const ids = new Set(views.map((v) => v.run.id));
  const isChild = (v: RunView) => v.run.parentRunId !== undefined && ids.has(v.run.parentRunId);
  const g: Groups = { answer: [], live: [], finished: [] };
  for (const view of views.filter((v) => !isChild(v))) {
    const children = childrenOf(views, view.run.id);
    const best = Math.min(rank(view), ...children.map(rank));
    (best === 0 ? g.answer : best === 1 ? g.live : g.finished).push({ view, children });
  }
  const newest = (a: Family, b: Family) => b.view.run.createdAt.localeCompare(a.view.run.createdAt);
  g.answer.sort(newest);
  g.live.sort(newest);
  g.finished.sort((a, b) => (b.view.run.finishedAt ?? "").localeCompare(a.view.run.finishedAt ?? ""));
  return g;
}

const GROUPS = ["answer", "live", "finished"] as const;

/** Where each row was put: family by its first run's id, and the order of every run. */
export interface Places {
  group: ReadonlyMap<string, keyof Groups>;
  order: ReadonlyMap<string, number>;
}

/**
 * The groups with every row kept where it was, so nothing moves under the
 * owner's finger while they look: rows change their words in place. A family
 * not seen before goes last in its group (under Now, when it has already
 * ended). `moved`: sorting would put something elsewhere.
 */
export function holdPlaces(now: Groups, held: Places | null): { groups: Groups; places: Places; moved: boolean } {
  const group = new Map(held?.group);
  const order = new Map(held?.order);
  const place = (id: string) => order.has(id) || order.set(id, order.size);
  for (const k of GROUPS)
    for (const f of now[k]) {
      const id = f.view.run.id;
      if (!group.has(id)) group.set(id, held && k === "finished" ? "live" : k);
      place(id);
      f.children.forEach((c) => place(c.run.id));
    }
  const groups: Groups = { answer: [], live: [], finished: [] };
  const at = (v: RunView) => order.get(v.run.id)!;
  for (const k of GROUPS) for (const f of now[k]) groups[group.get(f.view.run.id)!].push({ view: f.view, children: [...f.children].sort((a, b) => at(a) - at(b)) });
  for (const k of GROUPS) groups[k].sort((a, b) => at(a.view) - at(b.view));
  const ids = (g: Groups) => JSON.stringify(GROUPS.map((k) => g[k].map((f) => [f.view.run.id, f.children.map((c) => c.run.id)])));
  return { groups, places: { group, order }, moved: ids(groups) !== ids(now) };
}

/** How many runs need the owner's answer. */
export const needAnswer = (views: readonly RunView[]): number => views.filter((v) => v.run.status === "parked").length;
export const needAnswerWords = (n: number): string => `${n} need${n === 1 ? "s" : ""} your answer`;

/** "1 needs your answer · 2 running"; "Nothing running". */
export function summary(views: readonly RunView[]): string {
  const n = (s: RunStatus) => views.filter((v) => v.run.status === s).length;
  const parts = [
    n("parked") > 0 ? needAnswerWords(n("parked")) : "",
    n("running") > 0 ? `${n("running")} running` : "",
    n("queued") > 0 ? `${n("queued")} waiting` : "",
    n("paused") > 0 ? `${n("paused")} paused` : "",
  ].filter(Boolean);
  // The two that matter most: one line on a phone, so the header keeps its height as the counts change.
  return parts.length > 0 ? parts.slice(0, 2).join(" · ") : "Nothing running";
}
