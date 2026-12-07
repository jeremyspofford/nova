// The installed app in real browser engines: the built console, served by a
// real hub, in WebKit and Chromium at an iPhone's size. Checks the service
// worker (what it keeps, offline, updating), the phone layout and the keyboard,
// and takes apps/console/screenshots/installed-*.png. Run by hand, not in CI.
//
//   npm run build -w @nova/console
//   docker run -d --rm --name nova2-pwa-playwright -p 127.0.0.1:39310:39310 --init --ipc=host \
//     mcr.microsoft.com/playwright:v1.65.0-noble npx -y playwright@1.65.0 run-server --port 39310 --host 0.0.0.0
//   PLAYWRIGHT=<folder with node_modules/playwright-core 1.65.0> node tests/browser/pwa.ts
//
// --shots takes the screenshots too; --landscape only those of a phone on its side.
// The replies in the screenshots are a local model's (Ollama, gemma4). What is
// emulated: the phone. The installed window is an iPhone 15 Pro's (393x852)
// less its status bar (59), drawn 393x793; the home indicator's inset is
// Chromium's emulation of it; the keyboard is a stand-in visualViewport.

import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import dns from "node:dns";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ok as ok_ } from "@nova/contracts/errors/result";
import type { ChatStreamEvent, LlmProviderPort } from "@nova/contracts/ports/llm-provider.port";
import { buildHub, type Hub } from "@nova/core/hub/composition-root/build";
import { parseHubConfig } from "@nova/core/hub/composition-root/config";
import { ReferenceOpenAiClient } from "../contract/llm-provider/reference-client.ts";

const repo = join(import.meta.dirname, "../..");
/** Where screenshots go. */
const out = process.env["SHOTS"] ?? join(repo, "apps/console/screenshots");
// The browsers' names are looked up here (exposeNetwork); nova.localhost is this machine too.
const { lookup } = dns.promises;
dns.promises.lookup = ((name: string, options: Any) => lookup(name === "nova.localhost" ? "127.0.0.1" : name, options)) as typeof lookup;
// Not a dependency of the repo, so no types.
type Any = any;
const { webkit, chromium, devices }: Any = createRequire(join(process.env["PLAYWRIGHT"] ?? "", "x.js"))("playwright-core");
const { serviceWorker, shellOf }: Any = await import(join(repo, "apps/console/pwa.ts"));

const PORT = 39300;
const BASE = `http://127.0.0.1:${PORT}/`;
/** Not the hub's own machine, as far as the console can tell; this one anyway. Chromium only: it alone trusts such a name without HTTPS. */
const AWAY = `http://nova.localhost:${PORT}/`;
const work = mkdtempSync(join(tmpdir(), "nova-pwa-"));
const dist = join(work, "dist");
let hub: Hub | undefined;

/** A build of the console; `mark` makes one that differs. */
function useBuild(mark?: string): void {
  rmSync(dist, { recursive: true, force: true });
  cpSync(process.env["DIST"] ?? join(repo, "apps/console/dist"), dist, { recursive: true });
  if (!mark) return;
  const index = join(dist, "index.html");
  writeFileSync(index, readFileSync(index, "utf8").replace("<title>", `<meta name="build" content="${mark}"><title>`));
  writeFileSync(join(dist, "sw.js"), serviceWorker(readFileSync(join(repo, "apps/console/service-worker.js"), "utf8"), shellOf(dist)));
}

const USAGE = { model: "gemma4:latest", inputTokens: 1, outputTokens: 1 };
/** Whether the hub's seat is the real local model. */
let real = false;

