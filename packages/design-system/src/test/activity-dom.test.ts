// @vitest-environment happy-dom
// ActivityList, ConfirmBar, the navigation badge, and kept drafts.
import { MessageSquare } from "lucide-react";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import type { Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Button } from "../components/Button.tsx";
import { ActivityList, AppShell, Composer, ConfirmBar, discardDraft, keptDraft } from "../index.ts";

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

it("a row's link is named by its title and described by its line, spend and time; its buttons are outside it", () => {
  const onOpen = vi.fn();
  act(() => root.render(createElement(ActivityList, { label: "Now", onOpen, items: [{ id: "a", title: "Count", href: "#a", status: "live", line: "Running", time: "4s", facts: "$0.03", actions: createElement("button", null, "Stop") }] })));
  const a = host.querySelector("a")!;
  expect(document.getElementById(a.getAttribute("aria-labelledby")!)?.textContent).toBe("Count");
  expect(a.getAttribute("aria-describedby")!.split(" ").map((x) => document.getElementById(x)?.textContent)).toEqual(["Running", "$0.03 4s"]);
  expect(a.querySelector("button")).toBeNull();
  act(() => void a.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, ctrlKey: true })));
  expect(onOpen).not.toHaveBeenCalled();
  act(() => a.click());
  expect(onOpen).toHaveBeenCalledWith("a");
});

it("ConfirmBar starts on the way out, and Escape keeps", () => {
  const onKeep = vi.fn();
  const onConfirm = vi.fn();
  act(() => root.render(createElement(ConfirmBar, { question: "Stop?", confirmLabel: "Stop for good", keepLabel: "Keep it going", onKeep, onConfirm, returnFocus: () => {} })));
  expect(document.activeElement?.textContent).toBe("Keep it going");
  act(() => void document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
  expect(onKeep).toHaveBeenCalledOnce();
  expect(onConfirm).not.toHaveBeenCalled();
});

it("a destination's badge says what it counts, and is not there at zero", () => {
  const shell = (count: number) =>
    act(() => root.render(createElement(AppShell, { destinations: [{ id: "a", label: "A", icon: MessageSquare, badge: { count, label: "2 need your answer" } }], active: "a", children: null })));
  shell(2);
  expect(host.querySelector(".nova-badge")?.getAttribute("aria-label")).toBe("2 need your answer");
  shell(0);
  expect(host.querySelector(".nova-badge")).toBeNull();
});

it("a kept draft can be read and thrown away, shown or not", () => {
  sessionStorage.setItem("nova-draft:k1", "kept");
  expect(keptDraft("k1")).toBe("kept");
  act(() => root.render(createElement(Composer, { placeholder: "x", draftKey: "k1" })));
  act(() => discardDraft("k1"));
  expect(host.querySelector("textarea")!.value).toBe("");
  expect(keptDraft("k1")).toBe("");
  expect(sessionStorage.getItem("nova-draft:k1")).toBeNull();
});

it("an unavailable button keeps focus and does nothing", () => {
  const onClick = vi.fn();
  const show = (unavailable: boolean) => act(() => root.render(createElement(Button, { unavailable, onClick }, "Pause")));
  show(false);
  const b = host.querySelector("button")!;
  b.focus();
  show(true);
  act(() => b.click());
  expect(onClick).not.toHaveBeenCalled();
  expect([document.activeElement, b.disabled, b.getAttribute("aria-disabled")]).toEqual([b, false, "true"]);
  show(false);
  act(() => b.click());
  expect(onClick).toHaveBeenCalledTimes(1);
});
