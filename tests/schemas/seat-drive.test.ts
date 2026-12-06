// contracts/schemas/seat-drive.schema.json checked against fixtures: what
// novad sends and what the hub answers, valid and invalid. Each valid example
// is typed with its generated TS type, so typecheck also proves the types
// accept what the schema accepts.
import { Ajv2020 } from "ajv/dist/2020.js";
import addFormatsModule from "ajv-formats";
import { describe, expect, it } from "vitest";
import { commonSchema } from "../../contracts/schemas/common.ts";
import {
  seatDriveSchema,
  type SeatCommand,
  type SeatEventsRequest,
  type SeatEventsResponse,
  type SeatOffer,
  type SeatPollRequest,
  type SeatPollResponse,
  type SeatTurnEvent,
} from "../../contracts/schemas/seat-drive.ts";

const ajv = new Ajv2020({ allErrors: true, strict: true, strictTypes: false, strictRequired: false });
addFormatsModule.default(ajv);
for (const s of [commonSchema, seatDriveSchema]) ajv.addSchema(s);
const def = (name: string) => ajv.getSchema(`${seatDriveSchema.$id}#/$defs/${name}`)!;
const v = {
  offer: def("SeatOffer"),
  poll: def("SeatPollRequest"),
  command: def("SeatCommand"),
  pollAnswer: def("SeatPollResponse"),
  event: def("SeatTurnEvent"),
  events: def("SeatEventsRequest"),
  eventsAnswer: def("SeatEventsResponse"),
};
const T = "turn-abcdefghij";

const offers: SeatOffer[] = [
  { seatId: "claude-sub", agent: "claude-code", projects: ["general", "nova"], state: "available" },
  { seatId: "claude-sub", agent: "claude-code", projects: [], state: "usage-limited", until: "2026-12-06T15:00:00Z" },
  { seatId: "claude-sub", agent: "claude-code", projects: ["nova"], state: "unavailable", problem: "cli-unsupported" },
  { seatId: "claude-sub", agent: "claude-code", projects: ["nova"], state: "unavailable", problem: "cli-unsafe" },
];
const events: SeatTurnEvent[] = [
  { turnId: T, seq: 0, type: "started" },
  { turnId: T, seq: 1, type: "text", text: "Hello" },
  { turnId: T, seq: 2, type: "done", usage: { inputTokens: 0, outputTokens: 3, model: "claude-sonnet-4-5" } },
  { turnId: T, seq: 2, type: "usage-limited" },
  { turnId: T, seq: 2, type: "usage-limited", until: "2026-12-06T15:00:00Z" },
  { turnId: T, seq: 1000000, type: "failed", code: "output-too-long" },
  { turnId: T, seq: 3, type: "failed", code: "cli-unsupported" },
];
const commands: SeatCommand[] = [
  { kind: "start-turn", turnId: T, seatId: "claude-sub", project: "nova", prompt: "hi" },
  { kind: "stop-turn", turnId: T },
];
const poll: SeatPollRequest = { offers, running: [T] };
const pollAnswer: SeatPollResponse = { commands };
const eventsReq: SeatEventsRequest = { events: [events[0]!, ...events.slice(1)] };
const eventsAnswer: SeatEventsResponse = { stop: [T] };

describe("seat-drive schema fixtures", () => {
  it("accepts the valid shapes", () => {
    for (const o of offers) expect(v.offer(o), JSON.stringify(v.offer.errors)).toBe(true);
    for (const e of events) expect(v.event(e), JSON.stringify(v.event.errors)).toBe(true);
    for (const c of commands) expect(v.command(c)).toBe(true);
    expect(v.poll(poll)).toBe(true);
    expect(v.pollAnswer(pollAnswer)).toBe(true);
    expect(v.events(eventsReq)).toBe(true);
    expect(v.eventsAnswer(eventsAnswer)).toBe(true);
    expect(v.pollAnswer({ commands: [] })).toBe(true);
  });

  const invalid: Array<[string, keyof typeof v, unknown]> = [
    ["negative input tokens", "event", { turnId: T, seq: 2, type: "done", usage: { inputTokens: -5, outputTokens: 3 } }],
    ["a model name with spaces", "event", { turnId: T, seq: 2, type: "done", usage: { inputTokens: 1, outputTokens: 1, model: "bad model" } }],
    ["done without usage", "event", { turnId: T, seq: 2, type: "done" }],
    ["empty text", "event", { turnId: T, seq: 1, type: "text", text: "" }],
    ["text past 65536 characters", "event", { turnId: T, seq: 1, type: "text", text: "x".repeat(65537) }],
    ["started carrying text", "event", { turnId: T, seq: 0, type: "started", text: "x" }],
    ["a seq past the bound", "event", { turnId: T, seq: 1000001, type: "text", text: "x" }],
    ["a negative seq", "event", { turnId: T, seq: -1, type: "text", text: "x" }],
    ["an unknown failure code", "event", { turnId: T, seq: 1, type: "failed", code: "exploded" }],
    ["a reset time that is not a date-time", "event", { turnId: T, seq: 1, type: "usage-limited", until: "soon" }],
    ["an unknown event type", "event", { turnId: T, seq: 1, type: "shell" }],
    ["an overlong turn id", "event", { turnId: `turn-${"a".repeat(41)}`, seq: 0, type: "started" }],
    ["a turn id that is a path", "command", { kind: "stop-turn", turnId: "../../etc/passwd" }],
    ["a start without a prompt", "command", { kind: "start-turn", turnId: T, seatId: "claude-sub", project: "nova" }],
    ["a stop carrying a prompt", "command", { kind: "stop-turn", turnId: T, prompt: "x" }],
    ["a command with a program", "command", { kind: "start-turn", turnId: T, seatId: "claude-sub", project: "nova", prompt: "x", command: "/bin/sh" }],
    ["a prompt past 400000 characters", "command", { kind: "start-turn", turnId: T, seatId: "claude-sub", project: "nova", prompt: "x".repeat(400001) }],
    ["more than 64 commands", "pollAnswer", { commands: Array.from({ length: 65 }, () => ({ kind: "stop-turn", turnId: T })) }],
    ["an unavailable offer without a problem", "offer", { seatId: "claude-sub", agent: "claude-code", projects: [], state: "unavailable" }],
    ["an unknown problem", "offer", { seatId: "claude-sub", agent: "claude-code", projects: [], state: "unavailable", problem: "on-fire" }],
    ["an available offer with a problem", "offer", { seatId: "claude-sub", agent: "claude-code", projects: [], state: "available", problem: "cli-missing" }],
    ["no events", "events", { events: [] }],
    ["more than 256 events", "events", { events: Array.from({ length: 257 }, (_, i) => ({ turnId: T, seq: i, type: "text", text: "x" })) }],
  ];
  for (const [name, which, value] of invalid) {
    it(`refuses ${name}`, () => expect(v[which](value)).toBe(false));
  }
});
