import { describe, expect, it } from "vitest";
import { recentSessions } from "../components/SessionList.tsx";
import type { SessionGroupData, SessionRowData } from "../components/SessionList.tsx";

const row = (id: string, updated: string): SessionRowData => ({
  id,
  agent: "Claude",
  project: "nova",
  title: id,
  namespace: "personal",
  status: "idle",
  meta: updated.slice(11),
  updated,
});

const groups: SessionGroupData[] = [
  { machine: "Dell XPS 8960", machineStatus: "Online", machineState: "live", sessions: [row("a", "2026-12-05T22:22"), row("b", "2026-12-05T22:51"), row("c", "2026-12-05T22:44")] },
  { machine: "Beelink", machineStatus: "Hub · online", machineState: "live", sessions: [row("d", "2026-12-05T22:47")] },
  { machine: "iPhone", machineStatus: "Online", machineState: "live", sessions: [] },
];

const ids = (gs: SessionGroupData[]) => gs.map((g) => [g.machine, g.sessions.map((s) => s.id)]);

describe("recentSessions (what the sidebar shows when only some fit)", () => {
  it("keeps the most recent, in their machine groups and original order", () => {
    expect(ids(recentSessions(groups, 2))).toEqual([
      ["Dell XPS 8960", ["b"]],
      ["Beelink", ["d"]],
    ]);
  });
  it("always keeps the selected session", () => {
    expect(ids(recentSessions(groups, 1, "a"))).toEqual([["Dell XPS 8960", ["a"]]]);
    expect(ids(recentSessions(groups, 2, "a"))).toEqual([["Dell XPS 8960", ["a", "b"]]]);
  });
  it("drops machines with nothing to show", () => {
    expect(recentSessions(groups, 10).map((g) => g.machine)).toEqual(["Dell XPS 8960", "Beelink"]);
    expect(recentSessions(groups, 0)).toEqual([]);
  });
});
