// The installable app (pwa.ts, service-worker.js), from a real build: the
// manifest and what a phone reads, and the service worker's rules, run in a
// sandbox with a stand-in for the browser. tests/browser/pwa.ts runs the same
// worker in real browsers against a real hub.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import vm from "node:vm";
import { theme } from "@nova/design-system/tokens";
import { build } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MANIFEST, serviceWorker, shellOf } from "../../pwa.ts";

const app = join(import.meta.dirname, "../..");
const read = (f: string) => readFileSync(join(app, f));
let dist: string;
beforeAll(async () => {
  dist = mkdtempSync(join(tmpdir(), "nova-dist-"));
  await build({ configFile: join(app, "vite.config.ts"), logLevel: "silent", build: { outDir: dist, emptyOutDir: true } });
}, 60_000);
afterAll(() => rmSync(dist, { recursive: true, force: true }));

describe("the manifest", () => {
  it("is built, opens the app on its own, and takes its colours from the tokens", () => {
    const m = JSON.parse(readFileSync(join(dist, "manifest.webmanifest"), "utf8"));
    expect(m).toEqual(MANIFEST);
    expect(m).toMatchObject({ name: "Nova", display: "standalone", start_url: "/", scope: "/", theme_color: theme.light.canvas, background_color: theme.light.canvas });
  });
  it("index.html has what iOS reads, and a bar colour for each theme", () => {
    const html = readFileSync(join(dist, "index.html"), "utf8");
    expect(html).toContain('<link rel="manifest" href="/manifest.webmanifest">');
    expect(html).toMatch(/<link rel="apple-touch-icon"[^>]*href="\/icons\/apple-touch-icon.png"/);
    expect(html).toContain('<meta name="apple-mobile-web-app-capable" content="yes">');
    expect(html).toContain(`content="${theme.light.canvas}" media="(prefers-color-scheme: light)"`);
    expect(html).toContain(`content="${theme.dark.canvas}" media="(prefers-color-scheme: dark)"`);
    expect(html).toContain("viewport-fit=cover");
  });
  it("every icon is there, the size it says, and opaque (iOS turns transparency black)", () => {
    for (const [src, px] of [...MANIFEST.icons.map((i) => [i.src, parseInt(i.sizes)] as const), ["/icons/apple-touch-icon.png", 180] as const]) {
      const png = readFileSync(join(dist, src));
      expect(png.subarray(1, 4).toString(), src).toBe("PNG");
      expect([png.readUInt32BE(16), png.readUInt32BE(20)], src).toEqual([px, px]);
      expect(png[25], `${src}: colour type 2 is RGB, no alpha`).toBe(2);
    }
  });
});

const ORIGIN = "https://nova.example.ts.net";

/** A stand-in browser holding one worker, on the caches given (a later worker gets the same ones). */
function install(source: string, stores = new Map<string, Map<string, unknown>>()) {
  const handlers: Record<string, (e: unknown) => void> = {};
  const net = { asked: [] as { path: string; integrity?: string; cache?: string }[], refuse: null as string | null };
  const writes: string[] = [];
  const state = { skipped: false, claimed: false, removed: false };
  class FakeRequest {
    readonly path: string;
    readonly init: { integrity?: string; cache?: string };
    constructor(path: string, init: { integrity?: string; cache?: string }) {
      this.path = path;
      this.init = init;
    }
  }
  const open = async (name: string) => {
    const store = stores.get(name) ?? new Map<string, unknown>();
    stores.set(name, store);
    return {
      addAll: async (requests: FakeRequest[]) => {
        for (const r of requests) {
          net.asked.push({ path: r.path, ...r.init });
          if (net.refuse === r.path) throw new TypeError("Failed to fetch");
        }
        for (const r of requests) (writes.push(r.path), store.set(r.path, `kept ${r.path}`));
      },
      put: async (key: unknown) => void writes.push(String(key)),
      add: async (key: unknown) => void writes.push(String(key)),
      match: async (path: string) => store.get(path),
    };
  };
  vm.runInNewContext(source, {
    self: {
      addEventListener: (t: string, h: (e: unknown) => void) => (handlers[t] = h),
      registration: { unregister: async () => void (state.removed = true) },
      skipWaiting: async () => void (state.skipped = true),
      clients: { claim: async () => void (state.claimed = true) },
      location: { origin: ORIGIN },
    },
    caches: { open, keys: async () => [...stores.keys()], delete: async (n: string) => stores.delete(n) },
    fetch: async (r: { url: string }) => `network ${r.url}`,
    Request: FakeRequest,
    URL,
  });
  const extend = async (type: string) => {
    let p: Promise<unknown> = Promise.resolve();
    handlers[type]!({ waitUntil: (x: Promise<unknown>) => (p = x) });
    await p;
  };
  /** What the worker answers; undefined when it leaves the request to the browser. */
  const request = async (path: string, init: { method?: string; mode?: string } = {}) => {
    let answer: Promise<unknown> | undefined;
    handlers["fetch"]?.({ request: { url: new URL(path, ORIGIN).href, method: "GET", ...init }, respondWith: (p: Promise<unknown>) => (answer = p) });
    return answer;
  };
  return { extend, request, stores, net, writes, state };
}

