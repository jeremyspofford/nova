// Review 2 of PR #22 (hardening follow-up): a gap on the very first event is
// reported at once; only the device bound to a seat's machine may mark the
// seat usage-limited, online or not; a subscription (driven) seat is cloud.
import { describe, expect, it } from "vitest";
import type { SeatCommand, SeatOffer } from "@nova/contracts/schemas/seat-drive";
import { parseSeatsConfig } from "@nova/core/seats/config";
import { SeatRelay } from "@nova/core/seats/relay";
import { seatDriveValidators } from "@nova/shared/seat-drive-validator";

const offer = (state: SeatOffer["state"] = "available", until?: string): { offers: SeatOffer[]; running: string[] } => ({
  offers: [
    state === "usage-limited"
      ? { seatId: "claude-sub", agent: "claude-code", projects: ["nova"], state, until: until! }
      : { seatId: "claude-sub", agent: "claude-code", projects: ["nova"], state: "available" },
  ],
  running: [],
});

describe("SeatRelay review 2", () => {
  it("a gap on the very first event ends the turn at once, not after the first-event timeout", async () => {
    const relay = new SeatRelay({
      seats: [{ id: "claude-sub", agent: "claude-code", machine: "beelink" }],
      deviceName: async () => "beelink",
      validate: seatDriveValidators,
      pollWaitMs: 50,
      staleAfterMs: 5_000,
      firstEventMs: 3_000,
    });
    await relay.poll("dev-a", offer());
    const t0 = Date.now();
    const turn = relay.turn({ seatId: "claude-sub", project: "nova", prompt: "hi" });
    const r1 = await relay.poll("dev-a", offer());
    const start = r1.ok ? (r1.value.commands.find((c) => c.kind === "start-turn") as SeatCommand) : undefined;
    expect(start).toBeDefined();
    const answer = await relay.events("dev-a", { events: [{ turnId: start!.turnId, seq: 3, type: "text", text: "x" }] });
    expect(answer.ok && answer.value.stop).toContain(start!.turnId);
    const r = await turn;
    expect(Date.now() - t0).toBeLessThan(1_000);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.message).toMatch(/lost on the way/);
  });

  it("another paired device cannot mark a seat usage-limited while the seat's machine is offline", async () => {
    const limits: string[] = [];
    const names: Record<string, string> = { "dev-a": "beelink", "dev-x": "phone", "dev-b": "BeeLink" };
    let now = 1_000_000;
    const relay = new SeatRelay({
      seats: [{ id: "claude-sub", agent: "claude-code", machine: "beelink" }],
      deviceName: async (id) => names[id],
      validate: seatDriveValidators,
      pollWaitMs: 1,
      staleAfterMs: 100,
      now: () => now,
      onUsageLimit: (id) => limits.push(id),
    });
    await relay.poll("dev-a", offer());
    now += 10_000; // beelink goes quiet
    await relay.poll("dev-x", offer("usage-limited", "2099-01-01T00:00:00Z"));
    expect(limits).toEqual([]);
    expect(relay.status("claude-sub")?.state).toBe("not-connected");
    // While beelink is online, the other device still cannot.
    await relay.poll("dev-a", offer());
    await relay.poll("dev-x", offer("usage-limited", "2099-01-01T00:00:00Z"));
    expect(limits).toEqual([]);
    expect(relay.status("claude-sub")?.state).toBe("available");
    // The machine's own device can.
    await relay.poll("dev-a", offer("usage-limited", "2099-01-01T00:00:00Z"));
    expect(limits).toEqual(["claude-sub"]);
  });

  it("two online devices with the seat's machine name: neither may mark it", async () => {
    const limits: string[] = [];
    const names: Record<string, string> = { "dev-a": "beelink", "dev-b": "BeeLink" };
    const relay = new SeatRelay({
      seats: [{ id: "claude-sub", agent: "claude-code", machine: "beelink" }],
      deviceName: async (id) => names[id],
      validate: seatDriveValidators,
      pollWaitMs: 1,
      staleAfterMs: 10_000,
      onUsageLimit: (id) => limits.push(id),
    });
    await relay.poll("dev-a", offer());
    await relay.poll("dev-b", offer("usage-limited", "2099-01-01T00:00:00Z"));
    expect(limits).toEqual([]);
  });
});

describe("seat config review 2", () => {
  const base = { id: "claude-sub", label: "Claude", kind: "subscription", agent: "claude-code", machine: "beelink", account: "owner", models: ["m"], capabilities: ["chat"], costClass: "front", location: "cloud" };

  it("refuses location local for a subscription (driven) seat", () => {
    const problems: string[] = [];
    const o = parseSeatsConfig({ list: [{ ...base, location: "local" }] }, {}, problems);
    expect(problems).toContain("seats.list[0]: a subscription seat is driven through its agent's cloud service, so its location must be cloud");
    expect(o.seats).toEqual([]);
  });

  it("accepts a subscription seat with location cloud", () => {
    const problems: string[] = [];
    parseSeatsConfig({ list: [base] }, {}, problems);
    expect(problems).toEqual([]);
  });
});
