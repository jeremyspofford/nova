import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { contrast } from "../tokens/contrast.ts";
import { generateCss } from "../tokens/css.ts";
import { backgroundTokens, extraTextPairs, textTokens, variants } from "../tokens/themes.ts";
import type { ColorTokens } from "../tokens/themes.ts";

const themes = variants.flatMap((v) => (["light", "dark"] as const).map((mode) => ({ name: `${v.id}/${mode}`, colors: v[mode] })));

describe("contrast", () => {
  it("matches known WCAG values", () => {
    expect(contrast("#000000", "#FFFFFF")).toBeCloseTo(21, 5);
    expect(contrast("#777777", "#FFFFFF")).toBeCloseTo(4.48, 2);
  });

  for (const { name, colors } of themes) {
    it(`${name}: every text token on every background token is at least 4.5:1`, () => {
      const failures: string[] = [];
      const pairs: (readonly [keyof ColorTokens, keyof ColorTokens])[] = [
        ...textTokens.flatMap((t) => backgroundTokens.map((b) => [t, b] as const)),
        ...extraTextPairs,
      ];
      for (const [fg, bg] of pairs) {
        const ratio = contrast(colors[fg], colors[bg]);
        if (ratio < 4.5) failures.push(`${fg} on ${bg}: ${ratio.toFixed(2)}:1`);
      }
      expect(failures).toEqual([]);
    });
  }
});

describe("themes", () => {
  it("every theme defines exactly the same token keys", () => {
    const reference = Object.keys(themes[0]!.colors).sort();
    for (const { name, colors } of themes) {
      expect(Object.keys(colors).sort(), name).toEqual(reference);
    }
  });

  it("every token is a #RRGGBB colour", () => {
    for (const { name, colors } of themes) {
      for (const [k, v] of Object.entries(colors)) expect(v, `${name}.${k}`).toMatch(/^#[0-9A-F]{6}$/i);
    }
  });

  it("has light and dark for each of 2-3 variants with unique ids", () => {
    expect(variants.length).toBeGreaterThanOrEqual(2);
    expect(variants.length).toBeLessThanOrEqual(3);
    expect(new Set(variants.map((v) => v.id)).size).toBe(variants.length);
  });
});

describe("generated CSS", () => {
  it("src/styles/tokens.css is up to date (run: npm run tokens -w @nova/design-system)", () => {
    const committed = readFileSync(new URL("../styles/tokens.css", import.meta.url), "utf8");
    expect(committed).toBe(generateCss());
  });

  it("emits every colour token for every variant in both themes", () => {
    const css = generateCss();
    for (const v of variants) {
      for (const mode of ["light", "dark"] as const) {
        for (const value of Object.values(v[mode])) expect(css).toContain(value);
      }
    }
  });
});