describe("the service worker", () => {
  let source: string;
  let shell: Record<string, string>;
  beforeAll(() => {
    source = readFileSync(join(dist, "sw.js"), "utf8");
    shell = shellOf(dist);
  });

  it("keeps the app's own files, and exactly those", async () => {
    const names = Object.keys(shell).map((p) => p.replace(/-[\w-]{8}\./, "."));
    expect(names.sort()).toEqual(["/", "/assets/index.css", "/assets/index.js", "/assets/nova-mark.png"]);
    const w = install(source);
    await w.extend("install");
    expect([...w.stores.values()].map((s) => [...s.keys()].sort())).toEqual([Object.keys(shell).sort()]);
  });

  it("checks each file's hash and asks the hub for it, so a copy is one whole build", async () => {
    const w = install(source);
    await w.extend("install");
    for (const a of w.net.asked) expect(a).toMatchObject({ integrity: shell[a.path], cache: "no-cache" });
    for (const hash of Object.values(shell)) expect(hash).toMatch(/^sha256-[A-Za-z0-9+/]{43}=$/);
  });

  it("opens the app from the copy, whatever the hub does", async () => {
    const w = install(source);
    await w.extend("install");
    expect(await w.request("/", { mode: "navigate" })).toBe("kept /");
    expect(await w.request("/?from=home")).toBe("kept /");
    for (const path of Object.keys(shell)) expect(await w.request(path)).toBe(`kept ${path}`);
  });

  it("does not touch the API, streams, other methods or other sites, and never keeps an answer", async () => {
    const w = install(source);
    await w.extend("install");
    await w.extend("activate");
    const before = [...w.writes];
    for (const path of ["/health", "/api/sessions", "/api/sessions/s-1/messages", "/api/events?types=agent.*", "/api/memory/m-1", "/sw.js", "/manifest.webmanifest", "/assets/other-12345678.js", "/constructor", "https://example.com/"]) {
      expect(await w.request(path), path).toBeUndefined();
    }
    for (const method of ["POST", "HEAD", "DELETE"]) expect(await w.request("/", { method }), method).toBeUndefined();
    await w.request("/");
    expect(w.writes).toEqual(before);
  });

  it("the phone threw the copy away: the hub's answer, and still nothing new is kept", async () => {
    const w = install(source);
    await w.extend("install");
    w.stores.clear();
    const before = w.writes.length;
    expect(await w.request("/")).toBe(`network ${ORIGIN}/`);
    expect(w.writes.length).toBe(before);
  });

  it("an update takes over at once and deletes the old copy, and nobody else's", async () => {
    const stores = new Map<string, Map<string, unknown>>([["someone-else", new Map()]]);
    await install(source, stores).extend("install");
    const newer = install(serviceWorker(read("service-worker.js").toString(), { "/": "sha256-newer" }), stores);
    await newer.extend("install");
    expect(stores.size).toBe(3);
    await newer.extend("activate");
    expect(newer.state).toEqual({ skipped: true, claimed: true, removed: false });
    expect([...stores.keys()]).toHaveLength(2);
    expect(stores.has("someone-else")).toBe(true);
    expect(await newer.request("/")).toBe("kept /");
  });

  it("an update that can't be fetched whole changes nothing", async () => {
    const stores = new Map<string, Map<string, unknown>>();
    const old = install(source, stores);
    await old.extend("install");
    const newer = install(serviceWorker(read("service-worker.js").toString(), { "/": "sha256-newer", "/assets/gone.js": "sha256-x" }), stores);
    newer.net.refuse = "/assets/gone.js";
    await expect(newer.extend("install")).rejects.toThrow();
    expect(newer.state.skipped).toBe(false);
    expect(await old.request("/")).toBe("kept /");
  });

  it("the way out: a remove-worker build's worker deletes the copy, unregisters and answers nothing", async () => {
    const out = join(dist, "remove");
    await build({ configFile: join(app, "vite.config.ts"), mode: "remove-worker", logLevel: "silent", build: { outDir: out } });
    const stores = new Map<string, Map<string, unknown>>([["someone-else", new Map()]]);
    await install(source, stores).extend("install");
    const way = install(readFileSync(join(out, "sw.js"), "utf8"), stores);
    await way.extend("install");
    await way.extend("activate");
    expect(way.state).toEqual({ skipped: true, claimed: false, removed: true });
    expect([...stores.keys()]).toEqual(["someone-else"]);
    expect(way.writes).toEqual([]);
    rmSync(out, { recursive: true });
  });

  it("any change to the app, or to the worker itself, is a new version", () => {
    const src = read("service-worker.js").toString();
    const versions = [serviceWorker(src, { "/": "a" }), serviceWorker(src, { "/": "b" }), serviceWorker(`${src}\n`, { "/": "a" })].map((s) => /nova-shell-|\$\{PREFIX\}\$\{"([0-9a-f]{16})"\}/.exec(s.slice(s.indexOf("const CACHE")))![1]);
    expect(new Set(versions).size).toBe(3);
    expect(src).not.toMatch(/\.put\(|cache\.add\(/);
  });
});
