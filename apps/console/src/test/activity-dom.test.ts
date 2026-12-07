// @vitest-environment happy-dom
// The Activity view in the real App, against a fake hub whose answers each
// test controls: what is shown, the controls, and every way they can fail.
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import type { Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ActivityStore, ANSWER_NOT_TAKEN, POLL_MS, STALE_AFTER_MS } from "../activity-store.ts";
import { clearDrafts } from "@nova/design-system";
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
      stopReply: async () => ({ state: "none" }),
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
  change(id: string, run: { [K in keyof Run]?: Run[K] | undefined }): void {
    this.runs = this.runs.map((v) => (v.run.id === id ? { ...v, run: { ...v.run, updatedAt: "2026-12-06T22:00:00.000Z", ...run } as Run } : v));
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
  // Drafts outlive their Composer, and each test.
  clearDrafts();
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
/** Its words, less what is hidden from everyone but the layout. */
const said = (el: Element) => {
  const copy = el.cloneNode(true) as Element;
  copy.querySelectorAll("span[aria-hidden]").forEach((e) => e.remove());
  return copy.textContent ?? "";
};
const button = (name: string) =>
  [...main().querySelectorAll("button")].find((b) => (b.getAttribute("aria-label") ?? said(b)).startsWith(name));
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
  it("keeps rows in place as runs change, until Sort", async () => {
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
    expect(headings()).toEqual(["Now, and just ended"]);
    expect(rows()).toEqual(before);
    await click("Sort");
    expect(headings()).toEqual(["Now", "Finished"]);
    expect(rows()).toEqual([before[1], before[0]]);
    expect(button("Sort")).toBeUndefined();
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
    expect(off(button("Pause"))).toBe(true);
    expect(host.querySelector(".nova-badge")).toBeNull();
    const t = main().querySelector(".nova-activity-time")!.textContent;
    await pass(5_000);
    expect(main().querySelector(".nova-activity-time")!.textContent).toBe(t);
    hub.down = null;
    await pass(POLL_MS + 10);
    expect(text()).not.toContain("ast known");
    expect(off(button("Pause"))).toBe(false);
  });
  it("a list that got old (the hub hangs) is not called current", async () => {
    hub.runs = [runView(id)];
    await open();
    hub.client.agents = () => new Promise(() => {});
    await pass(STALE_AFTER_MS + POLL_MS + 10);
    expect(text()).toContain("checking with the hub");
    expect(off(button("Pause"))).toBe(true);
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
    expect(text()).toContain("1 didn't work");
    await act(async () => main().querySelector<HTMLElement>(".nova-activity-link")!.click());
    await click("Dismiss");
    expect(text()).not.toContain("Not paused");
  });
  it("409: the run had changed; shows what it is now", async () => {
    hub.runs = [runView(id)];
    hub.onAction = () => {
      hub.change(id, { status: "parked", parkedQuestion: QUESTION });
      throw new HubRequestError(err(409, "conflict"));
    };
    await open();
    await click("Pause");
    expect(text()).toContain("Not paused: the run had already changed");
    expect(text()).toContain("Needs your answer");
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

// ---------------------------------------------------------------- PR #30, review 1

const off = (b: HTMLButtonElement | undefined) => b!.disabled || b!.getAttribute("aria-disabled") === "true";
const type = (words: string) =>
  act(() => {
    field()!.focus();
    field()!.value = words;
    field()!.dispatchEvent(new Event("input", { bubbles: true }));
  });
const sendButton = () => main().querySelector<HTMLButtonElement>('button[aria-label="Send"]')!;
const enter = async () => {
  await act(async () => void field()!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })));
  await pass(5);
};
const LATER = "2026-12-06T22:30:00.000Z";

