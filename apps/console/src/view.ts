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

/** A seat's state in plain words, and the dot for it. */
export function seatState(seat: Seat | undefined, now: Date = new Date()): { status: Status; words: string } {
  if (!seat) return { status: "down", words: "Seat no longer registered" };
  const a: Availability = seat.availability;
  if (a.state === "offline") return { status: "down", words: `Seat offline: ${a.reason}` };
  if (a.state === "usage-limited") return { status: "off", words: `At its usage limit until ${clock(a.until, now)}` };
  if (!seat.connected) return { status: "off", words: "Seat not connected" };
  return { status: "idle", words: "Ready" };
}

export interface GroupOptions {
  /** The session streaming a reply in this console right now. */
  liveId?: string | undefined;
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
    const list = byMachine.get(s.machine) ?? [];
    list.push(s);
    byMachine.set(s.machine, list);
  }
  return [...byMachine].map(([machine, list]) => {
    const machineSeats = seats.filter((s) => s.machine === machine);
    const ready = machineSeats.filter((s) => s.connected && s.availability.state === "available").length;
    const rows: SessionRowData[] = list.map((s) => {
      const seat = seatById.get(s.seatId);
      const st = o.offline ? { status: "off" as Status, words: "Unknown: the hub is not answering" } : s.id === o.liveId ? { status: "live" as Status, words: "Replying" } : seatState(seat, now);
      return {
        id: s.id,
        agent: seat?.label ?? s.agent,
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
      machineStatus: o.offline ? "Unknown" : ready > 0 ? `${ready} seat${ready === 1 ? "" : "s"} connected` : "No seat connected",
      machineState: o.offline ? "off" : ready > 0 ? "live" : "off",
      sessions: rows,
    };
  });
}

export const NAMESPACE = /^[a-z0-9]+(-[a-z0-9]+)*(\/[a-z0-9]+(-[a-z0-9]+)*)*$/;
export const IDENTIFIER = /^[a-z0-9]+(-[a-z0-9]+)*$/;
