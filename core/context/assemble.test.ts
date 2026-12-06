import { describe, expect, it } from "vitest";
import { assembleContext, type HistoryMessage } from "./assemble.ts";

const history = (n: number, chars = 40): HistoryMessage[] =>
  Array.from({ length: n }, (_, i) => ({ id: `m${i}`, role: i % 2 === 0 ? "owner" : "agent", text: `${i}`.padEnd(chars, ".") }));

describe("context assembly", () => {
  it("keeps the recent window and leaves older messages out, saying why", async () => {
    const r = await assembleContext({ history: history(5), message: { id: "new", text: "now?" }, scope: { namespaces: ["personal"] }, recentMessages: 2 });
    if (!r.ok) throw r.error;
    expect(r.value.messages.map((m) => m.role)).toEqual(["assistant", "user", "user"]); // m3 (agent), m4 (owner), the new message
    expect(r.value.messages[0]?.content.startsWith("3")).toBe(true);
    expect(r.value.report.left.map((l) => l.id)).toEqual(["m2", "m1", "m0"]);
    expect(r.value.report.left[0]?.reason).toBe("older than the recent window (last 2 messages); old conversation reaches the model only through memory");
    expect(r.value.report.notes).toContain("No SOUL/rules file is set.");
    expect(r.value.report.notes).toContain("Memory is not connected; no slices were retrieved.");
  });

  it("fits the budget without holes in the window: once one message is out, older ones are too", async () => {
    const h: HistoryMessage[] = [
      { id: "a", role: "owner", text: "x".repeat(8) },
      { id: "b", role: "agent", text: "x".repeat(400) },
      { id: "c", role: "owner", text: "x".repeat(8) },
    ];
    const r = await assembleContext({ history: h, message: { id: "new", text: "x".repeat(8) }, scope: { namespaces: [] }, budgetTokens: 20 });
    if (!r.ok) throw r.error;
    expect(r.value.messages.map((m) => m.content.length)).toEqual([8, 8]);
    expect(r.value.report.left.map((l) => [l.id, l.reason.startsWith("over the context budget")])).toEqual([["b", true], ["a", true]]);
    expect(r.value.report.usedTokens).toBeLessThanOrEqual(20);
  });

  it("puts SOUL first, and leaves it out with a note when it does not fit", async () => {
    const ok1 = await assembleContext({ soul: { path: "SOUL.md", text: "You are Nova." }, history: [], message: { id: "n", text: "hi" }, scope: { namespaces: [] } });
    if (!ok1.ok) throw ok1.error;
    expect(ok1.value.messages[0]).toEqual({ role: "system", content: "You are Nova." });
    const big = await assembleContext({ soul: { path: "SOUL.md", text: "x".repeat(1000) }, history: [], message: { id: "n", text: "hi" }, scope: { namespaces: [] }, budgetTokens: 50 });
    if (!big.ok) throw big.error;
    expect(big.value.messages).toEqual([{ role: "user", content: "hi" }]);
    expect(big.value.report.left[0]).toMatchObject({ kind: "soul", id: "SOUL.md" });
  });
});
