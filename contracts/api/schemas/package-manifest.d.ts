import type { EventDeclaration, Identifier, NamespaceAccess, Permissions, Semver, Timestamp } from "./common.ts";
/** Trust level of a source, highest first. 'first-party' is Nova's own; 'verified' is signed by a key Nova knows; 'community' is a known source without a known key; 'unverified' is anything else. 'verified' and 'first-party' are DERIVED at install time from a signature that verifies against a key Nova holds; a manifest's own claim is never trusted, and a manifest claiming either without a signature is rejected. */
export type TrustLevel = "first-party" | "verified" | "community" | "unverified";
/** Where the package came from and how far that source is trusted. */
export interface PackageSource {
    type: "nova-catalogue" | "mcp-registry" | "agentskills" | "apify" | "git" | "local";
    /** URL, registry id, or local path. */
    location: string;
    trust: TrustLevel;
}
/** Pin: the digest of the exact package contents that were audited. Install refuses contents that do not match. */
export interface PackageIntegrity {
    algorithm: "sha256";
    digest: string;
}
/** Detached signature over the integrity digest. */
export interface PackageSignature {
    algorithm: "ed25519";
    /** Fingerprint of the signing public key. */
    keyId: string;
    /** Base64 signature. */
    value: string;
    signedAt?: Timestamp;
}
/** A signed package, from any source. */
export interface SignedPackageManifest {
    /** Version of this manifest format. */
    manifestVersion: 1;
    id: Identifier;
    name: string;
    kind: "skill" | "plugin" | "mcp-server" | "connector" | "theme" | "site-api";
    version: Semver;
    description: string;
    /** SPDX id where one exists. */
    licence?: string;
    permissions: Permissions;
    /** Namespaces the package may be enabled in and reach. Empty means none. */
    namespaceScope: NamespaceAccess[];
    source: PackageSource;
    /** Pin: the digest of the exact package contents that were audited. Install refuses contents that do not match. */
    integrity: PackageIntegrity;
    signature: PackageSignature;
    /** Event types this package emits beyond the core ones in contracts/events/, each with the schema it ships. An event type with no registered schema is refused by the bus. */
    events?: EventDeclaration[];
}
/** An unsigned package: only from an external source (not the Nova catalogue) that claims no more than 'community' trust. */
export interface UnsignedPackageManifest {
    /** Version of this manifest format. */
    manifestVersion: 1;
    id: Identifier;
    name: string;
    kind: "skill" | "plugin" | "mcp-server" | "connector" | "theme" | "site-api";
    version: Semver;
    description: string;
    /** SPDX id where one exists. */
    licence?: string;
    permissions: Permissions;
    /** Namespaces the package may be enabled in and reach. Empty means none. */
    namespaceScope: NamespaceAccess[];
    source: {
        type: "mcp-registry" | "agentskills" | "apify" | "git" | "local";
        /** URL, registry id, or local path. */
        location: string;
        trust: "community" | "unverified";
    };
    /** Pin: the digest of the exact package contents that were audited. Install refuses contents that do not match. */
    integrity: PackageIntegrity;
    signature?: never;
    /** Event types this package emits beyond the core ones in contracts/events/, each with the schema it ships. An event type with no registered schema is refused by the bus. */
    events?: EventDeclaration[];
}
/** One package shape for everything installable (#47): skills, plugins, MCP servers, connectors, themes and generated site APIs. One installer, one permission model, one update path. */
export type PackageManifest = SignedPackageManifest | UnsignedPackageManifest;
/** The JSON Schema (draft 2020-12) these types are generated from. */
export declare const packageManifestSchema: {
    readonly $schema: "https://json-schema.org/draft/2020-12/schema";
    readonly $id: "https://nova.invalid/contracts/schemas/package-manifest.schema.json";
    readonly title: "PackageManifest";
    readonly description: "One package shape for everything installable (#47): skills, plugins, MCP servers, connectors, themes and generated site APIs. One installer, one permission model, one update path.";
    readonly type: "object";
    readonly additionalProperties: false;
    readonly required: readonly ["manifestVersion", "id", "name", "kind", "version", "description", "permissions", "namespaceScope", "source", "integrity"];
    readonly properties: {
        readonly manifestVersion: {
            readonly description: "Version of this manifest format.";
            readonly const: 1;
        };
        readonly id: {
            readonly $ref: "common.schema.json#/$defs/Identifier";
        };
        readonly name: {
            readonly type: "string";
            readonly minLength: 1;
            readonly maxLength: 128;
        };
        readonly kind: {
            readonly type: "string";
            readonly enum: readonly ["skill", "plugin", "mcp-server", "connector", "theme", "site-api"];
        };
        readonly version: {
            readonly $ref: "common.schema.json#/$defs/Semver";
        };
        readonly description: {
            readonly type: "string";
            readonly minLength: 1;
            readonly maxLength: 1024;
        };
        readonly licence: {
            readonly description: "SPDX id where one exists.";
            readonly type: "string";
            readonly minLength: 1;
            readonly maxLength: 128;
        };
        readonly permissions: {
            readonly $ref: "common.schema.json#/$defs/Permissions";
        };
        readonly namespaceScope: {
            readonly description: "Namespaces the package may be enabled in and reach. Empty means none.";
            readonly type: "array";
            readonly items: {
                readonly $ref: "common.schema.json#/$defs/NamespaceAccess";
            };
        };
        readonly source: {
            readonly $ref: "#/$defs/PackageSource";
        };
        readonly integrity: {
            readonly title: "PackageIntegrity";
            readonly description: "Pin: the digest of the exact package contents that were audited. Install refuses contents that do not match.";
            readonly type: "object";
            readonly additionalProperties: false;
            readonly required: readonly ["algorithm", "digest"];
            readonly properties: {
                readonly algorithm: {
                    readonly const: "sha256";
                };
                readonly digest: {
                    readonly type: "string";
                    readonly pattern: "^[0-9a-f]{64}$";
                };
            };
        };
        readonly signature: {
            readonly $ref: "#/$defs/PackageSignature";
        };
        readonly events: {
            readonly description: "Event types this package emits beyond the core ones in contracts/events/, each with the schema it ships. An event type with no registered schema is refused by the bus.";
            readonly type: "array";
            readonly items: {
                readonly $ref: "common.schema.json#/$defs/EventDeclaration";
            };
            readonly maxItems: 64;
            readonly uniqueItems: true;
        };
    };
    readonly $comment: "Signing rule. A package from the Nova catalogue, or one whose source claims 'verified' or 'first-party' trust, must carry a signature. Unsigned packages from other external sources ('community' / 'unverified' trust) are still accepted for now: whether stage-1 external sources may install unsigned is a pending owner decision (docs/spec/13-build-vs-integrate-map-v3.md, Marketplace #47). The schema only checks that a signature is present; the installer verifies it.";
    readonly oneOf: readonly [{
        readonly title: "SignedPackageManifest";
        readonly description: "A signed package, from any source.";
        readonly required: readonly ["signature"];
    }, {
        readonly title: "UnsignedPackageManifest";
        readonly description: "An unsigned package: only from an external source (not the Nova catalogue) that claims no more than 'community' trust.";
        readonly properties: {
            readonly signature: false;
            readonly source: {
                readonly properties: {
                    readonly type: {
                        readonly enum: readonly ["mcp-registry", "agentskills", "apify", "git", "local"];
                    };
                    readonly trust: {
                        readonly enum: readonly ["community", "unverified"];
                    };
                };
            };
        };
    }];
    readonly $defs: {
        readonly PackageSource: {
            readonly title: "PackageSource";
            readonly description: "Where the package came from and how far that source is trusted.";
            readonly type: "object";
            readonly additionalProperties: false;
            readonly required: readonly ["type", "location", "trust"];
            readonly properties: {
                readonly type: {
                    readonly type: "string";
                    readonly enum: readonly ["nova-catalogue", "mcp-registry", "agentskills", "apify", "git", "local"];
                };
                readonly location: {
                    readonly description: "URL, registry id, or local path.";
                    readonly type: "string";
                    readonly minLength: 1;
                    readonly maxLength: 2048;
                };
                readonly trust: {
                    readonly $ref: "#/$defs/TrustLevel";
                };
            };
        };
        readonly TrustLevel: {
            readonly title: "TrustLevel";
            readonly description: "Trust level of a source, highest first. 'first-party' is Nova's own; 'verified' is signed by a key Nova knows; 'community' is a known source without a known key; 'unverified' is anything else. 'verified' and 'first-party' are DERIVED at install time from a signature that verifies against a key Nova holds; a manifest's own claim is never trusted, and a manifest claiming either without a signature is rejected.";
            readonly type: "string";
            readonly enum: readonly ["first-party", "verified", "community", "unverified"];
        };
        readonly PackageSignature: {
            readonly title: "PackageSignature";
            readonly description: "Detached signature over the integrity digest.";
            readonly type: "object";
            readonly additionalProperties: false;
            readonly required: readonly ["algorithm", "keyId", "value"];
            readonly properties: {
                readonly algorithm: {
                    readonly type: "string";
                    readonly enum: readonly ["ed25519"];
                };
                readonly keyId: {
                    readonly description: "Fingerprint of the signing public key.";
                    readonly type: "string";
                    readonly minLength: 1;
                    readonly maxLength: 256;
                };
                readonly value: {
                    readonly description: "Base64 signature.";
                    readonly type: "string";
                    readonly pattern: "^[A-Za-z0-9+/]+={0,2}$";
                };
                readonly signedAt: {
                    readonly $ref: "common.schema.json#/$defs/Timestamp";
                };
            };
        };
    };
};
