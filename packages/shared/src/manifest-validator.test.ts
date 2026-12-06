import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { NovaInvalidInputError } from "@nova/contracts/errors/errors";
import { validatePackageManifest, validateServiceManifest, validateSkillManifest } from "./manifest-validator.ts";

const FIXTURES = join(import.meta.dirname, "../../../tests/fixtures/contracts");
const load = (rel: string): Record<string, unknown> =>
  JSON.parse(readFileSync(join(FIXTURES, rel), "utf8")) as Record<string, unknown>;

/** Deep copy of a fixture with `edit` applied. */
function variant(rel: string, edit: (m: any) => void): unknown {
  const m = structuredClone(load(rel));
  edit(m);
  return m;
}

function issues(result: { ok: boolean; error?: NovaInvalidInputError }): { path: string; message: string }[] {
  expect(result.ok).toBe(false);
  expect(result.error).toBeInstanceOf(NovaInvalidInputError);
  return result.error!.issues;
}

const SEARXNG = "valid/service-manifest.search-searxng.json";
const PACKAGE = "valid/package-manifest.skill-morning-briefing.json";
const SKILL = "valid/skill-manifest.morning-briefing.json";

describe("validateServiceManifest", () => {
  it.each([SEARXNG, "valid/service-manifest.service-manager.json"])("accepts %s", (rel) => {
    const r = validateServiceManifest(load(rel));
    expect(r.ok ? [] : r.error.issues).toEqual([]);
    expect(r.ok && r.value.id).toBe(load(rel)["id"]);
  });

  it("rejects a manifest with no permissions block (no manifest, no install)", () => {
    const found = issues(validateServiceManifest(load("invalid/service-manifest.no-permissions.json")));
    expect(found).toContainEqual({ path: "", message: "must have required property 'permissions'" });
  });

  it("rejects secret values inside a manifest; only references are allowed", () => {
    const found = issues(validateServiceManifest(load("invalid/service-manifest.secret-value-inline.json")));
    expect(found).toContainEqual({ path: "/permissions/secrets", message: 'must NOT have additional properties ("values")' });
    // The error must not echo the secret back.
    expect(JSON.stringify(found)).not.toContain("tvly-0123456789abcdef");
  });

  it.each<[string, (m: any) => void, string]>([
    ["an adapter that implements no port", (m) => (m.implements = []), "/implements"],
    ["an adapter with no upstream", (m) => delete m.upstream, ""],
    ["a non-semver version", (m) => (m.version = "1.0"), "/version"],
    ["a non-semver contract version", (m) => (m.implements[0].contractVersion = "v1"), "/implements/0/contractVersion"],
    ["an upper-case id", (m) => (m.id = "Search-SearXNG"), "/id"],
    ["an unknown kind", (m) => (m.kind = "plugin"), "/kind"],
    ["an unknown manifest format version", (m) => (m.manifestVersion = 2), "/manifestVersion"],
    ["an unsupported required capability", (m) => (m.capabilities[0].supported = false), "/capabilities/0/supported"],
    ["a bad namespace", (m) => (m.namespaces[0].namespace = "Personal Stuff"), "/namespaces/0/namespace"],
    ["an unknown namespace mode", (m) => (m.namespaces[0].mode = "admin"), "/namespaces/0/mode"],
    ["a health endpoint that is neither a path nor a URL", (m) => (m.health.endpoint = "healthz"), "/health/endpoint"],
    ["an egress entry with a scheme", (m) => (m.permissions.network.egress = ["https://example.com"]), "/permissions/network/egress/0"],
    ["an unknown top-level field", (m) => (m.autoUpdate = true), ""],
  ])("rejects %s", (_name, edit, path) => {
    const found = issues(validateServiceManifest(variant(SEARXNG, edit)));
    expect(found.map((i) => i.path)).toContain(path);
  });

  it.each<[string, (m: any) => void, string, string]>([
    ["a duplicate port", (m) => m.implements.push({ port: "search", contractVersion: "1.0.0" }), "/implements/1/port", 'duplicate port "search"'],
    ["a duplicate capability", (m) => m.capabilities.push({ name: "search.search", optional: false, supported: true }), "/capabilities/2/name", 'duplicate capability "search.search"'],
    ["a duplicate namespace", (m) => m.namespaces.push({ namespace: "personal", mode: "read-write" }), "/namespaces/2/namespace", 'duplicate namespace "personal"'],
    ["a capability of a port it does not implement", (m) => m.capabilities.push({ name: "browser.navigate", optional: true, supported: true }), "/capabilities/2/name", 'capability "browser.navigate" belongs to port "browser", which this manifest does not implement'],
  ])("rejects %s (semantic check)", (_name, edit, path, message) => {
    expect(issues(validateServiceManifest(variant(SEARXNG, edit)))).toEqual([{ path, message }]);
  });

  it("reports every problem, not just the first", () => {
    const found = issues(validateServiceManifest(variant(SEARXNG, (m) => { m.version = "x"; m.id = "X"; })));
    expect(found.map((i) => i.path).sort()).toEqual(["/id", "/version"]);
  });

  it.each([null, "manifest", 42, []])("rejects a non-object input: %j", (input) => {
    expect(validateServiceManifest(input).ok).toBe(false);
  });
});

