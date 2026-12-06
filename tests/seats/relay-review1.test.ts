// SeatRelay, review 1 of PR #22: a sequence gap ends the turn with an error
// (never a complete reply); novad's "started" event counts as the first
// event, and the messages say what really happened; a turn the hub gives up
// on is forgotten.
import { afterEach, describe, expect, it } from "vitest";
import type { SeatTurnStreamEvent } from "@nova/contracts/ports/seat-driver.port";
import type { SeatCommand, SeatTurnEvent } from "@nova/contracts/schemas/seat-drive";
import { SeatRelay } from "@nova/core/seats/relay";
import { seatDriveValidators } from "@nova/shared/seat-drive-validator";
import { waitFor } from "../contract/wait.ts";

const DEVICE = "dev-beelink";

function setup(opts: { firstEventMs?: number; idleMs?: number; staleAfterMs?: number } = {}) {
  const relay = new SeatRelay({
    seats: [{ id: "claude-sub", agent: "claude-code", machine: "beelink" }],
    deviceName: async () => "beelink",
    validate: seatDriveValidators,
    pollWaitMs: 50,
    staleAfterMs: opts.staleAfterMs ?? 400,
    firstEventMs: opts.firstEventMs ?? 300,
    idleMs: opts.idleMs ?? 2_000,
  });
  const commands: SeatCommand[] = [];
  let closed = false;
  const poller = new AbortController();
  void (async () => {
    while (!closed) {
      const r = await relay.poll(DEVICE, { offers: [{ seatId: "claude-sub", agent: "claude-code", projects: ["nova"], state: "available" }], running: [] }, poller.signal);
      if (r.ok) commands.push(...r.value.commands);
      await new Promise((res) => setTimeout(res, 10)); // a pending start comes back at once: do not spin
    }
  })();
  const close = () => {
    closed = true;
    poller.abort();
  };
  const started = async () => (await waitFor("a start", () => commands.find((c) => c.kind === "start-turn"))).turnId;
  const post = async (events: SeatTurnEvent[]) => relay.events(DEVICE, { events });
  return { relay, commands, close, started, post };
}

let cleanup: (() => void) | undefined;
afterEach(() => cleanup?.());

async function drain(s: AsyncIterable<SeatTurnStreamEvent>): Promise<SeatTurnStreamEvent[]> {
  const out: SeatTurnStreamEvent[] = [];
  for await (const e of s) out.push(e);
  return out;
}

describe("SeatRelay review 1", () => {
  it("ends a turn with an error on a sequence gap, never a complete reply", async () => {
    const m = setup();
    cleanup = m.close;
    await waitFor("the offer", () => m.relay.isConnected("claude-sub"));
    const turn = m.relay.turn({ seatId: "claude-sub", project: "nova", prompt: "hi" });
    const id = await m.started();
    await m.post([{ turnId: id, seq: 0, type: "started" }, { turnId: id, seq: 1, type: "text", text: "Hello " }]);
    const r = await turn;
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    // seq 2 was lost on the way; 3 and the end arrive.
    const answer = await m.post([{ turnId: id, seq: 3, type: "text", text: "world." }, { turnId: id, seq: 4, type: "done", usage: { inputTokens: 1, outputTokens: 1 } }]);
    const events = await drain(r.value);
    expect(events.map((e) => e.type)).toEqual(["text", "error"]);
    const last = events.at(-1)!;
    expect(last.type === "error" && last.error.message).toMatch(/lost/);
    expect(answer.ok && answer.value.stop).toContain(id);
  });

  it("counts started as the first event, then waits for the reply with the idle limit", async () => {
    const m = setup({ firstEventMs: 200, idleMs: 3_000 });
    cleanup = m.close;
    await waitFor("the offer", () => m.relay.isConnected("claude-sub"));
    const turn = m.relay.turn({ seatId: "claude-sub", project: "nova", prompt: "hi" });
    const id = await m.started();
    await m.post([{ turnId: id, seq: 0, type: "started" }]);
    // The reply comes well after the first-event limit: the CLI took a while to think.
    await new Promise((r) => setTimeout(r, 400));
    await m.post([{ turnId: id, seq: 1, type: "text", text: "Hi." }, { turnId: id, seq: 2, type: "done", usage: { inputTokens: 1, outputTokens: 1 } }]);
    const r = await turn;
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect((await drain(r.value)).map((e) => e.type)).toEqual(["text", "done"]);
  });

  it("says the machine started the turn when only started came, and did not start it when nothing came", async () => {
    const m = setup({ firstEventMs: 200, idleMs: 300 });
    cleanup = m.close;
    await waitFor("the offer", () => m.relay.isConnected("claude-sub"));
    const turn = m.relay.turn({ seatId: "claude-sub", project: "nova", prompt: "hi" });
    const id = await m.started();
    await m.post([{ turnId: id, seq: 0, type: "started" }]);
    const r = await turn;
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.message).toMatch(/started the turn but/);

    m.commands.length = 0;
    const second = await m.relay.turn({ seatId: "claude-sub", project: "nova", prompt: "hi" });
    expect(second.ok).toBe(false);
    if (!second.ok) expect(second.error.message).toMatch(/did not start the turn in time/);
  });

  it("forgets a turn it gave up on (timeout, stopped, quiet)", async () => {
    const m = setup({ firstEventMs: 100, staleAfterMs: 200 });
    cleanup = m.close;
    await waitFor("the offer", () => m.relay.isConnected("claude-sub"));
    const r = await m.relay.turn({ seatId: "claude-sub", project: "nova", prompt: "hi" });
    expect(r.ok).toBe(false);
    const aborted = new AbortController();
    const t2 = m.relay.turn({ seatId: "claude-sub", project: "nova", prompt: "hi", signal: aborted.signal });
    aborted.abort();
    expect((await t2).ok).toBe(false);
    await waitFor("the relay to forget its turns", () => m.relay.trackedTurns() === 0, 3_000);
  });
});
