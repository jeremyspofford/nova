import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
});
