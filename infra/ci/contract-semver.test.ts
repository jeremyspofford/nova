import { describe, expect, it } from "vitest";
import { diffSnapshots, versionProblems } from "./contract-api.ts";
import { removedLines, semverProblems, type Side } from "./contract-semver.ts";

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
  it("treats a deleted module as breaking", () => {
    expect(semverProblems(side(PORT_V1, "1.0.0"), side(undefined, undefined), false)[0]).toMatch(/removed/);
    expect(semverProblems(side(PORT_V1, "1.0.0"), side(undefined, undefined), true)).toEqual([]);
  });
  it("lets a new module through (its version is checked by contract-api)", () => {
    expect(semverProblems(side(undefined, undefined), side(PORT_V1, "1.0.0"), false)).toEqual([]);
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
