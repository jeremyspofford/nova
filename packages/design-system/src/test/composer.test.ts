import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Composer, trySend } from "../components/Composer.tsx";

const sendButton = (html: string): string => /<button[^>]*aria-label="Send"[^>]*>/.exec(html)?.[0] ?? "";

describe("Composer send button", () => {
  it("is disabled when no send handler is given", () => {
    const html = renderToStaticMarkup(createElement(Composer, { placeholder: "Message Claude on the Dell" }));
    expect(sendButton(html)).toMatch(/disabled=""/);
  });

  it("is enabled when a send handler is given", () => {
    const html = renderToStaticMarkup(createElement(Composer, { placeholder: "Message Claude on the Dell", onSend: () => true }));
    expect(sendButton(html)).not.toBe("");
    expect(sendButton(html)).not.toMatch(/disabled=""/);
  });

  it("is disabled when the composer is disabled, even with a handler", () => {
    const html = renderToStaticMarkup(createElement(Composer, { placeholder: "x", disabled: true, onSend: () => true }));
    expect(sendButton(html)).toMatch(/disabled=""/);
  });
});

describe("trySend: the draft is cleared only when the handler accepts", () => {
  it("clears when the handler returns true", async () => {
    expect(await trySend("hello", () => true)).toBe(true);
  });
  it("clears when the handler resolves true", async () => {
    expect(await trySend("hello", async () => true)).toBe(true);
  });
  it("keeps the draft when the handler returns false", async () => {
    expect(await trySend("hello", () => false)).toBe(false);
  });
  it("keeps the draft when the handler resolves false", async () => {
    expect(await trySend("hello", async () => false)).toBe(false);
  });
  it("keeps the draft when the handler throws", async () => {
    expect(
      await trySend("hello", () => {
        throw new Error("hub offline");
      }),
    ).toBe(false);
  });
  it("keeps the draft when the handler rejects", async () => {
    expect(await trySend("hello", () => Promise.reject(new Error("seat at its limit")))).toBe(false);
  });
  it("keeps the draft when there is no handler", async () => {
    expect(await trySend("hello", undefined)).toBe(false);
  });
  it("does not call the handler for an empty draft", async () => {
    let called = false;
    expect(
      await trySend("   ", () => {
        called = true;
        return true;
      }),
    ).toBe(false);
    expect(called).toBe(false);
  });
});