async function startHub(): Promise<void> {
  const ollama = new ReferenceOpenAiClient({ baseUrl: "http://127.0.0.1:11434", apiKey: "none", localModels: ["gemma4:latest"], fault: "skip-deployment-check" });
  // The checks need a reply, not a model: these words, as a model would stream them. Screenshots get a real one's.
  const scripted: LlmProviderPort = {
    models: async () => ok_([{ id: "gemma4:latest", local: true }]),
    complete: async () => ok_({ text: "Good morning to you too.", finishReason: "stop", usage: USAGE }),
    stream: async () =>
      ok_(
        (async function* (): AsyncGenerator<ChatStreamEvent> {
          for (const text of ["Good ", "morning ", "to you too."]) yield { type: "text", text };
          yield { type: "done", finishReason: "stop", usage: USAGE };
        })(),
      ),
    health: async () => ({ status: "healthy", checkedAt: new Date().toISOString() }),
  };
  const local = real ? ollama : scripted;
  hub = await buildHub(
    parseHubConfig(
      {
        listen: { host: "127.0.0.1", port: PORT, publicHosts: [`nova.localhost:${PORT}`] },
        dataDir: "data",
        console: { dir: "dist" },
        devAuthNamespaces: ["system", "personal"],
        seats: { default: "local-gemma", list: [{ id: "local-gemma", label: "Gemma (local)", kind: "local", agent: "ollama", machine: "dell", account: "local", models: ["gemma4:latest"], capabilities: ["chat"], costClass: "cheap", location: "local" }] },
      },
      work,
    ),
    { devAuth: true, version: "pwa-check", log: () => {}, providers: () => local },
  );
  await hub.listen();
}
async function stopHub(): Promise<void> {
  await hub?.close();
  hub = undefined;
}

const PHONE = { ...devices["iPhone 15 Pro"], viewport: { width: 393, height: 793 }, screen: { width: 393, height: 852 }, reducedMotion: "reduce" };
const THEMES = ["light", "dark"] as const;
const settled = (page: Any) => page.evaluate(async () => {
  const sw = navigator.serviceWorker;
  await sw.ready;
  if (!sw.controller) await new Promise((r) => sw.addEventListener("controllerchange", r, { once: true }));
});
async function signIn(page: Any): Promise<void> {
  await page.goto(BASE);
  await page.fill("input[name=token]", hub!.devToken!);
  await page.click("button[type=submit]");
  await page.getByRole("heading", { name: "Sessions" }).waitFor();
}
/** The window is the app: nothing behind it scrolls, one thing in it does at most, and it ends where the window ends. */
async function checkLayout(page: Any, what: string): Promise<void> {
  const l = await page.evaluate(() => {
    const scrolls = [...document.querySelectorAll("*")].filter((e) => !e.matches("textarea, input") && /auto|scroll/.test(getComputedStyle(e).overflowY) && e.clientHeight > 0);
    const shell = document.querySelector(".nova-shell")!.getBoundingClientRect();
    window.scrollTo(0, 500);
    const out = [...document.querySelectorAll("main button, main a, main input, main textarea")].filter((e) => {
      const r = e.getBoundingClientRect();
      return r.width > 0 && (r.left < -1 || r.right > innerWidth + 1);
    }).length;
    return { scrolls: scrolls.length, scrolled: window.scrollY, gap: Math.abs(innerHeight - shell.bottom) + Math.abs(shell.top), wide: document.documentElement.scrollWidth - innerWidth, out };
  });
  assert.ok(l.scrolls <= 1, `${what}: ${l.scrolls} scroll regions`);
  assert.deepEqual({ scrolled: l.scrolled, gap: l.gap, wide: l.wide, out: l.out }, { scrolled: 0, gap: 0, wide: 0, out: 0 }, what);
}
const ok = (what: string) => console.log(`  ok  ${what}`);

async function startChat(text: string): Promise<string> {
  const headers = { authorization: `Bearer ${hub!.devToken}`, "content-type": "application/json" };
  const r = await fetch(`${BASE}api/sessions`, { method: "POST", headers, body: JSON.stringify({ namespace: "personal", project: "home" }) });
  const { session } = (await r.json()) as { session: { id: string } };
  if (text) await (await fetch(`${BASE}api/sessions/${session.id}/messages`, { method: "POST", headers, body: JSON.stringify({ text }) })).text();
  return session.id;
}

