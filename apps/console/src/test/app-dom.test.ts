// @vitest-environment happy-dom
// The App as a whole, on a fake hub: a send refused with 401 signs the tab
// out; signing in again brings the chat back without the stale "Not sent —
// … Sign in again" line (review 1, 5), with the text still in the field.
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import type { Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it } from "vitest";
import { App } from "../App.tsx";
import { HubRequestError } from "../api.ts";
import type { HubClient } from "../api.ts";
import type { TokenStore } from "../auth.ts";
import { noRuns, seats, session } from "./fixtures.ts";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  sessionStorage.clear();
  location.hash = `#session/${session.id}`;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const tick = () => act(async () => new Promise((r) => setTimeout(r, 0)));

it("signing in again clears the stale Not sent line, and keeps the text", async () => {
  let token: string | null = "old";
  const tokens: TokenStore = { get: () => token, set: (t) => void (token = t), clear: () => void (token = null) };
  const client: HubClient = {
    ...noRuns,
    health: async () => ({ status: "healthy", version: "test" }),
    checkToken: async () => {},
    seats: async () => ({ seats, defaultSeat: "claude-sub", pick: null }),
    sessions: async () => ({ sessions: [session], unreadable: 0 }),
    session: async () => session,
    createSession: () => Promise.reject(new Error("not used")),
    messages: async () => [],
    deleteMessage: async () => {},
    stopReply: async () => ({ state: "none" }),
    send: async () => {
      throw new HubRequestError({ kind: "signed-out", message: "Sign-in required." });
    },
  };
  act(() => root.render(createElement(App, { client, tokens })));
  await tick();
  await tick();
  const field = () => host.querySelector<HTMLTextAreaElement>("textarea[name=message]")!;
  act(() => {
    field().value = "Still here after signing in?";
    field().dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="Send"]')!.click());
  await tick();
  // Signed out: the sign-in screen.
  const tokenField = host.querySelector<HTMLInputElement>('input[name="token"]')!;
  expect(tokenField).not.toBeNull();
  act(() => {
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    set.call(tokenField, "new-token");
    tokenField.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => host.querySelector<HTMLFormElement>('form[aria-label="Sign in to the hub"]')!.requestSubmit());
  await tick();
  await tick();
  expect(field().value).toBe("Still here after signing in?");
  expect(host.querySelector(".nova-composer-feedback")).toBeNull();
});
