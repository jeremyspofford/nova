// @vitest-environment happy-dom
// The shell on a phone (phone.ts): the keyboard, and a status bar iOS does not mention.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fitPhone, keyboardEdges, unsaidStatusBar } from "../phone.ts";

describe("the keyboard", () => {
  const up = { layoutHeight: 793, height: 457, offsetTop: 0, scale: 1 };
  it("up: the shell ends where the keyboard starts", () => expect(keyboardEdges(up)).toEqual({ top: 0, bottom: 336 }));
  it("iOS pushed the page up: the shell follows, so the header stays in view", () => {
    expect(keyboardEdges({ ...up, offsetTop: 200 })).toEqual({ top: 200, bottom: 136 });
    expect(keyboardEdges({ ...up, offsetTop: 400 })).toEqual({ top: 400, bottom: 0 });
  });
  it("none: no number at all, whatever the browser's bars do", () => {
    expect(keyboardEdges({ ...up, height: 793 })).toBeNull();
    expect(keyboardEdges({ ...up, height: 710 })).toBeNull();
  });
  it("zoomed in: left alone", () => expect(keyboardEdges({ ...up, scale: 1.5 })).toBeNull());
});

describe("the status bar", () => {
  const under = { installed: true, insetTop: 0, insetBottom: 34, windowHeight: 852, windowWidth: 393, screenHeight: 852 };
  it("the page is under it and iOS says 0: kept clear of", () => {
    expect(unsaidStatusBar(under)).toBe(59);
    expect(unsaidStatusBar({ ...under, insetBottom: 0, windowHeight: 667, windowWidth: 375, screenHeight: 667 })).toBe(20);
  });
  it("nothing is added when iOS says the inset, the page starts below the bar, on its side, or in Safari", () => {
    expect(unsaidStatusBar({ ...under, insetTop: 59 })).toBeNull();
    expect(unsaidStatusBar({ ...under, windowHeight: 793 })).toBeNull();
    expect(unsaidStatusBar({ ...under, windowHeight: 393, windowWidth: 852 })).toBeNull();
    expect(unsaidStatusBar({ ...under, installed: false })).toBeNull();
  });
});

describe("fitPhone, wired to the window", () => {
  const root = document.documentElement;
  const real = Object.getOwnPropertyDescriptor(window, "visualViewport");
  let vv: EventTarget & { height: number; offsetTop: number; scale: number };
  let field: HTMLTextAreaElement;
  const edges = () => [root.style.getPropertyValue("--nova-keyboard-top"), root.style.getPropertyValue("--nova-keyboard-bottom"), root.hasAttribute("data-nova-keyboard")];
  const seen = (height: number, offsetTop: number, event: "resize" | "scroll") => {
    Object.assign(vv, { height, offsetTop });
    vv.dispatchEvent(new Event(event));
  };
  const UP = ["0px", "336px", true];
  const NONE = ["", "", false];
  beforeEach(() => {
    vv = Object.assign(new EventTarget(), { height: 793, offsetTop: 0, scale: 1 });
    Object.defineProperty(window, "visualViewport", { value: vv, configurable: true });
    vi.spyOn(root, "clientHeight", "get").mockReturnValue(793);
    field = document.body.appendChild(document.createElement("textarea"));
    fitPhone();
  });
  afterEach(() => {
    seen(793, 0, "resize");
    field.remove();
    vi.restoreAllMocks();
    if (real) Object.defineProperty(window, "visualViewport", real);
    else Reflect.deleteProperty(window, "visualViewport");
  });

  it("follows the keyboard up and down", () => {
    expect(edges()).toEqual(NONE);
    seen(457, 0, "resize");
    expect(edges()).toEqual(UP);
    seen(793, 0, "resize");
    expect(edges()).toEqual(NONE);
  });
  it("follows the page being pushed up under it", () => {
    seen(457, 0, "resize");
    seen(457, 200, "scroll");
    expect(edges()).toEqual(["200px", "136px", true]);
  });
  it("nothing moves when a button takes the focus from the field: not then, and not at what the window says next", () => {
    field.focus();
    seen(457, 0, "resize");
    field.blur();
    expect(edges()).toEqual(UP);
    seen(457, 0, "scroll");
    expect(edges()).toEqual(UP);
    field.focus();
    expect(edges()).toEqual(UP);
  });
});
