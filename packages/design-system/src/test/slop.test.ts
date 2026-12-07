// The anti-slop gates from docs/spec/18-ui-reference-board.md that can be
// checked mechanically: no emoji, no gradients, no glass, no hand-drawn SVG,
// and component colours only from tokens.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const pkg = fileURLToPath(new URL("../..", import.meta.url));

function files(dir: string, ext: RegExp): string[] {
  return readdirSync(join(pkg, dir), { withFileTypes: true })
    .filter((e) => e.isFile() && ext.test(e.name))
    .map((e) => join(dir, e.name));
}

const sources = [
  ...files("src/components", /\.tsx?$/),
  ...files("src/reply", /\.ts$/),
  ...files("src/styles", /\.css$/),
  ...files("gallery", /\.(tsx?|html)$/),
];

const EMOJI = /[\p{Extended_Pictographic}\u{1F1E6}-\u{1F1FF}\u{FE0F}]/u;
/** Sparkle-style glyphs used as an "AI" brand device. */
const SPARKLES = /[✦✧✨✩✪-✷⁂✴]/u;

describe("no slop in component, style and gallery sources", () => {
  it("found the sources", () => {
    expect(sources.length).toBeGreaterThan(10);
  });

  for (const file of sources) {
    const text = readFileSync(join(pkg, file), "utf8");
    it(`${file}: no emoji or sparkle glyphs`, () => {
      const hits = text.split("\n").flatMap((line, i) => (EMOJI.test(line) || SPARKLES.test(line) ? [`${i + 1}: ${line.trim()}`] : []));
      expect(hits).toEqual([]);
    });
    it(`${file}: no gradients, glass or hand-drawn SVG`, () => {
      expect(text).not.toMatch(/gradient\s*\(/i);
      expect(text).not.toMatch(/backdrop-filter/i);
      expect(text).not.toMatch(/<svg|<path\b/i);
    });
  }

  it("the sparkle icons from the icon set are never imported", () => {
    for (const file of sources.filter((f) => /\.tsx?$/.test(f))) {
      expect(readFileSync(join(pkg, file), "utf8"), file).not.toMatch(/\b(Sparkle|Sparkles|WandSparkles|Bot)\b/);
    }
  });

  it.each(["components.css", "reply.css"])("%s takes every colour from a token", (name) => {
    const css = readFileSync(join(pkg, "src/styles", name), "utf8");
    expect(css).not.toMatch(/#[0-9a-f]{3,8}\b/i);
    expect(css).not.toMatch(/\b(rgb|rgba|hsl|hsla|oklch)\s*\(/i);
  });
});

describe("the Nova mark", () => {
  it("the owner's artwork is in assets/ and the Orb renders it, not a drawing", () => {
    const orb = readFileSync(join(pkg, "src/components/Orb.tsx"), "utf8");
    expect(orb).toContain("assets/nova-mark.png");
    expect(readFileSync(join(pkg, "assets/nova-mark.jpeg")).subarray(0, 3)).toEqual(Buffer.from([0xff, 0xd8, 0xff]));
  });
});