async function checkEngine(name: string, browser: Any): Promise<void> {
  console.log(name, browser.version());
  real = false;
  useBuild();
  await startHub();
  const id = await startChat("");
  const context = await browser.newContext(PHONE);
  const page = await context.newPage();
  const errors: string[] = [];
  page.on("pageerror", (e: Error) => errors.push(e.message));
  page.on("console", (m: Any) => m.type() === "error" && !/Failed to load resource|status of 401|Could not connect|access control/i.test(m.text()) && errors.push(m.text()));

  await page.goto(BASE);
  await settled(page);
  await checkLayout(page, "sign-in");
  await signIn(page);
  await checkLayout(page, "sessions");
  await page.goto(`${BASE}#session/${id}`);
  await page.fill("textarea", "Say good morning in five words.");
  await page.click('button[aria-label="Send"]');
  await page.locator('.nova-message:not([data-from="owner"]):not([aria-busy="true"])').first().waitFor({ timeout: 120_000 });
  await page.waitForTimeout(500);
  await checkLayout(page, "chat");
  ok("signed in, sent a message, a reply streamed in; every screen fits the phone");

  const kept = await page.evaluate(async () => {
    const all: string[] = [];
    for (const n of await caches.keys()) for (const r of await (await caches.open(n)).keys()) all.push(new URL(r.url).pathname);
    return all.sort();
  });
  assert.deepEqual(kept, Object.keys(shellOf(dist)).sort());
  ok(`kept on the phone after a chat: only ${kept.length} files of the app itself`);

  await stopHub();
  await page.reload();
  await page.getByText("The hub is not answering").first().waitFor();
  assert.equal(await page.getByText("good morning").count(), 0);
  const cold = await context.newPage();
  await cold.goto(BASE);
  await cold.getByText("The hub is not answering").waitFor();
  await checkLayout(cold, "offline");
  ok("hub stopped: the app opens to its offline screen, signed in or not, with none of the conversation");

  useBuild("two");
  await startHub();
  await cold.locator("input[name=token]").waitFor({ timeout: 15_000 });
  ok("hub back: the offline screen goes by itself");
  // As when the phone brings the app back to the front.
  await cold.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await cold.getByText("A newer Nova is ready.").waitFor({ timeout: 15_000 });
  assert.equal(await cold.locator("meta[name=build]").count(), 0);
  await cold.getByRole("button", { name: "Reload" }).click();
  await cold.locator("meta[name=build]").waitFor({ state: "attached", timeout: 15_000 });
  assert.equal((await cold.evaluate(() => caches.keys())).length, 1);
  ok("a newer build: the app that was open all along is offered it, and after Reload it is the new one; the old copy is gone");

  if (name === "chromium") {
    await cold.goto(AWAY);
    await cold.getByText("You can't sign in from here yet").waitFor();
    assert.equal(await cold.locator("input").count(), 0);
    ok("away from the hub's machine: no token is asked for");
  }

  const typing = await browser.newContext(PHONE);
  await typing.addInitScript(() => {
    const vv = Object.assign(new EventTarget(), { height: 793, width: 393, offsetTop: 0, offsetLeft: 0, scale: 1 });
    Object.defineProperty(window, "visualViewport", { value: vv });
  });
  const t = await typing.newPage();
  await signIn(t);
  await t.goto(`${BASE}#session/${id}`);
  await t.locator("textarea").focus();
  for (const offsetTop of [0, 180]) {
    const seen = await t.evaluate(async (top: number) => {
      Object.assign(window.visualViewport!, { height: 457, offsetTop: top });
      window.visualViewport!.dispatchEvent(new Event("resize"));
      await new Promise((r) => requestAnimationFrame(() => r(null)));
      const box = (s: string) => document.querySelector(s)!.getBoundingClientRect();
      return { header: box(".nova-header").top - top, composer: top + 457 - box(".nova-composer").bottom, tabs: box(".nova-tabbar").height, list: box(".nova-message-list").height };
    }, offsetTop);
    assert.deepEqual({ header: seen.header, composer: seen.composer, tabs: seen.tabs }, { header: 0, composer: 0, tabs: 0 });
    assert.ok(seen.list > 150, `conversation ${seen.list}px`);
  }
  // Real taps, with the keyboard up: pressing a button takes the focus from the field, and nothing may move under the finger.
  let posts = 0;
  t.on("request", (r: Any) => r.method() === "POST" && r.url().endsWith("/messages") && posts++);
  await t.evaluate(() => {
    Object.assign(window.visualViewport!, { offsetTop: 0 });
    window.visualViewport!.dispatchEvent(new Event("scroll"));
  });
  await t.locator("textarea").pressSequentially("Say good evening in five words.");
  await t.tap('button[aria-label="Send"]');
  await t.locator(".nova-message", { hasText: "Say good evening" }).first().waitFor();
  assert.equal(posts, 1);
  await t.locator('.nova-message:not([data-from="owner"]):not([aria-busy="true"])').nth(1).waitFor({ timeout: 120_000 });
  await t.locator("textarea").focus();
  await t.getByRole("link", { name: "Sessions" }).first().tap();
  await t.getByRole("heading", { name: "Sessions" }).waitFor();
  await t.goto(`${BASE}#session/${id}`);
  await t.evaluate(() => {
    Object.assign(window.visualViewport!, { height: 793, offsetTop: 0 });
    window.visualViewport!.dispatchEvent(new Event("resize"));
  });
  await checkLayout(t, "keyboard closed again");
  ok("with the keyboard up (stand-in): one tap on Send sends once, and the way back works");

  // A phone on its side with the keyboard up: what little is left holds the whole field, in an empty session and a long one.
  const empty = await startChat("");
  for (const [width, height, visible] of [[852, 393, 185], [667, 375, 165]] as const) {
    await t.setViewportSize({ width, height });
    for (const [what, sid] of [["empty", empty], ["messages", id]] as const) {
      await t.goto(`${BASE}#session/${sid}`);
      await t.locator(what === "empty" ? ".nova-state" : ".nova-message").first().waitFor();
      for (const draft of ["", "One\nTwo\nThree\nFour\nFive\nSix"]) {
        await t.fill("textarea", draft);
        const seen = await t.evaluate(async (h: number) => {
          Object.assign(window.visualViewport!, { width: innerWidth, height: h, offsetTop: 0 });
          window.visualViewport!.dispatchEvent(new Event("resize"));
          await new Promise((r) => requestAnimationFrame(() => r(null)));
          const box = (q: string) => document.querySelector(q)!.getBoundingClientRect();
          return { field: box(".nova-composer").bottom, send: box('button[aria-label="Send"]').bottom, header: box(".nova-header").top, room: box(".nova-message-list, .nova-state").height, touch: matchMedia("(pointer: coarse)").matches };
        }, visible);
        assert.ok(seen.touch && seen.header >= 0 && seen.field <= visible && seen.send <= visible && seen.room >= 25, `${width}x${height}, ${visible} visible, ${what}, draft ${draft.length}: ${JSON.stringify(seen)}`);
      }
      await t.fill("textarea", "");
    }
  }
  ok("on its side with the keyboard up (stand-in): the whole message field shows");

  // Last: the way out (service-worker-remove.js).
  writeFileSync(join(dist, "sw.js"), readFileSync(join(repo, "apps/console/service-worker-remove.js")));
  await stopHub();
  await startHub();
  const last = await context.newPage();
  await last.goto(BASE);
  await last.evaluate(async () => {
    const r = await navigator.serviceWorker.getRegistration();
    await r?.update().catch(() => {});
    while ((await caches.keys()).length > 0) await new Promise((done) => setTimeout(done, 100));
  });
  for (const p of context.pages()) await p.close();
  const fresh = await context.newPage();
  await fresh.goto(BASE);
  await fresh.locator("input[name=token]").waitFor();
  await fresh.reload();
  await fresh.locator("input[name=token]").waitFor();
  assert.deepEqual(await fresh.evaluate(async () => [await caches.keys(), navigator.serviceWorker.controller === null]), [[], true]);
  ok("the way out: a hub with the remove-worker build rids the browser of the worker and its copy, and Nova still opens");

  assert.deepEqual(errors, []);
  await context.close();
  await typing.close();
  await stopHub();
}

