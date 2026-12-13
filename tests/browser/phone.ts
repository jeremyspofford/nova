// Pairing the owner's phone in real browser engines: the built console, a real
// hub, the phone in WebKit and Chromium, the desk in Chromium. Takes
// apps/console/screenshots/pair-*.png (the phone) and phones-*.png (the desk)
// with --shots. Run by hand, not in CI; see pwa.ts for the browsers and PLAYWRIGHT.
//
//   npm run build -w @nova/console
//   PLAYWRIGHT=<folder> PLAYWRIGHT_PORT=39310 node tests/browser/phone.ts [--shots]
//   PLAYWRIGHT=<folder> PLAYWRIGHT_LOCAL=1 node tests/browser/phone.ts [--shots]   (Chromium only)
//
// What is emulated: the phone (a browser of its size that says it was opened
// from the Home Screen), and `tailscale serve`: a TLS proxy here with its own
// certificate that passes the Host on and adds the headers Tailscale's does.
// The replies are a local model's (Ollama, gemma4).

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import dns from "node:dns";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { request } from "node:http";
import { createServer } from "node:https";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildHub, type Hub } from "@nova/core/hub/composition-root/build";
import { parseHubConfig } from "@nova/core/hub/composition-root/config";
import { ReferenceOpenAiClient } from "../contract/llm-provider/reference-client.ts";

type Any = any; // Playwright is not a dependency of the repo, so no types.
const repo = join(import.meta.dirname, "../..");
const shots = join(repo, "apps/console/screenshots");
const takeShots = process.argv.includes("--shots");
const { lookup } = dns.promises;
dns.promises.lookup = ((name: string, options: Any) => lookup(name === "nova.localhost" ? "127.0.0.1" : name, options)) as typeof lookup;
const { webkit, chromium, devices }: Any = createRequire(join(process.env["PLAYWRIGHT"] ?? "", "x.js"))("playwright-core");

const PORT = 39340;
const TLS_PORT = 39341;
const NAME = `nova.localhost:${TLS_PORT}`;
const DESK = `http://127.0.0.1:${PORT}/`;
const PHONE = `https://${NAME}/`;
const work = mkdtempSync(join(tmpdir(), "nova-phone-"));
let hub: Hub | undefined;
let log: string[] = [];

async function startHub(data: string): Promise<void> {
  const local = new ReferenceOpenAiClient({ baseUrl: "http://127.0.0.1:11434", apiKey: "none", localModels: ["gemma4:latest"], fault: "skip-deployment-check" });
  hub = await buildHub(
    parseHubConfig(
      {
        listen: { host: "127.0.0.1", port: PORT, publicHosts: [NAME] },
        dataDir: data,
        console: { dir: join(repo, "apps/console/dist") },
        devAuthNamespaces: ["system", "personal"],
        seats: { default: "local-gemma", list: [{ id: "local-gemma", label: "Gemma (local)", kind: "local", agent: "ollama", machine: "dell", account: "local", models: ["gemma4:latest"], capabilities: ["chat"], costClass: "cheap", location: "local" }] },
      },
      work,
    ),
    { devAuth: true, version: "phone-check", log: (l) => void log.push(l), providers: () => local },
  );
  await hub.listen();
}
async function stopHub(): Promise<void> {
  await hub?.close();
  hub = undefined;
}

execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "2", "-subj", "/CN=nova.localhost", "-addext", "subjectAltName=DNS:nova.localhost", "-keyout", join(work, "key.pem"), "-out", join(work, "cert.pem")], { stdio: "ignore" });
const serve = createServer({ key: readFileSync(join(work, "key.pem")), cert: readFileSync(join(work, "cert.pem")) }, (req, res) => {
  const headers = { ...req.headers, "x-forwarded-host": req.headers.host, "x-forwarded-proto": "https", "x-forwarded-for": "100.64.0.7", "tailscale-user-login": "owner@example.com" };
  const up = request({ host: "127.0.0.1", port: PORT, method: req.method, path: req.url, headers }, (r) => {
    res.writeHead(r.statusCode!, r.headers);
    r.pipe(res);
    r.on("error", () => res.destroy());
    r.on("close", () => r.complete || res.destroy());
  });
  up.on("error", () => (res.headersSent ? res.destroy() : res.writeHead(502).end()));
  res.on("close", () => up.destroy());
  req.pipe(up);
}).listen(TLS_PORT, "127.0.0.1");

