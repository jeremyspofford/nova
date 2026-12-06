// Contract suite for contracts/ports/seat-driver.port.ts. Every seat driver
// runs these identical cases against a scripted machine: a stand-in for the
// machine that holds the seats (for the hub's relay, a fake novad that polls
// and posts events in-process; for a future direct driver, a fake CLI host).
//
//   seatDriverContract("relay", () => relayWithScriptedMachine());
//
// The driver must know two seats: "claude-sub" (agent claude-code) and
// "codex-sub" (agent codex), both on the machine named "beelink", and use
// short limits: the first event within FIRST_EVENT_MS, and a machine silent
// for QUIET_MS is gone.
//
// The cases are also exported one by one (seatDriverCases), so
// broken-variants.test.ts can prove the suite fails a driver that breaks a
// guarantee.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { NovaError, NovaRateLimitedError } from "@nova/contracts/errors/errors";
import type { SeatDriverPort, SeatTurnStreamEvent } from "@nova/contracts/ports/seat-driver.port";
import type { SeatOffer, SeatTurnEvent } from "@nova/contracts/schemas/seat-drive";
import { waitFor } from "../wait.ts";

export const FIRST_EVENT_MS = 600;
export const QUIET_MS = 400;

/** What the scripted machine does on a seat's next turn. */
export interface TurnScript {
  /** In order, a few milliseconds apart. A script without a terminal event (and no hang) just stops talking. */
  events: Array<
    | { type: "text"; text: string }
    | { type: "done"; inputTokens?: number; outputTokens?: number; model?: string }
    | { type: "usage-limited"; untilMs?: number }
    | { type: "failed"; code: Extract<SeatTurnEvent, { type: "failed" }>["code"] }
  >;
  /** The machine never reports the turn as started (no "started" event: the CLI was never spawned). */
  noStart?: boolean;
  /** After its events, wait until stopped (then report "stopped"). */
  hang?: boolean;
  /** Go quiet (stop polling and posting) after its events. */
  quietAfter?: boolean;
}

export interface ScriptedMachine {
  /** The seats the machine offers from now on (replaces the list); resolves once the driver has seen it. */
  offer(offers: SeatOffer[]): Promise<void>;
  /** What the seat's next turn does (default: one text piece, then done). */
  script(seatId: string, script: TurnScript): void;
  /** Every turn the machine was asked to start. */
  readonly received: ReadonlyArray<{ turnId: string; seatId: string; project: string; prompt: string }>;
  /** Every turn the machine was asked to stop. */
  readonly stopped: readonly string[];
  /** Everything the driver logged. */
  readonly logs: readonly string[];
  close(): Promise<void>;
}

export type DriverFactory = () => Promise<{ driver: SeatDriverPort; machine: ScriptedMachine }>;

export interface CaseEnv {
  driver: SeatDriverPort;
  machine: ScriptedMachine;
}

export interface ContractCase {
  name: string;
  run: (env: CaseEnv) => Promise<void>;
}

const CLAUDE: SeatOffer = { seatId: "claude-sub", agent: "claude-code", projects: ["general", "nova"], state: "available" };
const PROMPT = "Owner: what is on my calendar for the dentist on Thursday? secret-prompt-7f3a";

async function drain(stream: AsyncIterable<SeatTurnStreamEvent> | Iterable<SeatTurnStreamEvent>): Promise<SeatTurnStreamEvent[]> {
  const out: SeatTurnStreamEvent[] = [];
  for await (const e of stream) out.push(e);
  return out;
}

const status = async (driver: SeatDriverPort, seatId: string) => {
  const r = await driver.seats();
  expect(r.ok).toBe(true);
  return r.ok ? r.value.find((s) => s.seatId === seatId) : undefined;
};

/** One terminal event, last; only text before it. */
function expectOneTerminal(events: SeatTurnStreamEvent[]): SeatTurnStreamEvent {
  expect(events.length).toBeGreaterThan(0);
  const last = events.at(-1)!;
  expect(last.type === "done" || last.type === "error").toBe(true);
  for (const e of events.slice(0, -1)) expect(e.type).toBe("text");
  return last;
}

