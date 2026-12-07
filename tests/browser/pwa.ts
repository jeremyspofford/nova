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
import { buildHub, type Hub } from "@nova/core/hub/composition-root/build";
import { parseHubConfig } from "@nova/core/hub/composition-root/config";
import { ReferenceOpenAiClient } from "../contract/llm-provider/reference-client.ts";

const repo = join(import.meta.dirname, "../..");
const shots = join(repo, "apps/console/screenshots");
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
  cpSync(join(repo, "apps/console/dist"), dist, { recursive: true });
  if (!mark) return;
  const index = join(dist, "index.html");
  writeFileSync(index, readFileSync(index, "utf8").replace("<title>", `<meta name="build" content="${mark}"><title>`));
  writeFileSync(join(dist, "sw.js"), serviceWorker(readFileSync(join(repo, "apps/console/service-worker.js"), "utf8"), shellOf(dist)));
}

async function startHub(): Promise<void> {
  const local = new ReferenceOpenAiClient({ baseUrl: "http://127.0.0.1:11434", apiKey: "none", localModels: ["gemma4:latest"], fault: "skip-deployment-check" });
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
  ok("signed in, sent a message, a local model's reply streamed in; every screen fits the phone");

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
  await t.evaluate(() => (document.activeElement as HTMLElement).blur());
  await checkLayout(t, "keyboard closed again");
  ok("keyboard (stand-in): header and field stay in what can be seen, and all is back when it closes");

  assert.deepEqual(errors, []);
  await context.close();
  await typing.close();
  await stopHub();
}

async function takeShots(engine: string, browser: Any): Promise<void> {
  useBuild();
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
        await page.screenshot({ path: join(shots, `installed-${scene}${engine === "webkit" ? "-webkit" : ""}-${device}-${theme}.png`) });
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
    await checkEngine(name, browser);
    if (process.argv.includes("--shots")) await takeShots(name, browser);
    await browser.close();
  }
} finally {
  await stopHub();
  rmSync(work, { recursive: true, force: true });
}
