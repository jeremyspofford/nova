// The design gate, mechanically: the console is assembled only from the
// design system. No styles, class names or colours of its own, no emoji, no
// imports from core or adapters (the boundary check covers imports too).
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const app = fileURLToPath(new URL("../..", import.meta.url));
const walk = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? (["node_modules", "screenshots", "test"].includes(e.name) ? [] : walk(join(dir, e.name))) : [join(dir, e.name)]));
const files = walk(join(app, "src"));

describe("console sources", () => {
  it("has no stylesheets of its own", () => {
    expect(files.filter((f) => /\.(css|scss|less)$/.test(f))).toEqual([]);
  });
  for (const f of files.filter((x) => /\.tsx?$/.test(x))) {
    const src = readFileSync(f, "utf8");
    const name = relative(app, f);
    it(`${name}: no class names, inline styles or raw colours`, () => {
      expect(src).not.toMatch(/className=/);
      expect(src).not.toMatch(/\bstyle=\{/);
      expect(src).not.toMatch(/#[0-9a-f]{6}\b|\brgba?\(|\bhsla?\(/i);
    });
    it(`${name}: no emoji, sparkles or inline SVG`, () => {
      expect(src).not.toMatch(/[\p{Extended_Pictographic}\u{FE0F}]|[✦✧✨]/u);
      expect(src).not.toMatch(/<svg|<path\b/i);
      expect(src).not.toMatch(/\b(Sparkle|Sparkles|WandSparkles|Bot)\b/);
    });
    it(`${name}: imports only the design system, react, lucide-react, and its own files`, () => {
      const specs = [...src.matchAll(/^import[^"']*["']([^"']+)["']/gm)].map((m) => m[1]!);
      for (const s of specs) expect(s, s).toMatch(/^(\.\.?\/|@nova\/design-system(\/styles\.css)?$|react$|react-dom\/client$|lucide-react$)/);
    });
  }
});
