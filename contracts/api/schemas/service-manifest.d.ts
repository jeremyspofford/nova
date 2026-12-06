import type { CapabilityId, EventDeclaration, Identifier, NamespaceAccess, Permissions, Semver } from "./common.ts";
/** The external service an adapter wraps. */
export interface UpstreamService {
    name: string;
    /** Upstream version the adapter was tested against. */
    version?: string;
    url?: string;
}
export interface PortImplementation {
    /** Port id, matching contracts/ports/<port>.port.ts, e.g. 'search'. */
    port: Identifier;
    contractVersion: Semver;
}
export type Capability = {
    name: CapabilityId;
    /** Whether the port marks this capability optional. */
    optional: false;
    supported: true;
    /** Known gap, in plain words. */
    note?: string;
} | {
    name: CapabilityId;
    /** Whether the port marks this capability optional. */
    optional: true;
    supported: boolean;
    /** Known gap, in plain words. */
    note?: string;
};
export interface HealthCheck {
    /** Health endpoint: an absolute http(s) URL or a path on the service's own base URL, e.g. '/healthz'. */
    endpoint: string;
    intervalSeconds?: number;
    timeoutMs?: number;
}
/** An adapter: names the upstream service it wraps and implements at least one port. */
export interface AdapterManifest {
    /** Version of this manifest format. */
    manifestVersion: 1;
    id: Identifier;
    /** Human name, e.g. 'SearXNG search'. */
    name: string;
    /** 'adapter' wraps one external service behind a port; 'service' is one of Nova's own deployables (service-manager, gateway, site-adapter-factory). */
    kind: "adapter";
    /** This adapter or service's own version. */
    version: Semver;
    /** Licence of the wrapped service (SPDX id where one exists, e.g. 'AGPL-3.0-only'). */
    licence: string;
    /** The external service an adapter wraps. */
    upstream: UpstreamService;
    /** The ports implemented and the contract version of each (rule 4). */
    implements: [PortImplementation, ...PortImplementation[]];
    /** Capabilities the ports define, and whether this implementation supports each. A required capability must be supported; an optional one may be absent, and core degrades gracefully. */
    capabilities: Capability[];
    permissions: Permissions;
    /** Namespaces this service may reach. Empty means none. */
    namespaces: NamespaceAccess[];
    /** Event types this adapter or service emits beyond the core ones in contracts/events/, each with the schema it ships. An event type with no registered schema is refused by the bus. */
    events?: EventDeclaration[];
    health: HealthCheck;
}
/** One of Nova's own deployables. */
export interface NovaServiceManifest {
    /** Version of this manifest format. */
    manifestVersion: 1;
    id: Identifier;
    /** Human name, e.g. 'SearXNG search'. */
    name: string;
    /** 'adapter' wraps one external service behind a port; 'service' is one of Nova's own deployables (service-manager, gateway, site-adapter-factory). */
    kind: "service";
    /** This adapter or service's own version. */
    version: Semver;
    /** Licence of the wrapped service (SPDX id where one exists, e.g. 'AGPL-3.0-only'). */
    licence: string;
    /** The external service an adapter wraps. */
    upstream?: UpstreamService;
    /** The ports implemented and the contract version of each (rule 4). */
    implements: PortImplementation[];
    /** Capabilities the ports define, and whether this implementation supports each. A required capability must be supported; an optional one may be absent, and core degrades gracefully. */
    capabilities: Capability[];
    permissions: Permissions;
    /** Namespaces this service may reach. Empty means none. */
    namespaces: NamespaceAccess[];
    /** Event types this adapter or service emits beyond the core ones in contracts/events/, each with the schema it ships. An event type with no registered schema is refused by the bus. */
    events?: EventDeclaration[];
    health: HealthCheck;
}
/** The manifest every adapter and Nova service ships (rule 3, docs/architecture/14-repo-structure-and-contracts.md). No manifest, no install. The Service Manager and MCP gateway read only manifests and ports. */
export type ServiceManifest = AdapterManifest | NovaServiceManifest;
/** The JSON Schema (draft 2020-12) these types are generated from. */
export declare const serviceManifestSchema: {
    readonly $schema: "https://json-schema.org/draft/2020-12/schema";
    readonly $id: "https://nova.invalid/contracts/schemas/service-manifest.schema.json";
    readonly title: "ServiceManifest";
    readonly description: "The manifest every adapter and Nova service ships (rule 3, docs/architecture/14-repo-structure-and-contracts.md). No manifest, no install. The Service Manager and MCP gateway read only manifests and ports.";
    readonly type: "object";
    readonly additionalProperties: false;
    readonly required: readonly ["manifestVersion", "id", "name", "kind", "version", "licence", "implements", "capabilities", "permissions", "namespaces", "health"];
    readonly properties: {
        readonly manifestVersion: {
            readonly description: "Version of this manifest format.";
            readonly const: 1;
        };
        readonly id: {
            readonly $ref: "common.schema.json#/$defs/Identifier";
        };
        readonly name: {
            readonly description: "Human name, e.g. 'SearXNG search'.";
            readonly type: "string";
            readonly minLength: 1;
            readonly maxLength: 128;
        };
        readonly kind: {
            readonly description: "'adapter' wraps one external service behind a port; 'service' is one of Nova's own deployables (service-manager, gateway, site-adapter-factory).";
            readonly type: "string";
            readonly enum: readonly ["adapter", "service"];
        };
        readonly version: {
            readonly description: "This adapter or service's own version.";
            readonly $ref: "common.schema.json#/$defs/Semver";
        };
        readonly licence: {
            readonly description: "Licence of the wrapped service (SPDX id where one exists, e.g. 'AGPL-3.0-only').";
            readonly type: "string";
            readonly minLength: 1;
            readonly maxLength: 128;
        };
        readonly upstream: {
            readonly title: "UpstreamService";
            readonly description: "The external service an adapter wraps.";
            readonly type: "object";
            readonly additionalProperties: false;
            readonly required: readonly ["name"];
            readonly properties: {
                readonly name: {
                    readonly type: "string";
                    readonly minLength: 1;
                    readonly maxLength: 128;
                };
                readonly version: {
                    readonly description: "Upstream version the adapter was tested against.";
                    readonly type: "string";
                    readonly minLength: 1;
                    readonly maxLength: 64;
                };
                readonly url: {
                    readonly type: "string";
                    readonly format: "uri";
                };
            };
        };
        readonly implements: {
            readonly description: "The ports implemented and the contract version of each (rule 4).";
            readonly type: "array";
            readonly items: {
                readonly $ref: "#/$defs/PortImplementation";
            };
        };
        readonly capabilities: {
            readonly description: "Capabilities the ports define, and whether this implementation supports each. A required capability must be supported; an optional one may be absent, and core degrades gracefully.";
            readonly type: "array";
            readonly items: {
                readonly $ref: "#/$defs/Capability";
            };
        };
        readonly permissions: {
            readonly $ref: "common.schema.json#/$defs/Permissions";
        };
        readonly namespaces: {
            readonly description: "Namespaces this service may reach. Empty means none.";
            readonly type: "array";
            readonly items: {
                readonly $ref: "common.schema.json#/$defs/NamespaceAccess";
            };
        };
        readonly events: {
            readonly description: "Event types this adapter or service emits beyond the core ones in contracts/events/, each with the schema it ships. An event type with no registered schema is refused by the bus.";
            readonly type: "array";
            readonly items: {
                readonly $ref: "common.schema.json#/$defs/EventDeclaration";
            };
            readonly maxItems: 64;
            readonly uniqueItems: true;
        };
        readonly health: {
            readonly title: "HealthCheck";
            readonly type: "object";
            readonly additionalProperties: false;
            readonly required: readonly ["endpoint"];
            readonly properties: {
                readonly endpoint: {
                    readonly description: "Health endpoint: an absolute http(s) URL or a path on the service's own base URL, e.g. '/healthz'.";
                    readonly type: "string";
                    readonly pattern: "^(/|https?://)";
                };
                readonly intervalSeconds: {
                    readonly type: "integer";
                    readonly minimum: 1;
                };
                readonly timeoutMs: {
                    readonly type: "integer";
                    readonly minimum: 1;
                };
            };
        };
    };
    readonly oneOf: readonly [{
        readonly title: "AdapterManifest";
        readonly description: "An adapter: names the upstream service it wraps and implements at least one port.";
        readonly required: readonly ["upstream"];
        readonly properties: {
            readonly kind: {
                readonly const: "adapter";
            };
            readonly implements: {
                readonly minItems: 1;
            };
        };
    }, {
        readonly title: "NovaServiceManifest";
        readonly description: "One of Nova's own deployables.";
        readonly properties: {
            readonly kind: {
                readonly const: "service";
            };
        };
    }];
    readonly $defs: {
        readonly PortImplementation: {
            readonly title: "PortImplementation";
            readonly type: "object";
            readonly additionalProperties: false;
            readonly required: readonly ["port", "contractVersion"];
            readonly properties: {
                readonly port: {
                    readonly description: "Port id, matching contracts/ports/<port>.port.ts, e.g. 'search'.";
                    readonly $ref: "common.schema.json#/$defs/Identifier";
                };
                readonly contractVersion: {
                    readonly $ref: "common.schema.json#/$defs/Semver";
                };
            };
        };
        readonly Capability: {
            readonly title: "Capability";
            readonly type: "object";
            readonly additionalProperties: false;
            readonly required: readonly ["name", "optional", "supported"];
            readonly properties: {
                readonly name: {
                    readonly $ref: "common.schema.json#/$defs/CapabilityId";
                };
                readonly optional: {
                    readonly description: "Whether the port marks this capability optional.";
                    readonly type: "boolean";
                };
                readonly supported: {
                    readonly type: "boolean";
                };
                readonly note: {
                    readonly description: "Known gap, in plain words.";
                    readonly type: "string";
                    readonly maxLength: 512;
                };
            };
            readonly oneOf: readonly [{
                readonly description: "A capability the port requires: always supported.";
                readonly properties: {
                    readonly optional: {
                        readonly const: false;
                    };
                    readonly supported: {
                        readonly const: true;
                    };
                };
            }, {
                readonly description: "An optional capability: supported or not.";
                readonly properties: {
                    readonly optional: {
                        readonly const: true;
                    };
                };
            }];
        };
    };
};
