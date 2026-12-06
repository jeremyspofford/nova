import type { Actor, Namespace, Provenance, Timestamp } from "./common.ts";
export type MemoryRecordId = string;
export interface LiveDeletionState {
    state: "active";
}
export interface LiveMemoryRecord {
    id: MemoryRecordId;
    namespace: Namespace;
    /** File path relative to the namespace's memory root, '/'-separated, no '..' segments. */
    path: string;
    title?: string;
    /** File content (Markdown). */
    body: string;
    tags?: string[];
    contentSha256?: string;
    provenance: Provenance;
    updatedAt: Timestamp;
    deletion: LiveDeletionState;
}
/** A place a deletion must reach before it is complete. */
export type DeletionTarget = "store" | "index" | "graph" | "sync" | "backups";
/** Requested, still propagating to the 'pending' targets. Not complete, so no completion time. */
export interface DeletingState {
    state: "deleting";
    requestedAt: Timestamp;
    requestedBy: Actor;
    completedAt?: never;
    /** Targets the deletion has not reached yet. */
    pending: [DeletionTarget, ...DeletionTarget[]];
}
/** Gone from every target: nothing pending, and a completion time. */
export interface DeletedState {
    state: "deleted";
    requestedAt: Timestamp;
    requestedBy: Actor;
    completedAt: Timestamp;
    /** Targets the deletion has not reached yet. */
    pending: [];
}
/** Where a deletion is. One of two states, told apart by 'state'. */
export type DeletionState = DeletingState | DeletedState;
/** Tombstone. No content survives deletion. Every live-only field is named here as forbidden (false), so the generated TS type forbids it too: a deleted record that keeps a body, title, path, tags, hash, provenance or update time does not typecheck. */
export interface DeletedMemoryRecord {
    id: MemoryRecordId;
    namespace: Namespace;
    path?: never;
    title?: never;
    body?: never;
    tags?: never;
    contentSha256?: never;
    provenance?: never;
    updatedAt?: never;
    deletion: DeletionState;
}
/** One memory. Files are truth: a live record is the content and metadata of one plain file in its namespace's memory folder. Provenance on every memory. Real deletion: a deleted record keeps no content, title, tags or provenance, only what is needed to propagate the delete to indexes, graph, sync peers and future backups. */
export type MemoryRecord = LiveMemoryRecord | DeletedMemoryRecord;
/** The JSON Schema (draft 2020-12) these types are generated from. */
export declare const memoryRecordSchema: {
    readonly $schema: "https://json-schema.org/draft/2020-12/schema";
    readonly $id: "https://nova.invalid/contracts/schemas/memory-record.schema.json";
    readonly title: "MemoryRecord";
    readonly description: "One memory. Files are truth: a live record is the content and metadata of one plain file in its namespace's memory folder. Provenance on every memory. Real deletion: a deleted record keeps no content, title, tags or provenance, only what is needed to propagate the delete to indexes, graph, sync peers and future backups.";
    readonly oneOf: readonly [{
        readonly $ref: "#/$defs/LiveMemoryRecord";
    }, {
        readonly $ref: "#/$defs/DeletedMemoryRecord";
    }];
    readonly $defs: {
        readonly MemoryRecordId: {
            readonly title: "MemoryRecordId";
            readonly type: "string";
            readonly minLength: 1;
            readonly maxLength: 128;
            readonly pattern: "^[A-Za-z0-9_-]+$";
        };
        readonly LiveMemoryRecord: {
            readonly title: "LiveMemoryRecord";
            readonly type: "object";
            readonly additionalProperties: false;
            readonly required: readonly ["id", "namespace", "path", "body", "provenance", "updatedAt", "deletion"];
            readonly properties: {
                readonly id: {
                    readonly $ref: "#/$defs/MemoryRecordId";
                };
                readonly namespace: {
                    readonly $ref: "common.schema.json#/$defs/Namespace";
                };
                readonly path: {
                    readonly description: "File path relative to the namespace's memory root, '/'-separated, no '..' segments.";
                    readonly type: "string";
                    readonly minLength: 1;
                    readonly maxLength: 1024;
                    readonly pattern: "^(?!/)(?!.*(^|/)\\.\\.(/|$)).+$";
                };
                readonly title: {
                    readonly type: "string";
                    readonly maxLength: 512;
                };
                readonly body: {
                    readonly description: "File content (Markdown).";
                    readonly type: "string";
                };
                readonly tags: {
                    readonly type: "array";
                    readonly items: {
                        readonly type: "string";
                        readonly minLength: 1;
                        readonly maxLength: 128;
                    };
                    readonly uniqueItems: true;
                };
                readonly contentSha256: {
                    readonly type: "string";
                    readonly pattern: "^[0-9a-f]{64}$";
                };
                readonly provenance: {
                    readonly $ref: "common.schema.json#/$defs/Provenance";
                };
                readonly updatedAt: {
                    readonly $ref: "common.schema.json#/$defs/Timestamp";
                };
                readonly deletion: {
                    readonly title: "LiveDeletionState";
                    readonly type: "object";
                    readonly additionalProperties: false;
                    readonly required: readonly ["state"];
                    readonly properties: {
                        readonly state: {
                            readonly const: "active";
                        };
                    };
                };
            };
        };
        readonly DeletedMemoryRecord: {
            readonly title: "DeletedMemoryRecord";
            readonly description: "Tombstone. No content survives deletion. Every live-only field is named here as forbidden (false), so the generated TS type forbids it too: a deleted record that keeps a body, title, path, tags, hash, provenance or update time does not typecheck.";
            readonly type: "object";
            readonly additionalProperties: false;
            readonly required: readonly ["id", "namespace", "deletion"];
            readonly properties: {
                readonly id: {
                    readonly $ref: "#/$defs/MemoryRecordId";
                };
                readonly namespace: {
                    readonly $ref: "common.schema.json#/$defs/Namespace";
                };
                readonly path: false;
                readonly title: false;
                readonly body: false;
                readonly tags: false;
                readonly contentSha256: false;
                readonly provenance: false;
                readonly updatedAt: false;
                readonly deletion: {
                    readonly $ref: "#/$defs/DeletionState";
                };
            };
        };
        readonly DeletionTarget: {
            readonly title: "DeletionTarget";
            readonly description: "A place a deletion must reach before it is complete.";
            readonly type: "string";
            readonly enum: readonly ["store", "index", "graph", "sync", "backups"];
        };
        readonly DeletionState: {
            readonly title: "DeletionState";
            readonly description: "Where a deletion is. One of two states, told apart by 'state'.";
            readonly type: "object";
            readonly additionalProperties: false;
            readonly required: readonly ["state", "requestedAt", "requestedBy", "pending"];
            readonly properties: {
                readonly state: {
                    readonly type: "string";
                    readonly enum: readonly ["deleting", "deleted"];
                };
                readonly requestedAt: {
                    readonly $ref: "common.schema.json#/$defs/Timestamp";
                };
                readonly requestedBy: {
                    readonly $ref: "common.schema.json#/$defs/Actor";
                };
                readonly completedAt: {
                    readonly $ref: "common.schema.json#/$defs/Timestamp";
                };
                readonly pending: {
                    readonly description: "Targets the deletion has not reached yet.";
                    readonly type: "array";
                    readonly items: {
                        readonly $ref: "#/$defs/DeletionTarget";
                    };
                    readonly uniqueItems: true;
                };
            };
            readonly oneOf: readonly [{
                readonly title: "DeletingState";
                readonly description: "Requested, still propagating to the 'pending' targets. Not complete, so no completion time.";
                readonly properties: {
                    readonly state: {
                        readonly const: "deleting";
                    };
                    readonly pending: {
                        readonly minItems: 1;
                    };
                    readonly completedAt: false;
                };
            }, {
                readonly title: "DeletedState";
                readonly description: "Gone from every target: nothing pending, and a completion time.";
                readonly required: readonly ["completedAt"];
                readonly properties: {
                    readonly state: {
                        readonly const: "deleted";
                    };
                    readonly pending: {
                        readonly maxItems: 0;
                    };
                };
            }];
        };
    };
};
