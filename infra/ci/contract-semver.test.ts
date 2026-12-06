import { describe, expect, it } from "vitest";
import { barrelProblems, diffSnapshots, versionProblems } from "./contract-api.ts";
import {
  addedRequiredMembers,
  isDeprecatedModule,
  removedLines,
  semverProblems,
  splitImports,
  type Side,
} from "./contract-semver.ts";

const PORT_V1 = `export interface SearchPort {\n    search(q: string): Promise<string[]>;\n}\n`;
const PORT_ADDED = `export interface SearchPort {\n    search(q: string): Promise<string[]>;\n}\nexport type Hit = string;\n`;
const PORT_CHANGED = `export interface SearchPort {\n    search(q: string, n: number): Promise<string[]>;\n}\n`;

const side = (body: string | undefined, version: string | undefined): Side => ({
  snapshots: new Map(body === undefined ? [] : [["ports/search.port.d.ts", body]]),
  versions: version === undefined ? {} : { "ports/search.port": version },
});

describe("removedLines", () => {
  it("is empty for pure additions and lists changed lines", () => {
    expect(removedLines(PORT_V1, PORT_ADDED)).toEqual([]);
    expect(removedLines(PORT_V1, PORT_CHANGED)).toEqual(["search(q: string): Promise<string[]>;"]);
  });
  it("counts a member moved out of its block as removed", () => {
    const before = `export interface SearchHit {\n    id: string;\n    title: string;\n}\n`;
    const toNewInterface = `export interface SearchHit {\n    title: string;\n}\nexport interface Page {\n    id: string;\n}\n`;
    const toClass = `export interface SearchHit {\n    title: string;\n}\nexport declare class Page {\n    id: string;\n}\n`;
    for (const after of [toNewInterface, toClass]) {
      expect(removedLines(before, after)).toEqual(["id: string;"]);
      const p = semverProblems(side(before, "1.0.0"), side(after, "1.1.0"), false).join("\n");
      expect(p).toMatch(/major bump.*id: string/);
      expect(p).toMatch(/ADR/);
    }
  });
  it("keeps reordering inside one block free of removals", () => {
    const a = `export interface A {\n    x: string;\n    y: string;\n}\n`;
    const b = `export interface A {\n    y: string;\n    x: string;\n}\n`;
    expect(removedLines(a, b)).toEqual([]);
  });
  it("does not count a rewritten top-level import line (a name added to it) as removed", () => {
    const before = `import type { Actor, Timestamp } from "./common.ts";\nexport interface A {\n    at: Timestamp;\n}\n`;
    const after = `import type { Actor, Source, Timestamp } from "./common.ts";\nexport interface A {\n    at: Timestamp;\n    source?: Source;\n}\n`;
    expect(removedLines(before, after)).toEqual([]);
    // A declaration that changes because an imported type went away still counts, and so does the binding.
    const gone = `import type { Actor } from "./common.ts";\nexport interface A {\n    at: string;\n}\n`;
    expect(removedLines(before, gone)).toEqual([`import { Timestamp } from "./common.ts"`, "at: Timestamp;"]);
  });

  describe("import bindings (module, imported name, local name)", () => {
    const decl = `export interface A {\n    who: Actor;\n    src: Source;\n}\n`;
    const v = (imp: string) => `${imp}\n${decl}`;
    const check = (before: string, after: string, version: string) =>
      semverProblems(side(before, "1.0.0"), side(after, version), false).join("\n");

    it("swapping two aliases is breaking (patch bump, no ADR fails)", () => {
      const before = v(`import type { Actor, Source } from "./common.ts";`);
      const after = v(`import type { Actor as Source, Source as Actor } from "./common.ts";`);
      expect(removedLines(before, after).length).toBeGreaterThan(0);
      const p = check(before, after, "1.0.1");
      expect(p).toMatch(/major bump/);
      expect(p).toMatch(/ADR/);
    });
    it("retargeting an import to another module is breaking", () => {
      const before = `import type { Timestamp } from "./common.ts";\nexport interface A {\n    at: Timestamp;\n}\n`;
      const after = before.replace("./common.ts", "./other.ts");
      expect(removedLines(before, after)).toEqual([`import { Timestamp } from "./common.ts"`]);
      expect(check(before, after, "1.0.1")).toMatch(/major bump/);
    });
    it("a removed binding is breaking; a reordered or regrouped one is not", () => {
      const before = v(`import type { Actor, Source } from "./common.ts";`);
      expect(removedLines(before, v(`import type { Actor } from "./common.ts";`))).toEqual([`import { Source } from "./common.ts"`]);
      expect(removedLines(before, v(`import type { Source, Actor } from "./common.ts";`))).toEqual([]);
      expect(removedLines(before, v(`import type { Actor } from "./common.ts";\nimport type { Source } from "./common.ts";`))).toEqual([]);
      expect(removedLines(before, v(`import type {\n    Source,\n    Actor,\n} from "./common.ts";`))).toEqual([]);
    });
    it("adding a binding is additive (minor bump, no ADR)", () => {
      const before = v(`import type { Actor, Source } from "./common.ts";`);
      const after = `import type { Actor, Source, Timestamp } from "./common.ts";\nimport type { Id } from "./ids.ts";\n${decl}export type T = Timestamp | Id;\n`;
      expect(removedLines(before, after)).toEqual([]);
      expect(check(before, after, "1.1.0")).toBe("");
    });
    it("namespace and default imports are bindings too", () => {
      const before = v(`import * as C from "./common.ts";`);
      expect(removedLines(before, v(`import * as C from "./other.ts";`))).toEqual([`import * as C from "./common.ts"`]);
      expect(removedLines(before, v(`import * as C from "./common.ts";`))).toEqual([]);
    });
    it("a side-effect import is its own statement: the declarations after it are still compared", () => {
      // Review 6: the import clause ran lazily across lines to the next `from "..."`, swallowing the interface.
      const before = `import "./side";\nexport interface A {\n  a: string;\n  b: number;\n}\nexport { B } from "./b";\n`;
      const after = `import "./side";\nexport interface A {\n  a: string;\n}\nexport { B } from "./b";\n`;
      expect(splitImports(before).bindings).toEqual([{ module: "./side", imported: "", local: "" }]);
      expect(splitImports(before).rest).toContain("b: number;");
      expect(removedLines(before, after)).toEqual(["b: number;"]);
      // Same with a default import followed by declarations and a re-export.
      const b2 = `import D from "./d";\nexport interface X {\n  d: D;\n  n: number;\n}\nexport * from "./y";\n`;
      expect(removedLines(b2, b2.replace("  n: number;\n", ""))).toEqual(["n: number;"]);
    });
  });

  it("treats an edited or removed comment as additive, not breaking", () => {
    const before = `export interface SearchPort {\n    /** Runs a search. */\n    search(q: string): Promise<string[]>;\n}\n`;
    const edited = before.replace("Runs a search.", "Runs a web search.");
    const dropped = PORT_V1;
    for (const after of [edited, dropped]) {
      expect(removedLines(before, after)).toEqual([]);
      expect(semverProblems(side(before, "1.0.0"), side(after, "1.0.0"), false)[0]).toMatch(/bump minor/);
      expect(semverProblems(side(before, "1.0.0"), side(after, "1.0.1"), false)).toEqual([]);
    }
  });
});

