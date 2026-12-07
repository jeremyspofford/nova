import { describe, expect, it } from "vitest";
import { parseSeatsConfig } from "./config.ts";
import { SeatRegistry } from "./registry.ts";
import type { Seat } from "./seat.ts";

const seat = (s: Partial<Seat> & Pick<Seat, "id" | "label">): Seat => ({
  kind: "subscription",
  agent: "claude-code",
  machine: "beelink",
  account: "owner",
  models: ["m"],
  capabilities: ["chat", "code"],
  costClass: "front",
  location: "cloud",
  ...s,
});

const CLAUDE = seat({ id: "claude-sub", label: "Claude (subscription)" });
const CODEX = seat({ id: "codex-sub", label: "Codex (subscription)", agent: "codex", machine: "dell" });
const API = seat({ id: "claude-api", label: "Claude API", kind: "api", agent: "litellm", costClass: "frontier" });
const QWEN = seat({ id: "local-qwen", label: "Qwen on the Dell", kind: "local", agent: "ollama", machine: "dell", location: "local", costClass: "cheap", capabilities: ["chat"] });

const NOW = new Date("2026-12-06T12:00:00Z");
const all = () => true;
const registry = (extra: { usageLimitedUntil?: Record<string, string>; now?: () => Date; connected?: (s: Seat) => boolean; busy?: (s: Seat) => boolean } = {}) =>
  new SeatRegistry({ seats: [CLAUDE, CODEX, API, QWEN], defaultSeatId: "claude-sub", namespaces: { "personal/health": { localOnly: true } }, now: () => NOW, connected: all, ...extra });

const chat = { kind: "chat" };

