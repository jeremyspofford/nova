// Components added for the console (Phase 1 item 3): Field, Form, Facts,
// Message delete, MessageList following the bottom, SessionRow status words.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Facts } from "../components/Facts.tsx";
import { Field, Form } from "../components/Form.tsx";
import { isAtBottom, Message } from "../components/Message.tsx";
import { SessionRow } from "../components/SessionList.tsx";

const noop = () => {};

describe("Field", () => {
  it("has a visible label tied to its input", () => {
    const html = renderToStaticMarkup(createElement(Field, { label: "Namespace", name: "namespace", value: "personal", onChange: noop }));
    expect(html).toMatch(/<label[^>]*for="nova-field-namespace"[^>]*>Namespace<\/label>/);
    expect(html).toMatch(/<input[^>]*id="nova-field-namespace"/);
    expect(html).toContain('value="personal"');
  });
  it("shows the hint, described-by the input", () => {
    const html = renderToStaticMarkup(createElement(Field, { label: "Project", name: "project", value: "", onChange: noop, hint: "e.g. general" }));
    expect(html).toContain('aria-describedby="nova-field-project-note"');
    expect(html).toContain("e.g. general");
    expect(html).not.toContain("aria-invalid");
  });
  it("an error replaces the hint and marks the field invalid", () => {
    const html = renderToStaticMarkup(createElement(Field, { label: "Project", name: "project", value: "A B", onChange: noop, hint: "e.g. general", error: "Use lower-case letters, digits and dashes" }));
    expect(html).toContain('aria-invalid="true"');
    expect(html).toContain("data-invalid");
    expect(html).toContain('role="alert"');
    expect(html).toContain("Use lower-case letters");
    expect(html).not.toContain("e.g. general");
  });
});

describe("Field type", () => {
  it("is a text field unless asked to hide what is typed", () => {
    expect(renderToStaticMarkup(createElement(Field, { label: "Project", name: "project", value: "", onChange: noop }))).toContain('type="text"');
    const secret = renderToStaticMarkup(createElement(Field, { label: "Sign-in token", name: "token", value: "abc", onChange: noop, type: "password" }));
    expect(secret).toContain('type="password"');
    expect(secret).toMatch(/autocomplete="off"/i);
  });
});

describe("Form", () => {
  it("is a labelled form with its actions under the fields", () => {
    const html = renderToStaticMarkup(createElement(Form, { label: "Start a session", onSubmit: noop, actions: createElement("button", null, "Start"), children: createElement("p", null, "fields") }));
    expect(html).toMatch(/^<form class="nova-form" aria-label="Start a session"/);
    expect(html.indexOf("fields")).toBeLessThan(html.indexOf("nova-form-actions"));
  });
});

describe("Facts", () => {
  it("renders label/value pairs as a description list", () => {
    const html = renderToStaticMarkup(createElement(Facts, { items: [{ label: "Machine", value: "beelink" }, { label: "Kind", value: "Subscription" }] }));
    expect(html).toBe('<dl class="nova-facts"><div class="nova-fact"><dt>Machine</dt><dd>beelink</dd></div><div class="nova-fact"><dt>Kind</dt><dd>Subscription</dd></div></dl>');
  });
});

describe("Message delete", () => {
  it("offers Delete next to the time only when onDelete is given", () => {
    const without = renderToStaticMarkup(createElement(Message, { from: "owner", time: "09:41", children: "hi" }));
    expect(without).not.toContain("Delete");
    const withDelete = renderToStaticMarkup(createElement(Message, { from: "owner", time: "09:41", onDelete: noop, children: "hi" }));
    expect(withDelete).toMatch(/<footer class="nova-message-time">.*<time[^>]*>09:41<\/time>.*>Delete<\/button>.*<\/footer>/);
    // it asks before deleting: the first state is never the confirmation
    expect(withDelete).not.toContain("Delete for good?");
  });
});

describe("MessageList follows the bottom", () => {
  it("counts the end, within rounding, as the bottom", () => {
    expect(isAtBottom(500, 400, 900)).toBe(true);
    expect(isAtBottom(498.5, 400, 900)).toBe(true);
    expect(isAtBottom(400, 400, 900)).toBe(false);
  });
});

describe("SessionRow status words", () => {
  const s = { id: "x", agent: "Claude", project: "general", title: "personal", namespace: "personal", status: "off" as const, meta: "00:14", updated: "2026-12-06T00:14" };
  it("uses the standard words by default", () => {
    expect(renderToStaticMarkup(createElement(SessionRow, { s }))).toContain('aria-label="Machine offline"');
  });
  it("uses statusLabel when the standard words would not be true", () => {
    expect(renderToStaticMarkup(createElement(SessionRow, { s: { ...s, statusLabel: "Seat not connected" } }))).toContain('aria-label="Seat not connected"');
  });
});
