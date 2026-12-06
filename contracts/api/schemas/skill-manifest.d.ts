import type { NamespaceAccess, Permissions } from "./common.ts";
/** SKILL.md YAML frontmatter (Agent Skills specification). */
export interface SkillFrontmatter {
    /** 1-64 chars; lower-case a-z, 0-9 and hyphens; no leading, trailing or doubled hyphen. Must match the skill's parent directory name (checked by the validator, not expressible here). */
    name: string;
    /** What the skill does and when to use it. 1-1024 chars. */
    description: string;
    /** Licence name or a reference to a bundled licence file. */
    license?: string;
    /** Environment requirements, if any. 1-500 chars. */
    compatibility?: string;
    /** Client-defined properties: string keys to string values. */
    metadata?: Record<string, string>;
    /** Space-separated list of pre-approved tools (experimental in the spec). Nova treats it as a request, never as an approval: approval tiers still apply. */
    "allowed-tools"?: string;
    [key: string]: unknown;
}
/** A skill as Nova holds it: the standard SKILL.md frontmatter, unchanged, plus Nova's permission manifest kept beside it (SKILL.md stays the open standard; no proprietary Nova skill format). */
export interface SkillManifest {
    frontmatter: SkillFrontmatter;
    permissions: Permissions;
    /** Namespaces the skill is enabled in. Empty means none. */
    namespaceScope: NamespaceAccess[];
}
/** The JSON Schema (draft 2020-12) these types are generated from. */
export declare const skillManifestSchema: {
    readonly $schema: "https://json-schema.org/draft/2020-12/schema";
    readonly $id: "https://nova.invalid/contracts/schemas/skill-manifest.schema.json";
    readonly title: "SkillManifest";
    readonly description: "A skill as Nova holds it: the standard SKILL.md frontmatter, unchanged, plus Nova's permission manifest kept beside it (SKILL.md stays the open standard; no proprietary Nova skill format).";
    readonly $comment: "Frontmatter fields follow the Agent Skills specification, https://agentskills.io/specification (read 2026-12-05; the page shows no version or date). Required: name, description. Optional: license, compatibility, metadata, allowed-tools (experimental). The spec does not say whether other fields are allowed, so extra fields are accepted here and ignored by Nova.";
    readonly type: "object";
    readonly additionalProperties: false;
    readonly required: readonly ["frontmatter", "permissions", "namespaceScope"];
    readonly properties: {
        readonly frontmatter: {
            readonly $ref: "#/$defs/SkillFrontmatter";
        };
        readonly permissions: {
            readonly $ref: "common.schema.json#/$defs/Permissions";
        };
        readonly namespaceScope: {
            readonly description: "Namespaces the skill is enabled in. Empty means none.";
            readonly type: "array";
            readonly items: {
                readonly $ref: "common.schema.json#/$defs/NamespaceAccess";
            };
        };
    };
    readonly $defs: {
        readonly SkillFrontmatter: {
            readonly title: "SkillFrontmatter";
            readonly description: "SKILL.md YAML frontmatter (Agent Skills specification).";
            readonly type: "object";
            readonly required: readonly ["name", "description"];
            readonly properties: {
                readonly name: {
                    readonly description: "1-64 chars; lower-case a-z, 0-9 and hyphens; no leading, trailing or doubled hyphen. Must match the skill's parent directory name (checked by the validator, not expressible here).";
                    readonly type: "string";
                    readonly minLength: 1;
                    readonly maxLength: 64;
                    readonly pattern: "^[a-z0-9]+(-[a-z0-9]+)*$";
                };
                readonly description: {
                    readonly description: "What the skill does and when to use it. 1-1024 chars.";
                    readonly type: "string";
                    readonly minLength: 1;
                    readonly maxLength: 1024;
                };
                readonly license: {
                    readonly description: "Licence name or a reference to a bundled licence file.";
                    readonly type: "string";
                };
                readonly compatibility: {
                    readonly description: "Environment requirements, if any. 1-500 chars.";
                    readonly type: "string";
                    readonly minLength: 1;
                    readonly maxLength: 500;
                };
                readonly metadata: {
                    readonly description: "Client-defined properties: string keys to string values.";
                    readonly type: "object";
                    readonly additionalProperties: {
                        readonly type: "string";
                    };
                };
                readonly "allowed-tools": {
                    readonly description: "Space-separated list of pre-approved tools (experimental in the spec). Nova treats it as a request, never as an approval: approval tiers still apply.";
                    readonly type: "string";
                };
            };
        };
    };
};
