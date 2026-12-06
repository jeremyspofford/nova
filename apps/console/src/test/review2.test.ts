// @vitest-environment happy-dom
// PR #8 review 2: notices live in the conversation's scroll region, never
// squeezing the composer (B2); single line breaks kept (B3).
import { act, createElement } from "react";
import type { ComponentProps } from "react";
import { createRoot } from "react-dom/client";
import type { Root } from "react-dom/client";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { applyChatEvent, emptyConversation } from "../conversation.ts";
import { ChatView } from "../screens.tsx";
import { MOVED, NO_SEAT, ownerMessage, seats, session } from "./fixtures.ts";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const now = new Date("2026-12-06T05:30:00.000Z");
const noop = () => {};
const chatBase: ComponentProps<typeof ChatView> = {
  session,
  seat: seats[0],
  seats,
  conversation: emptyConversation([ownerMessage]),
  loading: false,
  loadProblem: null,
  hubOffline: false,
  actionProblem: null,
  onSend: () => "sent",
  onDelete: async () => {},
  onBack: noop,
  onNew: noop,
  onSeat: noop,
  onRetry: noop,
  now,
};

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
const show = (props: Partial<ComponentProps<typeof ChatView>>) => act(() => root.render(createElement(ChatView, { ...chatBase, ...props })));

describe("B3: single line breaks are kept; blank lines make paragraphs", () => {
  const LIST = "Shopping:\n- eggs\n- milk\n- bread";
  const CODE = "Try this:\n\n    if (x) {\n      run();\n    }\n\nThen restart.";
  it("a list keeps its lines in one paragraph", () => {
    show({ conversation: emptyConversation([{ ...ownerMessage, text: LIST }]) });
    const ps = [...host.querySelectorAll(".nova-message-body > p")];
    expect(ps.map((p) => p.textContent)).toEqual([LIST]);
  });
  it("a code-like block keeps its line breaks and indentation; blank lines split paragraphs", () => {
    show({ conversation: emptyConversation([{ ...ownerMessage, text: CODE }]) });
    const ps = [...host.querySelectorAll(".nova-message-body > p")];
    expect(ps.map((p) => p.textContent)).toEqual(["Try this:", "    if (x) {\n      run();\n    }", "Then restart."]);
  });
  it("text is never read as HTML or markdown", () => {
    show({ conversation: emptyConversation([{ ...ownerMessage, text: "<img src=x onerror=alert(1)>\n**bold**" }]) });
    expect(host.querySelector(".nova-message-body img")).toBeNull();
    expect(host.querySelector(".nova-message-body > p")!.textContent).toBe("<img src=x onerror=alert(1)>\n**bold**");
  });
  it("the design system shows a paragraph's line breaks (white-space: pre-wrap)", () => {
    const css = readFileSync(join(import.meta.dirname, "../../../../packages/design-system/src/styles/components.css"), "utf8");
    const rule = css.match(/\.nova-message-body > p \{([^}]*)\}/)?.[1] ?? "";
    expect(rule).toMatch(/white-space:\s*pre-wrap/);
  });
});

describe("B2: notices sit in the conversation's one scroll region, after the messages, and leave the composer whole", () => {
  const stored = applyChatEvent(emptyConversation([ownerMessage]), { type: "owner-message", message: { ...ownerMessage, id: "m-2", text: "Hello?" } });
  const moved = applyChatEvent(stored, { type: "seat-changed", move: { seatHidden: false, from: "claude-sub", to: "local-qwen", reason: MOVED } });
  const failed = applyChatEvent(moved, { type: "error", error: { code: "unavailable", message: NO_SEAT, retryable: false } });
  const every = { conversation: failed, hubOffline: true, actionProblem: { action: "delete" as const, messageId: "m-1", problem: { kind: "offline" as const } } };
  it("every notice is inside the message list, after the last message; none sits between the header and the list", () => {
    show(every);
    const list = host.querySelector(".nova-message-list")!;
    const notices = [...host.querySelectorAll(".nova-notice")];
    expect(notices.length).toBe(4);
    for (const n of notices) expect(list.contains(n)).toBe(true);
    const last = [...list.querySelectorAll(".nova-message")].at(-1)!;
    for (const n of notices) expect(last.compareDocumentPosition(n) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // The composer follows the list directly.
    expect(list.nextElementSibling?.classList.contains("nova-composer")).toBe(true);
  });
  it("an empty session's notices sit inside its state panel (the view's one scroll region)", () => {
    show({ conversation: emptyConversation([]), hubOffline: true });
    const panel = host.querySelector(".nova-state")!;
    const notices = [...host.querySelectorAll(".nova-notice")];
    expect(notices.length).toBe(1);
    expect(panel.contains(notices[0]!)).toBe(true);
  });
  it("the not-connected notice before a send sits in the list too", () => {
    show({});
    expect(host.querySelector(".nova-message-list .nova-notice")?.textContent).toContain("No model is connected");
  });
  it("the composer never shrinks (flex-shrink 0 in the design system)", () => {
    const css = readFileSync(join(import.meta.dirname, "../../../../packages/design-system/src/styles/components.css"), "utf8");
    const rule = css.match(/\n\.nova-composer \{([^}]*)\}/)?.[1] ?? "";
    expect(rule).toMatch(/flex:\s*none/);
  });
});