export const seatDriverCases: ContractCase[] = [
  {
    name: "a seat no machine offers is not connected; once offered it is available with its projects",
    run: async ({ driver, machine }) => {
      expect(await status(driver, "claude-sub")).toMatchObject({ state: "not-connected", problem: "not-offered" });
      await machine.offer([CLAUDE]);
      expect(await status(driver, "claude-sub")).toEqual({ seatId: "claude-sub", state: "available", projects: ["general", "nova"] });
      expect(await status(driver, "codex-sub")).toMatchObject({ state: "not-connected", problem: "not-offered" });
    },
  },
  {
    name: "an offer for another agent kind does not connect the seat",
    run: async ({ driver, machine }) => {
      await machine.offer([{ ...CLAUDE, agent: "codex" }]);
      expect(await status(driver, "claude-sub")).toMatchObject({ state: "not-connected", problem: "agent-mismatch" });
      const r = await driver.turn({ seatId: "claude-sub", project: "nova", prompt: PROMPT });
      expect(r.ok).toBe(false);
      expect(!r.ok && r.error.code).toBe("unavailable");
      expect(machine.received).toEqual([]);
    },
  },
  {
    name: "a turn streams the reply: text pieces, then exactly one done with usage",
    run: async ({ driver, machine }) => {
      await machine.offer([CLAUDE]);
      machine.script("claude-sub", { events: [{ type: "text", text: "You have " }, { type: "text", text: "nothing on Thursday." }, { type: "done", inputTokens: 120, outputTokens: 9 }] });
      const r = await driver.turn({ seatId: "claude-sub", project: "nova", prompt: PROMPT });
      expect(r.ok).toBe(true);
      const events = await drain(r.ok ? r.value : []);
      const last = expectOneTerminal(events);
      expect(events.filter((e) => e.type === "text").map((e) => (e as { text: string }).text).join("")).toBe("You have nothing on Thursday.");
      expect(last).toMatchObject({ type: "done", usage: { inputTokens: 120, outputTokens: 9 } });
      expect(machine.received).toHaveLength(1);
      expect(machine.received[0]).toMatchObject({ seatId: "claude-sub", project: "nova", prompt: PROMPT });
    },
  },
  {
    name: "an unknown seat is not-found and nothing runs",
    run: async ({ driver, machine }) => {
      await machine.offer([CLAUDE]);
      const r = await driver.turn({ seatId: "gpt-sub", project: "nova", prompt: PROMPT });
      expect(!r.ok && r.error.code).toBe("not-found");
      expect(machine.received).toEqual([]);
    },
  },
  {
    name: "a project the machine does not allow is permission-denied and nothing runs",
    run: async ({ driver, machine }) => {
      await machine.offer([CLAUDE]);
      const r = await driver.turn({ seatId: "claude-sub", project: "taxes", prompt: PROMPT });
      expect(!r.ok && r.error.code).toBe("permission-denied");
      expect(machine.received).toEqual([]);
    },
  },
  {
    name: "a seat its machine reports unavailable says why as a code, and a turn is unavailable",
    run: async ({ driver, machine }) => {
      await machine.offer([{ seatId: "claude-sub", agent: "claude-code", projects: ["nova"], state: "unavailable", problem: "cli-missing" }]);
      expect(await status(driver, "claude-sub")).toMatchObject({ state: "unavailable", problem: "cli-missing" });
      const r = await driver.turn({ seatId: "claude-sub", project: "nova", prompt: PROMPT });
      expect(!r.ok && r.error.code).toBe("unavailable");
      expect(machine.received).toEqual([]);
    },
  },
  {
    name: "a usage limit before any text is rate-limited with retryAfterMs, and the seat stays usage-limited",
    run: async ({ driver, machine }) => {
      await machine.offer([CLAUDE]);
      const until = Date.now() + 3_600_000;
      machine.script("claude-sub", { events: [{ type: "usage-limited", untilMs: until }] });
      const r = await driver.turn({ seatId: "claude-sub", project: "nova", prompt: PROMPT });
      expect(r.ok).toBe(false);
      const e = !r.ok ? r.error : undefined;
      expect(e).toBeInstanceOf(NovaRateLimitedError);
      expect((e as NovaRateLimitedError).retryAfterMs).toBeGreaterThan(3_500_000);
      expect((e as NovaRateLimitedError).retryAfterMs).toBeLessThanOrEqual(3_600_000);
      const s = await status(driver, "claude-sub");
      expect(s?.state).toBe("usage-limited");
      expect(Math.abs(new Date((s as { until: string }).until).getTime() - until)).toBeLessThan(1000);
      const again = await driver.turn({ seatId: "claude-sub", project: "nova", prompt: PROMPT });
      expect(!again.ok && again.error.code).toBe("rate-limited");
      expect(machine.received).toHaveLength(1);
    },
  },
  {
    name: "a usage limit part-way ends the stream with one rate-limited error",
    run: async ({ driver, machine }) => {
      await machine.offer([CLAUDE]);
      machine.script("claude-sub", { events: [{ type: "text", text: "Let me look" }, { type: "usage-limited", untilMs: Date.now() + 600_000 }] });
      const r = await driver.turn({ seatId: "claude-sub", project: "nova", prompt: PROMPT });
      expect(r.ok).toBe(true);
      const events = await drain(r.ok ? r.value : []);
      const last = expectOneTerminal(events);
      expect(last.type).toBe("error");
      expect((last as { error: NovaError }).error.code).toBe("rate-limited");
      expect((await status(driver, "claude-sub"))?.state).toBe("usage-limited");
    },
  },
  {
    name: "a turn the machine refuses is permission-denied; one whose CLI fails is unavailable",
    run: async ({ driver, machine }) => {
      await machine.offer([CLAUDE]);
      machine.script("claude-sub", { events: [{ type: "failed", code: "refused" }] });
      const a = await driver.turn({ seatId: "claude-sub", project: "nova", prompt: PROMPT });
      expect(!a.ok && a.error.code).toBe("permission-denied");
      machine.script("claude-sub", { events: [{ type: "failed", code: "not-signed-in" }] });
      const b = await driver.turn({ seatId: "claude-sub", project: "nova", prompt: PROMPT });
      expect(!b.ok && b.error.code).toBe("unavailable");
    },
  },
  {
    name: "a second turn on a seat while one runs is unavailable (busy)",
    run: async ({ driver, machine }) => {
      await machine.offer([CLAUDE]);
      const stop = new AbortController();
      machine.script("claude-sub", { events: [{ type: "text", text: "working" }], hang: true });
      const first = await driver.turn({ seatId: "claude-sub", project: "nova", prompt: PROMPT, signal: stop.signal });
      expect(first.ok).toBe(true);
      const second = await driver.turn({ seatId: "claude-sub", project: "nova", prompt: PROMPT });
      expect(!second.ok && second.error.code).toBe("unavailable");
      stop.abort();
      if (first.ok) await drain(first.value);
    },
  },
  {
    name: "aborting the signal ends the stream with one error and tells the machine to stop",
    run: async ({ driver, machine }) => {
      await machine.offer([CLAUDE]);
      machine.script("claude-sub", { events: [{ type: "text", text: "Thinking" }], hang: true });
      const stop = new AbortController();
      const r = await driver.turn({ seatId: "claude-sub", project: "nova", prompt: PROMPT, signal: stop.signal });
      expect(r.ok).toBe(true);
      const events: SeatTurnStreamEvent[] = [];
      const reading = (async () => {
        for await (const e of r.ok ? r.value : []) {
          events.push(e);
          if (e.type === "text") stop.abort();
        }
      })();
      await reading;
      const last = expectOneTerminal(events);
      expect(last.type).toBe("error");
      const turnId = machine.received[0]!.turnId;
      await waitFor("the machine told to stop the turn", () => machine.stopped.includes(turnId), 3000);
    },
  },
  {
    name: "a machine that goes quiet part-way ends the stream with an error, never a hang",
    run: async ({ driver, machine }) => {
      await machine.offer([CLAUDE]);
      machine.script("claude-sub", { events: [{ type: "text", text: "Half" }], quietAfter: true });
      const r = await driver.turn({ seatId: "claude-sub", project: "nova", prompt: PROMPT });
      expect(r.ok).toBe(true);
      const events = await drain(r.ok ? r.value : []);
      const last = expectOneTerminal(events);
      expect(last.type).toBe("error");
      expect((last as { error: NovaError }).error.code).toBe("unavailable");
      expect((await status(driver, "claude-sub"))?.state).toBe("not-connected");
    },
  },
  {
    name: "a turn the machine never starts times out (and is stopped)",
    run: async ({ driver, machine }) => {
      await machine.offer([CLAUDE]);
      machine.script("claude-sub", { events: [], hang: true, noStart: true });
      const t0 = Date.now();
      const r = await driver.turn({ seatId: "claude-sub", project: "nova", prompt: PROMPT });
      expect(!r.ok && r.error.code).toBe("timeout");
      expect(Date.now() - t0).toBeLessThan(FIRST_EVENT_MS * 5);
    },
  },
  {
    name: "the prompt never appears in an error, a status, health or a log line",
    run: async ({ driver, machine }) => {
      await machine.offer([CLAUDE]);
      const seen: unknown[] = [];
      seen.push(await driver.turn({ seatId: "claude-sub", project: "taxes", prompt: PROMPT }));
      seen.push(await driver.turn({ seatId: "gpt-sub", project: "nova", prompt: PROMPT }));
      machine.script("claude-sub", { events: [{ type: "failed", code: "cli-failed" }] });
      seen.push(await driver.turn({ seatId: "claude-sub", project: "nova", prompt: PROMPT }));
      machine.script("claude-sub", { events: [{ type: "text", text: "ok" }, { type: "usage-limited", untilMs: Date.now() + 60_000 }] });
      const r = await driver.turn({ seatId: "claude-sub", project: "nova", prompt: PROMPT });
      if (r.ok) seen.push(await drain(r.value));
      seen.push(await driver.seats(), await driver.health(), [...machine.logs]);
      const text = JSON.stringify(seen, (_k, v: unknown) => (v instanceof NovaError ? { ...v.toWire(), stack: v.stack } : v));
      expect(text).not.toContain("secret-prompt-7f3a");
      expect(text).not.toContain("dentist");
    },
  },
];

export function seatDriverContract(name: string, factory: DriverFactory): void {
  describe(`SeatDriverPort contract: ${name}`, () => {
    let env: CaseEnv;
    beforeEach(async () => {
      env = await factory();
    });
    afterEach(async () => {
      await env.machine.close();
    });
    for (const c of seatDriverCases) it(c.name, () => c.run(env), 15_000);
  });
}

/** Runs one case against a fresh driver (for broken-variants.test.ts). */
export async function runCase(name: string, factory: DriverFactory): Promise<void> {
  const c = seatDriverCases.find((x) => x.name === name);
  if (!c) throw new Error(`no case "${name}"`);
  const env = await factory();
  try {
    await c.run(env);
  } finally {
    await env.machine.close();
  }
}
