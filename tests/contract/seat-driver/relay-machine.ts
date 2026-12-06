// The scripted machine for the hub's relay: an in-process stand-in for novad
// that polls the relay, runs scripted turns and posts their events, the way
// novad does over the signed device routes (the routes themselves are tested
// end to end in tests/e2e/seat-driving.test.ts).

import { seatDriveValidators } from "@nova/shared/seat-drive-validator";
import type { SeatOffer, SeatTurnEvent } from "@nova/contracts/schemas/seat-drive";
import { SeatRelay } from "@nova/core/seats/relay";
import { waitFor } from "../wait.ts";
import { FIRST_EVENT_MS, QUIET_MS, type ScriptedMachine, type TurnScript } from "./suite.ts";

const DEVICE = "dev-beelink";

export async function relayWithScriptedMachine(): Promise<{ driver: SeatRelay; machine: ScriptedMachine }> {
  const logs: string[] = [];
  const relay = new SeatRelay({
    seats: [
      { id: "claude-sub", agent: "claude-code", machine: "beelink" },
      { id: "codex-sub", agent: "codex", machine: "beelink" },
    ],
    deviceName: async (id) => (id === DEVICE ? "Beelink" : undefined),
    validate: seatDriveValidators,
    pollWaitMs: 100,
    staleAfterMs: QUIET_MS,
    firstEventMs: FIRST_EVENT_MS,
    idleMs: 5_000,
    log: (l) => logs.push(l),
  });

  let offers: SeatOffer[] = [];
  let polls = 0;
  let quiet = false;
  let closed = false;
  const scripts = new Map<string, TurnScript>();
  const received: Array<{ turnId: string; seatId: string; project: string; prompt: string }> = [];
  const stopped: string[] = [];
  const running = new Map<string, { stop: () => void }>();
  const seen = new Set<string>();
  const poller = new AbortController();

  const post = async (events: SeatTurnEvent[]) => {
    if (quiet || closed) return;
    const r = await relay.events(DEVICE, { events });
    if (r.ok) for (const id of r.value.stop) running.get(id)?.stop();
  };

  async function runTurn(turnId: string, seatId: string): Promise<void> {
    const script = scripts.get(seatId) ?? { events: [{ type: "text", text: "Hello." }, { type: "done" }] };
    scripts.delete(seatId);
    let seq = 0;
    let stop = false;
    let wakeStop: () => void = () => {};
    const stopped$ = new Promise<void>((r) => (wakeStop = r));
    running.set(turnId, { stop: () => ((stop = true), wakeStop()) });
    try {
      if (!script.noStart) await post([{ turnId, seq: seq++, type: "started" }]); // as novad does once the CLI is spawned
      for (const e of script.events) {
        await new Promise((r) => setTimeout(r, 15));
        if (stop) break;
        if (e.type === "text") await post([{ turnId, seq: seq++, type: "text", text: e.text }]);
        else if (e.type === "done") await post([{ turnId, seq: seq++, type: "done", usage: { inputTokens: e.inputTokens ?? 10, outputTokens: e.outputTokens ?? 2, ...(e.model ? { model: e.model } : {}) } }]);
        else if (e.type === "usage-limited") await post([{ turnId, seq: seq++, type: "usage-limited", ...(e.untilMs !== undefined ? { until: new Date(e.untilMs).toISOString() } : {}) }]);
        else await post([{ turnId, seq: seq++, type: "failed", code: e.code }]);
      }
      if (script.quietAfter) quiet = true;
      if (script.hang && !stop) await stopped$;
      if (stop) await post([{ turnId, seq: seq++, type: "failed", code: "stopped" }]);
    } finally {
      running.delete(turnId);
    }
  }

  void (async () => {
    while (!closed) {
      if (quiet) {
        await new Promise((r) => setTimeout(r, 20));
        continue;
      }
      const r = await relay.poll(DEVICE, { offers, running: [...running.keys()] }, poller.signal);
      polls++;
      if (!r.ok) throw new Error(`the relay refused a valid poll: ${r.error.message}`);
      for (const c of r.value.commands) {
        if (c.kind === "stop-turn") {
          stopped.push(c.turnId);
          running.get(c.turnId)?.stop();
        } else if (!seen.has(c.turnId)) {
          seen.add(c.turnId);
          received.push({ turnId: c.turnId, seatId: c.seatId, project: c.project, prompt: c.prompt });
          void runTurn(c.turnId, c.seatId);
        }
      }
    }
  })();

  const machine: ScriptedMachine = {
    async offer(next) {
      offers = next;
      const at = polls;
      await waitFor("the relay to see the offer", () => polls > at + 1, 3000, 5);
    },
    script: (seatId, s) => void scripts.set(seatId, s),
    received,
    stopped,
    logs,
    async close() {
      closed = true;
      poller.abort();
      for (const r of running.values()) r.stop();
    },
  };
  return { driver: relay, machine };
}
