// @vitest-environment happy-dom
// PR #8 review 3, the design system's part:
// B3: sending brings the conversation to its newest message and it follows
//     again; scrolled up while new content arrives, a "Jump to latest"
//     button (keyboard reachable) offers the way down.
// B4: a send settled later (settleSend): saved -> the text leaves the field.
// N5: a StatePanel replacing a list that held focus takes focus (its title).
// N6: BackLink leaves modified clicks (new tab, new window) to the browser.
// N7: the streaming message is aria-busy, so the log is not re-read per piece.
// N8: Choices ids never collide (a value "default" next to the "" default).
// N9: the new CSS uses tokens where they exist.
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import type { Root } from "react-dom/client";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BackLink } from "../components/BackLink.tsx";
import { Choices } from "../components/Choices.tsx";
import { Composer, settleSend } from "../components/Composer.tsx";
import { Message, MessageList } from "../components/Message.tsx";
import { StatePanel } from "../components/StatePanel.tsx";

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
  sessionStorage.clear();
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

type Msg = { id: number; from: "owner" | "nova"; text: string };
const list = (msgs: Msg[], streaming?: string) =>
  createElement(MessageList, null, [
    ...msgs.map((m) => createElement(Message, { key: m.id, from: m.from, time: "13:50", children: m.text })),
    ...(streaming !== undefined ? [createElement(Message, { key: "s", from: "nova", time: "13:59", note: "Replying", busy: true, children: streaming })] : []),
  ]);

function mountList(msgs: Msg[]) {
  act(() => root.render(list(msgs)));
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
  m.top = m.scroll - m.client;
  scroll();
  return { el, m, scroll, resized };
}

const base: Msg[] = [
  { id: 1, from: "owner", text: "Earlier" },
  { id: 2, from: "nova", text: "Reply" },
];
const jump = () => [...host.querySelectorAll("button")].find((b) => b.textContent === "Jump to latest") ?? null;

describe("B3: sending from a scrolled-up position", () => {
  it("the owner's new message brings the list to its newest message, and it follows again", () => {
    const { m, scroll, resized } = mountList(base);
    m.top = 100; // the reader scrolled up
    scroll();
    m.scroll = 1100;
    act(() => root.render(list([...base, { id: 3, from: "owner", text: "Sent from up here" }])));
    resized();
    expect(m.top).toBe(m.scroll - m.client);
    // Following again: the reply streaming in keeps it at the bottom.
    m.scroll = 1200;
    act(() => root.render(list([...base, { id: 3, from: "owner", text: "Sent from up here" }], "Strea")));
    resized();
    expect(m.top).toBe(m.scroll - m.client);
    expect(jump()).toBeNull();
  });

  it("scrolled up while a reply arrives: no jump, a Jump to latest button; pressing it goes down, follows again, focus stays in the list", () => {
    const { el, m, scroll, resized } = mountList(base);
    m.top = 100;
    scroll();
    expect(jump()).toBeNull();
    m.scroll = 1100;
    act(() => root.render(list([...base, { id: 3, from: "nova", text: "Something new" }])));
    resized();
    expect(m.top).toBe(100);
    const b = jump();
    expect(b).not.toBeNull();
    expect(b!.tagName).toBe("BUTTON");
    expect(b!.getAttribute("type")).toBe("button");
    act(() => b!.click());
    expect(m.top).toBe(m.scroll - m.client);
    expect(jump()).toBeNull();
    expect(el.contains(document.activeElement) || document.activeElement === el).toBe(true);
    m.scroll = 1200;
    act(() => root.render(list([...base, { id: 3, from: "nova", text: "Something new" }, { id: 4, from: "nova", text: "More" }])));
    resized();
    expect(m.top).toBe(m.scroll - m.client);
  });

  it("the button goes away when the reader scrolls back down", () => {
    const { m, scroll, resized } = mountList(base);
    m.top = 100;
    scroll();
    m.scroll = 1100;
    act(() => root.render(list([...base, { id: 3, from: "nova", text: "Something new" }])));
    resized();
    expect(jump()).not.toBeNull();
    m.top = m.scroll - m.client;
    scroll();
    expect(jump()).toBeNull();
  });

  it("the design system styles it: sticky at the list's foot, from tokens", () => {
    const css = readFileSync(join(import.meta.dirname, "../styles/components.css"), "utf8");
    const rule = css.match(/\n\.nova-jump-latest \{([^}]*)\}/)?.[1] ?? "";
    expect(rule).toMatch(/position:\s*sticky/);
    expect(rule).not.toMatch(/\d+px/);
  });
});

describe("N7: the streaming message is busy, so a screen reader is not read each piece", () => {
  it("aria-busy on the message streaming in; not on stored ones", () => {
    act(() => root.render(list(base, "Strea")));
    const articles = [...host.querySelectorAll("article.nova-message")];
    expect(articles.at(-1)!.getAttribute("aria-busy")).toBe("true");
    expect(articles[0]!.hasAttribute("aria-busy")).toBe(false);
  });
});

