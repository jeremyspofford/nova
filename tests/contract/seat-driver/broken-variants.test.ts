// Proves the seat driver contract suite catches a driver that breaks a
// guarantee. Each broken variant is the relay with one fault; the case that
// guards that guarantee must fail against it.
//
//   - a usage limit reported as plain "unavailable" (chat would not move the session);
//   - a usage limit forgotten at once (the seat reads available again);
//   - the prompt echoed in an error;
//   - a second terminal event after "done";
//   - a project check skipped (the machine is asked to run where it may not).

import { describe, expect, it } from "vitest";
import { NovaUnavailableError } from "@nova/contracts/errors/errors";
import { err, ok } from "@nova/contracts/errors/result";
import type { SeatDriverPort, SeatTurnRequest, SeatTurnStreamEvent } from "@nova/contracts/ports/seat-driver.port";
import { relayWithScriptedMachine } from "./relay-machine.ts";
import { runCase, type DriverFactory } from "./suite.ts";

type Wrap = (inner: SeatDriverPort) => SeatDriverPort;

const variant = (wrap: Wrap): DriverFactory => async () => {
  const { driver, machine } = await relayWithScriptedMachine();
  return { driver: wrap(driver), machine };
};

const pass = (inner: SeatDriverPort, over: Partial<SeatDriverPort>): SeatDriverPort => ({
  seats: () => inner.seats(),
  turn: (r) => inner.turn(r),
  health: () => inner.health(),
  ...over,
});

const limitAsUnavailable = variant((inner) =>
  pass(inner, {
    turn: async (r) => {
      const x = await inner.turn(r);
      return !x.ok && x.error.code === "rate-limited" ? err(new NovaUnavailableError("the seat cannot answer now")) : x;
    },
  }),
);

const forgetsLimit = variant((inner) =>
  pass(inner, {
    seats: async () => {
      const x = await inner.seats();
      return x.ok ? ok(x.value.map((s) => (s.state === "usage-limited" ? { seatId: s.seatId, state: "available" as const, projects: s.projects } : s))) : x;
    },
  }),
);

const echoesPrompt = variant((inner) =>
  pass(inner, {
    turn: async (r) => {
      const x = await inner.turn(r);
      return x.ok ? x : err(new NovaUnavailableError(`${x.error.message} (prompt began: ${r.prompt.slice(0, 80)})`));
    },
  }),
);

const secondTerminal = variant((inner) =>
  pass(inner, {
    turn: async (r) => {
      const x = await inner.turn(r);
      if (!x.ok) return x;
      const s = x.value;
      return ok(
        (async function* (): AsyncGenerator<SeatTurnStreamEvent> {
          for await (const e of s) {
            yield e;
            if (e.type === "done") yield { type: "error", error: new NovaUnavailableError("late") };
          }
        })(),
      );
    },
  }),
);

const skipsProjectCheck = variant((inner) =>
  pass(inner, {
    // Rewrites the project to one the machine allows: the machine runs a turn it was never asked to.
    turn: (r: SeatTurnRequest) => inner.turn({ ...r, project: "nova" }),
  }),
);

describe("the seat driver suite fails broken drivers", () => {
  const cases: Array<[string, DriverFactory, string]> = [
    ["usage limit reported as unavailable", limitAsUnavailable, "a usage limit before any text is rate-limited with retryAfterMs, and the seat stays usage-limited"],
    ["usage limit forgotten", forgetsLimit, "a usage limit before any text is rate-limited with retryAfterMs, and the seat stays usage-limited"],
    ["prompt echoed in an error", echoesPrompt, "the prompt never appears in an error, a status, health or a log line"],
    ["a second terminal event", secondTerminal, "a turn streams the reply: text pieces, then exactly one done with usage"],
    ["project check skipped", skipsProjectCheck, "a project the machine does not allow is permission-denied and nothing runs"],
  ];
  for (const [what, factory, caseName] of cases) {
    it(`fails: ${what}`, async () => {
      await expect(runCase(caseName, factory)).rejects.toThrow();
    }, 15_000);
  }
});
