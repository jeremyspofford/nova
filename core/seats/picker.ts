// The seat picker (#10): "Nova picks the seat and says why; user can
// override." Pure: given the seats, their availability, the Default Seat and
// the namespace policy, it returns the seat plus a plain-words reason and
// every seat it looked at.
//
// It is given only the seats the viewer may see (SeatRegistry.pick filters
// them first), so no reason, list or override answer it writes can name a
// seat outside the viewer's view; a hidden Default Seat is not mentioned, and
// an override of a seat the viewer cannot see reads as no such seat. Values
// the caller sent (a machine, a task kind, a seat id) are named back only
// when they match a seat the viewer can see.
//
// Rules, in order:
// 1. Hard rules a seat must pass to take the work at all:
//    - a local-only namespace never goes to a cloud seat (#12), nor does
//      work that has used a local-only scope (a local-only session);
//    - a seat the hub has no connection to cannot answer ("not connected yet");
//      Nova never picks a pretend seat;
//    - a seat that is usage-limited or offline cannot answer now;
//    - a metered seat whose budget cap is used up cannot be charged
//      (only when the gateway has reported the budget; caps are enforced by
//      the gateway either way);
//    - when a machine is asked for, only that machine's seats.
// 2. The owner's override wins if it passes the hard rules (it may be a seat
//    not set up for this kind of task: his call, noted in the reason). If it
//    fails one, it is refused and the reason says which rule.
// 3. Otherwise the owner's Default Seat, if it passes and is set up for the task.
// 4. Otherwise the first seat in the owner's order that passes and is set up
//    for the task.

import type { Namespace } from "@nova/contracts/schemas/common";
import { isMetered, type BudgetState, type ConsideredSeat, type OverrideOutcome, type PickRequest, type PickResult, type Seat, type SeatAvailability } from "./seat.ts";

export interface PickContext {
  /** In the owner's order of preference: only the seats the viewer may see. */
  seats: readonly Seat[];
  availability: (seatId: string) => SeatAvailability;
  /** Undefined when there is none, or the viewer may not see it. */
  defaultSeatId: string | undefined;
  /** A Default Seat is set but the viewer may not see it: it is not mentioned. */
  defaultSeatHidden?: boolean;
  /** Some registered seats are not in `seats` (the viewer may not see them). */
  someHidden?: boolean;
  localOnly: (namespace: Namespace) => boolean;
  /** Whether something actually serves the seat (a provider is connected). */
  connected: (seat: Seat) => boolean;
  /** Why a seat is not connected, in plain words, when more is known than "not connected yet". */
  whyNotConnected?: (seat: Seat) => string | undefined;
  /** Whether the seat is on a turn now. Said in the reasons; it stops no pick (it is free again soon). */
  busy?: (seat: Seat) => boolean;
}

/** "2027-01-01 09:30 UTC" */
export function plainTime(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : `${d.toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

const dollars = (cents: number): string => `$${(cents / 100).toFixed(2).replace(/\.00$/, "")}`;

/** Why the seat cannot take the work at all, or undefined if it can. */
function hardBlock(seat: Seat, req: PickRequest, ctx: PickContext): string | undefined {
  if (req.machine !== undefined && seat.machine !== req.machine) {
    return ctx.seats.some((s) => s.machine === req.machine) ? `it is on ${seat.machine}, not ${req.machine}` : "it is not on the machine you asked for";
  }
  if (seat.location === "cloud" && ctx.localOnly(req.namespace)) {
    return `${req.namespace} is set local-only and ${seat.label} runs in the cloud; a local-only namespace never goes to a cloud seat`;
  }
  if (seat.location === "cloud" && req.localOnly === true) {
    return `this session has used local-only content and ${seat.label} runs in the cloud; it never goes to a cloud seat`;
  }
  if (!ctx.connected(seat)) {
    const why = ctx.whyNotConnected?.(seat);
    return why ? `it is not connected: ${why}` : "it is not connected yet";
  }
  const a = ctx.availability(seat.id);
  if (a.state === "usage-limited") return `it hit its usage limit and is free again at ${plainTime(a.until)}`;
  if (a.state === "offline") return `it is offline (${a.reason})`;
  if (isMetered(seat) && req.budget !== undefined) return budgetBlock(seat, req.budget, req.task.pace ?? "interactive");
  return undefined;
}

function budgetBlock(seat: Seat, budget: BudgetState, pace: "interactive" | "background"): string | undefined {
  const line = budget.classes[seat.costClass];
  if (line && line.spentCents >= line.limitCents) return `the ${seat.costClass} budget is used up (${dollars(line.spentCents)} of ${dollars(line.limitCents)} this month)`;
  if (budget.global && budget.global.spentCents >= budget.global.limitCents) {
    return `the monthly budget is used up (${dollars(budget.global.spentCents)} of ${dollars(budget.global.limitCents)})`;
  }
  const bg = budget.backgroundToday;
  if (pace === "background" && bg && bg.spentCents >= bg.limitCents) return `background work is paced and today's ${dollars(bg.limitCents)} is spent`;
  return undefined;
}

