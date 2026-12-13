// PR #8 review 2, N5: the console's Content Security Policy. Same-origin
// only (the console talks to the hub through its own origin: the dev proxy,
// or the hub serving it), no inline script ever; the dev server alone allows
// the inline <style> elements Vite uses for CSS hot reload.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CSP, devCsp } from "../../csp.ts";

const html = readFileSync(join(import.meta.dirname, "../../index.html"), "utf8");
const meta = html.match(/<meta http-equiv="Content-Security-Policy" content="([^"]+)"/)?.[1];
const directives = (policy: string) => Object.fromEntries(policy.split(";").map((d) => d.trim().split(/\s+/)).filter((d) => d[0]).map(([k, ...v]) => [k!, v]));

describe("the console's CSP (review 2, N5)", () => {
  it("index.html carries it as a meta tag, exactly the policy in csp.ts", () => {
    expect(meta).toBe(CSP);
  });
  it("default-src 'self', connect-src 'self' (the hub through this origin), no inline or eval script", () => {
    const d = directives(CSP);
    expect(d["default-src"]).toEqual(["'self'"]);
    expect(d["connect-src"]).toEqual(["'self'"]);
    expect(d["script-src"]).toEqual(["'self'"]);
    expect(d["style-src"]).toEqual(["'self'"]);
    expect(d["object-src"]).toEqual(["'none'"]);
    expect(d["base-uri"]).toEqual(["'none'"]);
  });
  it("the dev server's policy differs only by inline styles (Vite's CSS hot reload); scripts stay 'self'", () => {
    const d = directives(devCsp(CSP));
    expect(d["style-src"]).toEqual(["'self'", "'unsafe-inline'"]);
    expect(d["script-src"]).toEqual(["'self'"]);
    expect({ ...d, "style-src": undefined }).toEqual({ ...directives(CSP), "style-src": undefined });
  });
  it("a link in a reply is not looked up until it is pressed", () => {
    expect(html).toContain('<meta http-equiv="x-dns-prefetch-control" content="off" />');
  });
  it("index.html has no inline script", () => {
    for (const m of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)) {
      expect(m[1]).toMatch(/\bsrc=/);
      expect(m[2]!.trim()).toBe("");
    }
  });
});
