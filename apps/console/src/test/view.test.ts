import { describe, expect, it } from "vitest";
import { parseRoute, routeHash } from "../App.tsx";
import { anySeatConnected, clock, HIDDEN_MACHINE, seatLabelOf, seatState, sessionGroups } from "../view.ts";
import { hiddenSession, seats, session } from "./fixtures.ts";

describe("clock", () => {
  const now = new Date(2026, 11, 6, 12, 0);
  it("time only today, date and time otherwise", () => {
    expect(clock(new Date(2026, 11, 6, 9, 5).toISOString(), now)).toBe("09:05");
    expect(clock(new Date(2026, 11, 5, 22, 44).toISOString(), now)).toBe("Dec 5, 22:44");
    expect(clock(new Date(2025, 0, 2, 8, 0).toISOString(), now)).toBe("Jan 2 2025, 08:00");
  });
});

describe("seatState in plain words", () => {
  it("not connected, usage limited, ready", () => {
    expect(seatState(seats[0]).words).toBe("Seat not connected");
    expect(seatState(seats[1], new Date("2026-12-06T00:00:00Z")).words).toBe(`At its usage limit until ${clock("2027-01-01T00:00:00.000Z", new Date("2026-12-06T00:00:00Z"))}`);
    expect(seatState({ ...seats[0]!, connected: true })).toEqual({ status: "idle", words: "Ready" });
    expect(seatState(undefined).words).toBe("Seat no longer registered");
  });
});

describe("sessionGroups", () => {
  const s2 = { ...session, id: "s-2", machine: "dell", seatId: "local-qwen", agent: "ollama", createdAt: "2026-12-06T05:25:00.000Z" };
  it("groups by machine, newest first, with the seat's label as the agent", () => {
    const g = sessionGroups([session, s2], seats);
    expect(g.map((x) => x.machine)).toEqual(["dell", "beelink"]);
    expect(g[0]!.sessions[0]).toMatchObject({ id: "s-2", agent: "Qwen (local)", project: "general", status: "off", statusLabel: "Seat not connected" });
  });
  it("the session replying in this console is live", () => {
    expect(sessionGroups([session], seats, { live: new Set(["s-1"]) })[0]!.sessions[0]).toMatchObject({ status: "live", statusLabel: "Replying" });
  });
  it("a machine with a connected seat says so", () => {
    expect(sessionGroups([session], [{ ...seats[0]!, connected: true }])[0]).toMatchObject({ machineStatus: "1 seat connected", machineState: "live" });
  });
});

describe("hidden seats", () => {
  it("a session whose seat this device can't see is grouped apart, named in plain words, its state unknown", () => {
    const g = sessionGroups([session, hiddenSession], seats);
    const hidden = g.find((x) => x.machine === HIDDEN_MACHINE)!;
    expect(hidden).toMatchObject({ machineStatus: "Unknown", machineState: "off" });
    expect(hidden.sessions[0]).toMatchObject({ id: "s-h", agent: "A seat you can't see", status: "off", statusLabel: "Seat hidden from this device" });
    expect(seatLabelOf(hiddenSession, undefined)).toBe("A seat you can't see");
    expect(seatLabelOf(session, seats[0])).toBe("Claude (subscription)");
  });
});

describe("anySeatConnected", () => {
  it("is false for today's hub (no seat connected) and for no seats at all", () => {
    expect(anySeatConnected(seats)).toBe(false);
    expect(anySeatConnected([])).toBe(false);
    expect(anySeatConnected([{ ...seats[2]!, connected: true }])).toBe(true);
  });
});

describe("routes", () => {
  it("round-trip", () => {
    for (const r of [{ name: "sessions" }, { name: "new" }, { name: "session", id: "abc-1" }, { name: "seat", id: "abc-1" }] as const) {
      expect(parseRoute(routeHash(r))).toEqual(r);
    }
    expect(parseRoute("")).toEqual({ name: "sessions" });
  });
});
