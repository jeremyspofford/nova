import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { afterAccepted, Composer, editTouchesSent, trySend } from "../components/Composer.tsx";

const sendButton = (html: string): string => /<button[^>]*aria-label="Send"[^>]*>/.exec(html)?.[0] ?? "";

describe("Composer send button", () => {
  it("is disabled when no send handler is given", () => {
    const html = renderToStaticMarkup(createElement(Composer, { placeholder: "Message Claude on the Dell" }));
    expect(sendButton(html)).toMatch(/disabled=""/);
  });

  it("is enabled when a send handler is given", () => {
    const html = renderToStaticMarkup(createElement(Composer, { placeholder: "Message Claude on the Dell", onSend: () => "sent" as const }));
    expect(sendButton(html)).not.toBe("");
    expect(sendButton(html)).not.toMatch(/disabled=""/);
  });

  it("is disabled when the composer is disabled, even with a handler", () => {
    const html = renderToStaticMarkup(createElement(Composer, { placeholder: "x", disabled: true, onSend: () => "sent" as const }));
    expect(sendButton(html)).toMatch(/disabled=""/);
  });
});

describe("trySend: what happened to a message", () => {
  it("sent when the handler returns sent", async () => {
    expect(await trySend("hello", () => "sent")).toEqual({ status: "sent" });
  });
  it("sent when the handler resolves sent", async () => {
    expect(await trySend("hello", async () => "sent" as const)).toEqual({ status: "sent" });
  });
  it("queued, with the handler's note", async () => {
    expect(await trySend("hello", () => ({ queued: "Queued until the hub is back" }))).toEqual({ status: "queued", note: "Queued until the hub is back" });
  });
  it("not sent, with the handler's reason", async () => {
    expect(await trySend("hello", async () => ({ notSent: "no seat" }))).toEqual({ status: "not-sent", reason: "no seat" });
  });
  it("not sent when the handler throws, with the error as the reason", async () => {
    expect(
      await trySend("hello", () => {
        throw new Error("hub offline");
      }),
    ).toEqual({ status: "not-sent", reason: "hub offline" });
  });
  it("not sent when the handler rejects", async () => {
    expect(await trySend("hello", () => Promise.reject(new Error("seat at its limit")))).toEqual({ status: "not-sent", reason: "seat at its limit" });
  });
  it("nothing to send when there is no handler", async () => {
    expect(await trySend("hello", undefined)).toBeNull();
  });
  it("does not call the handler for an empty draft", async () => {
    let called = false;
    expect(
      await trySend("   ", () => {
        called = true;
        return "sent";
      }),
    ).toBeNull();
    expect(called).toBe(false);
  });
});

describe("afterAccepted: only the sent text leaves the field", () => {
  it("empties the field when nothing else was typed", () => {
    expect(afterAccepted("hello", "hello")).toBe("");
  });
  it("keeps what was typed after the send, whitespace included", () => {
    expect(afterAccepted("first part plus more", "first part")).toBe(" plus more");
    expect(afterAccepted("first\n\n  indented code", "first")).toBe("\n\n  indented code");
  });
  it("leaves the field alone when it was rewritten during the send, even if it starts with the sent text", () => {
    expect(afterAccepted("Yes, and also check the Beelink", "Yes", true)).toBe("Yes, and also check the Beelink");
  });
  it("leaves a rewritten field alone", () => {
    expect(afterAccepted("something else", "first part")).toBe("something else");
  });
});

describe("editTouchesSent: does an edit change the text being sent?", () => {
  // Sent text "Yes" (length 3).
  it("typing after the sent text does not", () => {
    expect(editTouchesSent("insertText", 3, 3, 3)).toBe(false);
    expect(editTouchesSent("insertLineBreak", 9, 9, 3)).toBe(false);
  });
  it("Backspace after appended text does not", () => {
    expect(editTouchesSent("deleteContentBackward", 5, 5, 3)).toBe(false);
  });
  it("Backspace right after the sent text does", () => {
    expect(editTouchesSent("deleteContentBackward", 3, 3, 3)).toBe(true);
  });
  it("replacing a selection that starts inside the sent text does", () => {
    expect(editTouchesSent("insertFromPaste", 0, 3, 3)).toBe(true);
    expect(editTouchesSent("insertText", 1, 1, 3)).toBe(true);
  });
  it("undo and redo count as touching it", () => {
    expect(editTouchesSent("historyUndo", 9, 9, 3)).toBe(true);
  });
});