/** A phone on its side, as it is and with the keyboard up (only what can be seen then), in an empty session. */
async function takeLandscape(browser: Any): Promise<void> {
  useBuild();
  await startHub();
  const id = await startChat("");
  for (const theme of THEMES) {
    const context = await browser.newContext({ ...PHONE, viewport: { width: 852, height: 393 }, colorScheme: theme });
    await context.addInitScript(() => {
      const vv = Object.assign(new EventTarget(), { height: 393, width: 852, offsetTop: 0, offsetLeft: 0, scale: 1 });
      Object.defineProperty(window, "visualViewport", { value: vv });
    });
    const page = await context.newPage();
    await signIn(page);
    await page.goto(`${BASE}#session/${id}`);
    await page.locator(".nova-state").waitFor();
    await page.waitForTimeout(700);
    await page.screenshot({ path: join(out, `installed-empty-webkit-landscape-${theme}.png`) });
    await page.locator("textarea").focus();
    await page.evaluate(() => {
      Object.assign(window.visualViewport!, { height: 185 });
      window.visualViewport!.dispatchEvent(new Event("resize"));
    });
    await page.waitForTimeout(300);
    await page.screenshot({ path: join(out, `installed-empty-keyboard-webkit-landscape-${theme}.png`), clip: { x: 0, y: 0, width: 852, height: 185 } });
    await context.close();
  }
  await stopHub();
}