describe("validatePackageManifest", () => {
  it("accepts a signed, pinned skill package", () => {
    const r = validatePackageManifest(load(PACKAGE));
    expect(r.ok ? [] : r.error.issues).toEqual([]);
  });

  // Unsigned external sources stay installable for now (pending owner
  // decision); integrity is required either way.
  it.each(["community", "unverified"])("accepts an unsigned package from an external source with %s trust", (trust) => {
    const r = validatePackageManifest(variant(PACKAGE, (m) => { delete m.signature; m.source.trust = trust; }));
    expect(r.ok ? [] : r.error.issues).toEqual([]);
  });

  it.each<[string, (m: any) => void]>([
    ["from the Nova catalogue", (m) => (m.source = { type: "nova-catalogue", location: "nova:morning-briefing", trust: "community" })],
    ["claiming verified trust", (m) => (m.source.trust = "verified")],
    ["claiming first-party trust", (m) => (m.source.trust = "first-party")],
  ])("rejects an unsigned package %s", (_name, edit) => {
    const found = issues(validatePackageManifest(variant(PACKAGE, (m) => { edit(m); delete m.signature; })));
    expect(found).toContainEqual({ path: "", message: "must have required property 'signature'" });
  });

  it.each<[string, (m: any) => void]>([
    ["from the Nova catalogue", (m) => (m.source = { type: "nova-catalogue", location: "nova:morning-briefing", trust: "verified" })],
    ["claiming verified trust", (m) => (m.source.trust = "verified")],
  ])("accepts a signed package %s", (_name, edit) => {
    const r = validatePackageManifest(variant(PACKAGE, edit));
    expect(r.ok ? [] : r.error.issues).toEqual([]);
  });

  it("rejects a package with no integrity pin", () => {
    const found = issues(validatePackageManifest(load("invalid/package-manifest.unpinned.json")));
    expect(found).toContainEqual({ path: "", message: "must have required property 'integrity'" });
  });

  it.each<[string, (m: any) => void, string]>([
    ["an unknown kind", (m) => (m.kind = "extension"), "/kind"],
    ["an unknown trust level", (m) => (m.source.trust = "trusted"), "/source/trust"],
    ["an unknown source type", (m) => (m.source.type = "npm"), "/source/type"],
    ["a short digest", (m) => (m.integrity.digest = "abc"), "/integrity/digest"],
    ["a non-sha256 pin", (m) => (m.integrity.algorithm = "md5"), "/integrity/algorithm"],
    ["a signature that is not base64", (m) => (m.signature.value = "not base64!"), "/signature/value"],
    ["a bad signedAt time", (m) => (m.signature.signedAt = "yesterday"), "/signature/signedAt"],
  ])("rejects %s", (_name, edit, path) => {
    expect(issues(validatePackageManifest(variant(PACKAGE, edit))).map((i) => i.path)).toContain(path);
  });

  it("rejects a duplicate namespace (semantic check)", () => {
    const found = issues(validatePackageManifest(variant(PACKAGE, (m) => m.namespaceScope.push({ namespace: "personal", mode: "read" }))));
    expect(found).toEqual([{ path: "/namespaceScope/1/namespace", message: 'duplicate namespace "personal"' }]);
  });
});

describe("validateSkillManifest", () => {
  it("accepts a skill with every standard frontmatter field", () => {
    const r = validateSkillManifest(load(SKILL), { directoryName: "morning-briefing" });
    expect(r.ok ? [] : r.error.issues).toEqual([]);
  });

  it("accepts frontmatter fields outside the standard (the spec does not forbid them)", () => {
    expect(validateSkillManifest(variant(SKILL, (m) => (m.frontmatter["argument-hint"] = "[city]"))).ok).toBe(true);
  });

  it("rejects a name that breaks the Agent Skills naming rules", () => {
    const found = issues(validateSkillManifest(load("invalid/skill-manifest.bad-name.json")));
    expect(found.map((i) => i.path)).toEqual(["/frontmatter/name"]);
  });

  it.each([
    ["-leading", "leading hyphen"],
    ["trailing-", "trailing hyphen"],
    ["double--hyphen", "consecutive hyphens"],
    ["UPPER", "upper case"],
    ["a".repeat(65), "65 characters"],
  ])("rejects the name %j (%s)", (name) => {
    const found = issues(validateSkillManifest(variant(SKILL, (m) => (m.frontmatter.name = name))));
    expect(found.map((i) => i.path)).toContain("/frontmatter/name");
  });

  it.each<[string, (m: any) => void, string]>([
    ["no description", (m) => delete m.frontmatter.description, "/frontmatter"],
    ["an empty description", (m) => (m.frontmatter.description = ""), "/frontmatter/description"],
    ["a description over 1024 characters", (m) => (m.frontmatter.description = "x".repeat(1025)), "/frontmatter/description"],
    ["compatibility over 500 characters", (m) => (m.frontmatter.compatibility = "x".repeat(501)), "/frontmatter/compatibility"],
    ["non-string metadata values", (m) => (m.frontmatter.metadata = { version: 2 }), "/frontmatter/metadata/version"],
    ["allowed-tools as a list", (m) => (m.frontmatter["allowed-tools"] = ["Read"]), "/frontmatter/allowed-tools"],
    ["no permission manifest", (m) => delete m.permissions, ""],
  ])("rejects %s", (_name, edit, path) => {
    expect(issues(validateSkillManifest(variant(SKILL, edit))).map((i) => i.path)).toContain(path);
  });

  it("rejects a name that does not match the skill's directory", () => {
    const found = issues(validateSkillManifest(load(SKILL), { directoryName: "briefing" }));
    expect(found).toEqual([{ path: "/frontmatter/name", message: 'must match the skill\'s directory name "briefing"' }]);
  });
});
