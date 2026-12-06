// Manifest validation for the Service Manager and the package installer:
// "no manifest, no install" (rule 3, docs/architecture/14-repo-structure-and-contracts.md).
//
// Validates an already-parsed manifest object against its JSON Schema in
// contracts/schemas/, then runs the checks a schema cannot express. Returns a
// Result instead of throwing; every problem is reported, not just the first.
//
// This lives in packages/shared, not contracts/, because it needs a JSON
// Schema validator (Ajv) at runtime and contracts/ stays dependency-free.

import { Ajv2020, type ErrorObject, type ValidateFunction } from "ajv/dist/2020.js";
import addFormatsModule from "ajv-formats";
import { NovaInvalidInputError, type InputIssue } from "@nova/contracts/errors/errors";
import { err, ok, type Result } from "@nova/contracts/errors/result";
import { commonSchema } from "@nova/contracts/schemas/common";
import { packageManifestSchema, type PackageManifest } from "@nova/contracts/schemas/package-manifest";
import { serviceManifestSchema, type ServiceManifest } from "@nova/contracts/schemas/service-manifest";
import { skillManifestSchema, type SkillManifest } from "@nova/contracts/schemas/skill-manifest";

// ajv-formats is CommonJS; under nodenext its default import is the module
// object, whose `default` is the plugin function.
const addFormats = addFormatsModule.default;

const ajv = new Ajv2020({ allErrors: true, strict: true, strictTypes: false, strictRequired: false });
addFormats(ajv);
ajv.addSchema(commonSchema);

const compiled = {
  service: ajv.compile(serviceManifestSchema),
  package: ajv.compile(packageManifestSchema),
  skill: ajv.compile(skillManifestSchema),
};

/** Ajv errors as InputIssues (JSON pointer + message). */
export function issuesFrom(errors: ErrorObject[] | null | undefined): InputIssue[] {
  return (errors ?? []).map((e) => {
    const extra =
      e.keyword === "additionalProperties"
        ? ` ("${String((e.params as { additionalProperty?: string }).additionalProperty)}")`
        : e.keyword === "enum" || e.keyword === "const"
          ? ` (${JSON.stringify((e.params as { allowedValues?: unknown; allowedValue?: unknown }).allowedValues ?? (e.params as { allowedValue?: unknown }).allowedValue)})`
          : "";
    return { path: e.instancePath, message: `${e.message ?? "is invalid"}${extra}` };
  });
}

function check<T>(
  what: string,
  validate: ValidateFunction,
  input: unknown,
  semantic: (value: T) => InputIssue[],
): Result<T, NovaInvalidInputError> {
  if (!validate(input)) {
    return err(new NovaInvalidInputError(`${what} does not match its schema`, issuesFrom(validate.errors)));
  }
  const issues = semantic(input as T);
  if (issues.length > 0) return err(new NovaInvalidInputError(`${what} is inconsistent`, issues));
  return ok(input as T);
}

function duplicates(values: string[], path: (i: number) => string, label: string): InputIssue[] {
  const seen = new Set<string>();
  const out: InputIssue[] = [];
  values.forEach((v, i) => {
    if (seen.has(v)) out.push({ path: path(i), message: `duplicate ${label} "${v}"` });
    seen.add(v);
  });
  return out;
}

/** Validates an adapter or service manifest (e.g. a parsed adapters/<x>/manifest.yaml). */
export function validateServiceManifest(input: unknown): Result<ServiceManifest, NovaInvalidInputError> {
  return check<ServiceManifest>("service manifest", compiled.service, input, (m) => {
    const ports = new Set(m.implements.map((p) => p.port));
    return [
      ...duplicates(m.implements.map((p) => p.port), (i) => `/implements/${i}/port`, "port"),
      ...duplicates(m.capabilities.map((c) => c.name), (i) => `/capabilities/${i}/name`, "capability"),
      ...duplicates(m.namespaces.map((n) => n.namespace), (i) => `/namespaces/${i}/namespace`, "namespace"),
      ...m.capabilities.flatMap((c, i) => {
        const port = c.name.split(".")[0]!;
        return ports.has(port)
          ? []
          : [{ path: `/capabilities/${i}/name`, message: `capability "${c.name}" belongs to port "${port}", which this manifest does not implement` }];
      }),
    ];
  });
}

/** Validates a package manifest (skill, plugin, MCP server, connector, theme, site API). */
export function validatePackageManifest(input: unknown): Result<PackageManifest, NovaInvalidInputError> {
  return check<PackageManifest>("package manifest", compiled.package, input, (m) =>
    duplicates(m.namespaceScope.map((n) => n.namespace), (i) => `/namespaceScope/${i}/namespace`, "namespace"),
  );
}

export interface SkillValidationOptions {
  /** The skill folder's name. The Agent Skills spec requires `name` to match it. */
  directoryName?: string;
}

/** Validates a skill: SKILL.md frontmatter (already parsed from YAML) plus Nova's permission manifest. */
export function validateSkillManifest(
  input: unknown,
  options: SkillValidationOptions = {},
): Result<SkillManifest, NovaInvalidInputError> {
  return check<SkillManifest>("skill manifest", compiled.skill, input, (m) => {
    const issues = duplicates(m.namespaceScope.map((n) => n.namespace), (i) => `/namespaceScope/${i}/namespace`, "namespace");
    if (options.directoryName !== undefined && m.frontmatter.name !== options.directoryName) {
      issues.push({
        path: "/frontmatter/name",
        message: `must match the skill's directory name "${options.directoryName}"`,
      });
    }
    return issues;
  });
}
