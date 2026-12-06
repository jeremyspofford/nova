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
      'export interface RunningJob {\n  state: "running";\n  finishedAt?: never;\n  items: string[];\n}',
    );
    expect(out).toContain(
      'export type Job = RunningJob | {\n  state: "done";\n  /** When it finished. */\n  finishedAt: string;\n  items: [];\n};',
    );
  });

  it.each<[string, object, RegExp]>([
    ["no discriminant", job([{ properties: { finishedAt: false } }, { required: ["finishedAt"] }]), /need a discriminant/],
    ["a repeated discriminant value", job([{ properties: { state: { const: "done" } } }, { properties: { state: { const: "done" } } }]), /need a discriminant/],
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