describe("seat picker", () => {
  it("picks the Default Seat and says so", () => {
    const r = registry().pick({ task: chat, namespace: "personal" });
    expect(r.chosen?.id).toBe("claude-sub");
    expect(r.reason).toBe("Claude (subscription) on beelink: it is your Default Seat and it is free to take this.");
    expect(r.considered.map((c) => c.verdict)).toEqual(["chosen", "eligible", "eligible", "eligible"]);
    expect(r.override).toBeUndefined();
  });

  it("a busy seat is still picked, and every reason says it is busy instead of free (#32)", () => {
    const busy = registry({ busy: () => true });
    const BUSY = "It is busy answering a message right now.";
    const r = busy.pick({ task: chat, namespace: "personal" });
    expect(r.chosen?.id).toBe("claude-sub");
    expect(r.reason).toBe(`Claude (subscription) on beelink: it is your Default Seat. ${BUSY}`);
    expect(r.considered[1]).toEqual({ seatId: "codex-sub", verdict: "eligible", reason: `Could take this; another seat comes first. ${BUSY}` });
    const own = busy.pick({ task: chat, namespace: "personal", override: "codex-sub" });
    expect([own.chosen?.id, own.reason]).toEqual(["codex-sub", `Codex (subscription) on dell: you chose it. ${BUSY}`]);
    expect(busy.pick({ task: chat, namespace: "personal/health" }).reason).toMatch(/is the first seat in your order that can\. It is busy answering a message right now\.$/);
    // Kept with a session and read later: how busy the seat is now has no place in it.
    expect(busy.pick({ task: chat, namespace: "personal", kept: true }).reason).toBe("Claude (subscription) on beelink: it is your Default Seat.");
  });

  it("never sends a local-only namespace to a cloud seat, and says why the default was passed over", () => {
    const r = registry().pick({ task: chat, namespace: "personal/health" });
    expect(r.chosen?.id).toBe("local-qwen");
    expect(r.reason).toBe(
      "Qwen on the Dell on dell: Your Default Seat Claude (subscription) can't take this: personal/health is set local-only and Claude (subscription) runs in the cloud; a local-only namespace never goes to a cloud seat. Qwen on the Dell is the first seat in your order that can.",
    );
    for (const id of ["claude-sub", "codex-sub", "claude-api"]) {
      expect(r.considered.find((c) => c.seatId === id)).toMatchObject({ verdict: "skipped" });
      expect(r.considered.find((c) => c.seatId === id)?.reason).toContain("local-only");
    }
  });

  it("local-only is inherited by namespaces below", () => {
    const reg = registry();
    expect(reg.isLocalOnly("personal/health/labs")).toBe(true);
    expect(reg.isLocalOnly("personal/healthy")).toBe(false);
    expect(reg.pick({ task: chat, namespace: "personal/health/labs" }).chosen?.id).toBe("local-qwen");
  });

  it("with no local seat, a local-only namespace gets no seat at all rather than a cloud one", () => {
    const reg = new SeatRegistry({ seats: [CLAUDE, API], defaultSeatId: "claude-sub", namespaces: { "personal/health": { localOnly: true } }, connected: all });
    const r = reg.pick({ task: chat, namespace: "personal/health" });
    expect(r.chosen).toBeNull();
    expect(r.reason).toMatch(/^No seat can take this right now\. Claude \(subscription\): personal\/health is set local-only/);
    expect(r.considered.every((c) => c.verdict === "skipped")).toBe(true);
  });

  it("refuses an override to a cloud seat for a local-only namespace, says why, and uses a local seat", () => {
    const r = registry().pick({ task: chat, namespace: "personal/health", override: "claude-api" });
    expect(r.chosen?.id).toBe("local-qwen");
    expect(r.override).toEqual({
      seatId: "claude-api",
      honoured: false,
      reason: "You asked for Claude API, but personal/health is set local-only and Claude API runs in the cloud; a local-only namespace never goes to a cloud seat.",
    });
    expect(r.reason.startsWith("You asked for Claude API, but personal/health is set local-only")).toBe(true);
    expect(r.reason).toContain("Using Qwen on the Dell instead.");
  });

  it("honours an override that breaks no hard rule, even over the Default Seat", () => {
    const r = registry().pick({ task: chat, namespace: "personal", override: "codex-sub" });
    expect(r.chosen?.id).toBe("codex-sub");
    expect(r.override).toEqual({ seatId: "codex-sub", honoured: true, reason: "You chose Codex (subscription)." });
    expect(r.reason).toBe("Codex (subscription) on dell: you chose it.");
  });

  it("honours an override to a seat not set up for the task, and notes it", () => {
    const r = registry().pick({ task: { kind: "code" }, namespace: "personal", override: "local-qwen" });
    expect(r.chosen?.id).toBe("local-qwen");
    expect(r.reason).toContain("It is not set up for code work; using it because you asked.");
  });

  it("refuses an override to an unknown seat", () => {
    const r = registry().pick({ task: chat, namespace: "personal", override: "grok" });
    expect(r.chosen?.id).toBe("claude-sub");
    // The asked value is not echoed back: it matches no seat.
    expect(r.override).toEqual({ honoured: false, reason: "There is no seat by that name." });
  });

  it("skips a usage-limited seat with the time it frees up, and the seat comes back by itself", () => {
    let now = NOW;
    const reg = registry({ usageLimitedUntil: { "claude-sub": "2026-12-06T17:00:00Z" }, now: () => now });
    const r = reg.pick({ task: chat, namespace: "personal" });
    expect(r.chosen?.id).toBe("codex-sub");
    expect(r.reason).toBe(
      "Codex (subscription) on dell: Your Default Seat Claude (subscription) can't take this: it hit its usage limit and is free again at 2026-12-06 17:00 UTC. Codex (subscription) is the first seat in your order that can.",
    );
    expect(r.considered[0]).toEqual({ seatId: "claude-sub", verdict: "skipped", reason: "Skipped: it hit its usage limit and is free again at 2026-12-06 17:00 UTC." });
    now = new Date("2026-12-06T17:00:01Z");
    expect(reg.pick({ task: chat, namespace: "personal" }).chosen?.id).toBe("claude-sub");
  });

  it("refuses an override to a usage-limited seat (it cannot answer now) and says when it frees up", () => {
    const reg = registry();
    reg.markUsageLimited("codex-sub", new Date("2026-12-06T13:30:00Z"));
    const r = reg.pick({ task: chat, namespace: "personal", override: "codex-sub" });
    expect(r.chosen?.id).toBe("claude-sub");
    expect(r.override?.reason).toBe("You asked for Codex (subscription), but it hit its usage limit and is free again at 2026-12-06 13:30 UTC.");
  });

  it("skips an offline seat", () => {
    const reg = registry();
    reg.markOffline("claude-sub", "the Beelink is not answering");
    expect(reg.pick({ task: chat, namespace: "personal" }).considered[0]?.reason).toBe("Skipped: it is offline (the Beelink is not answering).");
    reg.markOnline("claude-sub");
    expect(reg.pick({ task: chat, namespace: "personal" }).chosen?.id).toBe("claude-sub");
  });

  it("skips a metered seat whose budget cap is used up, only when the gateway reported the budget", () => {
    const reg = new SeatRegistry({ seats: [API, QWEN], defaultSeatId: "claude-api", connected: all });
    expect(reg.pick({ task: chat, namespace: "personal" }).chosen?.id).toBe("claude-api");
    const r = reg.pick({ task: chat, namespace: "personal", budget: { classes: { frontier: { spentCents: 3000, limitCents: 3000 } } } });
    expect(r.chosen?.id).toBe("local-qwen");
    expect(r.reason).toContain("the frontier budget is used up ($30 of $30 this month)");
    const g = reg.pick({ task: chat, namespace: "personal", budget: { classes: {}, global: { spentCents: 10000, limitCents: 10000 } } });
    expect(g.considered[0]?.reason).toBe("Skipped: the monthly budget is used up ($100 of $100).");
  });

  it("paces background work but never interactive work", () => {
    const reg = new SeatRegistry({ seats: [API, QWEN], defaultSeatId: "claude-api", connected: all });
    const budget = { classes: {}, backgroundToday: { spentCents: 1000, limitCents: 1000 } };
    expect(reg.pick({ task: { kind: "chat", pace: "interactive" }, namespace: "personal", budget }).chosen?.id).toBe("claude-api");
    const bg = reg.pick({ task: { kind: "chat", pace: "background" }, namespace: "personal", budget });
    expect(bg.chosen?.id).toBe("local-qwen");
    expect(bg.considered[0]?.reason).toBe("Skipped: background work is paced and today's $10 is spent.");
  });

  it("budget caps never block subscription or local seats", () => {
    const r = registry().pick({ task: chat, namespace: "personal", budget: { classes: { front: { spentCents: 7000, limitCents: 7000 } }, global: { spentCents: 10000, limitCents: 10000 } } });
    expect(r.chosen?.id).toBe("claude-sub");
  });

  it("limits to one machine when asked", () => {
    const r = registry().pick({ task: chat, namespace: "personal", machine: "dell" });
    expect(r.chosen?.id).toBe("codex-sub");
    expect(r.considered[0]?.reason).toBe("Skipped: it is on beelink, not dell.");
  });

  it("skips seats not set up for the task kind", () => {
    const r = registry().pick({ task: { kind: "research" }, namespace: "personal" });
    expect(r.chosen).toBeNull();
    // A task kind no seat knows is not named back.
    expect(r.considered[0]?.reason).toBe("Skipped: it is not set up for that kind of work.");
  });

  it("without a Default Seat, takes the first in the owner's order and says there is no default", () => {
    const reg = new SeatRegistry({ seats: [CODEX, CLAUDE], connected: all });
    expect(reg.pick({ task: chat, namespace: "personal" }).reason).toBe("Codex (subscription) on dell: You have no Default Seat set. Codex (subscription) is the first seat in your order that can.");
  });
});