describe("an answer that was lost (B1)", () => {
  /** The hub takes the answer, its response is lost, and the hub can't be asked. */
  const lost = (then: Parameters<FakeHub["change"]>[1]) => {
    hub.onAction = () => {
      hub.change(id, then);
      hub.down = OFFLINE;
      throw new HubRequestError(OFFLINE);
    };
  };
  const back = async () => {
    hub.down = null;
    await pass(POLL_MS + 10);
  };
  beforeEach(() => void (hub.runs = [parked(id)]));
  for (const [name, then, words] of [
    ["the run went on", { status: "running", parkedQuestion: undefined }, "most likely has your answer"],
    ["the run finished", { status: "succeeded", parkedQuestion: undefined, finishedAt: LATER }, "most likely has your answer"],
    ["the run was stopped", { status: "cancelled", parkedQuestion: undefined, finishedAt: LATER }, "stopped"],
    ["the run asks something else", { status: "parked", parkedQuestion: "Delete them all?" }, "most likely has your answer"],
  ] as [string, Parameters<FakeHub["change"]>[1], string][]) {
    it(`${name}: says so once the hub is back, and promises no more checking`, async () => {
      lost(then);
      await open(`#activity/${id}`);
      await answer("No, four.");
      expect(feedback()).toContain("Nova checks when the hub is back");
      await back();
      expect(feedback()).toContain(words);
      expect(feedback()).not.toContain("Nova checks");
      expect(feedback()).not.toContain("Not sent");
      expect(field()!.value).toBe("No, four.");
    });
  }
  it("settles while another page is shown", async () => {
    lost({ status: "running", parkedQuestion: undefined });
    await open(`#activity/${id}`);
    await answer("No, four.");
    await act(async () => void ((location.hash = "#activity"), dispatchEvent(new HashChangeEvent("hashchange"))));
    await back();
    await act(async () => void ((location.hash = `#activity/${id}`), dispatchEvent(new HashChangeEvent("hashchange"))));
    await pass(10);
    expect(feedback()).toContain("most likely has your answer");
  });
  it("called not sent, then it lands after all: no longer called not sent", async () => {
    hub.onAction = () => {
      throw new HubRequestError(OFFLINE);
    };
    await open(`#activity/${id}`);
    await answer("No, four.");
    expect(feedback()).toContain("Not sent");
    hub.change(id, { status: "running", parkedQuestion: undefined });
    await pass(POLL_MS + 10);
    expect(feedback()).not.toContain("Not sent");
    expect(feedback()).toContain("most likely has your answer");
  });
  it("the run is gone from the hub: can't be told", async () => {
    lost({});
    await open(`#activity/${id}`);
    await answer("No, four.");
    hub.runs = [];
    await back();
    expect(text()).not.toContain("Nova checks");
  });
  it("'Your answer reached the run' is not said again for a later question answered elsewhere", async () => {
    hub.onAction = () => hub.change(id, { status: "running", parkedQuestion: undefined });
    await open(`#activity/${id}`);
    await answer("No, four.");
    await pass(10);
    expect(text()).toContain("Your answer reached the run");
    hub.change(id, { status: "parked", parkedQuestion: "Another?" });
    await pass(POLL_MS + 10);
    hub.change(id, { status: "running", parkedQuestion: undefined });
    await pass(POLL_MS + 10);
    expect(text()).not.toContain("Your answer reached the run");
  });
});

