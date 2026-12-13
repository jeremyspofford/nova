// @vitest-environment happy-dom
// Drives the real Composer in a DOM: typing, Send, Enter, and the races
// between a pending send and the owner still typing.
import { act, createElement, useState } from "react";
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

/** Starts an input method composition and shows its uncommitted text at the end of the field. */
const composeStart = (text: string) =>
  act(() => {
    const f = field();
    f.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    f.value += text;
    f.dispatchEvent(new Event("input", { bubbles: true }));
  });
/** The input method commits: the uncommitted `from` at the end of the field becomes `to`. */
const composeEnd = (from: string, to: string) =>
  act(async () => {
    const f = field();
    f.value = f.value.slice(0, f.value.length - from.length) + to;
    f.dispatchEvent(new Event("input", { bubbles: true }));
    f.dispatchEvent(new CompositionEvent("compositionend", { data: to, bubbles: true }));
    await new Promise((r) => setTimeout(r, 0));
  });

describe("Composer: input methods and the caret", () => {
  it("does not touch the field while an input method is composing; removes the sent text when it commits", async () => {
    const h = pending();
    render({ onSend: h.onSend });
    await type("hello ");
    await clickSend();
    await composeStart("にほ");
    await h.resolve("sent");
    // Mid-composition the field is left exactly as the input method has it.
    expect(field().value).toBe("hello にほ");
    await composeEnd("にほ", "日本");
    expect(field().value).toBe("日本");
  });

  it("keeps a rewrite made during the composition: the field is left alone", async () => {
    const h = pending();
    render({ onSend: h.onSend });
    await type("Yes");
    await clickSend();
    await composeStart("は");
    await h.resolve("sent");
    await clearAll();
    await type("Yes はい");
    await composeEnd("", "");
    expect(field().value).toBe("Yes はい");
  });

  it("keeps the caret where the owner left it, shifted by the removed text", async () => {
    const h = pending();
    render({ onSend: h.onSend });
    await type("first");
    await clickSend();
    await type(" and more");
    // Caret between "and" and " more": index 9 of "first and more".
    act(() => field().setSelectionRange(9, 9));
    await h.resolve("sent");
    expect(field().value).toBe(" and more");
    expect(field().selectionStart).toBe(4);
    expect(field().selectionEnd).toBe(4);
  });
});

describe("Composer drafts outlive the Composer", () => {
  let n = 0;
  const key = () => `test-${++n}`;
  const unmount = () => act(() => root.unmount());
  const remount = (props: Partial<ComposerProps>) => {
    root = createRoot(host);
    return render(props);
  };

  it("draftKey: unmount and remount keeps the draft", async () => {
    const k = key();
    render({ draftKey: k });
    await type("half a thought");
    await unmount();
    await remount({ draftKey: k });
    expect(field().value).toBe("half a thought");
  });

  it("draftKey: drafts for different keys do not leak into each other", async () => {
    const a = key();
    const b = key();
    render({ draftKey: a });
    await type("for session A");
    await render({ draftKey: b });
    expect(field().value).toBe("");
    await type("for session B");
    await render({ draftKey: a });
    expect(field().value).toBe("for session A");
    await render({ draftKey: b });
    expect(field().value).toBe("for session B");
  });

  it("draftKey: keeps the draft in sessionStorage", async () => {
    const k = key();
    render({ draftKey: k });
    await type("survives a reload");
    expect(sessionStorage.getItem(`nova-draft:${k}`)).toBe("survives a reload");
  });

  it("a send pending during unmount lands without destroying text typed after remount", async () => {
    const k = key();
    const h = pending();
    render({ draftKey: k, onSend: h.onSend });
    await type("first");
    await clickSend();
    await unmount();
    await remount({ draftKey: k, onSend: h.onSend });
    // Still pending: Send stays disabled, and the draft is as it was.
    expect(sendButton().disabled).toBe(true);
    expect(field().value).toBe("first");
    await type(" then this");
    await h.resolve({ queued: "Queued on this device until the hub is back" });
    expect(field().value).toBe(" then this");
    expect(feedback()).toBe("Queued on this device until the hub is back");
    expect(sendButton().disabled).toBe(false);
  });

  it("a send that lands while nothing shows the draft removes only the sent text", async () => {
    const k = key();
    const h = pending();
    render({ draftKey: k, onSend: h.onSend });
    await type("first");
    await clickSend();
    await type(" and more");
    await unmount();
    await h.resolve("sent");
    await remount({ draftKey: k, onSend: h.onSend });
    expect(field().value).toBe(" and more");
  });

  it("a rewrite after remount is still seen: the field is left alone", async () => {
    const k = key();
    const h = pending();
    render({ draftKey: k, onSend: h.onSend });
    await type("Yes");
    await clickSend();
    await unmount();
    await remount({ draftKey: k, onSend: h.onSend });
    await clearAll();
    await type("Yes, and also check the Beelink");
    await h.resolve("sent");
    expect(field().value).toBe("Yes, and also check the Beelink");
  });
});

