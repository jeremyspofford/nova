// @vitest-environment happy-dom
// Drives the real Composer in a DOM: typing, Send, Enter, and the races
// between a pending send and the owner still typing.
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import type { Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Composer } from "../components/Composer.tsx";
import type { ComposerProps, SendResult } from "../components/Composer.tsx";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const render = (props: Partial<ComposerProps> = {}) =>
  act(() => root.render(createElement(Composer, { placeholder: "Message Claude on the Dell", ...props })));
const field = () => host.querySelector("textarea")!;
const sendButton = () => host.querySelector<HTMLButtonElement>('button[aria-label="Send"]')!;
const feedback = () => host.querySelector(".nova-composer-feedback")?.textContent ?? null;
/** Types at the end of the field, as a person would. */
const type = (text: string) =>
  act(() => {
    field().value += text;
    field().dispatchEvent(new Event("input", { bubbles: true }));
  });
/** Selects everything in the field and replaces it in one edit (paste over a selection). */
const replaceAll = (text: string) =>
  act(() => {
    const f = field();
    f.setSelectionRange(0, f.value.length);
    f.dispatchEvent(new InputEvent("beforeinput", { inputType: "insertFromPaste", data: text, bubbles: true, cancelable: true }));
    f.value = text;
    f.dispatchEvent(new Event("input", { bubbles: true }));
  });
/** Ctrl+A, Backspace: the field is emptied. */
const clearAll = () =>
  act(() => {
    const f = field();
    f.setSelectionRange(0, f.value.length);
    f.dispatchEvent(new InputEvent("beforeinput", { inputType: "deleteContentBackward", bubbles: true, cancelable: true }));
    f.value = "";
    f.dispatchEvent(new Event("input", { bubbles: true }));
  });
const clickSend = () => act(async () => sendButton().click());
const key = (init: KeyboardEventInit) =>
  act(async () => {
    field().dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init }));
  });

/** A send handler whose answer the test decides later. */
function pending() {
  const calls: string[] = [];
  let answer: (r: SendResult) => void = () => {};
  let fail: (e: Error) => void = () => {};
  const onSend = (text: string) => {
    calls.push(text);
    return new Promise<SendResult>((res, rej) => {
      answer = res;
      fail = rej;
    });
  };
  return {
    onSend,
    calls,
    resolve: (r: SendResult) => act(async () => answer(r)),
    reject: (e: Error) => act(async () => fail(e)),
  };
}