describe("semverProblems", () => {
  it("passes an unchanged API with an unchanged version", () => {
    expect(semverProblems(side(PORT_V1, "1.0.0"), side(PORT_V1, "1.0.0"), false)).toEqual([]);
  });
  it("rejects a version bump with no API change", () => {
    expect(semverProblems(side(PORT_V1, "1.0.0"), side(PORT_V1, "1.1.0"), false)[0]).toMatch(/did not/);
  });
  it("requires a bump for an additive change, minor is enough, no ADR", () => {
    expect(semverProblems(side(PORT_V1, "1.0.0"), side(PORT_ADDED, "1.0.0"), false)[0]).toMatch(/bump minor/);
    expect(semverProblems(side(PORT_V1, "1.0.0"), side(PORT_ADDED, "1.1.0"), false)).toEqual([]);
  });
  it("requires a major bump AND an ADR for a breaking change", () => {
    const minorOnly = semverProblems(side(PORT_V1, "1.0.0"), side(PORT_CHANGED, "1.1.0"), false);
    expect(minorOnly.join("\n")).toMatch(/major bump/);
    expect(minorOnly.join("\n")).toMatch(/ADR/);
    expect(semverProblems(side(PORT_V1, "1.0.0"), side(PORT_CHANGED, "2.0.0"), false)).toEqual([
      "ports/search.port: breaking change needs an ADR in docs/adr/",
    ]);
    expect(semverProblems(side(PORT_V1, "1.0.0"), side(PORT_CHANGED, "2.0.0"), true)).toEqual([]);
  });
  it("lets a new module through (its version is checked by contract-api)", () => {
    expect(semverProblems(side(undefined, undefined), side(PORT_V1, "1.0.0"), false)).toEqual([]);
  });
});