describe("an answer belongs to the question it was typed under (B2)", () => {
  beforeEach(() => void (hub.runs = [parked(id, { parkedQuestion: "Question ONE?" })]));
  const changes = async (q: string) => {
    hub.change(id, { status: "parked", parkedQuestion: q, updatedAt: LATER });
    await pass(POLL_MS + 10);
  };
  for (const [name, q] of [["another question", "Question TWO?"], ["the same words asked again", "Question ONE?"]] as const) {
    it(`${name}: the text stays and can't be sent until the owner says it fits`, async () => {
      await open(`#activity/${id}`);
      type("yes to ONE");
      await changes(q);
      expect(field()!.value).toBe("yes to ONE");
      expect(sendButton().disabled).toBe(true);
      await enter();
      expect(hub.posts).toEqual([]);
      type("yes to ONE, more");
      await enter();
      expect(hub.posts).toEqual([]);
      hub.onAction = () => hub.change(id, { status: "running", parkedQuestion: undefined });
      await click("It still fits");
      expect(sendButton().disabled).toBe(false);
      await enter();
      expect(hub.posts).toEqual([`answer:yes to ONE, more ${id}`]);
    });
  }
  it("the change arrives with the send itself: not posted, and not sendable by pressing again", async () => {
    await open(`#activity/${id}`);
    type("yes to ONE");
    hub.change(id, { parkedQuestion: "Question ONE?", updatedAt: LATER });
    await enter();
    await pass(200);
    expect(hub.posts).toEqual([]);
    await enter();
    await pass(200);
    expect(hub.posts).toEqual([]);
    expect(field()!.value).toBe("yes to ONE");
  });
  it("survives a reload of the tab", async () => {
    await open(`#activity/${id}`);
    type("yes to ONE");
    act(() => root.unmount());
    root = createRoot(host);
    hub.change(id, { parkedQuestion: "Question TWO?", updatedAt: LATER });
    await open(`#activity/${id}`);
    expect(field()!.value).toBe("yes to ONE");
    expect(sendButton().disabled).toBe(true);
  });
  it("a delivered answer whose response was lost is not ready to send under the next question", async () => {
    hub.onAction = () => {
      hub.change(id, { status: "parked", parkedQuestion: "Question TWO?", updatedAt: LATER });
      hub.down = OFFLINE;
      throw new HubRequestError(OFFLINE);
    };
    await open(`#activity/${id}`);
    await answer("yes to ONE");
    hub.down = null;
    await pass(POLL_MS + 10);
    expect(sendButton().disabled).toBe(true);
    await enter();
    expect(hub.posts).toEqual([`answer:yes to ONE ${id}`]);
  });
  it("an empty field is free to answer the new question", async () => {
    await open(`#activity/${id}`);
    type("yes");
    type("");
    await changes("Question TWO?");
    type("no to TWO");
    expect(sendButton().disabled).toBe(false);
  });
});

describe("signing out (B3)", () => {
  const signOut = async () => {
    await act(async () => void ((location.hash = "#sessions"), dispatchEvent(new HashChangeEvent("hashchange"))));
    await pass(10);
    await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="Sign out of the hub"]')!.click());
    await pass(10);
  };
  const signIn = async () => {
    const t = main().querySelector<HTMLInputElement>('input[name="token"]')!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(t, "new");
      t.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => main().querySelector("form")!.requestSubmit());
    await act(async () => void ((location.hash = `#activity/${id}`), dispatchEvent(new HashChangeEvent("hashchange"))));
    await pass(300);
  };
  beforeEach(() => void (hub.runs = [parked(id)]));
  it("warns that a typed answer will be lost, then forgets it", async () => {
    await open(`#activity/${id}`);
    type("No, four.");
    await signOut();
    expect(text()).toContain("unsent text");
    await click("Sign out and delete it");
    expect(Object.keys(sessionStorage).filter((k) => k.includes(id))).toEqual([]);
    await signIn();
    expect(field()!.value).toBe("");
  });
  it("staying keeps it", async () => {
    await open(`#activity/${id}`);
    type("No, four.");
    await signOut();
    await click("Stay signed in");
    await act(async () => void ((location.hash = `#activity/${id}`), dispatchEvent(new HashChangeEvent("hashchange"))));
    await pass(10);
    expect(field()!.value).toBe("No, four.");
  });
  it("nothing typed: signs out at once", async () => {
    await open(`#activity/${id}`);
    await signOut();
    expect(text()).toContain("Sign in to the hub");
  });
  it("an answer waiting to go out when the owner signs out never does", async () => {
    await open(`#activity/${id}`);
    const { agent } = hub.client;
    let go = () => {};
    hub.client.agent = async (x) => {
      await new Promise<void>((done) => (go = done));
      return agent(x);
    };
    await answer("No, four.");
    await signOut();
    await click("Sign out and delete it");
    go();
    await pass(300);
    expect(hub.posts).toEqual([]);
    expect(Object.keys(sessionStorage).filter((k) => k.includes(id))).toEqual([]);
  });
  it("a run this sign-in can't see: its page doesn't show what was typed for it", async () => {
    await open(`#activity/${id}`);
    type("my private words");
    hub.runs = [];
    await pass(POLL_MS + 10);
    expect(text()).toContain("isn't on the hub");
    expect(text()).not.toContain("my private words");
  });
});