describe("Composer: the owner's text survives every outcome", () => {
  it("clears the field when the send is accepted", async () => {
    const h = pending();
    render({ onSend: h.onSend });
    await type("Merge #3 once Codex approves.");
    await clickSend();
    expect(h.calls).toEqual(["Merge #3 once Codex approves."]);
    await h.resolve("sent");
    expect(field().value).toBe("");
    expect(feedback()).toBeNull();
  });

  it("keeps text typed while a send is pending, and removes only what was sent", async () => {
    const h = pending();
    render({ onSend: h.onSend });
    await type("first part");
    await clickSend();
    await type(" plus more typed while pending");
    await h.resolve("sent");
    // The space was typed by the owner after Send: it stays.
    expect(field().value).toBe(" plus more typed while pending");
  });

  it("never strips whitespace typed while a send is pending", async () => {
    const h = pending();
    render({ onSend: h.onSend });
    await type("first");
    await key({ key: "Enter" });
    expect(h.calls).toEqual(["first"]);
    // End, Shift+Enter twice, then an indented line.
    await type("\n\n  indented code");
    await h.resolve("sent");
    expect(field().value).toBe("\n\n  indented code");
  });

  it("leaves the field alone when it was cleared and retyped to start with the sent text", async () => {
    const h = pending();
    render({ onSend: h.onSend });
    await type("Yes");
    await key({ key: "Enter" });
    await clearAll();
    await type("Yes, and also check the Beelink");
    await h.resolve("sent");
    expect(field().value).toBe("Yes, and also check the Beelink");
  });

  it("leaves the field alone when the sent text was replaced in one edit", async () => {
    const h = pending();
    render({ onSend: h.onSend });
    await type("Yes");
    await key({ key: "Enter" });
    await replaceAll("Yes, and also check the Beelink");
    await h.resolve("sent");
    expect(field().value).toBe("Yes, and also check the Beelink");
  });

  it("leaves the field alone after a queued send when the sent text was rewritten", async () => {
    const h = pending();
    render({ onSend: h.onSend });
    await type("Yes");
    await key({ key: "Enter" });
    await clearAll();
    await type("Yes, and more");
    await h.resolve({ queued: "Queued on this device until the hub is back" });
    expect(field().value).toBe("Yes, and more");
  });

  it("a rewrite during one send does not affect the next send", async () => {
    const h = pending();
    render({ onSend: h.onSend });
    await type("Yes");
    await key({ key: "Enter" });
    await clearAll();
    await type("No");
    await h.resolve("sent");
    expect(field().value).toBe("No");
    await key({ key: "Enter" });
    await type(" later");
    await h.resolve("sent");
    expect(field().value).toBe(" later");
  });

  it("leaves the field alone when it no longer starts with the sent text", async () => {
    const h = pending();
    render({ onSend: h.onSend });
    await type("first part");
    await clickSend();
    await act(() => {
      field().value = "rewritten entirely";
      field().dispatchEvent(new Event("input", { bubbles: true }));
    });
    await h.resolve("sent");
    expect(field().value).toBe("rewritten entirely");
  });

  it("keeps the text and says why when the handler refuses", async () => {
    const h = pending();
    render({ onSend: h.onSend });
    await type("hello");
    await clickSend();
    await type(" again");
    await h.resolve({ notSent: "Claude is at its usage limit" });
    expect(field().value).toBe("hello again");
    expect(feedback()).toBe("Not sent — Claude is at its usage limit");
  });

  it("keeps the text and says why when the handler throws", async () => {
    const h = pending();
    render({ onSend: h.onSend });
    await type("hello");
    await clickSend();
    await h.reject(new Error("the hub is not answering"));
    expect(field().value).toBe("hello");
    expect(feedback()).toBe("Not sent — the hub is not answering");
  });

  it("clears the sent text and shows the handler's note when the message is queued", async () => {
    const h = pending();
    render({ onSend: h.onSend });
    await type("hello");
    await clickSend();
    await h.resolve({ queued: "Queued on this device until the hub is back" });
    expect(field().value).toBe("");
    expect(feedback()).toBe("Queued on this device until the hub is back");
  });

  it("clears the Not sent line when the owner edits the draft", async () => {
    const h = pending();
    render({ onSend: h.onSend });
    await type("hello");
    await clickSend();
    await h.resolve({ notSent: "no seat" });
    expect(feedback()).toBe("Not sent — no seat");
    await type("!");
    expect(feedback()).toBeNull();
    expect(field().value).toBe("hello!");
  });

  it("clears an old feedback line on the next send", async () => {
    const h = pending();
    render({ onSend: h.onSend });
    await type("hello");
    await clickSend();
    await h.resolve({ notSent: "no seat" });
    expect(feedback()).toBe("Not sent — no seat");
    await clickSend();
    expect(feedback()).toBeNull();
    await h.resolve("sent");
    expect(field().value).toBe("");
  });

  it("does not send twice while a send is pending", async () => {
    const h = pending();
    render({ onSend: h.onSend });
    await type("hello");
    await clickSend();
    await key({ key: "Enter" });
    expect(sendButton().disabled).toBe(true);
    expect(h.calls).toEqual(["hello"]);
  });

  it("does not send an empty draft", async () => {
    const h = pending();
    render({ onSend: h.onSend });
    await type("   ");
    await clickSend();
    expect(h.calls).toEqual([]);
    expect(field().value).toBe("   ");
  });

  it("keeps the text when there is nowhere to send", async () => {
    render();
    await type("hello");
    await key({ key: "Enter" });
    expect(sendButton().disabled).toBe(true);
    expect(field().value).toBe("hello");
  });
});

describe("Composer keyboard: Enter sends, Shift+Enter is a new line", () => {
  it("sends on Enter and stops the newline", async () => {
    const h = pending();
    render({ onSend: h.onSend });
    await type("hello");
    const ev = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
    await act(async () => {
      field().dispatchEvent(ev);
    });
    expect(ev.defaultPrevented).toBe(true);
    expect(h.calls).toEqual(["hello"]);
  });

  it("does not send on Shift+Enter (the newline goes in)", async () => {
    const h = pending();
    render({ onSend: h.onSend });
    await type("hello");
    const ev = new KeyboardEvent("keydown", { key: "Enter", shiftKey: true, bubbles: true, cancelable: true });
    await act(async () => {
      field().dispatchEvent(ev);
    });
    expect(ev.defaultPrevented).toBe(false);
    expect(h.calls).toEqual([]);
  });

  it("does not send while an input method is composing", async () => {
    const h = pending();
    render({ onSend: h.onSend });
    await type("にほん");
    await key({ key: "Enter", isComposing: true });
    await key({ key: "Process", keyCode: 229 } as KeyboardEventInit);
    expect(h.calls).toEqual([]);
  });
});
