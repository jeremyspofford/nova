// The shell on a phone (phone.ts): the keyboard, and a status bar iOS does not mention.
import { describe, expect, it } from "vitest";
import { keyboardEdges, unsaidStatusBar } from "../phone.ts";

describe("the keyboard", () => {
  const up = { layoutHeight: 793, height: 457, offsetTop: 0, scale: 1, typing: true };
  it("up: the shell ends where the keyboard starts", () => expect(keyboardEdges(up)).toEqual({ top: 0, bottom: 336 }));
  it("iOS pushed the page up: the shell follows, so the header stays in view", () => {
    expect(keyboardEdges({ ...up, offsetTop: 200 })).toEqual({ top: 200, bottom: 136 });
    expect(keyboardEdges({ ...up, offsetTop: 400 })).toEqual({ top: 400, bottom: 0 });
  });
  it("none: no number at all, whatever the browser's bars do", () => {
    expect(keyboardEdges({ ...up, height: 793 })).toBeNull();
    expect(keyboardEdges({ ...up, height: 710 })).toBeNull();
    expect(keyboardEdges({ ...up, typing: false })).toBeNull();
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
