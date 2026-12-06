import { describe, expect, it } from "vitest";
import { diffSnapshots, versionProblems } from "./contract-api.ts";
import {
  addedRequiredMembers,
  isDeprecatedModule,
  removedLines,
  semverProblems,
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
    expect(removedLines(PORT_V1, PORT_CHANGED)).toEqual(["    search(q: string): Promise<string[]>;"]);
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
