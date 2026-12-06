// @vitest-environment happy-dom
// PR #8 review 5, the design system's part: a message that arrives from
// another tab doesn't scroll the reader (N1); drafts can be listed and
// forgotten (N2); a message's buttons are one control tall (N5).
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import type { Root } from "react-dom/client";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { clearDrafts, Composer, unsentDrafts } from "../components/Composer.tsx";
import { Message, MessageList } from "../components/Message.tsx";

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

it("the owner's message from elsewhere leaves a scrolled-up reader where they are; one sent here brings them down", () => {
  const show = (...msgs: { id: string; elsewhere?: boolean }[]) =>
    act(() => root.render(createElement(MessageList, null, msgs.map((m) => createElement(Message, { key: m.id, from: "owner", time: "13:50", elsewhere: m.elsewhere ?? false, children: m.id })))));
  show({ id: "a" });
  const el = host.querySelector<HTMLDivElement>(".nova-message-list")!;
  let top = 600;
  Object.defineProperty(el, "clientHeight", { get: () => 400 });
  Object.defineProperty(el, "scrollHeight", { get: () => 1000 });
  Object.defineProperty(el, "scrollTop", { get: () => top, set: (v: number) => void (top = Math.min(v, 600)) });
  const scrollTo = (v: number) => {
    top = v;
    act(() => void el.dispatchEvent(new Event("scroll")));
  };
  scrollTo(600);
  scrollTo(100);
  show({ id: "a" }, { id: "b", elsewhere: true });
  expect(top).toBe(100);
  show({ id: "a" }, { id: "b", elsewhere: true }, { id: "c" });
  expect(top).toBe(600);
});

it("drafts holding text are listed, and forgotten on request, in memory and in storage", () => {
  sessionStorage.setItem("nova-draft:not-opened", "typed before a reload");
  act(() => root.render(createElement(Composer, { placeholder: "x", draftKey: "opened", onSend: () => "sent" as const })));
  const field = host.querySelector("textarea")!;
  act(() => {
    field.value = "typed";
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  act(() => root.render(createElement("p")));
  expect(unsentDrafts().sort()).toEqual(["not-opened", "opened"]);
  clearDrafts();
  expect(unsentDrafts()).toEqual([]);
  expect(sessionStorage.length).toBe(0);
  act(() => root.render(createElement(Composer, { placeholder: "x", draftKey: "opened", onSend: () => "sent" as const })));
  expect(host.querySelector("textarea")!.value).toBe("");
});

it("a message's buttons are one control high and wide, whatever the screen", () => {
  const css = readFileSync(join(import.meta.dirname, "../styles/components.css"), "utf8");
  const rule = /\.nova-message-action \{([^}]*)\}/.exec(css)![1]!;
  expect(rule).toContain("min-width: var(--nova-size-control)");
  expect(rule).toContain("--nova-hit: calc((var(--nova-size-control) - var(--nova-text-xs-line)) / 2)");
  expect(rule).toContain("padding: var(--nova-hit)");
});
