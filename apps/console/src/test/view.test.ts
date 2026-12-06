import { describe, expect, it } from "vitest";
import { parseRoute, routeHash } from "../App.tsx";
import { clock, seatState, sessionGroups } from "../view.ts";
import { seats, session } from "./fixtures.ts";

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
    expect(sessionGroups([session], seats, { liveId: "s-1" })[0]!.sessions[0]).toMatchObject({ status: "live", statusLabel: "Replying" });
  });
  it("a machine with a connected seat says so", () => {
    expect(sessionGroups([session], [{ ...seats[0]!, connected: true }])[0]).toMatchObject({ machineStatus: "1 seat connected", machineState: "live" });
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
