// @vitest-environment happy-dom
// MessageList keeps the newest message in view while the reader is at the
// bottom, also when the layout changes between a scroll event and the resize
// that follows (a notice above the list swapped for a taller one as a reply
// fails). happy-dom does no layout, so the list's metrics are set by hand and
// ResizeObserver is driven by the test, in the order Chromium was seen to
// deliver them on a phone (review 1, B1).
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import type { Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Message, MessageList } from "../components/Message.tsx";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let observers: (() => void)[] = [];
class FakeResizeObserver {
  readonly #cb: () => void;
  constructor(cb: () => void) {
    this.#cb = cb;
    observers.push(this.#cb);
  }
  observe() {}
  unobserve() {}
  disconnect() {
    observers = observers.filter((o) => o !== this.#cb);
  }
}

let host: HTMLDivElement;
let root: Root;
const realRO = globalThis.ResizeObserver;
beforeEach(() => {
  observers = [];
  (globalThis as { ResizeObserver: unknown }).ResizeObserver = FakeResizeObserver;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  (globalThis as { ResizeObserver: unknown }).ResizeObserver = realRO;
});

/** The list with scroll metrics the test controls; scrollTop clamps as a browser's does. */
function mount() {
  act(() =>
    root.render(
      createElement(MessageList, null, [
        createElement(Message, { key: 1, from: "owner", time: "13:50", children: "Earlier" }),
        createElement(Message, { key: 2, from: "nova", time: "13:51", children: "Reply" }),
      ]),
    ),
  );
  const el = host.querySelector<HTMLDivElement>(".nova-message-list")!;
  const m = { top: 0, client: 400, scroll: 1000 };
  Object.defineProperty(el, "clientHeight", { get: () => m.client, configurable: true });
  Object.defineProperty(el, "scrollHeight", { get: () => m.scroll, configurable: true });
  Object.defineProperty(el, "scrollTop", {
    get: () => m.top,
    set: (v: number) => {
      m.top = Math.max(0, Math.min(v, m.scroll - m.client));
    },
    configurable: true,
  });
  const scroll = () => act(() => void el.dispatchEvent(new Event("scroll")));
  const resized = () => act(() => observers.forEach((o) => o()));
  // At the bottom to start with.
  m.top = m.scroll - m.client;
  scroll();
  return { el, m, scroll, resized };
}

describe("MessageList follows the bottom through a layout change", () => {
  it("a scroll event read after the layout grew does not stop it following (the phone send)", () => {
    const { m, scroll, resized } = mount();
    // The owner's message lands and the pre-send notice goes: the list grows, the browser clamps.
    m.client = 430;
    m.scroll = 1313;
    resized();
    expect(m.top).toBe(m.scroll - m.client);
    // The failure notice arrives before the scroll event from that is delivered:
    // the list is shorter and the content taller, so the event reads "not at the bottom".
    m.client = 387;
    m.scroll = 1394;
    scroll();
    resized();
    expect(m.scroll - m.client - m.top).toBe(0);
  });
  it("the list shrinking (a taller notice, the keyboard) keeps the newest message in view", () => {
    const { m, resized } = mount();
    m.client = 300;
    resized();
    expect(m.scroll - m.client - m.top).toBe(0);
  });
  it("once the reader scrolls up, it leaves the position alone", () => {
    const { m, scroll, resized } = mount();
    m.top -= 200;
    scroll();
    m.scroll += 120;
    resized();
    expect(m.top).toBe(400);
  });
  it("scrolling back to the bottom starts following again", () => {
    const { m, scroll, resized } = mount();
    m.top -= 200;
    scroll();
    m.top = m.scroll - m.client;
    scroll();
    m.scroll += 120;
    resized();
    expect(m.scroll - m.client - m.top).toBe(0);
  });
});
