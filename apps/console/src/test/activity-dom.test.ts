// @vitest-environment happy-dom
// The Activity view in the real App, against a fake hub whose answers each
// test controls: what is shown, the controls, and every way they can fail.
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import type { Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ActivityStore, ANSWER_NOT_TAKEN, POLL_MS, STALE_AFTER_MS } from "../activity-store.ts";
import { App } from "../App.tsx";
import { HubRequestError } from "../api.ts";
import type { HubClient, HubProblem } from "../api.ts";
import type { Run, RunView } from "../wire.ts";
import { noRuns, seats } from "./fixtures.ts";
import { parked, QUESTION, runView } from "./runs.ts";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const OFFLINE: HubProblem = { kind: "offline" };
const err = (status: number, code: string, message = "the hub's words"): HubProblem => ({ kind: "error", status, error: { code, message, retryable: false } });

/** A hub holding runs. `down`: list and single reads fail with it. `onAction`: what a POST does. */
class FakeHub {
  runs: RunView[] = [];
  down: HubProblem | null = null;
  onAction: (id: string, what: string) => void = () => {};
  posts: string[] = [];
  lists = 0;
  emit: () => void = () => {};
  readonly client: HubClient;
  constructor() {
    const hub = this;
    const read = () => {
      if (hub.down) throw new HubRequestError(hub.down);
    };
    const post = (id: string, what: string): Run => {
      hub.posts.push(`${what} ${id}`);
      hub.onAction(id, what);
      return hub.run(id);
    };
    this.client = {
      ...noRuns,
      health: async () => ({ status: "healthy", version: "test" }),
      checkToken: async () => {},
      seats: async () => ({ seats, defaultSeat: null, pick: null }),
      sessions: async () => ({ sessions: [], unreadable: 0 }),
      session: () => Promise.reject(new Error("not used")),
      createSession: () => Promise.reject(new Error("not used")),
      messages: async () => [],
      deleteMessage: async () => {},
      send: () => Promise.reject(new Error("not used")),
      agents: async () => (hub.lists++, read(), structuredClone(hub.runs)),
      agent: async (id) => (read(), structuredClone(hub.runs.find((v) => v.run.id === id)!)),
      controlAgent: async (id, action) => post(id, action),
      answerAgent: async (id, answer) => post(id, `answer:${answer}`),
      async *agentEvents(signal) {
        yield "open";
        while (!signal.aborted) {
          await new Promise<void>((done) => {
            hub.emit = done;
            signal.addEventListener("abort", () => done(), { once: true });
          });
          if (!signal.aborted) yield "change";
        }
      },
    };
  }
  run(id: string): Run {
    return structuredClone(this.runs.find((v) => v.run.id === id)!.run);
  }
  /** The run changes on the hub. */
  change(id: string, run: Partial<Run>): void {
    this.runs = this.runs.map((v) => (v.run.id === id ? { ...v, run: { ...v.run, updatedAt: "2026-12-06T22:00:00.000Z", ...run } } : v));
  }
}

let host: HTMLDivElement;
let root: Root;
let hub: FakeHub;
let seq = 0;
/** Run ids are new in each test: drafts outlive a Composer by key. */
let id = "";
beforeEach(() => {
  vi.useFakeTimers();
  sessionStorage.clear();
  hub = new FakeHub();
  id = `run-${++seq}`;
  location.hash = "#activity";
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.useRealTimers();
});

const pass = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
async function open(hash = "#activity"): Promise<void> {
  location.hash = hash;
  let token: string | null = "t";
  act(() => root.render(createElement(App, { client: hub.client, tokens: { get: () => token, set: (t) => void (token = t), clear: () => void (token = null) } })));
  await pass(300);
}
const main = () => host.querySelector(".nova-main")!;
const text = () => main().textContent ?? "";
const button = (name: string) =>
  [...main().querySelectorAll("button")].find((b) => (b.getAttribute("aria-label") ?? b.textContent ?? "").startsWith(name));