const SIZES: Record<string, Any> = {
  phone: { ...devices["iPhone 15 Pro"], viewport: { width: 393, height: 793 }, screen: { width: 393, height: 852 } },
  desktop: { viewport: { width: 1440, height: 900 } },
};
const ok = (what: string) => console.log(`  ok  ${what}`);

async function fits(page: Any, what: string): Promise<void> {
  const l = await page.evaluate(() => ({
    wide: document.documentElement.scrollWidth - innerWidth,
    out: [...document.querySelectorAll("main button, main input, .nova-code-value")].filter((e) => e.getBoundingClientRect().right > innerWidth + 1).length,
    tall: document.documentElement.scrollHeight - innerHeight,
  }));
  assert.deepEqual(l, { wide: 0, out: 0, tall: 0 }, what);
}

async function run(engine: string, browser: Any, deskBrowser: Any, device: string, theme: string): Promise<void> {
  console.log(engine, device, theme);
  const data = `data-${engine}-${device}-${theme}`;
  log = [];
  await startHub(data);
  const options = { ...SIZES[device], colorScheme: theme, reducedMotion: "reduce", ignoreHTTPSErrors: true };
  const context = await browser.newContext(options);
  const deskContext = await deskBrowser.newContext({ ...SIZES[device], colorScheme: theme, reducedMotion: "reduce" });
  const phone = await context.newPage();
  const desk = await deskContext.newPage();
  const shot = async (page: Any, scene: string) => {
    await page.waitForTimeout(400);
    await fits(page, scene);
    if (takeShots && !(engine === "chromium" && device === "phone" && !local)) await page.screenshot({ path: join(shots, `${scene}-${device}-${theme}.png`) });
  };
  const signInDesk = async () => {
    await desk.goto(DESK);
    await desk.fill("input[name=token]", hub!.devToken!);
    await desk.click("button[type=submit]");
    await desk.getByRole("heading", { name: "Sessions" }).waitFor();
  };
  const button = (page: Any, name: string) => page.getByRole("button", { name, exact: true });
  const says = (page: Any, words: string) => page.locator("main").getByText(words).first().waitFor({ timeout: 15_000 });
  const code = () => desk.locator(".nova-code-value").textContent();
  const enter = async (c: string, name = "Jeremy's iPhone") => {
    await phone.fill("input[name=code]", c);
    await phone.fill("input[name=name]", name);
    await button(phone, "Pair").click();
  };

  // The phone, unpaired: in the browser's own tab, then opened from its icon.
  await phone.goto(PHONE);
  await says(phone, "Pair this phone");
  if (device === "phone") {
    await says(phone, "Add to Home Screen");
    await shot(phone, "pair-in-safari");
  }
  await context.addInitScript(() => Object.defineProperty(navigator, "standalone", { value: true }));
  await phone.reload();
  await says(phone, "Pair this phone");
  assert.equal(await phone.getByText("Add to Home Screen").count(), 0);
  await shot(phone, "pair-start");
  await enter("AAAA-AAAA");
  await says(phone, "That code isn't right");
  await shot(phone, "pair-wrong-code");
  ok("a wrong code is said at its field");

  // The desk.
  await signInDesk();
  await desk.locator("a:visible", { hasText: "Phones" }).first().click();
  await says(desk, "No phones yet");
  await shot(desk, "phones-empty");
  await button(desk, "Add a phone").click();
  await desk.locator(".nova-code-value").waitFor();
  await says(desk, `https://${NAME}/`);
  await shot(desk, "phones-add-code");

  // Turned down.
  await enter((await code())!);
  await says(phone, "Almost there");
  await says(desk, "Is this your phone?");
  await button(desk, "It doesn't match").click();
  await says(desk, "That phone was not added");
  await shot(desk, "phones-refused");
  await says(phone, "it was turned down");
  await shot(phone, "pair-declined");
  ok("turned down at the desk: both say so, nothing was let in");

  // Two windows at the desk: the older code is over.
  await button(desk, "Get a new code").click();
  await desk.locator(".nova-code-value").waitFor();
  const other = await fetch(`${DESK}api/pairings`, { method: "POST", headers: { authorization: `Bearer ${hub!.devToken}`, "content-type": "application/json" }, body: '{"kind":"phone"}' });
  assert.equal(other.status, 201);
  await says(desk, "This code no longer works");
  await shot(desk, "phones-add-ended");

  // Let in.
  await button(desk, "Get a new code").click();
  await desk.locator(".nova-code-value").waitFor();
  const used = (await code())!;
  await enter(used.toLowerCase().replace("-", " "));
  await says(phone, "Almost there");
  await says(desk, "Is this your phone?");
  const number = await phone.locator(".nova-code-value").textContent();
  assert.match(number, /^\d{3} \d{3}$/);
  assert.equal(await code(), number);
  await shot(phone, "pair-waiting");
  await shot(desk, "phones-add-compare");
  await phone.reload(); // the phone put the app away meanwhile
  await says(phone, "Almost there");
  assert.equal(await phone.locator(".nova-code-value").textContent(), number);
  await button(desk, "Add this phone").click();
  await says(desk, "is signed in");
  await shot(desk, "phones-added");
  await phone.getByRole("heading", { name: "Sessions" }).waitFor({ timeout: 15_000 });
  ok(`both showed ${number}; confirmed at the desk, the phone is signed in`);

  // The key stays in the phone.
  const key = await phone.evaluate(async () => {
    const db: IDBDatabase = await new Promise((r, no) => {
      const o = indexedDB.open("nova-phone", 1);
      o.onsuccess = () => r(o.result);
      o.onerror = no;
    });
    const k: Any = await new Promise((r) => {
      const g = db.transaction("key").objectStore("key").get("phone");
      g.onsuccess = () => r(g.result);
    });
    db.close();
    const out = [];
    for (const f of ["pkcs8", "jwk"] as const) out.push(await crypto.subtle.exportKey(f, k.privateKey).then(() => "out", (e: Error) => e.name));
    return { extractable: k.privateKey.extractable, out, cookie: document.cookie, stored: JSON.stringify([{ ...localStorage }, { ...sessionStorage }]) };
  });
  assert.equal(key.extractable, false);
  assert.ok(!key.out.includes("out"));
  assert.equal(key.cookie, "");
  assert.doesNotMatch(key.stored, /Nova-Device|sig=|token/);
  ok("the key can't be taken out of the browser; no cookie, nothing secret in its other storage");

  // Chat.
  await phone.goto(`${PHONE}#new`);
  await phone.fill("input[name=namespace]", "personal");
  await phone.fill("input[name=project]", "home");
  await phone.locator("main button[type=submit]:enabled").click();
  await phone.locator("textarea").fill("I'm away for a week from Friday. In two short plain sentences, what should I not forget at home?");
  await phone.locator('button[aria-label="Send"]').click();
  await phone.locator('.nova-message:not([data-from="owner"]):not([aria-busy="true"])').first().waitFor({ timeout: 120_000 });
  await shot(phone, "pair-chat");
  ok("started a session, sent a message, a local model's reply streamed in");
  const cached = await phone.evaluate(async () => {
    const all: string[] = [];
    for (const n of await caches.keys()) for (const r of await (await caches.open(n)).keys()) all.push(new URL(r.url).pathname + JSON.stringify([...r.headers.keys()]));
    return all;
  });
  assert.ok(cached.every((c: string) => !/api|health|authorization/.test(c)), String(cached));

  // The hub restarts: the phone is still in, the desk's token is not.
  await stopHub();
  await startHub(data);
  await phone.goto(`${PHONE}#sessions`);
  await phone.reload();
  await phone.getByRole("heading", { name: "Sessions" }).waitFor();
  await phone.locator("main").getByText("home").first().waitFor({ timeout: 15_000 });
  ok("the hub restarted: the phone is still signed in");

  // The phone can't manage phones.
  assert.equal(await phone.locator("a", { hasText: "Phones" }).count(), 0);
  await button(phone, "Sign out of the hub").click();
  await says(phone, "pair this phone again");
  await shot(phone, "pair-sign-out");
  await button(phone, "Stay signed in").click();

  // Removed.
  await desk.reload();
  await signInDesk();
  await desk.goto(`${DESK}#phones`);
  await says(desk, "Last used");
  await shot(desk, "phones-list");
  await button(desk, "Remove Jeremy's iPhone").click();
  await says(desk, "It's signed out at once");
  await shot(desk, "phones-remove");
  // Its open stream of events ends by itself; that alone tells the phone.
  const ended = phone.waitForEvent("requestfailed", { predicate: (r: Any) => r.url().includes("/api/events"), timeout: 15_000 }).then(() => "cut", () => "not seen");
  const since = Date.now();
  await button(desk, "Remove it").click();
  await says(desk, "No phones yet");
  await says(phone, "This phone was removed at your desk");
  ok(`removed at the desk: the phone was out ${((Date.now() - since) / 1000).toFixed(1)} s later (its open stream: ${await ended})`);
  await shot(phone, "pair-removed");
  assert.equal(await phone.getByText("away for a week").count(), 0);
  await phone.reload();
  await says(phone, "Pair this phone");

  // The hub goes away while the pairing screen is up.
  await phone.fill("input[name=code]", "K7QM");
  await stopHub();
  await says(phone, "The hub is not answering");
  await says(desk, "The hub is not answering");
  await shot(phone, "pair-offline");
  await startHub(data);
  await phone.getByText("The hub is not answering").waitFor({ state: "detached", timeout: 15_000 });
  assert.equal(await phone.inputValue("input[name=code]"), "K7QM");
  ok("the hub went away and came back: the pairing screen said so, and kept what was typed");

  const text = log.join("\n") + readFileSync(join(work, data, "devices/devices.json"), "utf8") + readdirSync(join(work, data)).join();
  for (const c of [used, used.replace("-", "")]) assert.ok(!text.includes(c));
  assert.doesNotMatch(text, /sig="/);
  await context.close();
  await deskContext.close();
  await stopHub();
}

// PLAYWRIGHT_LOCAL=1: this machine's own Chromium (no server); the phone is then Chromium only.
const local = process.env["PLAYWRIGHT_LOCAL"] === "1";
const connect = (engine: Any, name: string) => (local ? engine.launch() : engine.connect(`ws://127.0.0.1:${process.env["PLAYWRIGHT_PORT"] ?? 39310}/?browser=${name}`, { exposeNetwork: "<loopback>" }));
try {
  const cr = await connect(chromium, "chromium");
  const wk = local ? undefined : await connect(webkit, "webkit");
  if (wk) await run("chromium", cr, cr, "phone", "light");
  for (const theme of ["light", "dark"]) {
    await run(wk ? "webkit" : "chromium", wk ?? cr, cr, "phone", theme);
    await run("chromium", cr, cr, "desktop", theme);
  }
  await wk?.close();
  await cr.close();
} finally {
  await stopHub();
  serve.closeAllConnections();
  serve.close();
  rmSync(work, { recursive: true, force: true });
}
