// @vitest-environment happy-dom
// PR #8 review 2, N2/N3: Choices. A choice's accessible name is its label and
// status only; its detail line is its description (aria-describedby), so it
// is announced once. An unavailable choice stays selectable (the hub's
// refusal comes from choosing it) and is marked, muted, with its reason shown.
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import type { Root } from "react-dom/client";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Choices } from "../components/Choices.tsx";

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

const options = [
  { value: "", label: "Let Nova pick", detail: "Claude on beelink. The default seat." },
  { value: "codex", label: "Codex on dell", status: { status: "off" as const, words: "At its usage limit" }, detail: "It hit its usage limit.", unavailable: true },
];
let chosen = "";
const render = () => act(() => root.render(createElement(Choices, { legend: "Seat", name: "seat", value: chosen, options, onChange: (v: string) => void (chosen = v) })));
const textOf = (ids: string | null) => (ids ?? "").split(" ").filter(Boolean).map((id) => document.getElementById(id)?.textContent ?? `<missing ${id}>`).join(" | ");

describe("Choices (review 2, N2/N3)", () => {
  it("the name is the label and status; the detail is only the description", () => {
    render();
    const radios = [...host.querySelectorAll<HTMLInputElement>("input[type=radio]")];
    expect(textOf(radios[0]!.getAttribute("aria-labelledby"))).toBe("Let Nova pick");
    expect(textOf(radios[1]!.getAttribute("aria-labelledby"))).toBe("Codex on dell | At its usage limit");
    for (const r of radios) expect(textOf(r.getAttribute("aria-labelledby"))).not.toContain(".");
    expect(textOf(radios[1]!.getAttribute("aria-describedby"))).toBe("It hit its usage limit.");
  });
  it("an unavailable choice stays selectable, is marked, and shows its reason", () => {
    render();
    const r = host.querySelectorAll<HTMLInputElement>("input[type=radio]")[1]!;
    expect(r.disabled).toBe(false);
    act(() => r.click());
    expect(chosen).toBe("codex");
    const label = r.closest(".nova-choice")!;
    expect(label.hasAttribute("data-unavailable")).toBe(true);
    expect(label.querySelector(".nova-choice-detail")?.textContent).toBe("It hit its usage limit.");
  });
  it("the design system mutes an unavailable choice", () => {
    const css = readFileSync(join(import.meta.dirname, "../styles/components.css"), "utf8");
    expect(css).toMatch(/\.nova-choice\[data-unavailable\][^{]*\{[^}]*color:\s*var\(--nova-color-text-muted\)/);
  });
});
