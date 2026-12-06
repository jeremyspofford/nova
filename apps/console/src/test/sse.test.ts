import { describe, expect, it } from "vitest";
import { readChatStream, readEvents, toChatEvent } from "../sse.ts";
import { body, NO_SEAT, ownerMessage, sse } from "./fixtures.ts";

const collect = async <T>(it: AsyncIterable<T>): Promise<T[]> => {
  const out: T[] = [];
  for await (const x of it) out.push(x);
  return out;
};

describe("readEvents: the SSE wire format", () => {
  it("reads events whole", async () => {
    expect(await collect(readEvents(body(["event: text\ndata: {\"text\":\"Hi\"}\n\n"])))).toEqual([{ event: "text", data: '{"text":"Hi"}' }]);
  });
  it("reads events split anywhere across chunks, even inside \\r\\n", async () => {
    const whole = 'event: text\r\ndata: {"text":"a"}\r\n\r\nevent: text\r\ndata: {"text":"b"}\r\n\r\n';
    for (let cut = 1; cut < whole.length; cut++) {
      const got = await collect(readEvents(body([whole.slice(0, cut), whole.slice(cut)])));
      expect(got, `cut at ${cut}`).toEqual([
        { event: "text", data: '{"text":"a"}' },
        { event: "text", data: '{"text":"b"}' },
      ]);
    }
  });
  it("joins multi-line data, skips comments, defaults the event name to message", async () => {
    expect(await collect(readEvents(body([": keep-alive\n", "data: one\ndata: two\n\n"])))).toEqual([{ event: "message", data: "one\ntwo" }]);
  });
  it("drops a final event that never got its blank line", async () => {
    expect(await collect(readEvents(body(["event: text\ndata: {}\n"])))).toEqual([]);
  });
});

describe("toChatEvent", () => {
  it("reads the hub's error event in the shared wire form", () => {
    expect(toChatEvent({ event: "error", data: JSON.stringify({ error: { code: "unavailable", message: NO_SEAT, retryable: false, details: { seatId: "claude-sub" } } }) })).toEqual({
      type: "error",
      error: { code: "unavailable", message: NO_SEAT, retryable: false, details: { seatId: "claude-sub" } },
    });
  });
  it("an unreadable error is still an error, never silence", () => {
    expect(toChatEvent({ event: "error", data: "not json" })).toMatchObject({ type: "error", error: { code: "upstream-error" } });
    expect(toChatEvent({ event: "error", data: "{}" })).toMatchObject({ type: "error" });
  });
  it("ignores event kinds it does not know", () => {
    expect(toChatEvent({ event: "something-new", data: "{}" })).toBeNull();
  });
});

describe("readChatStream: the hub's reply stream", () => {
  it("the no-seat reply: the owner's message, then the error", async () => {
    const events = await collect(readChatStream(body([sse("owner-message", { message: ownerMessage }), sse("error", { error: { code: "unavailable", message: NO_SEAT, retryable: false } })])));
    expect(events.map((e) => e.type)).toEqual(["owner-message", "error"]);
    expect(events[0]).toEqual({ type: "owner-message", message: ownerMessage });
  });
  it("a streamed reply: seat, context, text deltas, reply", async () => {
    const reply = { ...ownerMessage, id: "m-2", role: "agent", text: "Hello there", seatId: "local-qwen" };
    const events = await collect(
      readChatStream(
        body([
          sse("owner-message", { message: ownerMessage }),
          sse("seat", { seatId: "local-qwen", label: "Qwen (local)", machine: "dell", model: "qwen3-14b" }),
          sse("context", { report: { included: [] } }),
          sse("text", { text: "Hello" }),
          sse("text", { text: " there" }),
          sse("reply", { message: reply }),
        ]),
      ),
    );
    expect(events.map((e) => e.type)).toEqual(["owner-message", "seat", "context", "text", "text", "reply"]);
  });
});
