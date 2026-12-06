import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { contrast } from "../tokens/contrast.ts";
import { generateCss } from "../tokens/css.ts";
import { backgroundTokens, extraTextPairs, modes, textTokens, theme } from "../tokens/themes.ts";
import type { ColorTokens } from "../tokens/themes.ts";

const themes = modes.map((mode) => ({ name: `${theme.name} ${mode}`, colors: theme[mode] }));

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

  it("has exactly one theme, in light and dark", () => {
    expect(theme.name).toBe("Graphite");
    expect([...modes]).toEqual(["light", "dark"]);
  });
});

describe("generated CSS", () => {
  it("src/styles/tokens.css is up to date (run: npm run tokens -w @nova/design-system)", () => {
    const committed = readFileSync(new URL("../styles/tokens.css", import.meta.url), "utf8");
    expect(committed).toBe(generateCss());
  });

  it("emits every colour token in light and dark", () => {
    const css = generateCss();
    for (const mode of modes) {
      for (const value of Object.values(theme[mode])) expect(css).toContain(value);
    }
    expect(css).not.toContain("data-nova-variant");
  });
});
