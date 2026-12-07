// Issue #32, item 2: novad is killed mid-reply and restarted before the hub
// calls its machine offline. The new novad's polls keep the machine online and
// do not list the turn, so the relay ends it; but never one that is only
// starting, or whose events are still on the way.
import { describe, expect, it } from "vitest";
import type { SeatTurnStreamEvent } from "@nova/contracts/ports/seat-driver.port";
import { SeatRelay } from "@nova/core/seats/relay";
import { seatDriveValidators } from "@nova/shared/seat-drive-validator";

const OLD = "novad-aaaaaaaaaaaaaaaa";
const NEW = "novad-bbbbbbbbbbbbbbbb";

function rig() {
  const clock = { now: 1_000_000 };
  const relay = new SeatRelay({
    seats: [{ id: "claude-sub", agent: "claude-code", machine: "beelink" }],
    deviceName: async () => "beelink",
    validate: seatDriveValidators,
    pollWaitMs: 5,
    staleAfterMs: 600_000,
    lostAfterMs: 60_000,
    now: () => clock.now,
  });
  const poll = async (running: string[], instance?: string) => {
    const r = await relay.poll("dev-a", { offers: [{ seatId: "claude-sub", agent: "claude-code", projects: ["nova"], state: "available" }], running, ...(instance ? { instance } : {}) });
    if (!r.ok) throw r.error;
    return r.value.commands;
  };
  const start = async (instance?: string) => {
    await poll([], instance);
    const turn = relay.turn({ seatId: "claude-sub", project: "nova", prompt: "hi" });
    const id = (await poll([], instance)).find((c) => c.kind === "start-turn")!.turnId;
    return { id, turn };
  };
  const post = (id: string, seq: number, e: object) => relay.events("dev-a", { events: [{ turnId: id, seq, ...e }] });
  return { relay, clock, poll, start, post };
}
const rest = async (s: AsyncIterable<SeatTurnStreamEvent>) => {
  const out: SeatTurnStreamEvent[] = [];
  for await (const e of s) out.push(e);
  return out;
};
/** A turn whose reply has begun. */
async function replying(instance?: string) {
  const r = rig();
  const { id, turn } = await r.start(instance);
  await r.post(id, 0, { type: "started" });
  await r.post(id, 1, { type: "text", text: "Half a " });
  const t = await turn;
  if (!t.ok) throw t.error;
  return { ...r, id, events: rest(t.value) };
}

describe("novad restarted mid-turn", () => {
  it("ends the turn at once: the seat is free and the reply says why", async () => {
    const r = await replying(OLD);
    await r.poll([r.id], OLD);
    await r.poll([], NEW);
    expect(r.relay.isBusy("claude-sub")).toBe(false);
    const last = (await r.events).at(-1)!;
    expect(last.type === "error" && last.error.message).toMatch(/novad on the seat's machine was restarted before the reply finished/);
  });

  it("a novad that has just learnt to say which one it is was restarted too", async () => {
    const r = await replying();
    await r.poll([], NEW);
    expect(r.relay.isBusy("claude-sub")).toBe(false);
  });

  it("before the first event: ended too, once the old one had said it was running it", async () => {
    const r = rig();
    const { id, turn } = await r.start(OLD);
    await r.poll([id], OLD);
    await r.poll([], NEW);
    const t = await turn;
    expect(t.ok).toBe(false);
  });

  it("only starting (the old one never said it got it): the new one gets the start", async () => {
    const r = rig();
    const { id } = await r.start(OLD);
    expect(await r.poll([], NEW)).toEqual([expect.objectContaining({ kind: "start-turn", turnId: id })]);
    expect(r.relay.isBusy("claude-sub")).toBe(true);
  });

  it("a late poll of the old one ends nothing of the new one's", async () => {
    const r = await replying(OLD);
    await r.poll([], NEW);
    await r.events;
    const { id } = await r.start(NEW);
    await r.post(id, 0, { type: "started" });
    await r.poll([], OLD);
    await r.poll([id], NEW);
    expect(r.relay.isBusy("claude-sub")).toBe(true);
  });
});

describe("the same novad no longer lists a turn", () => {
  it("its events are still on the way: the reply arrives whole", async () => {
    const r = await replying(OLD);
    await r.poll([], OLD);
    r.clock.now += 40_000;
    await r.poll([], OLD);
    await r.post(r.id, 2, { type: "text", text: "reply." });
    r.clock.now += 40_000;
    await r.poll([], OLD);
    await r.post(r.id, 3, { type: "done", usage: { inputTokens: 1, outputTokens: 1 } });
    expect((await r.events).map((e) => e.type)).toEqual(["text", "text", "done"]);
  });

  it("and nothing of it comes for lostAfterMs: ended (a novad that does not say which one it is, restarted)", async () => {
    const r = await replying();
    await r.poll([]);
    r.clock.now += 59_000;
    await r.poll([]);
    expect(r.relay.isBusy("claude-sub")).toBe(true);
    r.clock.now += 2_000;
    await r.poll([]);
    expect(r.relay.isBusy("claude-sub")).toBe(false);
    expect((await r.events).at(-1)!.type).toBe("error");
  });

  it("a start it has not taken yet is never counted as lost", async () => {
    const r = rig();
    const { id } = await r.start(OLD);
    r.clock.now += 61_000;
    expect((await r.poll([], OLD)).map((c) => c.turnId)).toEqual([id]);
    expect(r.relay.isBusy("claude-sub")).toBe(true);
  });
});