describe("Composer controlled draft: value + onDraftChange", () => {
  /** An app that keeps one draft per session and can hide the Composer. */
  function makeApp(onSend?: ComposerProps["onSend"]) {
    const drafts: Record<string, string> = {};
    let setShown: (s: string | null) => void = () => {};
    function App() {
      const [shown, set] = useState<string | null>("a");
      const [, force] = useState(0);
      setShown = set;
      if (shown === null) return null;
      return createElement(Composer, {
        placeholder: "Message Claude on the Dell",
        draftKey: shown,
        value: drafts[shown] ?? "",
        onDraftChange: (d: string) => {
          drafts[shown] = d;
          force((x) => x + 1);
        },
        ...(onSend ? { onSend } : {}),
      });
    }
    return { App, drafts, show: (s: string | null) => act(() => setShown(s)) };
  }

  it("reports every edit and keeps a draft per session across switching", async () => {
    const app = makeApp();
    act(() => root.render(createElement(app.App)));
    await type("draft for a");
    expect(app.drafts.a).toBe("draft for a");
    await app.show("b");
    expect(field().value).toBe("");
    await type("draft for b");
    await app.show(null);
    await app.show("a");
    expect(field().value).toBe("draft for a");
    await app.show("b");
    expect(field().value).toBe("draft for b");
  });

  it("shows a value the app sets", async () => {
    const app = makeApp();
    act(() => root.render(createElement(app.App)));
    app.drafts.a = "quoted from a message";
    await app.show("b");
    await app.show("a");
    expect(field().value).toBe("quoted from a message");
  });

  it("a send pending while the session is switched away lands in the app's draft without destroying later text", async () => {
    const h = pending();
    const app = makeApp(h.onSend);
    act(() => root.render(createElement(app.App)));
    await type("first");
    await clickSend();
    await app.show("b");
    await type("other session");
    await app.show("a");
    await type(" then this");
    await app.show("b");
    await h.resolve("sent");
    expect(app.drafts.a).toBe(" then this");
    expect(app.drafts.b).toBe("other session");
    await app.show("a");
    expect(field().value).toBe(" then this");
  });

  it("removes the sent text through onDraftChange while shown", async () => {
    const h = pending();
    const app = makeApp(h.onSend);
    act(() => root.render(createElement(app.App)));
    await type("hello");
    await clickSend();
    await type(" world");
    await h.resolve("sent");
    expect(field().value).toBe(" world");
    expect(app.drafts.a).toBe(" world");
  });
});

describe("Stop", () => {
  const stopButton = () => host.querySelector<HTMLButtonElement>('button[aria-label^="Stop"]');
  it("is there only while there is something to stop, never in Send's place, and leaves the draft alone", async () => {
    let stops = 0;
    render({ onSend: () => "sent" });
    expect(stopButton()).toBeNull();
    const send = sendButton();
    type("a draft");
    render({ onSend: () => "sent", onStop: () => void stops++ });
    expect(sendButton()).toBe(send);
    expect(stopButton()!.compareDocumentPosition(send) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(stopButton()!.type).toBe("button");
    await act(async () => stopButton()!.click());
    expect([stops, field().value]).toEqual([1, "a draft"]);
    render({ onSend: () => "sent", onStop: () => void stops++, stopping: true });
    expect([stopButton()!.getAttribute("aria-label"), stopButton()!.getAttribute("aria-disabled"), stopButton()!.disabled]).toEqual(["Stopping the reply", "true", false]);
    await act(async () => stopButton()!.click());
    expect(stops).toBe(1);
    render({ onSend: () => "sent" });
    expect([stopButton(), field().value]).toEqual([null, "a draft"]);
  });

  it("when it goes away with keyboard focus on it, the focus goes to the field, not to the page", async () => {
    render({ onSend: () => "sent", onStop: () => {} });
    act(() => stopButton()!.focus());
    expect([document.activeElement === stopButton(), stopButton()!.matches(":focus-visible")]).toEqual([true, true]);
    render({ onSend: () => "sent" });
    expect([stopButton(), document.activeElement === field()]).toEqual([null, true]);
  });
});
