import { describe, expect, it } from "vitest";
import { extractImports } from "./imports.ts";

const specs = (src: string): string[] => extractImports(src).map((r) => r.specifier);

describe("extractImports", () => {
  it("finds every static import form", () => {
    expect(
      specs(`
        import a from "m1";
        import * as b from 'm2';
        import { c, d as e } from "m3";
        import type { T } from "m4";
        import f, { g } from "m5";
        import "m6";
        import {
          h,
          i,
        } from "m7";
      `),
    ).toEqual(["m1", "m2", "m3", "m4", "m5", "m6", "m7"]);
  });

  it("finds re-exports, including type-only and namespace forms", () => {
    expect(
      specs(`
        export * from "r1";
        export * as ns from "r2";
        export { x } from "r3";
        export type { Y } from "r4";
        export { z };
        export const w = 1;
        export default function q() {}
      `),
    ).toEqual(["r1", "r2", "r3", "r4"]);
  });

  it("finds dynamic import, type import and require", () => {
    expect(
      specs(`
        const m = await import("d1");
        type T = typeof import("d2");
        let u: import("d3").U;
        const r = require("d4");
        import eq = require("d5");
      `),
    ).toEqual(["d1", "d2", "d3", "d4", "d5"]);
  });

  it("ignores imports inside comments, strings, templates and regexes", () => {
    expect(
      specs(`
        // import a from "c1";
        /* import b from "c2"; */
        const s = 'import c from "c3"';
        const t = \`import d from "c4" \${ "x" } import e from "c5"\`;
        const re = /import f from "c6"/g;
        const ok = 1;
        import real from "real";
      `),
    ).toEqual(["real"]);
  });

  it("keeps scanning code inside template substitutions", () => {
    expect(specs("const t = `a ${ await import('inner') } b`; import x from 'after';")).toEqual([
      "inner",
      "after",
    ]);
  });

  it("treats a slash after a value as division, not a regex", () => {
    expect(specs(`const half = total / 2; const q = a / b / c; import x from "after-div";`)).toEqual([
      "after-div",
    ]);
  });

  it("ignores import.meta and property access", () => {
    expect(specs(`const u = import.meta.url; obj.require("no"); obj.import("no");`)).toEqual([]);
  });

  it("treats a no-substitution template literal as a plain string", () => {
    expect(extractImports("const a = await import(`@nova/search-a`);")).toEqual([
      { specifier: "@nova/search-a", line: 1 },
    ]);
  });

  it("flags a dynamic import or require whose argument is not a single plain literal", () => {
    const refs = extractImports(`
      const a = await import(\`@nova/adapter-\${cfg.search}\`);
      const b = await import("@nova/search-" + x);
      const c = require(name);
      const d = await import(spec);
      const e = require("ok" + suffix);
      const f = await import("fine", { with: { type: "json" } });
    `);
    expect(refs.filter((r) => r.nonLiteral).map((r) => r.line)).toEqual([2, 3, 4, 5, 6]);
    expect(refs.filter((r) => !r.nonLiteral).map((r) => r.specifier)).toEqual(["fine"]);
  });

  it("reads triple-slash reference directives as imports", () => {
    expect(
      specs(`/// <reference path="../types/a.d.ts" />
/// <reference path="local.d.ts" />
/// <reference types="@nova/adapter-x" />
/// <reference lib="es2024" />
// /// <reference path="commented.d.ts" />
const s = "/// <reference path=\\"in-string.d.ts\\" />";
`),
    ).toEqual(["../types/a.d.ts", "./local.d.ts", "@nova/adapter-x"]);
  });

  it("reports line numbers", () => {
    expect(extractImports(`\n\nimport x from "m";`)[0]?.line).toBe(3);
  });
});
