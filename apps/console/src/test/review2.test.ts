// @vitest-environment happy-dom
// PR #8 review 2: single line breaks kept (B3).
import { act, createElement } from "react";
import type { ComponentProps } from "react";
import { createRoot } from "react-dom/client";
import type { Root } from "react-dom/client";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { emptyConversation } from "../conversation.ts";
import { ChatView } from "../screens.tsx";
import { ownerMessage, seats, session } from "./fixtures.ts";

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
