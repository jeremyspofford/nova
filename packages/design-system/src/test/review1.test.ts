// @vitest-environment happy-dom
// PR #8 review 1: Dictate only with a handler (B2), BackLink (7), Choices
// for the seat override (B3), delete buttons named after their message (6),
// and clearing a stale "Not sent" line once its cause is gone (5).
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import type { Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BackLink } from "../components/BackLink.tsx";
import { Choices } from "../components/Choices.tsx";
import { clearNotSent, Composer } from "../components/Composer.tsx";
import { Message } from "../components/Message.tsx";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  sessionStorage.clear();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});
const noop = () => {};

describe("Composer: Dictate only when it does something", () => {
  it("no onDictate: no Dictate button", () => {
    expect(renderToStaticMarkup(createElement(Composer, { placeholder: "Message", onSend: () => "sent" as const }))).not.toContain("Dictate");
  });
  it("with onDictate: the button is there and calls it", () => {
    let called = 0;
    act(() => root.render(createElement(Composer, { placeholder: "Message", onDictate: () => void called++ })));
    act(() => host.querySelector<HTMLButtonElement>('button[aria-label="Dictate"]')!.click());
    expect(called).toBe(1);
  });
});

describe("Composer: clearNotSent", () => {
  const sendAndRefuse = async (key: string, cause?: string) => {
    act(() => root.render(createElement(Composer, { placeholder: "Message", draftKey: key, onSend: () => ({ notSent: "the hub didn't let this device in. Sign in again.", ...(cause ? { cause } : {}) }) })));
    const f = host.querySelector("textarea")!;
    act(() => {
      f.value = "hello";
      f.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="Send"]')!.click());
  };
  const feedback = () => host.querySelector(".nova-composer-feedback")?.textContent ?? null;
  it("removes a Not sent line with that cause, also for a draft no Composer shows, and keeps the text", async () => {
    await sendAndRefuse("k-signed-out", "signed-out");
    expect(feedback()).toContain("Sign in again");
    act(() => root.render(createElement("div")));
    clearNotSent("signed-out");
    act(() => root.render(createElement(Composer, { placeholder: "Message", draftKey: "k-signed-out", onSend: () => "sent" as const })));
    expect(feedback()).toBeNull();
    expect(host.querySelector("textarea")!.value).toBe("hello");
  });
  it("clears a shown line at once", async () => {
    await sendAndRefuse("k-shown", "signed-out");
    act(() => clearNotSent("signed-out"));
    expect(feedback()).toBeNull();
  });
  it("leaves a line with another cause, or none", async () => {
    await sendAndRefuse("k-other");
    act(() => clearNotSent("signed-out"));
    expect(feedback()).toContain("Not sent");
  });
});

describe("BackLink", () => {
  it("is a link with its label that navigates through onClick, not the href", () => {
    let clicked = 0;
    act(() => root.render(createElement(BackLink, { href: "#sessions", label: "Sessions", onClick: () => void clicked++ })));
    const a = host.querySelector("a")!;
    expect(a.getAttribute("href")).toBe("#sessions");
    expect(a.textContent).toBe("Sessions");
    expect(a.className).toBe("nova-back-link");
    const e = new MouseEvent("click", { bubbles: true, cancelable: true });
    act(() => void a.dispatchEvent(e));
    expect(clicked).toBe(1);
    expect(e.defaultPrevented).toBe(true);
  });
});

describe("Message delete: named after its message", () => {
  it("Delete says whose message and when, and is described by the message's text", () => {
    act(() => root.render(createElement(Message, { from: "owner", time: "14:02", onDelete: noop, children: "What changed on the hub today?" })));
    const del = host.querySelector<HTMLButtonElement>(".nova-message-action")!;
    expect(del.getAttribute("aria-label")).toBe("Delete your message from 14:02");
    const body = document.getElementById(del.getAttribute("aria-describedby")!)!;
    expect(body.textContent).toBe("What changed on the hub today?");
  });
  it("the confirmation's buttons are tied to the message too", () => {
    act(() => root.render(createElement(Message, { from: "nova", time: "14:03", onDelete: noop, children: "Two services restarted." })));
    act(() => host.querySelector<HTMLButtonElement>(".nova-message-action")!.click());
    const [yes, keep] = [...host.querySelectorAll<HTMLButtonElement>(".nova-message-action")];
    expect(yes!.getAttribute("aria-label")).toBe("Delete Nova's message from 14:03 for good");
    expect(keep!.getAttribute("aria-label")).toBe("Keep Nova's message from 14:03");
    expect(document.getElementById(yes!.getAttribute("aria-describedby")!)!.textContent).toBe("Two services restarted.");
  });
});

describe("Choices", () => {
  const options = [
    { value: "", label: "Let Nova pick", detail: "Claude (subscription): your Default Seat." },
    { value: "codex-sub", label: "Codex (subscription) on dell", status: { status: "down" as const, words: "Not connected" }, detail: "It is not connected yet.", unavailable: true },
    { value: "local-qwen", label: "Qwen (local) on dell", status: { status: "live" as const, words: "Connected" } },
  ];
  it("is a labelled group of radios, one checked, with status and detail per option", () => {
    const html = renderToStaticMarkup(createElement(Choices, { legend: "Seat", name: "seat", value: "", options, onChange: noop }));
    expect(html).toMatch(/<fieldset class="nova-choices"><legend class="nova-choices-legend">Seat<\/legend>/);
    expect((html.match(/type="radio"/g) ?? []).length).toBe(3);
    expect(html).toMatch(/<input[^>]*value=""[^>]*checked=""|<input[^>]*checked=""[^>]*value=""/);
    expect(html).toContain("Not connected");
    expect(html).toContain("It is not connected yet.");
    expect(html).toMatch(/data-unavailable=""/);
  });
  it("an unavailable option can still be chosen (to see why), and says it is unavailable", () => {
    let chosen = "";
    act(() => root.render(createElement(Choices, { legend: "Seat", name: "seat", value: "", options, onChange: (v: string) => void (chosen = v) })));
    const radio = host.querySelector<HTMLInputElement>('input[value="codex-sub"]')!;
    expect(radio.disabled).toBe(false);
    act(() => radio.click());
    expect(chosen).toBe("codex-sub");
    expect(host.querySelector('[data-unavailable] .nova-choice-detail')!.textContent).toContain("It is not connected yet.");
  });
});