const fits = (seat: Seat, kind: string): boolean => seat.capabilities.includes(kind);

/** At most this many seats are named in a reason that lists skipped seats; the rest are counted. */
export const MAX_SEATS_IN_REASON = 8;

export function pickSeat(ctx: PickContext, req: PickRequest): PickResult {
  // The task kind is named back only when a seat the viewer can see knows it.
  const kindWords = ctx.seats.some((s) => fits(s, req.task.kind)) ? `${req.task.kind} work` : "that kind of work";
  const blocks = new Map<string, string | undefined>(ctx.seats.map((s) => [s.id, hardBlock(s, req, ctx)]));
  const usable = (s: Seat) => blocks.get(s.id) === undefined && fits(s, req.task.kind);
  const byId = (id: string | undefined) => ctx.seats.find((s) => s.id === id);
  const defaultSeat = byId(ctx.defaultSeatId);
  const busy = (s: Seat) => ctx.busy?.(s) === true;
  const busyNow = (s: Seat) => (busy(s) && req.kept !== true ? " It is busy answering a message right now." : "");

  let chosen: Seat | null = null;
  let why = "";
  let override: OverrideOutcome | undefined;

  if (req.override !== undefined) {
    const asked = byId(req.override);
    if (!asked) {
      override = { honoured: false, reason: "There is no seat by that name." };
    } else if (blocks.get(asked.id) !== undefined) {
      override = { seatId: asked.id, honoured: false, reason: `You asked for ${asked.label}, but ${blocks.get(asked.id)}.` };
    } else {
      chosen = asked;
      const note = fits(asked, req.task.kind) ? "" : ` It is not set up for ${kindWords}; using it because you asked.`;
      why = `${asked.label} on ${asked.machine}: you chose it.${note}${busyNow(asked)}`;
      override = { seatId: asked.id, honoured: true, reason: `You chose ${asked.label}.${note}${busyNow(asked)}` };
    }
  }

  if (chosen === null && defaultSeat && usable(defaultSeat)) {
    chosen = defaultSeat;
    why = `${defaultSeat.label} on ${defaultSeat.machine}: it is your Default Seat${busy(defaultSeat) ? "" : " and it is free to take this"}.${busyNow(defaultSeat)}`;
  }

  if (chosen === null) {
    const next = ctx.seats.find(usable);
    if (next) {
      chosen = next;
      const defaultWhy = !defaultSeat
        ? ctx.defaultSeatHidden
          ? ""
          : "You have no Default Seat set"
        : defaultSeat.id === override?.seatId && !override.honoured
          ? ""
          : blocks.get(defaultSeat.id) !== undefined
            ? `Your Default Seat ${defaultSeat.label} can't take this: ${blocks.get(defaultSeat.id)}`
            : `Your Default Seat ${defaultSeat.label} is not set up for ${kindWords}`;
      why = `${next.label} on ${next.machine}: ${defaultWhy ? `${defaultWhy}. ` : ""}${next.label} is the first seat in your order that can.${busyNow(next)}`;
    }
  }

  const considered: ConsideredSeat[] = ctx.seats.map((s) => {
    if (chosen && s.id === chosen.id) return { seatId: s.id, verdict: "chosen", reason: why };
    const block = blocks.get(s.id);
    if (block !== undefined) return { seatId: s.id, verdict: "skipped", reason: `Skipped: ${block}.` };
    if (!fits(s, req.task.kind)) return { seatId: s.id, verdict: "skipped", reason: `Skipped: it is not set up for ${kindWords}.` };
    return { seatId: s.id, verdict: "eligible", reason: `Could take this; another seat comes first.${busyNow(s)}` };
  });

  let reason: string;
  if (chosen === null) {
    const skipped = considered.map((c) => `${byId(c.seatId)?.label ?? c.seatId}: ${c.reason.replace(/^Skipped: /, "")}`);
    const named = skipped.slice(0, MAX_SEATS_IN_REASON);
    const more = skipped.length - named.length;
    const lead = ctx.seats.length > 0 && !ctx.seats.some((s) => ctx.connected(s)) ? "No model seat is connected yet, so nothing can answer." : "No seat can take this right now.";
    reason = `${lead} ${skipped.length === 0 ? (ctx.someHidden ? "No seat that can work here is registered." : "No seats are registered.") : `${named.join(" ")}${more > 0 ? ` ... and ${more} more seat${more === 1 ? "" : "s"} that cannot take it either.` : ""}`}`;
  } else {
    reason = why;
  }
  if (override && !override.honoured) reason = `${override.reason} ${chosen ? `Using ${chosen.label} instead. ${reason}` : reason}`;

  return { chosen, reason, considered, ...(override ? { override } : {}) };
}