const PORT_REQ_METHOD = `export interface SearchPort {\n    search(q: string): Promise<string[]>;\n    extract(url: string): Promise<string>;\n}\n`;
const PORT_OPT_PROP = `export interface SearchPort {\n    search(q: string): Promise<string[]>;\n    readonly label?: string;\n    health?(): Promise<boolean>;\n}\n`;
const PORT_JSDOC = `export interface SearchPort {\n    /**\n     * Runs a search.\n     * @param q the query {plain text}\n     */\n    search(q: string): Promise<string[]>;\n}\n`;
const CLASS_V1 = `export declare class SearchError extends Error {\n    code: string;\n}\n`;
const CLASS_ADDED = `export declare class SearchError extends Error {\n    code: string;\n    retryable: boolean;\n    describe(): string;\n}\n`;
const OBJ_V1 = `export type Options = {\n    limit: number;\n    filter: {\n        lang: string;\n    };\n};\n`;
const OBJ_NESTED_REQ = `export type Options = {\n    limit: number;\n    filter: {\n        lang: string;\n        region: string;\n    };\n};\n`;
const OBJ_NESTED_OPT = `export type Options = {\n    limit: number;\n    filter: {\n        lang: string;\n        region?: string;\n    };\n};\n`;
const DEPRECATED = `/**\n * @module\n * @deprecated Replaced by ports/search2.port, see docs/adr/0002-search2.md.\n */\n${PORT_V1}`;
const FIRST_DECL_DEPRECATED = `/** @deprecated use Search2Port */\n${PORT_V1}`;

describe("required members added to interfaces and object types", () => {
  it("flags a required method added to a port interface as breaking", () => {
    expect(addedRequiredMembers(PORT_V1, PORT_REQ_METHOD)).toEqual(["extract(url: string): Promise<string>;"]);
    const minor = semverProblems(side(PORT_V1, "1.0.0"), side(PORT_REQ_METHOD, "1.1.0"), false).join("\n");
    expect(minor).toMatch(/major bump.*required member added.*extract/);
    expect(minor).toMatch(/ADR/);
    expect(semverProblems(side(PORT_V1, "1.0.0"), side(PORT_REQ_METHOD, "2.0.0"), true)).toEqual([]);
  });
  it("keeps an optional property or method additive", () => {
    expect(addedRequiredMembers(PORT_V1, PORT_OPT_PROP)).toEqual([]);
    expect(semverProblems(side(PORT_V1, "1.0.0"), side(PORT_OPT_PROP, "1.1.0"), false)).toEqual([]);
  });
  it("keeps members added to a class additive", () => {
    expect(addedRequiredMembers(CLASS_V1, CLASS_ADDED)).toEqual([]);
    expect(semverProblems(side(CLASS_V1, "1.0.0"), side(CLASS_ADDED, "1.1.0"), false)).toEqual([]);
  });
  it("keeps a JSDoc-only addition additive", () => {
    expect(addedRequiredMembers(PORT_V1, PORT_JSDOC)).toEqual([]);
    expect(semverProblems(side(PORT_V1, "1.0.0"), side(PORT_JSDOC, "1.1.0"), false)).toEqual([]);
  });
  it("applies the same rule inside nested object types", () => {
    expect(addedRequiredMembers(OBJ_V1, OBJ_NESTED_REQ)).toEqual(["region: string;"]);
    expect(addedRequiredMembers(OBJ_V1, OBJ_NESTED_OPT)).toEqual([]);
  });
  it("tells the same member line in two different interfaces apart", () => {
    const a = `export interface A {\n    id: string;\n}\nexport interface B {\n}\n`;
    const b = `export interface B {\n    id: string;\n}\nexport interface A {\n    id: string;\n}\n`;
    expect(addedRequiredMembers(a, b)).toEqual(["id: string;"]);
  });
  it("does not read a reordering as an addition", () => {
    const a = `export interface A {\n    x: string;\n    y: string;\n}\n`;
    const b = `export interface A {\n    y: string;\n    x: string;\n}\n`;
    expect(addedRequiredMembers(a, b)).toEqual([]);
  });
  it("treats required members of a newly added type as additive", () => {
    const before = `export interface Manifest {\n    id: string;\n}\n`;
    const optionalUse = `export interface RunSpec {\n    command: string;\n    args: {\n        value: string;\n    };\n}\nexport interface Manifest {\n    id: string;\n    run?: RunSpec;\n}\n`;
    expect(addedRequiredMembers(before, optionalUse)).toEqual([]);
    const requiredUse = optionalUse.replace("run?: RunSpec;", "run: RunSpec;");
    expect(addedRequiredMembers(before, requiredUse)).toEqual(["run: RunSpec;"]);
    const inlineOptional = `export interface Manifest {\n    id: string;\n    run?: {\n        command: string;\n    };\n}\n`;
    expect(addedRequiredMembers(before, inlineOptional)).toEqual([]);
  });
  it("treats an abstract member added to an existing abstract class as breaking", () => {
    const before = `export declare abstract class Base {\n    abstract run(): void;\n}\n`;
    const abstractAdded = `export declare abstract class Base {\n    abstract run(): void;\n    protected abstract stop(): void;\n    abstract readonly name: string;\n}\n`;
    expect(addedRequiredMembers(before, abstractAdded)).toEqual([
      "protected abstract stop(): void;",
      "abstract readonly name: string;",
    ]);
    const p = semverProblems(side(before, "1.0.0"), side(abstractAdded, "1.1.0"), false).join("\n");
    expect(p).toMatch(/major bump.*abstract stop/);
    const concreteOrOptional = `export declare abstract class Base {\n    abstract run(): void;\n    stop(): void;\n    abstract label?: string;\n}\n`;
    expect(addedRequiredMembers(before, concreteOrOptional)).toEqual([]);
  });
  it("treats an added exported type at top level as additive", () => {
    expect(addedRequiredMembers(PORT_V1, PORT_ADDED)).toEqual([]);
  });
});

