import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { Ajv2020 } from "ajv/dist/2020.js";
import { afterEach, describe, expect, it } from "vitest";
import { generate, problems, schemaConstName } from "./contracts-gen.ts";

const roots: string[] = [];
afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

const DRAFT = "https://json-schema.org/draft/2020-12/schema";

function repo(files: Record<string, object>): string {
  const root = mkdtempSync(join(tmpdir(), "contracts-gen-"));
  roots.push(root);
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(join(root, rel, ".."), { recursive: true });
    writeFileSync(join(root, rel), JSON.stringify(body));
  }
  return root;
}

const common = {
  $schema: DRAFT,
  title: "Common",
  type: "object",
  additionalProperties: false,
  $defs: { Ns: { title: "Ns", description: "A namespace.", type: "string", pattern: "^[a-z]+$" } },
};

describe("contracts-gen", () => {
  it("names the schema constant after the file", () => {
    expect(schemaConstName("/x/service-manifest.schema.json")).toBe("serviceManifestSchema");
  });

  it("turns a cross-file $ref into an import type and keeps the schema as a constant", () => {
    const root = repo({
      "contracts/schemas/common.schema.json": common,
      "contracts/events/thing.schema.json": {
        $schema: DRAFT,
        title: "Thing",
        type: "object",
        additionalProperties: false,
        required: ["ns"],
        properties: {
          ns: { $ref: "../schemas/common.schema.json#/$defs/Ns" },
          "odd-key": { type: "array", items: { enum: ["a", "b"] } },
          meta: { type: "object", additionalProperties: { type: "string" } },
        },
      },
    });
    const out = generate(root).get(join(root, "contracts/events/thing.ts"))!;
    expect(out).toContain('import type { Ns } from "../schemas/common.ts";');
    expect(out).toContain("export interface Thing {\n  ns: Ns;\n  \"odd-key\"?: (\"a\" | \"b\")[];\n  meta?: Record<string, string>;\n}");
    expect(out).toContain("export const thingSchema = {");
    const commonOut = generate(root).get(join(root, "contracts/schemas/common.ts"))!;
    expect(commonOut).toContain("/** A namespace. */\nexport type Ns = string;");
    expect(commonOut).not.toContain("interface Common");
  });

  it("is deterministic", () => {
    const root = repo({ "contracts/schemas/common.schema.json": common });
    expect([...generate(root)]).toEqual([...generate(root)]);
  });

  it("throws on a keyword it does not understand, rather than ignoring it", () => {
    const root = repo({
      "contracts/schemas/x.schema.json": { $schema: DRAFT, title: "X", type: "object", patternProperties: { "^a": {} } },
    });
    expect(() => generate(root)).toThrow(/unsupported keyword "patternProperties"/);
  });

  const job = (oneOf: object[], extra: object = {}): object => ({
    $schema: DRAFT,
    title: "Job",
    type: "object",
    additionalProperties: false,
    required: ["state", "items"],
    properties: {
      state: { type: "string", enum: ["running", "done"] },
      finishedAt: { type: "string", description: "When it finished." },
      items: { type: "array", items: { type: "string" } },
    },
    oneOf,
    ...extra,
  });
  const running = { title: "RunningJob", properties: { state: { const: "running" }, finishedAt: false, items: { minItems: 1 } } };
  const done = { properties: { state: { const: "done" }, items: { maxItems: 0 } }, required: ["finishedAt"] };
  const gen = (schema: object): string => {
    const root = repo({ "contracts/schemas/job.schema.json": schema });
    return generate(root).get(join(root, "contracts/schemas/job.ts"))!;
  };

  it("emits a discriminated union for an object with oneOf branches on a const", () => {
    const out = gen(job([running, done]));
    expect(out).toContain(
      'export interface RunningJob {\n  state: "running";\n  finishedAt?: never;\n  items: [string, ...string[]];\n}',
    );
    expect(out).toContain(
      'export type Job = RunningJob | {\n  state: "done";\n  /** When it finished. */\n  finishedAt: string;\n  items: [];\n};',
    );
  });

  it.each<[string, object, RegExp]>([
    ["branches that overlap", job([{ properties: { finishedAt: false } }, { properties: { items: { minItems: 1 } } }]), /must exclude each other/],
    ["an enum outside the base enum", job([running, { properties: { state: { enum: ["done", "lost"] } } }]), /not in the base enum/],
    ["a repeated discriminant value", job([{ properties: { state: { const: "done" } } }, { properties: { state: { const: "done" } } }]), /must exclude each other/],
    ["overlapping enums", job([{ properties: { state: { enum: ["running", "done"] } } }, { properties: { state: { const: "done" } } }]), /must exclude each other/],
    ["a const outside the base enum", job([running, { properties: { state: { const: "lost" } } }]), /not in the base enum/],
    ["a branch adding a property", job([running, { properties: { state: { const: "done" }, extra: { type: "string" } } }]), /only narrow a property the base declares/],
    ["a branch reshaping a property", job([running, { properties: { state: { const: "done" }, items: { type: "string" } } }]), /not "type"/],
    ["a branch with its own type", job([running, { type: "object", properties: { state: { const: "done" } } }]), /unsupported keyword "type" in a discriminated union branch/],
    ["open additionalProperties", job([running, done], { additionalProperties: true }), /needs "additionalProperties": false/],
    ["anyOf next to type", { $schema: DRAFT, title: "X", type: "object", properties: {}, anyOf: [{}, {}] }, /only supported as a discriminated object union/],
    ["oneOf next to a non-object type", { $schema: DRAFT, title: "X", type: "string", oneOf: [{ const: "a" }, { const: "b" }] }, /only supported as a discriminated object union/],
  ])("throws on a oneOf object union with %s", (_name, schema, message) => {
    expect(() => gen(schema)).toThrow(message);
  });

  it.each(["if", "then", "else"])("throws on %j: a conditional rule the TS type could not express", (kw) => {
    const root = repo({
      "contracts/schemas/x.schema.json": { $schema: DRAFT, title: "X", type: "object", properties: { a: { type: "string" } }, [kw]: { required: ["a"] } },
    });
    expect(() => generate(root)).toThrow(new RegExp(`unsupported keyword "${kw}"`));
  });

  it("throws on if/then hidden inside allOf", () => {
    const root = repo({
      "contracts/schemas/x.schema.json": {
        $schema: DRAFT, title: "X", type: "object", properties: { a: { type: "string" } },
        allOf: [{ if: { properties: { a: { const: "x" } } }, then: { required: ["a"] } }],
      },
    });
    expect(() => generate(root)).toThrow(/unsupported keyword "if"/);
  });

  it("emits a non-empty tuple for minItems >= 1", () => {
    const out = gen({ $schema: DRAFT, title: "Job", type: "object", additionalProperties: false, properties: { items: { type: "array", minItems: 1, items: { type: "string" } } } });
    expect(out).toContain("items?: [string, ...string[]];");
    const narrowed = gen(job([running, done]));
    expect(narrowed).toContain('export interface RunningJob {\n  state: "running";\n  finishedAt?: never;\n  items: [string, ...string[]];\n}');
  });

  it("narrows a discriminant to an enum subset in a branch", () => {
    const out = gen({
      $schema: DRAFT, title: "Job", type: "object", additionalProperties: false, required: ["state"],
      properties: { state: { $ref: "#/$defs/State" }, finishedAt: { type: "string" } },
      oneOf: [
        { properties: { state: { enum: ["queued", "running"] }, finishedAt: false } },
        { properties: { state: { const: "done" } }, required: ["finishedAt"] },
      ],
      $defs: { State: { title: "State", type: "string", enum: ["queued", "running", "done"] } },
    });
    expect(out).toContain('export type Job = {\n  state: "queued" | "running";\n  finishedAt?: never;\n} | {\n  state: "done";\n  finishedAt: string;\n};');
  });

  it("accepts branches told apart by a property one requires and the other forbids", () => {
    const out = gen({
      $schema: DRAFT, title: "Pkg", type: "object", additionalProperties: false, required: ["source"],
      properties: { source: { $ref: "#/$defs/Source" }, signature: { type: "string" } },
      oneOf: [
        { title: "SignedPkg", required: ["signature"] },
        { title: "UnsignedPkg", properties: { signature: false, source: { properties: { trust: { enum: ["low"] } } } } },
      ],
      $defs: { Source: { title: "Source", type: "object", additionalProperties: false, required: ["trust"], properties: { trust: { type: "string", enum: ["high", "low"] }, url: { type: "string" } } } },
    });
    expect(out).toContain("export interface SignedPkg {\n  source: Source;\n  signature: string;\n}");
    expect(out).toContain('export interface UnsignedPkg {\n  source: {\n    trust: "low";\n    url?: string;\n  };\n  signature?: never;\n}');
    expect(out).toContain("export type Pkg = SignedPkg | UnsignedPkg;");
  });

  it("emits the product of several oneOf groups under allOf", () => {
    const out = gen({
      $schema: DRAFT, title: "Job", type: "object", additionalProperties: false, required: ["state", "kind"],
      properties: { state: { type: "string", enum: ["running", "done"] }, kind: { type: "string", enum: ["child", "root"] }, parent: { type: "string" }, finishedAt: { type: "string" } },
      allOf: [
        { oneOf: [{ properties: { state: { const: "running" }, finishedAt: false } }, { properties: { state: { const: "done" } }, required: ["finishedAt"] }] },
        { oneOf: [{ properties: { kind: { const: "child" } }, required: ["parent"] }, { properties: { kind: { const: "root" } } }] },
      ],
    });
    const members = out.slice(out.indexOf("export type Job = "), out.indexOf("/** The JSON Schema")).split("} | {");
    expect(members).toHaveLength(4);
    expect(out).toContain('{\n  state: "done";\n  kind: "child";\n  parent: string;\n  finishedAt: string;\n}');
    expect(out).toContain('{\n  state: "running";\n  kind: "root";\n  parent?: string;\n  finishedAt?: never;\n}');
  });

  it.each<[string, object[], RegExp]>([
    ["two groups narrowing the same property", [{ oneOf: [{ properties: { state: { const: "running" } } }, { properties: { state: { const: "done" } } }] }, { oneOf: [{ properties: { state: { const: "running" } } }, { properties: { state: { const: "done" } } }] }], /narrowed by more than one oneOf group/],
    ["an allOf member that is not a oneOf group", [{ required: ["finishedAt"] }, { oneOf: [{ properties: { state: { const: "running" } } }, { properties: { state: { const: "done" } } }] }], /each allOf member must be a oneOf group/],
    ["titled branches in a product", [{ oneOf: [{ title: "A", properties: { state: { const: "running" } } }, { properties: { state: { const: "done" } } }] }, { oneOf: [{ properties: { items: { minItems: 1 } }, required: ["finishedAt"] }, { properties: { finishedAt: false } }] }], /titles are only allowed/],
  ])("throws on an allOf union with %s", (_n, allOf, message) => {
    expect(() => gen({ ...(job([running, done]) as Record<string, unknown>), oneOf: undefined, allOf })).toThrow(message);
  });

  // Review 2 of PR #2 (N1): keywords that would silently change meaning.
  const x = (props: object, extra: object = {}): object => ({ $schema: DRAFT, title: "X", type: "object", additionalProperties: false, properties: props, ...extra });
  it.each<[string, object, RegExp]>([
    ["enum next to $ref", x({ a: { $ref: "#/$defs/A", enum: ["b"] } }, { $defs: { A: { title: "A", type: "string" } } }), /next to "\$ref"/],
    ["properties next to $ref", x({ a: { $ref: "#/$defs/A", properties: { b: { type: "string" } } } }, { $defs: { A: { title: "A", type: "object" } } }), /next to "\$ref"/],
    ["required next to $ref", x({ a: { $ref: "#/$defs/A", required: ["b"] } }, { $defs: { A: { title: "A", type: "object" } } }), /next to "\$ref"/],
    ["type next to $ref", x({ a: { $ref: "#/$defs/A", type: "string" } }, { $defs: { A: { title: "A", type: "string" } } }), /next to "\$ref"/],
    ["a string type with a numeric enum", x({ a: { type: "string", enum: ["a", 1] } }), /does not match "type"/],
    ["an integer type with a fractional enum", x({ a: { type: "integer", enum: [1, 1.5] } }), /does not match "type"/],
    ["a boolean type with a string const", x({ a: { type: "boolean", const: "true" } }), /does not match "type"/],
    ["a required key with no property", x({ a: { type: "string" } }, { required: ["a", "b"] }), /required "b" is not a declared property/],
  ])("throws on %s", (_n, schema, message) => {
    const root = repo({ "contracts/schemas/x.schema.json": schema });
    expect(() => generate(root)).toThrow(message);
  });

  it("accepts description and validation keywords next to $ref", () => {
    const root = repo({
      "contracts/schemas/x.schema.json": x({ a: { $ref: "#/$defs/A", description: "An a.", maxLength: 4 } }, { $defs: { A: { title: "A", type: "string" } } }),
    });
    expect(generate(root).get(join(root, "contracts/schemas/x.ts"))).toContain("/** An a. */\n  a?: A;");
  });

  // Review 2 of PR #2 (B1): TS only checks excess properties loosely across a
  // union, so a union of closed objects must name every property in every
  // member (`false` where forbidden), or TS accepts what the schema rejects.
  it("throws on a oneOf of closed objects where a member leaves out another member's property", () => {
    const root = repo({
      "contracts/schemas/x.schema.json": {
        $schema: DRAFT, title: "X", oneOf: [{ $ref: "#/$defs/A" }, { $ref: "#/$defs/B" }],
        $defs: {
          A: { title: "A", type: "object", additionalProperties: false, required: ["k"], properties: { k: { const: "a" }, body: { type: "string" } } },
          B: { title: "B", type: "object", additionalProperties: false, required: ["k"], properties: { k: { const: "b" } } },
        },
      },
    });
    expect(() => generate(root)).toThrow(/"B" does not declare "body"/);
  });

  it("emits `?: never` for a property a union member forbids", () => {
    const root = repo({
      "contracts/schemas/x.schema.json": {
        $schema: DRAFT, title: "X", oneOf: [{ $ref: "#/$defs/A" }, { $ref: "#/$defs/B" }],
        $defs: {
          A: { title: "A", type: "object", additionalProperties: false, required: ["k", "body"], properties: { k: { const: "a" }, body: { type: "string" } } },
          B: { title: "B", type: "object", additionalProperties: false, required: ["k"], properties: { k: { const: "b" }, body: false } },
        },
      },
    });
    expect(generate(root).get(join(root, "contracts/schemas/x.ts"))).toContain('export interface B {\n  k: "b";\n  body?: never;\n}');
  });

  // Review 2 of PR #2 (B2): a property an allOf member declares and the
  // schema redeclares is replaced (Omit<Base, ...> & { ... }), not
  // intersected, so an open base property cannot widen the narrowed one.
  it("replaces, not intersects, a property narrowed next to an allOf $ref", () => {
    const root = repo({
      "contracts/events/base.schema.json": {
        $schema: DRAFT, title: "Base", type: "object", additionalProperties: false, required: ["type", "payload"],
        properties: { type: { type: "string" }, payload: { type: "object" }, id: { type: "string" } },
      },
      "contracts/events/ev.schema.json": {
        $schema: DRAFT, title: "Ev", allOf: [{ $ref: "base.schema.json" }], type: "object", required: ["type", "payload"],
        properties: { type: { const: "a.b" }, payload: { $ref: "#/$defs/P" } },
        $defs: { P: { title: "P", type: "object", additionalProperties: false, properties: { n: { type: "integer" } } } },
      },
    });
    const out = generate(root).get(join(root, "contracts/events/ev.ts"))!;
    expect(out).toContain('export type Ev = Omit<Base, "type" | "payload"> & {\n  type: "a.b";\n  payload: P;\n};');
  });

  it("throws when a property next to an allOf $ref changes the base property's type", () => {
    const root = repo({
      "contracts/events/base.schema.json": { $schema: DRAFT, title: "Base", type: "object", additionalProperties: false, properties: { n: { type: "string" } } },
      "contracts/events/ev.schema.json": { $schema: DRAFT, title: "Ev", allOf: [{ $ref: "base.schema.json" }], type: "object", properties: { n: { const: 1 } } },
    });
    expect(() => generate(root)).toThrow(/"n" .*must narrow/);
  });

  it("throws on a $ref to a schema with no title", () => {
    const root = repo({
      "contracts/schemas/x.schema.json": {
        $schema: DRAFT,
        title: "X",
        type: "object",
        properties: { a: { $ref: "#/$defs/A" } },
        $defs: { A: { type: "string" } },
      },
    });
    expect(() => generate(root)).toThrow(/no "title"|needs a "title"/);
  });

  it("throws on a schema that is not draft 2020-12", () => {
    const root = repo({ "contracts/schemas/x.schema.json": { $schema: "http://json-schema.org/draft-07/schema#", title: "X" } });
    expect(() => generate(root)).toThrow(/draft 2020-12/);
  });

  it("--check reports missing, stale and orphaned generated files", () => {
    const root = repo({ "contracts/schemas/common.schema.json": common });
    const fresh = generate(root);
    expect(problems(root, fresh)).toEqual(["contracts/schemas/common.ts: not generated"]);
    for (const [p, body] of fresh) writeFileSync(p, body);
    expect(problems(root, fresh)).toEqual([]);
    writeFileSync(join(root, "contracts/schemas/common.ts"), fresh.values().next().value + "// edited\n");
    expect(problems(root, fresh)).toEqual(["contracts/schemas/common.ts: stale, does not match its schema"]);
    writeFileSync(join(root, "contracts/schemas/gone.ts"), "// GENERATED by `npm run contracts:gen` from x\n");
    expect(problems(root, fresh)).toContain("contracts/schemas/gone.ts: generated file without a schema (delete it)");
  });

  // Review 3 of PR #2: the generator keeps its promise (a schema never means
  // more or less than its type). Each case is proven by asking both sides:
  // Ajv on the schema and tsc on the generated type, value by value.

  /** For each value: does Ajv accept it, and does tsc accept it as `typeName`? */
  function verdicts(files: Record<string, object>, schemaFile: string, typeName: string, values: unknown[]): { ajv: boolean; tsc: boolean }[] {
    const root = repo(files);
    for (const [path, body] of generate(root)) writeFileSync(path, body);
    const mod = "./" + relative(root, join(root, schemaFile)).replace(/\.schema\.json$/, ".ts");
    const lines = [`import type { ${typeName} } from "${mod}";`, ...values.map((v, i) => `export const v${i}: ${typeName} = ${JSON.stringify(v)};`)];
    writeFileSync(join(root, "check.ts"), lines.join("\n") + "\n");
    let out = "";
    try {
      execFileSync(join(process.cwd(), "node_modules/.bin/tsc"), [
        "--ignoreConfig", "--noEmit", "--strict", "--exactOptionalPropertyTypes", "--target", "es2024", "--module", "nodenext",
        "--allowImportingTsExtensions", "--skipLibCheck", "--types", "", join(root, "check.ts"),
      ], { cwd: root, encoding: "utf8", stdio: "pipe" });
    } catch (e) {
      out = String((e as { stdout?: string }).stdout ?? "");
    }
    const badLines = new Set([...out.matchAll(/check\.ts\((\d+),/g)].map((m) => Number(m[1])));
    const ajv = new Ajv2020({ strict: true, strictTypes: false, strictRequired: false });
    for (const rel of Object.keys(files)) if (rel !== schemaFile) ajv.addSchema(JSON.parse(readFileSync(join(root, rel), "utf8")) as object);
    const validate = ajv.compile(JSON.parse(readFileSync(join(root, schemaFile), "utf8")) as object);
    return values.map((v, i) => ({ ajv: validate(v) as boolean, tsc: !badLines.has(i + 2) }));
  }

  it("generates Record<string, never> for a closed empty object, so tsc rejects what Ajv rejects", () => {
    const schema = { $schema: DRAFT, title: "Empty", type: "object", additionalProperties: false };
    const files = { "contracts/schemas/empty.schema.json": { $schema: DRAFT, title: "Holder", type: "object", additionalProperties: false, properties: { e: { $ref: "#/$defs/E" } }, $defs: { E: { ...schema, title: "E", $schema: undefined } } } };
    const out = verdicts(files, "contracts/schemas/empty.schema.json", "Holder", [{ e: {} }, { e: { a: "x" } }]);
    expect(out).toEqual([{ ajv: true, tsc: true }, { ajv: false, tsc: false }]);
  });

  it.each<[string, object]>([
    ["an allOf member that only requires", x({ a: { type: "string" } }, { allOf: [{ required: ["a"] }], additionalProperties: undefined })],
    ["an allOf member that only fixes a value", x({ a: { type: "string" } }, { allOf: [{ properties: { a: { const: "x" } } }], additionalProperties: undefined })],
    ["an allOf member with no type", x({ a: { type: "string" } }, { allOf: [{ description: "rule", minProperties: 1 }], additionalProperties: undefined })],
  ])("throws on %s (it would be dropped from the type)", (_n, schema) => {
    const root = repo({ "contracts/schemas/x.schema.json": schema });
    expect(() => generate(root)).toThrow(/allOf member .*"type" or "\$ref"|unsupported keyword/);
  });

  it.each<[string, object]>([
    ["properties without a type", x({ a: { properties: { b: { type: "string" } } } })],
    ["required without a type", x({ a: { required: ["b"], properties: { b: { type: "string" } } } })],
    ["additionalProperties without a type", x({ a: { additionalProperties: false } })],
    ["items without a type", x({ a: { items: { type: "string" } } })],
    ["a root with properties but no type", { $schema: DRAFT, title: "X", properties: { a: { type: "string" } }, required: ["a"] }],
  ])("throws on %s (it would generate unknown)", (_n, schema) => {
    const root = repo({ "contracts/schemas/x.schema.json": schema });
    expect(() => generate(root)).toThrow(/needs "type"/);
  });

  const union = (kw: "oneOf" | "anyOf", members: object[], defs: object = {}): object => ({ $schema: DRAFT, title: "U", [kw]: members, $defs: defs });
  const closed = (title: string, k: object, extra: object = {}): object => ({ title, type: "object", additionalProperties: false, required: ["k"], properties: { k, n: { type: "integer" }, ...extra } });
  it.each<[string, object]>([
    ["two strings", union("oneOf", [{ type: "string" }, { type: "string", maxLength: 3 }])],
    ["two strings (anyOf)", union("anyOf", [{ type: "string" }, { type: "string", maxLength: 3 }])],
    ["integer and number", union("oneOf", [{ type: "integer" }, { type: "number" }])],
    ["overlapping enums", union("oneOf", [{ enum: ["a", "b"] }, { enum: ["b", "c"] }])],
    ["closed objects with no discriminant", union("oneOf", [{ $ref: "#/$defs/A" }, { $ref: "#/$defs/B" }], { A: closed("A", { type: "string" }), B: closed("B", { type: "string" }) })],
    ["closed objects whose discriminant is optional", union("oneOf", [{ $ref: "#/$defs/A" }, { $ref: "#/$defs/B" }], { A: { ...closed("A", { const: "a" }), required: [] }, B: closed("B", { const: "b" }) })],
    ["a member with no type", union("oneOf", [{ description: "anything" }, { type: "null" }])],
  ])("throws on a union whose members can overlap: %s", (_n, schema) => {
    const root = repo({ "contracts/schemas/u.schema.json": schema });
    expect(() => generate(root)).toThrow(/members .* can overlap/);
  });

  it.each<[string, object, string]>([
    ["string or null", union("oneOf", [{ type: "string" }, { type: "null" }]), "export type U = string | null;"],
    ["disjoint consts", union("anyOf", [{ const: "a" }, { const: 1 }]), 'export type U = "a" | 1;'],
    ["closed objects told apart by a required const", union("oneOf", [{ $ref: "#/$defs/A" }, { $ref: "#/$defs/B" }], { A: closed("A", { const: "a" }), B: closed("B", { const: "b" }) }), "export type U = A | B;"],
  ])("accepts a union of disjoint members: %s", (_n, schema, expected) => {
    const root = repo({ "contracts/schemas/u.schema.json": schema });
    expect(generate(root).get(join(root, "contracts/schemas/u.ts"))).toContain(expected);
  });

  const closedBase = { $schema: DRAFT, title: "Base", type: "object", additionalProperties: false, required: ["type"], properties: { type: { type: "string" }, id: { type: "string" } } };
  it.each<[string, object, RegExp]>([
    ["a new property over a closed allOf base", { $schema: DRAFT, title: "Ev", allOf: [{ $ref: "base.schema.json" }], type: "object", required: ["extra"], properties: { extra: { type: "string" } } }, /"extra" is not a property of the closed allOf base/],
    ["a required key over a closed allOf base that it does not declare", { $schema: DRAFT, title: "Ev", allOf: [{ $ref: "base.schema.json" }], type: "object", required: ["extra"] }, /required "extra" is not a property of the closed allOf base/],
    ["additionalProperties: false next to allOf", { $schema: DRAFT, title: "Ev", allOf: [{ $ref: "base.schema.json" }], type: "object", additionalProperties: false, properties: { type: { const: "a" } } }, /"additionalProperties": false next to "allOf"/],
  ])("throws on %s (the schema would reject every value the type accepts)", (_n, ev, message) => {
    const root = repo({ "contracts/events/base.schema.json": closedBase, "contracts/events/ev.schema.json": ev });
    expect(() => generate(root)).toThrow(message);
  });

  it("an event narrowing a closed base: tsc and Ajv agree value by value", () => {
    const files = {
      "contracts/events/base.schema.json": { ...closedBase, $id: "https://nova.invalid/base.schema.json" },
      "contracts/events/ev.schema.json": { $schema: DRAFT, $id: "https://nova.invalid/ev.schema.json", title: "Ev", allOf: [{ $ref: "base.schema.json" }], type: "object", required: ["type"], properties: { type: { const: "a" } } },
    };
    const out = verdicts(files, "contracts/events/ev.schema.json", "Ev", [{ type: "a" }, { type: "a", id: "1" }, { type: "b" }, { type: "a", extra: 1 }, {}]);
    expect(out.map((v) => v.ajv)).toEqual([true, true, false, false, false]);
    expect(out.map((v) => v.tsc)).toEqual(out.map((v) => v.ajv));
  });

  // Review 4 of PR #2: an allOf override keeps the base's rules or throws.
  const openBase = {
    $schema: DRAFT, $id: "https://nova.invalid/base.schema.json", title: "Base", type: "object", additionalProperties: false,
    required: ["type", "payload"],
    properties: {
      type: { type: "string", minLength: 4, maxLength: 16, pattern: "^[a-z]+\\.[a-z]+$" },
      payload: { type: "object" },
      id: { type: "string" },
      tags: { type: "array", items: { type: "string" } },
      body: { type: "object", additionalProperties: false, properties: { n: { type: "integer" } } },
    },
  };
  const ev = (extra: object): object => ({ $schema: DRAFT, $id: "https://nova.invalid/ev.schema.json", title: "Ev", allOf: [{ $ref: "base.schema.json" }], type: "object", ...extra });
  const evFiles = (extra: object): Record<string, object> => ({ "contracts/events/base.schema.json": openBase, "contracts/events/ev.schema.json": ev(extra) });

  it("a property redeclared over an allOf base keeps the base's required-ness (tsc and Ajv agree)", () => {
    const files = evFiles({ properties: { type: { const: "ab.c" }, payload: { $ref: "#/$defs/P" } }, $defs: { P: { title: "P", type: "object", additionalProperties: false, properties: { n: { type: "integer" } } } } });
    const out = verdicts(files, "contracts/events/ev.schema.json", "Ev", [{ type: "ab.c", payload: {} }, { type: "ab.c" }, { payload: {} }]);
    expect(out.map((v) => v.ajv)).toEqual([true, false, false]);
    expect(out.map((v) => v.tsc)).toEqual(out.map((v) => v.ajv));
  });

  it.each<[string, object, RegExp]>([
    ["a closed object base property redeclared open", { properties: { body: { type: "object" } } }, /"body" .*cannot be redeclared/],
    ["an array base property with items redeclared", { properties: { tags: { type: "array" } } }, /"tags" .*cannot be redeclared/],
    ["a const that does not match the base's pattern", { properties: { type: { const: "Agent.Spawned" } } }, /"type" .*does not match the base's "pattern"/],
    ["a const longer than the base's maxLength", { properties: { type: { const: "abcdefghij.abcdefghij" } } }, /"type" .*"maxLength"/],
    ["an enum value shorter than the base's minLength", { properties: { type: { enum: ["a.bc", "a.b"] } } }, /"type" .*"minLength"/],
    ["a required key no one declares", { required: ["extra"] }, /required "extra" is not a property/],
    ["a required key the base declares optional, not redeclared", { required: ["id"] }, /required "id" is optional in the allOf base/],
  ])("throws on %s (the type would accept what the schema rejects)", (_n, extra, message) => {
    const root = repo(evFiles(extra));
    expect(() => generate(root)).toThrow(message);
  });

  it("throws on a required key over an open base that neither declares", () => {
    const root = repo({
      "contracts/events/base.schema.json": { $schema: DRAFT, title: "Base", type: "object", properties: { a: { type: "string" } } },
      "contracts/events/ev.schema.json": { $schema: DRAFT, title: "Ev", allOf: [{ $ref: "base.schema.json" }], type: "object", required: ["extra"] },
    });
    expect(() => generate(root)).toThrow(/required "extra" is not a property/);
  });

  it("accepts a const that matches the base's pattern and length", () => {
    const root = repo(evFiles({ required: ["type"], properties: { type: { const: "agent.spawned" } } }));
    expect(generate(root).get(join(root, "contracts/events/ev.ts"))).toContain('type: "agent.spawned";');
  });

  it("an array with minItems and no items is a non-empty tuple of unknown (tsc and Ajv agree)", () => {
    const files = { "contracts/schemas/x.schema.json": { $schema: DRAFT, title: "X", type: "object", additionalProperties: false, required: ["a"], properties: { a: { type: "array", minItems: 1 } } } };
    const out = verdicts(files, "contracts/schemas/x.schema.json", "X", [{ a: [] }, { a: [1] }]);
    expect(out).toEqual([{ ajv: false, tsc: false }, { ajv: true, tsc: true }]);
  });

  it("throws on minItems/maxItems in a branch over a $ref base property", () => {
    const schema = job([running, done]) as { properties: Record<string, unknown>; $defs?: object };
    schema.properties["items"] = { $ref: "#/$defs/Items" };
    schema.$defs = { Items: { title: "Items", type: "array", items: { type: "string" } } };
    expect(() => gen(schema)).toThrow(/"minItems"\/"maxItems" .*\$ref/);
  });

  it("a branch cannot loosen the base's minItems (tsc and Ajv agree)", () => {
    const schema = job([
      { properties: { state: { const: "running" }, finishedAt: false, items: { minItems: 0 } } },
      { properties: { state: { const: "done" } }, required: ["finishedAt"] },
    ]) as { properties: Record<string, unknown> };
    schema.properties["items"] = { type: "array", items: { type: "string" }, minItems: 1 };
    const files = { "contracts/schemas/job.schema.json": schema };
    const out = verdicts(files, "contracts/schemas/job.schema.json", "Job", [{ state: "running", items: [] }, { state: "running", items: ["a"] }]);
    expect(out).toEqual([{ ajv: false, tsc: false }, { ajv: true, tsc: true }]);
  });
});