describe("away from Activity", () => {
  it("the badge follows the console's refresh, without an event", async () => {
    hub.runs = [runView(id)];
    await open("#sessions");
    hub.runs = [parked(id)];
    await pass(10_100);
    expect(host.querySelector('a[href="#activity"] [role=img]')?.getAttribute("aria-label")).toBe("1 needs your answer");
  });
});

describe("focus (B4, N1, N5)", () => {
  const stopIt = async () => {
    await click("Stop");
    await click("Stop for good");
  };
  for (const refused of [false, true]) {
    it(`after a ${refused ? "refused " : ""}stop, focus let go of is not taken back`, async () => {
      hub.runs = [runView(id)];
      hub.onAction = () => {
        if (refused) throw new HubRequestError(err(403, "permission-denied"));
        hub.change(id, { status: "cancelled", finishedAt: LATER, summary: "stopped by the owner" });
      };
      await open();
      await stopIt();
      act(() => (document.activeElement as HTMLElement).blur());
      for (let i = 0; i < 3; i++) {
        await pass(POLL_MS + 10);
        expect(document.activeElement).toBe(document.body);
      }
    });
  }
  it("a hub blip while the stop question is open doesn't take focus from the owner", async () => {
    hub.runs = [runView(id)];
    await open();
    await click("Stop");
    const link = main().querySelector<HTMLElement>(".nova-activity-link")!;
    act(() => link.focus());
    hub.down = OFFLINE;
    await pass(POLL_MS + 10);
    hub.down = null;
    await pass(POLL_MS + 10);
    expect(document.activeElement).toBe(link);
  });
  it("the stop question can't be confirmed while the hub is away", async () => {
    hub.runs = [runView(id)];
    await open();
    await click("Stop");
    hub.down = OFFLINE;
    await pass(POLL_MS + 10);
    if (button("Stop for good")) await click("Stop for good");
    expect(hub.posts).toEqual([]);
  });
  for (const where of ["", "/run"]) {
    it(`pausing by keyboard keeps focus on the button (${where ? "run page" : "list"})`, async () => {
      hub.runs = [runView(id)];
      let release = () => {};
      const real = hub.client.controlAgent;
      hub.client.controlAgent = async (x, a) => (await new Promise<void>((r) => (release = r)), real(x, a));
      hub.onAction = () => hub.change(id, { status: "paused", pauseReason: "owner" });
      await open(where ? `#activity/${id}` : "#activity");
      act(() => button("Pause")!.focus());
      await click("Pause");
      expect(off(document.activeElement as HTMLButtonElement)).toBe(true);
      expect((document.activeElement as HTMLElement).id).toBe(`run-${id}-toggle`);
      // A browser drops focus from a button that becomes disabled (happy-dom does not).
      expect((document.activeElement as HTMLButtonElement).disabled).toBe(false);
      await act(async () => release());
      await pass(10);
      expect((document.activeElement as HTMLElement).id).toBe(`run-${id}-toggle`);
      expect(document.activeElement).toBe(button("Resume"));
    });
  }
});