describe("module removal respects the deprecation window", () => {
  it("recognises only a module-level @module + @deprecated block", () => {
    expect(isDeprecatedModule(DEPRECATED)).toBe(true);
    expect(isDeprecatedModule(PORT_V1)).toBe(false);
    expect(isDeprecatedModule(FIRST_DECL_DEPRECATED)).toBe(false);
  });
  it("refuses to remove a module that was not deprecated first, even with an ADR", () => {
    const p = semverProblems(side(PORT_V1, "1.0.0"), side(undefined, undefined), true);
    expect(p).toHaveLength(1);
    expect(p[0]).toMatch(/without a deprecation window.*two PRs/);
  });
  it("removes a module deprecated on the base branch, with an ADR", () => {
    expect(semverProblems(side(DEPRECATED, "1.1.0"), side(undefined, undefined), true)).toEqual([]);
    expect(semverProblems(side(DEPRECATED, "1.1.0"), side(undefined, undefined), false)).toEqual([
      "ports/search.port: removing a deprecated module needs an ADR in docs/adr/",
    ]);
  });
  it("treats deprecating as additive (minor bump) that needs an ADR", () => {
    expect(semverProblems(side(PORT_V1, "1.0.0"), side(DEPRECATED, "1.1.0"), true)).toEqual([]);
    expect(semverProblems(side(PORT_V1, "1.0.0"), side(DEPRECATED, "1.0.0"), true)[0]).toMatch(/bump minor/);
    expect(semverProblems(side(PORT_V1, "1.0.0"), side(DEPRECATED, "1.1.0"), false)).toEqual([
      "ports/search.port: deprecating a module needs an ADR in docs/adr/ (what replaces it, the window)",
    ]);
  });
});

describe("contract-api checks", () => {
  it("flags an unversioned module and a stale version entry, but not the barrel index", () => {
    const snaps = new Map([
      ["ports/search.port.d.ts", PORT_V1],
      ["index.d.ts", "export {};\n"],
    ]);
    expect(versionProblems(snaps, { "ports/gone.port": "1.0.0" })).toEqual([
      'contracts/versions.json: no version for module "ports/search.port" (add "ports/search.port": "1.0.0")',
      'contracts/versions.json: "ports/gone.port" has no matching contracts module (remove it)',
    ]);
  });
  it("requires barrel index files to hold re-exports only", () => {
    const ok = new Map([
      ["index.d.ts", `/** Nova contracts. */\nexport * from "./ports/search.port.js";\nexport * as events from "./events/index.js";\nexport { type A, b } from "./a.js";\nexport type { T } from "./t.js";\nexport {};\n`],
      ["events/index.d.ts", `export {\n    x,\n    y\n} from "./x.js";\n`],
    ]);
    expect(barrelProblems(ok)).toEqual([]);
    const bad = new Map([
      ["index.d.ts", `export * from "./a.js";\nexport interface Sneaky {\n    id: string;\n}\n`],
      ["ports/index.d.ts", `export declare const x = 1;\n`],
      ["ports/search.port.d.ts", PORT_V1],
    ]);
    expect(barrelProblems(bad)).toEqual([
      "contracts/api/index.d.ts: a barrel index may only re-export (export * / export { } from); found: export interface Sneaky {",
      "contracts/api/ports/index.d.ts: a barrel index may only re-export (export * / export { } from); found: export declare const x = 1",
    ]);
  });
  it("flags drift between committed and regenerated snapshots", () => {
    const committed = new Map([["ports/search.port.d.ts", PORT_V1], ["old.d.ts", ""]]);
    const fresh = new Map([["ports/search.port.d.ts", PORT_CHANGED], ["new.d.ts", ""]]);
    expect(diffSnapshots(committed, fresh)).toEqual([
      "contracts/api/ports/search.port.d.ts: API changed, snapshot not updated",
      "contracts/api/new.d.ts: new module, snapshot not committed",
      "contracts/api/old.d.ts: module removed, stale snapshot committed",
    ]);
  });
});
