import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { afterAccepted, Composer, trySend } from "../components/Composer.tsx";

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
  it("keeps what was typed after the send", () => {
    expect(afterAccepted("first part plus more", "first part")).toBe("plus more");
  });
  it("leaves a rewritten field alone", () => {
    expect(afterAccepted("something else", "first part")).toBe("something else");
  });
});