describe("why it was not paused (N2)", () => {
  const unknown = (p: HubProblem, then: Partial<Run>) => {
    hub.runs = [runView(id)];
    hub.onAction = () => {
      hub.change(id, then);
      throw new HubRequestError(p);
    };
  };
  for (const action of ["Pause", "Stop"])
    it(`${action}: a run that ended needs no alarm, whenever it ended (review 4, N1)`, async () => {
      const go = async () => {
        await click(action);
        if (action === "Stop") await click("Stop for good");
      };
      unknown(OFFLINE, { status: "succeeded", finishedAt: LATER });
      await open();
      await go();
      expect(text()).toContain("Finished");
      expect(text()).not.toMatch(/Not (paused|stopped)|didn't work/);
      hub.change(id, { status: "running", finishedAt: undefined });
      await pass(POLL_MS + 10);
      hub.onAction = () => {
        throw new HubRequestError(OFFLINE);
      };
      await go();
      expect(text()).toContain("1 didn't work");
      hub.change(id, { status: "failed", finishedAt: LATER });
      await pass(POLL_MS + 10);
      expect(text()).not.toMatch(/Not (paused|stopped)|didn't work/);
    });
  it("the hub said it couldn't: its words, not a broken connection", async () => {
    unknown(err(503, "unavailable", "the run store is read-only"), {});
    await open();
    await click("Pause");
    expect(text()).toMatch(/The hub said: .he run store is read-only/);
    expect(text()).not.toContain("connection broke");
  });
});

describe("rows (N3, N4, N6)", () => {
  const rows = () => [...main().querySelectorAll(".nova-activity-link")].map((a) => a.id.replace("nova-activity-", ""));
  const headings = () => [...main().querySelectorAll("h2")].map((h) => h.textContent);
  it("new runs and new subagents come after everything, under New, until sorted", async () => {
    hub.runs = [runView("a"), runView("z", { status: "succeeded", finishedAt: LATER })];
    await open();
    hub.runs = [...hub.runs, parked("new"), runView("kid", { kind: "subagent", parentRunId: "a" })];
    await pass(POLL_MS + 10);
    expect(rows().slice(0, 2)).toEqual(["a", "z"]);
    expect([...rows().slice(2)].sort()).toEqual(["kid", "new"]);
    expect(headings()).toEqual(["Now", "Finished", "New"]);
    await click("Show new");
    expect(rows()).toEqual(["new", "a", "kid", "z"]);
  });
  it("a run that leaves the hub keeps its row, saying so, until sorted", async () => {
    hub.runs = [runView("a", { createdAt: "2026-12-06T21:38:34Z" }), runView("b")];
    await open();
    hub.runs = hub.runs.slice(1);
    await pass(POLL_MS + 10);
    expect(rows()).toEqual(["a", "b"]);
    expect(text()).toContain("No longer on the hub");
    expect(button("Stop: Goal of a")).toBeUndefined();
    await click("Sort");
    expect(rows()).toEqual(["b"]);
  });
  it("headings stay true of the rows held under them", async () => {
    hub.runs = [parked("q"), runView("a"), runView("b")];
    await open();
    hub.change("a", { status: "succeeded", finishedAt: LATER });
    await pass(POLL_MS + 10);
    expect(headings()).toEqual(["Needs your answer", "Now, and just ended"]);
    hub.change("b", { status: "succeeded", finishedAt: LATER });
    hub.change("q", { status: "running", parkedQuestion: undefined });
    await pass(POLL_MS + 10);
    expect(headings()).toEqual(["Needed your answer", "Just ended"]);
  });
  it("a row's description holds its state, spend and time", async () => {
    hub.runs = [runView(id)];
    await open();
    const ids = main().querySelector(".nova-activity-link")!.getAttribute("aria-describedby")!.split(" ");
    const words = ids.map((x) => document.getElementById(x)?.textContent).join(" ");
    expect(words).toContain("Running");
    expect(words).toContain("$0.03 of $0.50");
    expect(words).toContain("4s");
  });
});

// ---- Review 2

describe("coming back to the list (review 2, B1)", () => {
  const rows = () => [...main().querySelectorAll(".nova-activity-link")].map((a) => a.id.replace("nova-activity-", ""));
  let shown = true;
  const see = (visible: boolean) => {
    shown = visible;
    act(() => void document.dispatchEvent(new Event("visibilitychange")));
  };
  beforeEach(() => {
    shown = true;
    vi.spyOn(document, "hidden", "get").mockImplementation(() => !shown);
    vi.spyOn(document, "visibilityState", "get").mockImplementation(() => (shown ? "visible" : "hidden"));
  });
  afterEach(() => void vi.restoreAllMocks());
  const ends = () => {
    hub.change("live", { status: "succeeded", finishedAt: LATER });
    hub.runs = [...hub.runs, parked("new")];
  };
  beforeEach(() => void (hub.runs = [runView("live"), runView("old", { status: "succeeded", finishedAt: "2026-12-06T21:00:00Z" })]));
  it("what changed while away is sorted, with or without an event while hidden", async () => {
    for (const event of [false, true]) {
      hub.runs = [runView("live"), runView("old", { status: "succeeded", finishedAt: "2026-12-06T21:00:00Z" })];
      await open();
      await pass(POLL_MS);
      see(false);
      ends();
      if (event) hub.emit();
      await pass(60_000);
      see(true);
      await pass(1_000);
      expect(rows()).toEqual(["new", "live", "old"]);
      act(() => root.render(null));
    }
  });
  it("then rows are held again", async () => {
    await open();
    see(false);
    await pass(1_000);
    see(true);
    await pass(1_000);
    ends();
    await pass(POLL_MS + 10);
    expect(rows()).toEqual(["live", "old", "new"]);
  });
  it("a list asked for before coming back is not the one that counts", async () => {
    await open();
    await pass(POLL_MS);
    const real = hub.client.agents;
    let early = (_: RunView[]) => {};
    const before = structuredClone(hub.runs);
    hub.client.agents = () => new Promise((r) => (early = r));
    await pass(POLL_MS);
    hub.client.agents = real;
    see(false);
    ends();
    see(true);
    await act(async () => early(before));
    await pass(1_000);
    expect(rows()).toEqual(["new", "live", "old"]);
  });
  it("after the list was too old to be current (a device that slept)", async () => {
    await open();
    await pass(POLL_MS);
    hub.down = OFFLINE;
    await pass(STALE_AFTER_MS + POLL_MS);
    ends();
    hub.down = null;
    await pass(POLL_MS + 1_000);
    expect(rows()).toEqual(["new", "live", "old"]);
  });
  it("not under a finger: waits until it is up, and a tap just after the rows moved does nothing", async () => {
    await open();
    await pass(POLL_MS);
    see(false);
    ends();
    see(true);
    const row = main().querySelector(".nova-page")!;
    act(() => void row.dispatchEvent(new Event("touchstart", { bubbles: true })));
    await pass(3_000);
    expect(rows()).toEqual(["live", "old", "new"]);
    act(() => void row.dispatchEvent(new Event("touchend", { bubbles: true })));
    await pass(400);
    expect(rows()).toEqual(["live", "old", "new"]);
    for (let i = 0; i < 20 && rows()[0] !== "new"; i++) await pass(100);
    expect(rows()).toEqual(["new", "live", "old"]);
    await act(async () => button("Stop: Goal of new")!.click());
    expect(button("Stop for good")).toBeUndefined();
    await pass(600);
    await click("Stop: Goal of new");
    expect(button("Stop for good")).toBeDefined();
  });
});

describe("the run page holds still (review 2, B2)", () => {
  const column = () => [...main().querySelector(".nova-page-column")!.children];
  const controls = () => column().findIndex((e) => e.contains(document.getElementById(`run-${id}-stop`)));
  const before = (words: string) => {
    const at = column().findIndex((e) => e.matches(".nova-facts"));
    return column().slice(0, at + 1).some((e) => e.textContent!.includes(words));
  };
  const facts = () => [...main().querySelector(".nova-facts")!.querySelectorAll("dt")].map((e) => e.textContent);
  it("controls first; what comes and goes is after everything else", async () => {
    hub.runs = [runView(id, { progress: "counted 1 of 4" })];
    await open(`#activity/${id}`);
    expect(controls()).toBe(0);
    const stop = document.getElementById(`run-${id}-stop`)!;
    expect(stop.previousElementSibling).toBeNull();
    const kept = facts().slice(1);
    for (const run of [
      { status: "parked", parkedQuestion: QUESTION },
      { status: "queued", parkedQuestion: undefined },
      { status: "paused", pauseReason: "preempted", seat: "claude-sub" },
      { status: "succeeded", pauseReason: undefined, summary: "It went well", finishedAt: LATER },
    ] as const) {
      hub.change(id, run);
      await pass(POLL_MS + 10);
      expect(document.getElementById(`run-${id}-stop`)).toBe(stop);
      expect(stop.previousElementSibling).toBeNull();
      expect(facts().slice(1)).toEqual(kept);
      for (const w of [QUESTION, "It went well", "goes first"]) expect(before(w)).toBe(false);
    }
    expect(text()).toContain("It went well");
  });
  it("a refusal too", async () => {
    hub.runs = [runView(id)];
    hub.onAction = () => {
      throw new HubRequestError(err(403, "permission-denied"));
    };
    await open(`#activity/${id}`);
    await click("Pause");
    expect(text()).toContain("Not paused");
    expect(before("Not paused")).toBe(false);
  });
  it("a finished run opened has no controls", async () => {
    hub.runs = [runView(id, { status: "succeeded", summary: "7 files", finishedAt: LATER })];
    await open(`#activity/${id}`);
    expect(button("Stop")).toBeUndefined();
  });
  it("a long question is there in full", async () => {
    const long = `${"Which of these should go? ".repeat(30)}The end.`;
    hub.runs = [parked(id, { parkedQuestion: long })];
    await open(`#activity/${id}`);
    expect(text()).toContain("The end.");
    expect(column().at(-1)!.textContent).toContain("The end.");
    await click("Read the question");
    expect(document.activeElement?.textContent).toContain("The end.");
  });
});

describe("review 2, N1-N5", () => {
  it("N1: a lost answer, and the run still asks the same: not called moved on", async () => {
    hub.runs = [parked(id)];
    hub.onAction = () => {
      hub.down = OFFLINE;
      throw new HubRequestError(OFFLINE);
    };
    await open(`#activity/${id}`);
    await answer("No, four.");
    hub.down = null;
    hub.change(id, { updatedAt: LATER }); // A subagent's spend.
    await pass(POLL_MS + 10);
    expect(feedback()).not.toContain("moved on");
    expect(feedback()).toContain("may not have your answer");
    hub.change(id, { status: "running", parkedQuestion: undefined });
    await pass(POLL_MS + 10);
    expect(feedback()).toContain("most likely has your answer");
  });
  const cancel = () => hub.change(id, { status: "cancelled", finishedAt: LATER, summary: "stopped by the owner" });
  it("N2: stopping on the run page keeps focus", async () => {
    hub.runs = [runView(id)];
    hub.onAction = cancel;
    await open(`#activity/${id}`);
    await click("Stop");
    act(() => button("Stop for good")!.focus());
    await click("Stop for good");
    await pass(POLL_MS + 10);
    expect(text()).toContain("Stopped by you");
    expect(document.activeElement?.id).toBe(`run-${id}-stop`);
  });
  it("N2: stopped from elsewhere while the stop question is open", async () => {
    hub.runs = [runView(id)];
    await open(`#activity/${id}`);
    await click("Stop");
    cancel();
    await pass(POLL_MS + 10);
    expect(text()).toContain("Nothing to stop");
    expect(document.activeElement).toBe(button("Close"));
    await click("Stop for good");
    expect(hub.posts).toEqual([]);
    await click("Close");
    await pass(10);
    expect(document.activeElement?.id).toBe(`run-${id}-stop`);
  });
  it("N2: the list likewise", async () => {
    hub.runs = [runView(id)];
    await open();
    await click("Stop");
    cancel();
    await pass(POLL_MS + 10);
    expect(document.activeElement).toBe(button("Close"));
    await click("Close");
    await pass(10);
    expect(document.activeElement?.id).toBe(`nova-activity-${id}`);
  });
  it("N3: the second tap of a double tap on Pause does not resume", async () => {
    hub.runs = [runView(id)];
    hub.onAction = (_, what) => hub.change(id, what === "pause" ? { status: "paused", pauseReason: "owner" } : { status: "running", pauseReason: undefined });
    await open(`#activity/${id}`);
    await click("Pause");
    await pass(300);
    await click("Resume");
    expect(hub.posts).toEqual([`pause ${id}`]);
    await pass(800);
    await click("Resume");
    expect(hub.posts).toEqual([`pause ${id}`, `resume ${id}`]);
  });
  it("N5: 'only Nova's owner' goes with the sign-in it was about", async () => {
    hub.runs = [parked(id)];
    hub.onAction = () => {
      throw new HubRequestError(err(403, "permission-denied"));
    };
    await open(`#activity/${id}`);
    await answer("No, four.");
    expect(feedback()).toContain("only Nova's owner");
    const agents = hub.client.agents;
    hub.client.agents = async () => {
      throw new HubRequestError({ kind: "signed-out", message: "Sign-in required." });
    };
    await pass(POLL_MS + 10);
    hub.client.agents = agents;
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
});

describe("review 3: nothing in the list moves by itself", () => {
  const below = () => main().querySelectorAll(".nova-activity-below, .nova-notice").length;
  it("N1: a stop question whose run ends stays, harmless, until it is closed", async () => {
    hub.runs = [runView(id)];
    await open();
    await click("Stop");
    hub.change(id, { status: "succeeded", finishedAt: LATER });
    await pass(POLL_MS + 10);
    expect(below()).toBe(1);
    expect(main().querySelector(".nova-confirm-question")!.textContent).toContain("can't be undone");
    expect(text()).toContain("Nothing to stop");
    await click("Stop for good");
    expect(hub.posts).toEqual([]);
    await click("Close");
    expect(below()).toBe(0);
  });
  it("N1: one that ended does not keep the list from sorting on return", async () => {
    hub.runs = [runView(id)];
    await open();
    await click("Stop");
    hub.change(id, { status: "succeeded", finishedAt: LATER });
    await pass(POLL_MS + 10);
    act(() => void document.dispatchEvent(new Event("visibilitychange")));
    await pass(2_000);
    expect(below()).toBe(0);
  });
  it("N2: a refusal adds nothing to the list", async () => {
    hub.runs = [runView(id)];
    hub.onAction = () => {
      throw new HubRequestError(err(403, "permission-denied"));
    };
    await open();
    await click("Pause");
    expect(main().querySelector(".nova-activity-line")!.textContent).toContain("Not paused");
    expect(below()).toBe(0);
  });
});

describe("review 4: a run's page", () => {
  const header = () => main().querySelector(".nova-header")!;
  for (const [action, not] of [["pause", "Not paused"], ["stop", "Not stopped"], ["resume", "Not resumed"]] as const) {
    const act_ = async () => {
      await click(action === "stop" ? "Stop" : action === "pause" ? "Pause" : "Resume");
      if (action === "stop") await click("Stop for good");
    };
    const start = async () => {
      hub.runs = [runView(id, action === "resume" ? { status: "paused", pauseReason: "owner" } : {})];
      await open(`#activity/${id}`);
    };
    it(`B1: a ${action} that was lost is said in the header, announced, and leads to why`, async () => {
      await start();
      hub.onAction = () => {
        throw new HubRequestError(OFFLINE);
      };
      await act_();
      expect(header().querySelector("h1 [role=status]")!.textContent).toBe(not);
      await click("Why");
      expect(document.activeElement?.textContent).toContain(`${not}: the connection broke`);
      await click("Dismiss");
      expect(text()).not.toContain(not);
    });
    it(`B1: a ${action} not yet known too`, async () => {
      await start();
      hub.onAction = () => {
        hub.down = OFFLINE;
        throw new HubRequestError(OFFLINE);
      };
      await act_();
      expect(header().querySelector("h1 [role=status]")!.textContent).toBe("Not confirmed");
      await click("Why");
      expect(document.activeElement?.textContent).toContain("may or may not");
    });
  }
  it("N2: its subagents keep their order", async () => {
    const kid = (k: string, o = {}) => runView(k, { parentRunId: id, kind: "subagent", goal: `Goal of ${k}`, ...o });
    hub.runs = [runView(id), kid("k1", { createdAt: "2026-12-06T20:00:00.000Z" }), kid("k2", { createdAt: "2026-12-06T20:01:00.000Z" })];
    await open(`#activity/${id}`);
    const order = () => [...main().querySelectorAll(".nova-activity-link")].map((e) => e.id.replace("nova-activity-", ""));
    expect(order()).toEqual(["k1", "k2"]);
    hub.change("k2", { status: "parked", parkedQuestion: QUESTION });
    hub.runs.push(kid("k0", { status: "parked", parkedQuestion: QUESTION, createdAt: "2026-12-06T19:00:00.000Z" }));
    await pass(POLL_MS + 10);
    expect(order()).toEqual(["k1", "k2", "k0"]);
  });
  it("N3: the controls come before the goal, however long", async () => {
    hub.runs = [parked(id)];
    await open(`#activity/${id}`);
    expect(main().querySelector(".nova-page-column")!.firstElementChild!.contains(button("Stop")!)).toBe(true);
  });
});
