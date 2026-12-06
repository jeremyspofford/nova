/** Isolation boundary for memory, accounts and files. Lower-case path segments separated by '/', e.g. 'personal', 'vividcloud', 'client/acme'. Content in one namespace never mixes with another. */
export type Namespace = string;
/** Approval tier, 0 (lowest risk) to 3 (highest risk). The rulebook for autonomous action; what each tier allows is policy in core/approvals, not part of this contract. */
export type ApprovalTier = 0 | 1 | 2 | 3;
/** A semantic version, MAJOR.MINOR.PATCH with optional pre-release and build metadata. */
export type Semver = string;
/** A stable machine id: lower-case letters, digits and single hyphens, e.g. 'search-searxng'. */
export type Identifier = string;
/** An optional port capability, '<port>.<capability>', e.g. 'search.extract'. */
export type CapabilityId = string;
/** An event-bus event type, '<family>.<event>', lower-case, hyphens inside words, e.g. 'agent.spawned'. */
export type EventType = string;
/** An event type an adapter, service or package emits, and the JSON Schema of the whole event that ships with it. The installer registers the schema with the bus's event validator; the bus refuses any event whose type has no registered schema (ADR 0001). The schema must compose the envelope and close its payload: identifiers, never the owner's text. */
export interface EventDeclaration {
    type: EventType;
    /** Path of the event's schema file inside the package, e.g. 'events/sync-done.schema.json'. Relative, no '.' or '..' segments. */
    schema: string;
}
/** An RFC 3339 date-time with an explicit offset, e.g. '2026-12-05T14:03:00Z'. */
export type Timestamp = string;
/** Who did something: the owner, an agent, a device, or a service. */
export interface Actor {
    kind: "owner" | "agent" | "device" | "service";
    id: string;
}
/** The origin: what kind of thing produced it, plus an opaque reference into that thing (a journal entry id, a URL, a file path, a connector item id). */
export interface ProvenanceSource {
    kind: "conversation" | "journal" | "document" | "web" | "connector" | "capture" | "import" | "agent-run" | "owner-edit";
    ref: string;
}
/** Where and when a piece of information came from. Carried by every memory record. */
export interface Provenance {
    /** The origin: what kind of thing produced it, plus an opaque reference into that thing (a journal entry id, a URL, a file path, a connector item id). */
    source: ProvenanceSource;
    /** When Nova recorded it. */
    createdAt: Timestamp;
    /** When the fact was observed or true in the world, if different from createdAt (e.g. an email sent last year, ingested today). */
    observedAt?: Timestamp;
    namespace: Namespace;
    author: Actor;
    /** The agent (seat) that wrote it, when an agent did. */
    agentId?: string;
    /** The machine it was written on. */
    deviceId?: string;
    /** The run that produced it, when a background agent did. */
    runId?: string;
}
export interface FilePermissions {
    /** Path globs it may read. */
    read: string[];
    /** Path globs it may write. */
    write: string[];
}
export interface NetworkPermissions {
    /** Hosts it may connect to, as 'host' or 'host:port'; a leading '*.' matches subdomains. */
    egress: string[];
}
export interface SecretPermissions {
    /** Secret references it may ask the secrets broker for, as '<service>/<name>' (e.g. 'tavily/api-key', 'smtp/main.password'). References only; values never appear in a manifest. The pattern only enforces the shape of a reference (lower case, a '/', no '_' or spaces), which rejects many pasted credentials; it cannot recognise a credential that happens to have that shape, so it is not a secret detector. */
    scope: string[];
}
/** What an installed thing may touch. Default deny: every list is required, and an empty list means none. */
export interface Permissions {
    files: FilePermissions;
    network: NetworkPermissions;
    secrets: SecretPermissions;
}
/** One namespace a service or package may reach, and how. */
export interface NamespaceAccess {
    namespace: Namespace;
    mode: "read" | "read-write";
}
export type HealthStatus = "healthy" | "degraded" | "unhealthy" | "unknown";
/** Result of a health check. Every port has health(): Promise<ServiceHealth>. */
export interface ServiceHealth {
    status: HealthStatus;
    checkedAt: Timestamp;
    latencyMs?: number;
    /** Plain-words reason when not healthy. Never contains secrets. */
    message?: string;
    /** Optional capabilities that are currently unavailable, so core can degrade gracefully. */
    missingCapabilities?: CapabilityId[];
}
/** Money a unit of work may spend, in integer US cents. A child can never be given more than its parent has left. */
export interface BudgetEnvelope {
    limitCents: number;
    spentCents: number;
    /** Wall-clock cap, if any. */
    maxDurationSeconds?: number;
}
/** The JSON Schema (draft 2020-12) these types are generated from. */
export declare const commonSchema: {
    readonly $schema: "https://json-schema.org/draft/2020-12/schema";
    readonly $id: "https://nova.invalid/contracts/schemas/common.schema.json";
    readonly title: "Common";
    readonly description: "Primitives shared by every Nova contract: namespaces, approval tiers, provenance, permissions, service health. Referenced by the other schemas; not a document type on its own.";
    readonly $comment: "The $id host uses the reserved .invalid TLD (RFC 2606) on purpose: schema ids are identifiers, never fetched.";
    readonly type: "object";
    readonly additionalProperties: false;
    readonly $defs: {
        readonly Namespace: {
            readonly title: "Namespace";
            readonly description: "Isolation boundary for memory, accounts and files. Lower-case path segments separated by '/', e.g. 'personal', 'vividcloud', 'client/acme'. Content in one namespace never mixes with another.";
            readonly type: "string";
            readonly minLength: 1;
            readonly maxLength: 128;
            readonly pattern: "^[a-z0-9]+(-[a-z0-9]+)*(/[a-z0-9]+(-[a-z0-9]+)*)*$";
        };
        readonly ApprovalTier: {
            readonly title: "ApprovalTier";
            readonly description: "Approval tier, 0 (lowest risk) to 3 (highest risk). The rulebook for autonomous action; what each tier allows is policy in core/approvals, not part of this contract.";
            readonly type: "integer";
            readonly enum: readonly [0, 1, 2, 3];
        };
        readonly Semver: {
            readonly title: "Semver";
            readonly description: "A semantic version, MAJOR.MINOR.PATCH with optional pre-release and build metadata.";
            readonly type: "string";
            readonly pattern: "^(0|[1-9]\\d*)\\.(0|[1-9]\\d*)\\.(0|[1-9]\\d*)(-[0-9A-Za-z.-]+)?(\\+[0-9A-Za-z.-]+)?$";
        };
        readonly Identifier: {
            readonly title: "Identifier";
            readonly description: "A stable machine id: lower-case letters, digits and single hyphens, e.g. 'search-searxng'.";
            readonly type: "string";
            readonly minLength: 1;
            readonly maxLength: 64;
            readonly pattern: "^[a-z0-9]+(-[a-z0-9]+)*$";
        };
        readonly CapabilityId: {
            readonly title: "CapabilityId";
            readonly description: "An optional port capability, '<port>.<capability>', e.g. 'search.extract'.";
            readonly type: "string";
            readonly minLength: 3;
            readonly maxLength: 128;
            readonly pattern: "^[a-z0-9]+(-[a-z0-9]+)*\\.[a-z0-9]+(-[a-z0-9]+)*$";
        };
        readonly EventType: {
            readonly title: "EventType";
            readonly description: "An event-bus event type, '<family>.<event>', lower-case, hyphens inside words, e.g. 'agent.spawned'.";
            readonly type: "string";
            readonly minLength: 3;
            readonly maxLength: 64;
            readonly pattern: "^[a-z]+(-[a-z]+)*(\\.[a-z]+(-[a-z]+)*)+$";
        };
        readonly EventDeclaration: {
            readonly title: "EventDeclaration";
            readonly description: "An event type an adapter, service or package emits, and the JSON Schema of the whole event that ships with it. The installer registers the schema with the bus's event validator; the bus refuses any event whose type has no registered schema (ADR 0001). The schema must compose the envelope and close its payload: identifiers, never the owner's text.";
            readonly type: "object";
            readonly additionalProperties: false;
            readonly required: readonly ["type", "schema"];
            readonly properties: {
                readonly type: {
                    readonly $ref: "#/$defs/EventType";
                };
                readonly schema: {
                    readonly description: "Path of the event's schema file inside the package, e.g. 'events/sync-done.schema.json'. Relative, no '.' or '..' segments.";
                    readonly type: "string";
                    readonly minLength: 13;
                    readonly maxLength: 256;
                    readonly pattern: "^[A-Za-z0-9_-]+(/[A-Za-z0-9_-]+)*\\.schema\\.json$";
                };
            };
        };
        readonly Timestamp: {
            readonly title: "Timestamp";
            readonly description: "An RFC 3339 date-time with an explicit offset, e.g. '2026-12-05T14:03:00Z'.";
            readonly type: "string";
            readonly format: "date-time";
        };
        readonly Actor: {
            readonly title: "Actor";
            readonly description: "Who did something: the owner, an agent, a device, or a service.";
            readonly type: "object";
            readonly additionalProperties: false;
            readonly required: readonly ["kind", "id"];
            readonly properties: {
                readonly kind: {
                    readonly type: "string";
                    readonly enum: readonly ["owner", "agent", "device", "service"];
                };
                readonly id: {
                    readonly type: "string";
                    readonly minLength: 1;
                    readonly maxLength: 256;
                };
            };
        };
        readonly Provenance: {
            readonly title: "Provenance";
            readonly description: "Where and when a piece of information came from. Carried by every memory record.";
            readonly type: "object";
            readonly additionalProperties: false;
            readonly required: readonly ["source", "createdAt", "namespace", "author"];
            readonly properties: {
                readonly source: {
                    readonly title: "ProvenanceSource";
                    readonly description: "The origin: what kind of thing produced it, plus an opaque reference into that thing (a journal entry id, a URL, a file path, a connector item id).";
                    readonly type: "object";
                    readonly additionalProperties: false;
                    readonly required: readonly ["kind", "ref"];
                    readonly properties: {
                        readonly kind: {
                            readonly type: "string";
                            readonly enum: readonly ["conversation", "journal", "document", "web", "connector", "capture", "import", "agent-run", "owner-edit"];
                        };
                        readonly ref: {
                            readonly type: "string";
                            readonly minLength: 1;
                            readonly maxLength: 2048;
                        };
                    };
                };
                readonly createdAt: {
                    readonly description: "When Nova recorded it.";
                    readonly $ref: "#/$defs/Timestamp";
                };
                readonly observedAt: {
                    readonly description: "When the fact was observed or true in the world, if different from createdAt (e.g. an email sent last year, ingested today).";
                    readonly $ref: "#/$defs/Timestamp";
                };
                readonly namespace: {
                    readonly $ref: "#/$defs/Namespace";
                };
                readonly author: {
                    readonly $ref: "#/$defs/Actor";
                };
                readonly agentId: {
                    readonly description: "The agent (seat) that wrote it, when an agent did.";
                    readonly type: "string";
                    readonly minLength: 1;
                    readonly maxLength: 256;
                };
                readonly deviceId: {
                    readonly description: "The machine it was written on.";
                    readonly type: "string";
                    readonly minLength: 1;
                    readonly maxLength: 256;
                };
                readonly runId: {
                    readonly description: "The run that produced it, when a background agent did.";
                    readonly type: "string";
                    readonly minLength: 1;
                    readonly maxLength: 128;
                };
            };
        };
        readonly Permissions: {
            readonly title: "Permissions";
            readonly description: "What an installed thing may touch. Default deny: every list is required, and an empty list means none.";
            readonly type: "object";
            readonly additionalProperties: false;
            readonly required: readonly ["files", "network", "secrets"];
            readonly properties: {
                readonly files: {
                    readonly title: "FilePermissions";
                    readonly type: "object";
                    readonly additionalProperties: false;
                    readonly required: readonly ["read", "write"];
                    readonly properties: {
                        readonly read: {
                            readonly description: "Path globs it may read.";
                            readonly type: "array";
                            readonly items: {
                                readonly type: "string";
                                readonly minLength: 1;
                            };
                            readonly uniqueItems: true;
                        };
                        readonly write: {
                            readonly description: "Path globs it may write.";
                            readonly type: "array";
                            readonly items: {
                                readonly type: "string";
                                readonly minLength: 1;
                            };
                            readonly uniqueItems: true;
                        };
                    };
                };
                readonly network: {
                    readonly title: "NetworkPermissions";
                    readonly type: "object";
                    readonly additionalProperties: false;
                    readonly required: readonly ["egress"];
                    readonly properties: {
                        readonly egress: {
                            readonly description: "Hosts it may connect to, as 'host' or 'host:port'; a leading '*.' matches subdomains.";
                            readonly type: "array";
                            readonly items: {
                                readonly type: "string";
                                readonly minLength: 1;
                                readonly pattern: "^(\\*\\.)?[A-Za-z0-9.-]+(:[0-9]{1,5})?$";
                            };
                            readonly uniqueItems: true;
                        };
                    };
                };
                readonly secrets: {
                    readonly title: "SecretPermissions";
                    readonly type: "object";
                    readonly additionalProperties: false;
                    readonly required: readonly ["scope"];
                    readonly properties: {
                        readonly scope: {
                            readonly description: "Secret references it may ask the secrets broker for, as '<service>/<name>' (e.g. 'tavily/api-key', 'smtp/main.password'). References only; values never appear in a manifest. The pattern only enforces the shape of a reference (lower case, a '/', no '_' or spaces), which rejects many pasted credentials; it cannot recognise a credential that happens to have that shape, so it is not a secret detector.";
                            readonly type: "array";
                            readonly items: {
                                readonly type: "string";
                                readonly minLength: 3;
                                readonly maxLength: 128;
                                readonly pattern: "^[a-z0-9]+(-[a-z0-9]+)*(/[a-z0-9]+([._-][a-z0-9]+)*)+$";
                            };
                            readonly uniqueItems: true;
                        };
                    };
                };
            };
        };
        readonly NamespaceAccess: {
            readonly title: "NamespaceAccess";
            readonly description: "One namespace a service or package may reach, and how.";
            readonly type: "object";
            readonly additionalProperties: false;
            readonly required: readonly ["namespace", "mode"];
            readonly properties: {
                readonly namespace: {
                    readonly $ref: "#/$defs/Namespace";
                };
                readonly mode: {
                    readonly type: "string";
                    readonly enum: readonly ["read", "read-write"];
                };
            };
        };
        readonly HealthStatus: {
            readonly title: "HealthStatus";
            readonly type: "string";
            readonly enum: readonly ["healthy", "degraded", "unhealthy", "unknown"];
        };
        readonly ServiceHealth: {
            readonly title: "ServiceHealth";
            readonly description: "Result of a health check. Every port has health(): Promise<ServiceHealth>.";
            readonly type: "object";
            readonly additionalProperties: false;
            readonly required: readonly ["status", "checkedAt"];
            readonly properties: {
                readonly status: {
                    readonly $ref: "#/$defs/HealthStatus";
                };
                readonly checkedAt: {
                    readonly $ref: "#/$defs/Timestamp";
                };
                readonly latencyMs: {
                    readonly type: "number";
                    readonly minimum: 0;
                };
                readonly message: {
                    readonly description: "Plain-words reason when not healthy. Never contains secrets.";
                    readonly type: "string";
                    readonly maxLength: 1024;
                };
                readonly missingCapabilities: {
                    readonly description: "Optional capabilities that are currently unavailable, so core can degrade gracefully.";
                    readonly type: "array";
                    readonly items: {
                        readonly $ref: "#/$defs/CapabilityId";
                    };
                    readonly maxItems: 64;
                    readonly uniqueItems: true;
                };
            };
        };
        readonly BudgetEnvelope: {
            readonly title: "BudgetEnvelope";
            readonly description: "Money a unit of work may spend, in integer US cents. A child can never be given more than its parent has left.";
            readonly type: "object";
            readonly additionalProperties: false;
            readonly required: readonly ["limitCents", "spentCents"];
            readonly properties: {
                readonly limitCents: {
                    readonly type: "integer";
                    readonly minimum: 0;
                };
                readonly spentCents: {
                    readonly type: "integer";
                    readonly minimum: 0;
                };
                readonly maxDurationSeconds: {
                    readonly description: "Wall-clock cap, if any.";
                    readonly type: "integer";
                    readonly minimum: 1;
                };
            };
        };
    };
};