const click = async (name: string) => {
  await act(async () => button(name)!.click());
  await pass(1);
};
const field = () => main().querySelector<HTMLTextAreaElement>("textarea");
const feedback = () => main().querySelector(".nova-composer-feedback")?.textContent ?? null;
async function answer(words: string): Promise<void> {
  act(() => {
    field()!.value = words;
    field()!.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => main().querySelector<HTMLButtonElement>('button[aria-label="Send"]')!.click());
  await pass(1);
}

describe("the list", () => {
  it("is in the navigation, with a count of runs that need an answer", async () => {
    hub.runs = [parked(id)];
    await open("#sessions");
    const links = [...host.querySelectorAll<HTMLAnchorElement>('a[href="#activity"]')];
    expect(links).toHaveLength(2); // sidebar and tab bar
    for (const l of links) expect(l.querySelector("[role=img]")?.getAttribute("aria-label")).toBe("1 needs your answer");
    await act(async () => links[0]!.click());
    expect(main().querySelector("h1")?.textContent).toBe("Activity");
  });
  it("shows needs-your-answer first, then now, then finished; each with state, spend and time", async () => {
    hub.runs = [runView("done", { status: "succeeded", summary: "7 files", finishedAt: "2026-12-06T21:39:00Z" }), runView("live", { progress: "counted 3 of 7 files", seat: "claude-sub" }), parked(id)];
    await open();
    expect([...main().querySelectorAll("h2")].map((h) => h.textContent)).toEqual(["Needs your answer", "Now", "Finished"]);
    expect(text()).toContain("Running · counted 3 of 7 files");
    expect(text()).toContain("$0.03 of $0.50\u00a0· on hub\u00a0· Claude (subscription)");
    expect(text()).toContain(QUESTION);
  });
  it("nests a coordinator's subagents under it", async () => {
    hub.runs = [runView("boss"), runView("kid", { kind: "subagent", parentRunId: "boss" })];
    await open();
    expect(main().querySelector('ul[aria-label="Subagents of Goal of boss"] a')?.getAttribute("href")).toBe("#activity/kid");
  });
  it("counts elapsed time on each second", async () => {
    hub.runs = [runView(id)];
    await open();
    const t = () => main().querySelector(".nova-activity-time")!.textContent;
    expect(t()).toBe("4s");
    await pass(3_000);
    expect(t()).toBe("7s");
  });
  it("keeps rows in place as runs change, until Sort or coming back to the tab", async () => {
    hub.runs = [runView(id), runView(`${id}b`)];
    await open();
    const headings = () => [...main().querySelectorAll("h2")].map((h) => h.textContent);
    const rows = () => [...main().querySelectorAll(".nova-activity-link")].map((a) => a.id);
    const before = rows();
    expect(button("Sort")).toBeUndefined();
    hub.change(before[0]!.replace("nova-activity-", ""), { status: "succeeded", finishedAt: "2026-12-06T22:00:00Z", summary: "7 files" });
    hub.emit();
    await pass(200);
    expect(text()).toContain("Finished · 7 files");
    expect(headings()).toEqual(["Now"]);
    expect(rows()).toEqual(before);
    await click("Sort");
    expect(headings()).toEqual(["Now", "Finished"]);
    expect(rows()).toEqual([before[1], before[0]]);
    expect(button("Sort")).toBeUndefined();
    hub.change(before[1]!.replace("nova-activity-", ""), { status: "parked", parkedQuestion: "Which?" });
    hub.emit();
    await pass(200);
    expect(headings()).toEqual(["Now", "Finished"]);
    const hide = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    act(() => void document.dispatchEvent(new Event("visibilitychange")));
    hide.mockRestore();
    expect(headings()).toEqual(["Needs your answer", "Finished"]);
  });
  it("asks again on an event, and on the timer", async () => {
    hub.runs = [runView(id)];
    await open();
    hub.change(id, { status: "succeeded", finishedAt: "2026-12-06T22:00:00Z", summary: "7 files" });
    hub.emit();
    await pass(200);
    expect(text()).toContain("Finished · 7 files");
    const n = hub.lists;
    await pass(POLL_MS + 10);
    expect(hub.lists).toBeGreaterThan(n);
  });
});

describe("states with nothing to show", () => {
  it("empty", async () => {
    await open();
    expect(text()).toContain("Nothing running");
  });
  it("loading", async () => {
    hub.client.agents = () => new Promise(() => {});
    await open();
    expect(text()).toContain("Loading activity");
  });
  it("no runtime (404)", async () => {
    hub.down = err(404, "not-found");
    await open();
    expect(text()).toContain("This hub doesn't run background work");
  });
  it("hub down from the start, then back", async () => {
    hub.down = OFFLINE;
    await open();
    expect(text()).toContain("The hub is not answering");
    hub.down = null;
    hub.runs = [runView(id)];
    await click("Try again");
    expect(text()).toContain(`Goal of ${id}`);
  });
  it("an error, in the hub's words", async () => {
    hub.down = err(503, "unavailable", "the runtime is closing");
    await open();
    expect(text()).toContain("the runtime is closing");
  });
  it("signed out: the sign-in screen", async () => {
    hub.down = { kind: "signed-out", message: "Sign-in required." };
    await open();
    expect(main().querySelector('input[name="token"]')).not.toBeNull();
  });
  it("a run that is gone", async () => {
    await open("#activity/nope");
    expect(text()).toContain("This run isn't on the hub");
  });
});

describe("what is shown is never stale without saying so", () => {
  it("the hub goes away: last known, controls off, time stopped, no badge; and back", async () => {
    hub.runs = [runView(id), parked(`${id}-p`)];
    await open();
    hub.down = OFFLINE;
    await pass(POLL_MS + 10);
    expect(text()).toMatch(/Last known .* · hub not answering/);
    expect(text()).toContain("Last known: Running");
    expect(button("Pause")!.disabled).toBe(true);
    expect(host.querySelector(".nova-badge")).toBeNull();
    const t = main().querySelector(".nova-activity-time")!.textContent;
    await pass(5_000);
    expect(main().querySelector(".nova-activity-time")!.textContent).toBe(t);
    hub.down = null;
    await pass(POLL_MS + 10);
    expect(text()).not.toContain("ast known");
    expect(button("Pause")!.disabled).toBe(false);
  });
  it("a list that got old (the hub hangs) is not called current", async () => {
    hub.runs = [runView(id)];
    await open();
    hub.client.agents = () => new Promise(() => {});
    await pass(STALE_AFTER_MS + POLL_MS + 10);
    expect(text()).toContain("checking with the hub");
    expect(button("Pause")!.disabled).toBe(true);
  });
});

describe("pause, resume, stop", () => {
  it("pauses, then offers resume", async () => {
    hub.runs = [runView(id)];
    hub.onAction = () => hub.change(id, { status: "paused", pauseReason: "owner" });
    await open();
    await click("Pause");
    expect(hub.posts).toEqual([`pause ${id}`]);
    expect(text()).toContain("Paused by you");
    expect(button("Resume")).toBeDefined();
  });
  it("offers to keep a paced run paused, not to resume it", async () => {
    hub.runs = [runView(id, { status: "paused", pauseReason: "paced" })];
    await open();
    expect(button("Resume")).toBeUndefined();
    expect(button("Keep paused")).toBeDefined();
  });
  it("asks before stopping, naming the subagents; focus on the way out; Escape keeps", async () => {
    hub.runs = [runView("boss"), runView("kid", { kind: "subagent", parentRunId: "boss" })];
    await open();
    await click("Stop: Goal of boss");
    expect(text()).toContain("Stop “Goal of boss” and its subagent? It can't be undone.");
    expect(document.activeElement?.textContent).toBe("Keep it going");
    act(() => void document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    await pass(1);
    expect(hub.posts).toEqual([]);
    expect(document.activeElement?.getAttribute("aria-label")).toBe("Stop: Goal of boss");
    hub.onAction = (x) => hub.change(x, { status: "cancelled", finishedAt: "2026-12-06T22:00:00Z", summary: "stopped by the owner" });
    await click("Stop: Goal of boss");
    await click("Stop for good");
    expect(hub.posts).toEqual(["stop boss"]);
    expect(text()).toContain("Stopped by you");
    expect(document.activeElement?.id).toBe("nova-activity-boss");
  });
  it("403: says only the owner may, and nothing changed", async () => {
    hub.runs = [runView(id)];
    hub.onAction = () => {
      throw new HubRequestError(err(403, "permission-denied"));
    };
    await open();
    await click("Pause");
    expect(text()).toContain("Not paused: only Nova's owner can");
    expect(text()).toContain("Running");
    await click("Dismiss");
    expect(text()).not.toContain("Not paused");
  });
  it("409: the run had changed; shows what it is now", async () => {
    hub.runs = [runView(id)];
    hub.onAction = () => {
      hub.change(id, { status: "succeeded", finishedAt: "2026-12-06T22:00:00Z" });
      throw new HubRequestError(err(409, "conflict"));
    };
    await open();
    await click("Pause");
    expect(text()).toContain("Not paused: the run had already changed");
    expect(text()).toContain("Finished");
  });
  it("the connection breaks but the hub did it: shown as done, once asked", async () => {
    hub.runs = [runView(id)];
    hub.onAction = () => {
      hub.change(id, { status: "paused", pauseReason: "owner" });
      throw new HubRequestError(OFFLINE);
    };
    await open();
    await click("Pause");
    expect(text()).toContain("Paused by you");
    expect(text()).not.toContain("Not paused");
  });
  it("the hub goes away mid-action: neither done nor failed, until it is back and says", async () => {
    hub.runs = [runView(id)];
    hub.onAction = () => {
      hub.down = OFFLINE;
      throw new HubRequestError(OFFLINE);
    };
    await open();
    await click("Pause");
    expect(text()).toContain("Pause not confirmed yet");
    expect(text()).not.toMatch(/Paused by you|Not paused/);
    hub.down = null;
    await pass(POLL_MS + 10);
    expect(text()).toContain("Not paused: the connection broke");
    expect(text()).not.toContain("not confirmed");
    // It lands after all: the line goes away.
    hub.change(id, { status: "paused", pauseReason: "owner" });
    await pass(POLL_MS + 10);
    expect(text()).not.toContain("Not paused");
  });
  it("a list asked for before the pause does not undo what is shown", async () => {
    const before = [runView(id)];
    hub.runs = before;
    hub.onAction = () => hub.change(id, { status: "paused", pauseReason: "owner" });
    const store = new ActivityStore(hub.client, () => {});
    await store.refresh();
    const real = hub.client.agents;
    let release = (_: RunView[]) => {};
    hub.client.agents = () => new Promise((r) => (release = r));
    const slow = store.refresh();
    hub.client.agents = real;
    const paused = store.control(id, "pause");
    await vi.advanceTimersByTimeAsync(1);
    const seen = new Set<string>();
    store.subscribe(() => seen.add(store.get().views![0]!.run.status));
    release(before);
    await Promise.all([slow, paused]);
    expect([...seen]).toEqual(["paused"]);
  });
});

describe("answering a parked run", () => {
  const page = () => open(`#activity/${id}`);
  beforeEach(() => {
    hub.runs = [parked(id)];
  });
  it("sends it, says so, and the field goes", async () => {
    hub.onAction = () => hub.change(id, { status: "queued" });
    await page();
    expect(text()).toContain(QUESTION);
    await answer("No, four.");
    await pass(10);
    expect(hub.posts).toEqual([`answer:No, four. ${id}`]);
    expect(text()).toContain("Your answer reached the run");
    expect(field()).toBeNull();
  });
  for (const [name, p, words] of [
    ["403", err(403, "permission-denied"), "only Nova's owner can answer"],
    ["400", err(400, "invalid-input", "the answer is empty"), "the answer is empty"],
    ["404", err(404, "not-found"), "isn't on the hub any more"],
  ] as const) {
    it(`${name}: not sent, the text kept`, async () => {
      hub.onAction = () => {
        throw new HubRequestError(p);
      };
      await page();
      await answer("No, four.");
      expect(feedback()).toContain("Not sent");
      expect(feedback()).toContain(words);
      expect(field()!.value).toBe("No, four.");
    });
  }
  it("hub down: not sent, nothing posted, the text kept", async () => {
    await page();
    hub.down = OFFLINE;
    await answer("No, four.");
    expect(hub.posts).toEqual([]);
    expect(feedback()).toContain("Not sent");
    expect(field()!.value).toBe("No, four.");
  });
  it("401: signed out; the text is there after signing in again", async () => {
    hub.onAction = () => {
      throw new HubRequestError({ kind: "signed-out", message: "Sign-in required." });
    };
    await page();
    await answer("No, four.");
    const t = main().querySelector<HTMLInputElement>('input[name="token"]')!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(t, "new");
      t.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => main().querySelector("form")!.requestSubmit());
    await pass(300);
    expect(field()!.value).toBe("No, four.");
    expect(feedback()).toBeNull();
  });
  it("the question changed since it was read: not posted", async () => {
    await page();
    hub.change(id, { parkedQuestion: "Delete them all?" });
    await answer("Yes");
    expect(hub.posts).toEqual([]);
    expect(feedback()).toContain("asks something else now");
    expect(field()!.value).toBe("Yes");
  });
  it("the connection breaks, the hub never took it: not sent", async () => {
    hub.onAction = () => {
      throw new HubRequestError(OFFLINE);
    };
    await page();
    await answer("No, four.");
    expect(feedback()).toContain(ANSWER_NOT_TAKEN);
    expect(field()!.value).toBe("No, four.");
  });
  it("the connection breaks, the run moved on: not confirmed, the text kept until discarded", async () => {
    hub.onAction = () => {
      hub.change(id, { status: "running" });
      throw new HubRequestError(OFFLINE);
    };
    await page();
    await answer("No, four.");
    await pass(300);
    expect(feedback()).toContain("Not confirmed");
    expect(field()!.value).toBe("No, four.");
    expect(main().querySelector<HTMLButtonElement>('button[aria-label="Send"]')!.disabled).toBe(true);
    await click("Discard my text");
    expect(field()).toBeNull();
  });
  it("the hub goes away mid-answer: not confirmed; back and never took it: not sent", async () => {
    hub.onAction = () => {
      hub.down = OFFLINE;
      throw new HubRequestError(OFFLINE);
    };
    await page();
    await answer("No, four.");
    expect(feedback()).toContain("Not confirmed");
    expect(feedback()).not.toContain("Not sent");
    // Sending again while it can't be asked doesn't call the first one unsent either.
    await answer("No, four.");
    expect(feedback()).toContain("Not confirmed");
    hub.down = null;
    await pass(POLL_MS + 10);
    expect(feedback()).toContain("Not sent");
    expect(field()!.value).toBe("No, four.");
  });
  it("stopped elsewhere while typing: the text stays", async () => {
    await page();
    act(() => {
      field()!.value = "half an ans";
      field()!.dispatchEvent(new Event("input", { bubbles: true }));
    });
    hub.change(id, { status: "cancelled", finishedAt: "2026-12-06T22:00:00Z" });
    await pass(POLL_MS + 10);
    expect(field()!.value).toBe("half an ans");
    expect(text()).toContain("isn't waiting for an answer any more");
  });
});

describe("the event stream", () => {
  it("connects again after it drops, and asks for what it missed", async () => {
    let streams = 0;
    hub.client.agentEvents = async function* () {
      streams++;
      yield "open";
      throw new HubRequestError(OFFLINE);
    };
    await open();
    const n = hub.lists;
    await pass(1_500);
    expect(streams).toBeGreaterThan(1);
    expect(hub.lists).toBeGreaterThan(n);
  });
});
