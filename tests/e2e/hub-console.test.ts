// The hub serving the console (core/hub/console-files.ts): the app's own files
// without signing in, everything else exactly as closed as before, and what a
// phone on the tailnet gets today (the app, but no sign-in).

import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { request as httpRequest, type IncomingHttpHeaders } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildHub, type Hub } from "@nova/core/hub/composition-root/build";
import { parseHubConfig } from "@nova/core/hub/composition-root/config";

let dir: string;
let dist: string;
let hub: Hub;
let lines: string[];
const PHONE = "nova.example.ts.net";
const INDEX = "<!doctype html><title>Nova</title>";

async function start(extra: Record<string, unknown> = {}): Promise<void> {
  lines = [];
  hub = await buildHub(
    parseHubConfig({ listen: { host: "127.0.0.1", port: 0, publicHosts: [PHONE] }, dataDir: join(dir, "data"), console: { dir: dist }, ...extra }, dir),
    { devAuth: true, version: "test", log: (l) => void lines.push(l) },
  );
  await hub.listen();
}

/** Raw: the path and Host go out exactly as given. */
function ask(path: string, { method = "GET", headers = {} }: { method?: string; headers?: Record<string, string> } = {}): Promise<{ status: number; headers: IncomingHttpHeaders; body: string }> {
  const u = new URL(hub.url());
  return new Promise((resolve, reject) => {
    const r = httpRequest({ host: u.hostname, port: u.port, path, method, headers }, (res) => {
      let body = "";
      res.setEncoding("utf8").on("data", (c: string) => (body += c));
      res.on("end", () => resolve({ status: res.statusCode!, headers: res.headers, body }));
    });
    r.on("error", reject);
    r.end();
  });
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "nova-console-"));
  dist = join(dir, "dist");
  mkdirSync(join(dist, "assets"), { recursive: true });
  mkdirSync(join(dist, "api"));
  writeFileSync(join(dist, "index.html"), INDEX);
  writeFileSync(join(dist, "sw.js"), "// worker");
  writeFileSync(join(dist, "manifest.webmanifest"), "{}");
  writeFileSync(join(dist, "assets/index-AbCd_123.js"), "1;");
  writeFileSync(join(dist, "notes.txt"), "not a console file");
  writeFileSync(join(dir, "secret.js"), "outside");
  symlinkSync(join(dir, "secret.js"), join(dist, "link.js"));
});
afterEach(async () => {
  await hub?.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("the console's files", () => {
  beforeEach(() => start());

  it("come without signing in, with their types", async () => {
    const index = await ask("/");
    expect(index).toMatchObject({ status: 200, body: INDEX });
    expect(index.headers["content-type"]).toBe("text/html; charset=utf-8");
    expect((await ask("/sw.js")).headers["content-type"]).toMatch(/^text\/javascript/);
    expect((await ask("/manifest.webmanifest")).headers["content-type"]).toBe("application/manifest+json");
    expect(await ask("/", { method: "HEAD" })).toMatchObject({ status: 200, body: "" });
  });

  it("a phone never keeps an old app: only names with a hash in them may be kept without asking", async () => {
    for (const p of ["/", "/sw.js", "/manifest.webmanifest"]) expect((await ask(p)).headers["cache-control"], p).toBe("no-cache");
    expect((await ask("/assets/index-AbCd_123.js")).headers["cache-control"]).toContain("immutable");
    const { etag } = (await ask("/")).headers;
    expect(await ask("/", { headers: { "if-none-match": etag! } })).toMatchObject({ status: 304, body: "" });
    expect((await ask("/", { headers: { "if-none-match": '"older"' } })).status).toBe(200);
  });

  it("cannot be framed, sniffed or read by another site", async () => {
    for (const p of ["/", "/sw.js"]) {
      const { headers } = await ask(p);
      expect(headers["content-security-policy"]).toContain("frame-ancestors 'none'");
      expect(headers["content-security-policy"]).toContain("default-src 'self'");
      expect(headers["x-content-type-options"]).toBe("nosniff");
      expect(headers["referrer-policy"]).toBe("no-referrer");
      expect(headers["cross-origin-resource-policy"]).toBe("same-origin");
    }
    expect((await ask("/", { headers: { "sec-fetch-site": "cross-site" } })).status).toBe(403);
    expect((await ask("/", { headers: { host: "evil.example" } })).status).toBe(421);
  });

  it("nothing else does: the API, other methods, other files, links, paths that climb out", async () => {
    for (const p of ["/health", "/api/sessions", "/api/seats", "/api/memory", "/api/events", "/index.html/../../secret.js", "/../secret.js", "/%2e%2e/secret.js", "/link.js", "/notes.txt", "/assets", "/assets/"]) {
      const r = await ask(p);
      expect([401, 404], p).toContain(r.status);
      expect(r.body, p).not.toContain("outside");
    }
    expect((await ask("/", { method: "POST" })).status).toBe(401);
    expect((await ask("/sw.js", { method: "DELETE" })).status).toBe(401);
  });

  it("API answers are never to be kept", async () => {
    const r = await ask("/api/sessions", { headers: { authorization: `Bearer ${hub.devToken}` } });
    expect(r.status).toBe(200);
    expect(r.headers["cache-control"]).toBe("no-store");
  });
});

describe("a phone on the tailnet, through `tailscale serve`", () => {
  beforeEach(() => start());
  const served = { host: PHONE, "x-forwarded-for": "100.64.0.7", "x-forwarded-host": PHONE, "x-forwarded-proto": "https" };

  it("gets the app", async () => {
    expect(await ask("/", { headers: served })).toMatchObject({ status: 200, body: INDEX });
  });
  it("cannot sign in, even with the right dev token: that works only on the hub's own machine", async () => {
    const r = await ask("/api/sessions", { headers: { ...served, authorization: `Bearer ${hub.devToken}` } });
    expect(r.status).toBe(401);
  });
  it("from the public internet (Funnel) nothing is answered, not even the app", async () => {
    for (const p of ["/", "/sw.js", "/api/sessions", "/api/device/claim"]) {
      expect((await ask(p, { headers: { ...served, "tailscale-funnel-request": "?1" } })).status, p).toBe(403);
    }
  });
});

describe("no console", () => {
  it("not built: the hub runs, says so, and answers as it did before", async () => {
    rmSync(dist, { recursive: true });
    await start();
    expect(lines.join("\n")).toContain("the console is not built");
    expect((await ask("/")).status).toBe(401);
  });
  it("not configured: not served, nothing said", async () => {
    await start({ console: undefined });
    expect(lines.join("\n")).not.toContain("the console");
    expect((await ask("/")).status).toBe(401);
  });
  it("a wrong setting stops the hub from starting", () => {
    for (const bad of ["dist", {}, { dir: "" }, { dir: "x", port: 1 }, null]) {
      expect(() => parseHubConfig({ dataDir: "d", console: bad }, dir), JSON.stringify(bad)).toThrow(/console must be/);
    }
  });
});