async function takeShots(engine: string, browser: Any): Promise<void> {
  useBuild();
  real = true;
  await startHub();
  const id = await startChat("I'm away for a week from Friday. In two short plain sentences, what should I not forget at home?");
  for (const [device, options] of [["phone", PHONE], ["desktop", { viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" }]] as const) {
    if (engine === "webkit" && device === "desktop") continue;
    for (const theme of THEMES) {
      if (!hub) await startHub();
      const context = await browser.newContext({ ...options, colorScheme: theme });
      const page = await context.newPage();
      if (engine === "chromium" && device === "phone") {
        const cdp = await context.newCDPSession(page);
        await cdp.send("Emulation.setSafeAreaInsetsOverride", { insets: { bottom: 34 } });
      }
      const shot = async (scene: string) => {
        await page.waitForTimeout(700);
        await page.screenshot({ path: join(out, `installed-${scene}${engine === "webkit" ? "-webkit" : ""}-${device}-${theme}.png`) });
      };
      await page.goto(BASE);
      await settled(page);
      await page.getByText("Sign in to the hub").first().waitFor();
      await shot("sign-in");
      if (engine === "chromium") {
        await page.goto(AWAY);
        await page.getByText("You can't sign in from here yet").waitFor();
        await settled(page);
        await shot("sign-in-elsewhere");
      }
      await signIn(page);
      await page.goto(`${BASE}#session/${id}`);
      await page.locator(".nova-message").nth(1).waitFor();
      await shot("chat");
      await stopHub();
      await page.goto(engine === "chromium" ? AWAY : BASE);
      await page.getByText("The hub is not answering").waitFor();
      await shot("offline");
      // Nova as it was open, with its newer self found.
      await startHub();
      await page.goto(BASE);
      await page.locator("input[name=token]").waitFor();
      await stopHub();
      useBuild("newer");
      await startHub();
      await page.waitForTimeout(500);
      await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
      await page.getByText("A newer Nova is ready.").waitFor({ timeout: 15_000 });
      await shot("newer");
      await context.close();
      await stopHub();
      useBuild();
    }
  }
}

const connect = (engine: Any, name: string) => engine.connect(process.env["PLAYWRIGHT_SERVER"] ?? `ws://127.0.0.1:39310/?browser=${name}`, { exposeNetwork: "<loopback>" }); // the browser reaches this machine's loopback, the hub's only address
try {
  for (const [name, engine] of [["webkit", webkit], ["chromium", chromium]] as const) {
    const browser = await connect(engine, name);
    if (process.argv.includes("--landscape")) {
      if (name === "webkit") await takeLandscape(browser);
      await browser.close();
      continue;
    }
    await checkEngine(name, browser);
    if (process.argv.includes("--shots")) await takeShots(name, browser);
    await browser.close();
  }
} finally {
  await stopHub();
  rmSync(work, { recursive: true, force: true });
}