describe("B1/B4: settleSend", () => {
  const send = async (result: unknown) => {
    act(() => root.render(createElement(Composer, { placeholder: "Message", draftKey: "k-settle", onSend: () => result as never })));
    const f = host.querySelector("textarea")!;
    act(() => {
      f.value = "Did it save?";
      f.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="Send"]')!.click());
    return f;
  };
  it("saved later: the text leaves the field and the line says Saved", async () => {
    const f = await send({ unconfirmed: "it may already be saved." });
    expect(f.value).toBe("Did it save?");
    act(() => settleSend("k-settle", { saved: "Saved — the hub had stored it." }));
    expect(f.value).toBe("");
    expect(host.querySelector(".nova-composer-feedback")?.textContent).toBe("Saved — the hub had stored it.");
  });
  it("not stored: Not sent, the text kept", async () => {
    const f = await send({ unconfirmed: "it may already be saved." });
    act(() => settleSend("k-settle", { notSent: "it isn't among the saved messages." }));
    expect(f.value).toBe("Did it save?");
    expect(host.querySelector(".nova-composer-feedback")?.textContent).toBe("Not sent — it isn't among the saved messages.");
  });
  it("a field rewritten since is left alone", async () => {
    const f = await send({ unconfirmed: "it may already be saved." });
    act(() => {
      f.value = "Something else";
      f.dispatchEvent(new Event("input", { bubbles: true }));
    });
    act(() => settleSend("k-settle", { saved: "Saved." }));
    expect(f.value).toBe("Something else");
  });
  it("{ saved } from the handler: the text leaves the field, the line says why", async () => {
    const f = await send({ saved: "Saved — it was already stored." });
    expect(f.value).toBe("");
    expect(host.querySelector(".nova-composer-feedback")?.textContent).toBe("Saved — it was already stored.");
  });
});

describe("N5: a StatePanel that replaces focused content takes focus", () => {
  it("focus lost to the page: the panel's title takes it", () => {
    const b = document.createElement("button");
    host.append(b);
    b.focus();
    b.remove(); // what a deleted last message's Delete button does
    act(() => root.render(createElement(StatePanel, { kind: "empty", title: "No messages yet", takeFocus: true })));
    expect(document.activeElement?.classList.contains("nova-state-title")).toBe(true);
  });
  it("focus elsewhere on purpose: left there", () => {
    const b = document.createElement("button");
    document.body.append(b);
    b.focus();
    act(() => root.render(createElement(StatePanel, { kind: "empty", title: "No messages yet", takeFocus: true })));
    expect(document.activeElement).toBe(b);
    b.remove();
  });
});

describe("N6: BackLink and modified clicks", () => {
  const click = (init: MouseEventInit) => {
    let calls = 0;
    act(() => root.render(createElement(BackLink, { href: "#sessions", label: "Sessions", onClick: () => void calls++ })));
    const a = host.querySelector("a")!;
    const e = new MouseEvent("click", { bubbles: true, cancelable: true, ...init });
    act(() => void a.dispatchEvent(e));
    return { calls, prevented: e.defaultPrevented };
  };
  it("a plain click navigates in the app", () => {
    expect(click({ button: 0 })).toEqual({ calls: 1, prevented: true });
  });
  for (const [name, init] of [
    ["ctrl", { ctrlKey: true }],
    ["meta", { metaKey: true }],
    ["shift", { shiftKey: true }],
    ["alt", { altKey: true }],
    ["middle button", { button: 1 }],
  ] as [string, MouseEventInit][]) {
    it(`${name}-click is left to the browser`, () => {
      expect(click({ button: 0, ...init })).toEqual({ calls: 0, prevented: false });
    });
  }
});

describe("N8: Choices ids never collide", () => {
  it("a value 'default' next to the '' default: distinct ids, each label names its own radio", () => {
    act(() =>
      root.render(
        createElement(Choices, {
          legend: "Seat",
          name: "seat",
          value: "",
          options: [
            { value: "", label: "Let Nova pick" },
            { value: "default", label: "The seat called default" },
            { value: "a b", label: "Spaced" },
          ],
          onChange: () => {},
        }),
      ),
    );
    const radios = [...host.querySelectorAll<HTMLInputElement>("input[type=radio]")];
    const ids = radios.map((r) => r.id);
    expect(new Set(ids).size).toBe(3);
    for (const id of ids) expect(id).not.toMatch(/\s/);
    const named = radios.map((r) => document.getElementById(r.getAttribute("aria-labelledby")!.split(" ")[0]!)?.textContent);
    expect(named).toEqual(["Let Nova pick", "The seat called default", "Spaced"]);
  });
});

describe("N9: the new CSS takes sizes from tokens where one exists", () => {
  const css = readFileSync(join(import.meta.dirname, "../styles/components.css"), "utf8");
  const rule = (sel: string) => css.match(new RegExp(`\\n${sel.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} \\{([^}]*)\\}`))?.[1] ?? "";
  it("the message actions' padding and margin", () => {
    expect(rule(".nova-message-action")).toMatch(/padding:/);
    expect(rule(".nova-message-action")).not.toMatch(/\b(4|6)px/);
  });
  it("focus offsets and the choice radio", () => {
    expect(rule(".nova-message:focus-visible")).not.toMatch(/\dpx/);
    expect(rule(".nova-choice:has(.nova-choice-input:focus-visible)")).not.toMatch(/outline-offset: \d+px/);
    expect(rule(".nova-choice-input")).toMatch(/width:/);
    expect(rule(".nova-choice-input")).not.toMatch(/16px/);
  });
});

describe("B4: on a phone a status line takes the hint's place", () => {
  it("in a phone-width block, a hint after a status line is hidden", () => {
    const css = readFileSync(join(import.meta.dirname, "../styles/components.css"), "utf8");
    const blocks = css.split("@media (max-width: 760px) {").slice(1).map((b) => b.split(/\n\}/)[0]);
    expect(blocks.some((b) => /\.nova-composer-feedback \+ \.nova-composer-hint \{\s*display:\s*none;?\s*\}/.test(b!))).toBe(true);
  });
});