describe("seat config", () => {
  it("reads seats, the default, limits and namespace policy", () => {
    const problems: string[] = [];
    const o = parseSeatsConfig(
      { default: "claude-sub", list: [{ ...CLAUDE, usageLimitedUntil: "2027-01-01T00:00:00Z" }, QWEN] },
      { "personal/health": { localOnly: true } },
      problems,
    );
    expect(problems).toEqual([]);
    expect(o.seats.map((s) => s.id)).toEqual(["claude-sub", "local-qwen"]);
    expect(o.usageLimitedUntil).toEqual({ "claude-sub": "2027-01-01T00:00:00.000Z" });
    expect(o.namespaces).toEqual({ "personal/health": { localOnly: true } });
  });

  it("reports every problem in plain words", () => {
    const problems: string[] = [];
    parseSeatsConfig({ default: "nope", list: [{ id: "Bad Id", kind: "magic", location: "cloud", apiKey: "sk-x" }] }, { "Not A NS": { localOnly: "yes" } }, problems);
    expect(problems).toContain('unknown setting "seats.list[0].apiKey"');
    expect(problems).toContain('seats.list[0].id must be an identifier like "claude-sub"');
    expect(problems).toContain("seats.list[0].kind must be subscription, api or local");
    expect(problems).toContain('seats.default "nope" is not one of the listed seats');
    expect(problems).toContain('namespaces: "Not A NS" is not a namespace');
    expect(problems).toContain("namespaces.Not A NS.localOnly must be true or false");
  });

  it("a seat that is not connected is a hard block: a connected seat wins over the Default Seat, and none connected is said plainly", () => {
    const r = registry({ connected: (s) => s.id === "local-qwen" }).pick({ task: chat, namespace: "personal" });
    expect(r.chosen?.id).toBe("local-qwen");
    expect(r.reason).toBe("Qwen on the Dell on dell: Your Default Seat Claude (subscription) can't take this: it is not connected yet. Qwen on the Dell is the first seat in your order that can.");
    expect(r.considered.find((c) => c.seatId === "claude-api")?.reason).toBe("Skipped: it is not connected yet.");
    const none = registry({ connected: () => false }).pick({ task: chat, namespace: "personal" });
    expect(none.chosen).toBeNull();
    expect(none.reason).toMatch(/^No model seat is connected yet, so nothing can answer\. /);
  });
});
