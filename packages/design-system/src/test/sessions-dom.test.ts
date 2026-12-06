// @vitest-environment happy-dom
// Drives the real SessionList in sidebar ("fit") mode through live resizes.
// happy-dom has no layout, so the sidebar box reports a height the test sets
// and a content height computed from what is rendered.
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import type { Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SessionList } from "../components/SessionList.tsx";
import type { SessionGroupData, SessionRowData } from "../components/SessionList.tsx";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ROW = 40;
const MACHINE = 24;
const ALL = 32;

const row = (id: string, updated: string): SessionRowData => ({
  id,
  agent: "Claude",
  project: "nova",
  title: id,
  namespace: "personal",
  status: "idle",
  meta: updated.slice(11),
  updated,
});

const groups: SessionGroupData[] = [
  {
    machine: "Dell XPS 8960",
    machineStatus: "Online",
    machineState: "live",
    sessions: [row("a", "2026-12-05T22:51"), row("b", "2026-12-05T22:50"), row("c", "2026-12-05T22:47"), row("d", "2026-12-05T22:44"), row("e", "2026-12-05T22:22")],
  },
];
const FULL = MACHINE + 5 * ROW + ALL;

/** ResizeObserver stand-in: the test decides when a resize happens. */
const observers: ResizeObserverCallback[] = [];
class FakeResizeObserver {
  private cb: ResizeObserverCallback;
  constructor(cb: ResizeObserverCallback) {
    this.cb = cb;
  }
  observe() {
    observers.push(this.cb);
  }
  unobserve() {}
  disconnect() {
    const i = observers.indexOf(this.cb);
    if (i >= 0) observers.splice(i, 1);
  }
}

let box: HTMLDivElement;
let root: Root;
let boxHeight = FULL;

const contentHeight = () =>
  box.querySelectorAll(".nova-session-machine").length * MACHINE +
  box.querySelectorAll(".nova-session-row").length * ROW +
  box.querySelectorAll(".nova-session-all").length * ALL;
const rows = () => box.querySelectorAll(".nova-session-row").length;
const allRowShown = () => box.querySelector(".nova-session-all") !== null;
const resizeTo = (h: number) =>
  act(async () => {
    boxHeight = h;
    for (const cb of [...observers]) cb([], {} as ResizeObserver);
  });

beforeEach(() => {
  (globalThis as { ResizeObserver: unknown }).ResizeObserver = FakeResizeObserver;
  observers.length = 0;
  boxHeight = FULL;
  box = document.createElement("div");
  Object.defineProperty(box, "clientHeight", { get: () => boxHeight });
  Object.defineProperty(box, "scrollHeight", { get: () => Math.max(boxHeight, contentHeight()) });
  document.body.append(box);
  root = createRoot(box);
});
afterEach(() => {
  act(() => root.unmount());
  box.remove();
});

const render = () =>
  act(() => root.render(createElement(SessionList, { groups, selectedId: "a", fit: { allHref: "?screen=sessions" } })));

describe("SessionList fit: re-fits on every resize, both directions", () => {
  it("shows every session when they all fit", async () => {
    await render();
    expect(rows()).toBe(5);
    expect(allRowShown()).toBe(true);
  });

  it("shrinks when the box shrinks after showing everything (large -> small)", async () => {
    await render();
    expect(rows()).toBe(5);
    await resizeTo(MACHINE + 2 * ROW + ALL);
    expect(rows()).toBe(2);
    expect(contentHeight()).toBeLessThanOrEqual(boxHeight);
    expect(allRowShown()).toBe(true);
  });

  it("grows back when the box grows (small -> large), and shrinks again", async () => {
    boxHeight = MACHINE + 2 * ROW + ALL;
    await render();
    expect(rows()).toBe(2);
    await resizeTo(FULL);
    expect(rows()).toBe(5);
    await resizeTo(MACHINE + 3 * ROW + ALL);
    expect(rows()).toBe(3);
    expect(contentHeight()).toBeLessThanOrEqual(boxHeight);
    await resizeTo(FULL);
    expect(rows()).toBe(5);
  });

  it("keeps the selected session when only one fits", async () => {
    await render();
    await resizeTo(MACHINE + ROW + ALL);
    expect(rows()).toBe(1);
    expect(box.querySelector('[aria-current="page"]')).not.toBeNull();
  });
});

describe("SessionList fit: the selected session is always shown", () => {
  it("never drops the selected session, even when one row and its machine heading do not fit", async () => {
    await render();
    await resizeTo(ROW + ALL);
    expect(rows()).toBe(1);
    expect(box.querySelector('[aria-current="page"]')).not.toBeNull();
    // The heading gives way first: the selected row and "All sessions" fit.
    expect(box.querySelectorAll(".nova-session-machine").length).toBe(0);
    expect(contentHeight()).toBeLessThanOrEqual(boxHeight);
    expect(allRowShown()).toBe(true);
  });

  it("brings the heading back when the box grows again", async () => {
    await render();
    await resizeTo(ROW + ALL);
    await resizeTo(MACHINE + 2 * ROW + ALL);
    expect(rows()).toBe(2);
    expect(box.querySelectorAll(".nova-session-machine").length).toBe(1);
  });

  it("with nothing selected, may show no rows: only All sessions", async () => {
    await act(() => root.render(createElement(SessionList, { groups, fit: { allHref: "?screen=sessions" } })));
    await resizeTo(ALL);
    expect(rows()).toBe(0);
    expect(allRowShown()).toBe(true);
  });
});

describe("SessionRow status words", () => {
  it("says the status in words, or the row's own statusLabel when the state is not known", async () => {
    const unknown = { ...row("u", "2026-12-05T22:51"), status: "off" as const, statusLabel: "State unknown", meta: "last seen 22:51" };
    const g: SessionGroupData[] = [{ machine: "Dell XPS 8960", machineStatus: "Unknown", machineState: "off", sessions: [row("i", "2026-12-05T22:47"), unknown] }];
    await act(() => root.render(createElement(SessionList, { groups: g })));
    const labels = [...box.querySelectorAll(".nova-dot")].map((d) => d.getAttribute("aria-label"));
    expect(labels).toEqual(["Idle", "State unknown"]);
  });
});
