// Hub data as the design system's view data: session groups with live
// status, times, plain words for seats.

import type { SessionGroupData, SessionRowData, Status } from "@nova/design-system";
import type { Availability, Seat, Session } from "./wire.ts";

const pad = (n: number) => String(n).padStart(2, "0");
const sameDay = (a: Date, b: Date) => a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "09:41" today; "Dec 5, 09:41" on another day; with the year when it is another year. Local time, 24-hour. */
export function clock(iso: string, now: Date = new Date()): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  if (sameDay(d, now)) return hm;
  const day = `${MONTHS[d.getMonth()]} ${d.getDate()}`;
  return d.getFullYear() === now.getFullYear() ? `${day}, ${hm}` : `${day} ${d.getFullYear()}, ${hm}`;
}

/** Shorter, for list metadata: "09:41" today, "Dec 5" otherwise. */
export function shortWhen(iso: string, now: Date = new Date()): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return sameDay(d, now) ? `${pad(d.getHours())}:${pad(d.getMinutes())}` : `${MONTHS[d.getMonth()]} ${d.getDate()}`;
}

export const KIND_WORDS: Record<Seat["kind"], string> = { subscription: "Subscription", api: "API (metered)", local: "Local model" };

/** The times in the hub's own words ("2027-01-01 09:30 UTC"), as this device's time, like every other time shown. */
export function localTimes(text: string, now: Date = new Date()): string {
  return text.replace(/\b(\d{4}-\d\d-\d\d)[ T](\d\d:\d\d)(?: UTC|:\d\d(?:\.\d+)?Z)/g, (said, day: string, time: string) => {
    const iso = `${day}T${time}:00Z`;
    return Number.isNaN(new Date(iso).getTime()) ? said : clock(iso, now);
  });
}

/** What can be said of a seat while the hub is down. */
const HUB_DOWN: { status: Status; words: string } = { status: "off", words: "Unknown: the hub is not answering" };

/** A seat's state in plain words, and the dot for it. `offline`: the hub is not answering, so it is not known. */
export function seatState(seat: Seat | undefined, now: Date = new Date(), offline = false): { status: Status; words: string } {
  if (offline) return HUB_DOWN;
  if (!seat) return { status: "down", words: "Seat no longer registered" };
  const a: Availability = seat.availability;
  if (a.state === "offline") return { status: "down", words: `Seat offline: ${a.reason}` };
  if (a.state === "usage-limited") return { status: "off", words: `At its usage limit until ${clock(a.until, now)}` };
  if (!seat.connected) return { status: "off", words: "Seat not connected" };
  if (seat.busy) return { status: "live", words: "Busy answering a message" };
  return { status: "idle", words: "Ready" };
}

/**
 * The seats, with those busy that are answering a session in `live` (a reply
 * being written right now): known here before the hub's next answer. A
 * subscription seat takes one message at a time.
 */
export function withBusy(seats: readonly Seat[], sessions: readonly Session[], live: ReadonlySet<string>): Seat[] {
  const on = new Set(sessions.filter((s) => live.has(s.id)).map((s) => s.seatId));
  return seats.map((s) => (s.kind === "subscription" && on.has(s.id) ? { ...s, busy: true } : s));
}

/** Words for a seat this device may not see (the hub leaves its fields out). */
export const HIDDEN_SEAT_WORDS = "A seat you can't see";
/** The group for sessions whose machine is hidden with their seat. */
export const HIDDEN_MACHINE = "Machines you can't see";

/** How a session's seat is named: its label, its agent, or plain words when the seat is hidden. */
export function seatLabelOf(session: Session, seat: Seat | undefined): string {
  if (session.seatHidden || session.seatId === undefined) return HIDDEN_SEAT_WORDS;
  return seat?.label ?? session.agent ?? session.seatId;
}

/** A session's seat state; a hidden seat's state is not known to this device. */
export function sessionSeatState(session: Session, seat: Seat | undefined, now: Date = new Date(), offline = false): { status: Status; words: string } {
  if (session.seatHidden || session.seatId === undefined) return { status: "off", words: "Seat hidden from this device" };
  return seatState(seat, now, offline);
}

/** Whether any seat the hub shows this device has a model connected. */
export const anySeatConnected = (seats: readonly Seat[]): boolean => seats.some((s) => s.connected);

export interface GroupOptions {
  /** The sessions streaming a reply in this console right now. */
  live?: ReadonlySet<string>;
  /** The hub is not answering: nothing is known to be running. */
  offline?: boolean;
  now?: Date;
}

/** Sessions grouped machine -> agent -> project, newest first within a machine; machines in order of their newest session. */
export function sessionGroups(sessions: readonly Session[], seats: readonly Seat[], o: GroupOptions = {}): SessionGroupData[] {
  const now = o.now ?? new Date();
  const seatById = new Map(seats.map((s) => [s.id, s]));
  const byMachine = new Map<string, Session[]>();
  for (const s of [...sessions].sort((a, b) => b.createdAt.localeCompare(a.createdAt))) {
    const machine = s.seatHidden || s.machine === undefined ? HIDDEN_MACHINE : s.machine;
    const list = byMachine.get(machine) ?? [];
    list.push(s);
    byMachine.set(machine, list);
  }
  return [...byMachine].map(([machine, list]) => {
    const hidden = machine === HIDDEN_MACHINE;
    const machineSeats = hidden ? [] : seats.filter((s) => s.machine === machine);
    const ready = machineSeats.filter((s) => s.connected && s.availability.state === "available").length;
    const rows: SessionRowData[] = list.map((s) => {
      const seat = s.seatId !== undefined ? seatById.get(s.seatId) : undefined;
      const st = o.offline ? HUB_DOWN : o.live?.has(s.id) ? { status: "live" as Status, words: "Replying" } : sessionSeatState(s, seat, now);
      return {
        id: s.id,
        agent: seatLabelOf(s, seat),
        project: s.project,
        title: s.namespace,
        namespace: s.namespace,
        status: st.status,
        statusLabel: st.words,
        meta: shortWhen(s.createdAt, now),
        updated: s.createdAt,
      };
    });
    return {
      machine,
      machineStatus: o.offline || hidden ? "Unknown" : ready > 0 ? `${ready} seat${ready === 1 ? "" : "s"} connected` : "No seat connected",
      machineState: o.offline || hidden ? "off" : ready > 0 ? "live" : "off",
      sessions: rows,
    };
  });
}

export const NAMESPACE = /^[a-z0-9]+(-[a-z0-9]+)*(\/[a-z0-9]+(-[a-z0-9]+)*)*$/;
export const IDENTIFIER = /^[a-z0-9]+(-[a-z0-9]+)*$/;
