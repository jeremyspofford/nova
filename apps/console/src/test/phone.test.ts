// @vitest-environment happy-dom
// The console opened on a phone: what it shows before anyone is signed in,
// with and without the hub, and the offer to reload once a newer app is ready.
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import type { Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAppUpdate } from "../app-update.ts";
import type { AppUpdate } from "../app-update.ts";
import { App } from "../App.tsx";
import { createHubClient } from "../api.ts";
import { awayFromHub } from "../auth.ts";
import { Phone } from "../phone.ts";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const setUrl = (url: string) => (window as unknown as { happyDOM: { setURL(u: string): void } }).happyDOM.setURL(url);

let host: HTMLDivElement;
let root: Root;
/** The hub: not answering at all, hanging, or refusing (nobody is signed in). */
let hub: "down" | "hangs" | "up";
let asked: string[];
beforeEach(() => {
  vi.useFakeTimers();
  sessionStorage.clear();
  asked = [];
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.useRealTimers();
  setUrl("about:blank");
});
const page = () => host.querySelector("main")!.textContent!;
const pass = (ms: number) => act(async () => vi.advanceTimersByTimeAsync(ms));
const open = (url: string, update?: AppUpdate) => {
  setUrl(url);
  const client = createHubClient(async (input, init) => {
    asked.push(input);
    if (hub === "down") throw new TypeError("Load failed");
    if (hub === "hangs") return new Promise((_, no) => init?.signal?.addEventListener("abort", () => no(new DOMException("", "AbortError"))));
    return Response.json({ error: { code: "permission-denied", message: "no", retryable: false } }, { status: 401 });
  });
  const phone = awayFromHub() ? new Phone(async () => Promise.reject(new TypeError("no")), { get: async () => null, set: async () => {} }) : undefined;
  act(() => root.render(createElement(App, { client, tokens: { get: () => null, set: () => {}, clear: () => {} }, update, phone })));
};
const PHONE = "https://nova.example.ts.net/";

describe("opened on a phone", () => {
  it("hub out of reach: says so, with what to check, and keeps trying", async () => {
    hub = "down";
    open(PHONE);
    await pass(10);
    expect(page()).toContain("The hub is not answering");
    expect(page()).toContain("Tailscale");
    hub = "up";
    await pass(3100);
    expect(page()).not.toContain("not answering");
  });
  it("a hub that hangs is out of reach after five seconds; until then Nova is looking", async () => {
    hub = "hangs";
    open(PHONE);
    await pass(4000);
    expect(page()).toContain("Looking for the hub");
    await pass(1500);
    expect(page()).toContain("The hub is not answering");
  });
  it("hub there: the pairing screen, and no token is asked for", async () => {
    hub = "up";
    open(PHONE);
    await pass(10);
    expect(page()).toContain("Pair this phone");
    expect(host.querySelector("input[name=token]")).toBeNull();
    expect(new Set(asked)).toEqual(new Set(["/health"]));
  });
  it("the hub goes away and comes back: the screen says so, can try again, and keeps what was typed", async () => {
    hub = "up";
    open(PHONE);
    await pass(10);
    const name = host.querySelector<HTMLInputElement>("input[name=name]")!;
    hub = "down";
    await pass(3100);
    expect(page()).toContain("The hub is not answering");
    expect([...host.querySelectorAll("main button")].map((b) => b.textContent)).toContain("Try again");
    expect(host.querySelector("input[name=name]")).toBe(name);
    hub = "up";
    await pass(3100);
    expect(page()).not.toContain("not answering");
    expect(host.querySelector("input[name=name]")).toBe(name);
  });
});

describe("on the hub's own machine", () => {
  it("the sign-in form at once; hub down, the same screen without the phone's advice", async () => {
    hub = "up";
    open("http://127.0.0.1:7300/");
    expect(host.querySelector('input[name="token"]')).not.toBeNull();
    await pass(10);
    expect(host.querySelector('input[name="token"]')).not.toBeNull();
  });
  it("hub down", async () => {
    hub = "down";
    open("http://localhost:7300/");
    await pass(10);
    expect(page()).toContain("The hub is not answering");
    expect(page()).not.toContain("Tailscale");
  });
  it("is where it looks like one", () => {
    for (const h of ["127.0.0.1", "localhost", "[::1]", ""]) expect(awayFromHub(h), h).toBe(false);
    for (const h of ["nova.example.ts.net", "127.0.0.1.example.com", "100.64.0.7", "nova.localhost"]) expect(awayFromHub(h), h).toBe(true);
  });
});

/** navigator.serviceWorker, as far as the app uses it. */
function worker(controller: object | null) {
  const registration = { update: vi.fn(async () => {}) };
  const sw = Object.assign(new EventTarget(), { controller, register: vi.fn(async () => registration) });
  return { sw: sw as unknown as ServiceWorkerContainer, registration, takesOver: () => sw.dispatchEvent(new Event("controllerchange")), register: sw.register };
}

describe("a newer app", () => {
  it("the first worker is no update; the next one is", async () => {
    const w = worker(null);
    const u = createAppUpdate(w.sw);
    w.takesOver();
    expect(u.ready()).toBe(false);
    w.takesOver();
    expect(u.ready()).toBe(true);
  });
  it("is looked for past the browser's own cache, when Nova comes to the front, and every hour", async () => {
    const w = worker({});
    createAppUpdate(w.sw);
    await vi.advanceTimersByTimeAsync(0);
    expect(w.register).toHaveBeenCalledWith("/sw.js", { updateViaCache: "none" });
    document.dispatchEvent(new Event("visibilitychange"));
    expect(w.registration.update).toHaveBeenCalledTimes(1);
    w.registration.update.mockRejectedValue(new Error("the hub is off"));
    await vi.advanceTimersByTimeAsync(3 * 60 * 60_000);
    expect(w.registration.update).toHaveBeenCalledTimes(4);
  });
  it("is offered, never forced", async () => {
    hub = "up";
    const w = worker({});
    open("http://127.0.0.1:7300/", createAppUpdate(w.sw));
    await pass(10);
    expect(page()).not.toContain("newer");
    act(() => void w.takesOver());
    expect(page()).toContain("A newer Nova is ready.");
    expect([...host.querySelectorAll("main button")].map((b) => b.textContent)).toContain("Reload");
  });
});
