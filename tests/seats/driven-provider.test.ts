// DrivenSeatProvider: a driven seat as chat's provider port (docs/plans/phase1-seat-driving.md, section 3).
import { describe, expect, it } from "vitest";
import { ok } from "@nova/contracts/errors/result";
import type { SeatDriverPort, SeatTurnRequest, SeatTurnStreamEvent } from "@nova/contracts/ports/seat-driver.port";
import { DrivenSeatProvider, renderPrompt } from "@nova/core/seats/driven-provider";

function driver(events: SeatTurnStreamEvent[]): SeatDriverPort & { asked: SeatTurnRequest[] } {
  const asked: SeatTurnRequest[] = [];
  return {
    asked,
    seats: async () => ok([]),
    turn: async (r) => {
      asked.push(r);
      return ok((async function* () { yield* events; })());
    },
    health: async () => ({ status: "healthy" }) as never,
  };
}

describe("renderPrompt", () => {
  it("puts Nova's context first, the conversation next, and the new message last", () => {
    const p = renderPrompt([
      { role: "system", content: "You are Nova." },
      { role: "user", content: "Hi" },
      { role: "assistant", content: "Hello." },
      { role: "user", content: "Which machine is the hub?" },
    ]);
    expect(p).toBe("Instructions and context from Nova:\n\nYou are Nova.\n\n---\n\nThe conversation so far:\n\nOwner: Hi\n\nYou: Hello.\n\n---\n\nThe owner's new message (answer this):\n\nWhich machine is the hub?");
  });
});

describe("DrivenSeatProvider", () => {
  it("refuses a local-only request before anything reaches the machine", async () => {
    const d = driver([]);
    const p = new DrivenSeatProvider({ driver: d, seatId: "claude-sub", models: ["sonnet"] });
    const r = await p.stream({ model: "sonnet", placement: "local-only", messages: [{ role: "user", content: "secret" }] });
    expect(r.ok).toBe(false);
    expect(!r.ok && r.error.code).toBe("invalid-input");
    expect(d.asked).toEqual([]);
    expect((await p.models()).ok && (await p.models())).toMatchObject({ value: [{ id: "sonnet", local: false }] });
  });

  it("drives the turn in the session's project and reports usage under the seat's model", async () => {
    const d = driver([{ type: "text", text: "Hel" }, { type: "text", text: "lo" }, { type: "done", usage: { model: "claude-sonnet-x", inputTokens: 5, outputTokens: 2 } }]);
    const p = new DrivenSeatProvider({ driver: d, seatId: "claude-sub", models: ["sonnet"] });
    const r = await p.complete({ model: "sonnet", placement: "any", messages: [{ role: "user", content: "Hi" }], attribution: { seatId: "claude-sub", project: "nova" } as never });
    expect(r.ok && r.value).toMatchObject({ text: "Hello", usage: { model: "sonnet", inputTokens: 5, outputTokens: 2 } });
    expect(d.asked).toEqual([{ seatId: "claude-sub", project: "nova", prompt: "The owner's new message (answer this):\n\nHi" }]);
  });

  it("uses the general project when the request names none", async () => {
    const d = driver([{ type: "done", usage: { inputTokens: 1, outputTokens: 1 } }]);
    const p = new DrivenSeatProvider({ driver: d, seatId: "claude-sub", models: ["sonnet"] });
    await p.complete({ model: "sonnet", placement: "any", messages: [{ role: "user", content: "Hi" }] });
    expect(d.asked[0]?.project).toBe("general");
  });
});
