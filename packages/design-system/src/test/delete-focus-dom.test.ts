// @vitest-environment happy-dom
// PR #8 review 2, B4: the in-place Delete confirmation keeps keyboard focus.
// Opening it focuses the confirming Delete; Keep (or a delete that fails)
// returns focus to the message's Delete; a delete that removes the message
// moves focus to the next message, or to the list when it was the last.
import { act, createElement, useState } from "react";
import { createRoot } from "react-dom/client";
import type { Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Message, MessageList } from "../components/Message.tsx";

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

const TEXTS = ["First", "Second", "Third"];
/** A conversation whose onDelete removes the message (resolves true), or refuses (resolves false). */
function Conversation({ refuse = false }: { refuse?: boolean }) {
  const [texts, setTexts] = useState(TEXTS);
  return createElement(
    MessageList,
    null,
    texts.map((t, i) =>
      createElement(Message, {
        key: t,
        from: "owner",
        time: `14:0${i}`,
        onDelete: async () => {
          await Promise.resolve();
          if (refuse) return false;
          setTexts((x) => x.filter((y) => y !== t));
          return true;
        },
        children: t,
      }),
    ),
  );
}

const article = (text: string) => [...host.querySelectorAll<HTMLElement>(".nova-message")].find((a) => a.textContent?.includes(text))!;
const button = (scope: HTMLElement, name: RegExp) => [...scope.querySelectorAll<HTMLButtonElement>("button")].find((b) => name.test(b.getAttribute("aria-label") ?? ""))!;
const press = async (b: HTMLButtonElement) => {
  b.focus();
  await act(async () => b.click());
  await act(async () => new Promise((r) => setTimeout(r, 0)));
};

describe("Delete confirmation focus (review 2, B4)", () => {
  it("opening the confirmation focuses the confirming Delete", async () => {
    act(() => root.render(createElement(Conversation)));
    await press(button(article("Second"), /^Delete your message from 14:01$/));
    expect(document.activeElement?.getAttribute("aria-label")).toBe("Delete your message from 14:01 for good");
  });
  it("Keep returns focus to the message's Delete", async () => {
    act(() => root.render(createElement(Conversation)));
    await press(button(article("Second"), /^Delete your message from 14:01$/));
    await press(button(article("Second"), /^Keep/));
    expect(document.activeElement?.getAttribute("aria-label")).toBe("Delete your message from 14:01");
  });
  it("a refused delete returns focus to the message's Delete", async () => {
    act(() => root.render(createElement(Conversation, { refuse: true })));
    await press(button(article("Second"), /^Delete your message from 14:01$/));
    await press(button(article("Second"), /for good$/));
    expect(document.activeElement?.getAttribute("aria-label")).toBe("Delete your message from 14:01");
  });
  it("after a delete, focus moves to the next message", async () => {
    act(() => root.render(createElement(Conversation)));
    await press(button(article("Second"), /^Delete your message from 14:01$/));
    await press(button(article("Second"), /for good$/));
    expect(host.textContent).not.toContain("Second");
    expect(document.activeElement).toBe(article("Third"));
  });
  it("after deleting the last message, focus moves to the list", async () => {
    act(() => root.render(createElement(Conversation)));
    await press(button(article("Third"), /^Delete your message from 14:02$/));
    await press(button(article("Third"), /for good$/));
    expect(document.activeElement).toBe(host.querySelector(".nova-message-list"));
  });
});
