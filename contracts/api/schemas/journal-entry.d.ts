import type { Identifier, Namespace, Timestamp } from "./common.ts";
/** Shard key: one journal file per device/agent/project/date. */
export interface JournalShard {
    device: Identifier;
    agent: Identifier;
    project: Identifier;
    /** UTC calendar date, YYYY-MM-DD. */
    date: string;
}
/** Where the content of the event lives. The content is in its own file, which real deletion removes; the journal line only points at it. */
export interface JournalRef {
    /** What the ref points at. */
    kind: "message" | "memory" | "run";
    id: string;
    /** The content file, relative to the store root: '/'-separated segments of letters, digits, '.', '_' and '-', no segment starting with '.', no leading '/', no spaces. Optional; a writer whose path does not fit omits it and the id alone locates the content. */
    path?: string;
}
/** Who caused the event, when that is not plain from `role` (e.g. who deleted a message): a kind and an id, never a name or other free text. Optional. */
export interface JournalActor {
    kind: "owner" | "agent" | "device" | "service";
    id: string;
}
/** One line of the journal (#18). Append-only: an entry is never edited or removed in place; a correction is a new entry that names the one it corrects. The journal holds no content, ever (docs/adr/0001-journal-holds-no-content.md): a line records that something happened (event kind, time, session, namespace, shard, seq) and points through `ref` to the file where the content lives. Real deletion removes that file, so the content is gone and the journal keeps only a content-free trace. Every object here is closed (no additional properties) and every string is a bounded identifier, so no free text fits in a line. One journal file per device/agent/project/date. Hub ingest consolidates journals into central memory, reading content through `ref`. */
export interface JournalEntry {
    id: string;
    shard: JournalShard;
    /** Position in the shard, starting at 0, strictly increasing with no gaps. */
    seq: number;
    time: Timestamp;
    namespace: Namespace;
    sessionId: string;
    role: "owner" | "agent" | "system" | "tool";
    /** What happened: a dotted lower-case event kind, e.g. 'message.appended', 'memory.written', 'memory.deleted'. An identifier, never free text. */
    kind: string;
    ref?: JournalRef;
    actor?: JournalActor;
    /** The run this entry belongs to, if any. */
    runId?: string;
    /** Id of an earlier entry this one corrects. */
    corrects?: string;
}
/** The JSON Schema (draft 2020-12) these types are generated from. */
export declare const journalEntrySchema: {
    readonly $schema: "https://json-schema.org/draft/2020-12/schema";
    readonly $id: "https://nova.invalid/contracts/schemas/journal-entry.schema.json";
    readonly title: "JournalEntry";
    readonly description: "One line of the journal (#18). Append-only: an entry is never edited or removed in place; a correction is a new entry that names the one it corrects. The journal holds no content, ever (docs/adr/0001-journal-holds-no-content.md): a line records that something happened (event kind, time, session, namespace, shard, seq) and points through `ref` to the file where the content lives. Real deletion removes that file, so the content is gone and the journal keeps only a content-free trace. Every object here is closed (no additional properties) and every string is a bounded identifier, so no free text fits in a line. One journal file per device/agent/project/date. Hub ingest consolidates journals into central memory, reading content through `ref`.";
    readonly type: "object";
    readonly additionalProperties: false;
    readonly required: readonly ["id", "shard", "seq", "time", "namespace", "sessionId", "role", "kind"];
    readonly properties: {
        readonly id: {
            readonly type: "string";
            readonly minLength: 1;
            readonly maxLength: 128;
            readonly pattern: "^[A-Za-z0-9_-]+$";
        };
        readonly shard: {
            readonly $ref: "#/$defs/JournalShard";
        };
        readonly seq: {
            readonly description: "Position in the shard, starting at 0, strictly increasing with no gaps.";
            readonly type: "integer";
            readonly minimum: 0;
        };
        readonly time: {
            readonly $ref: "common.schema.json#/$defs/Timestamp";
        };
        readonly namespace: {
            readonly $ref: "common.schema.json#/$defs/Namespace";
        };
        readonly sessionId: {
            readonly type: "string";
            readonly minLength: 1;
            readonly maxLength: 128;
            readonly pattern: "^[A-Za-z0-9_-]+$";
        };
        readonly role: {
            readonly type: "string";
            readonly enum: readonly ["owner", "agent", "system", "tool"];
        };
        readonly kind: {
            readonly description: "What happened: a dotted lower-case event kind, e.g. 'message.appended', 'memory.written', 'memory.deleted'. An identifier, never free text.";
            readonly type: "string";
            readonly minLength: 3;
            readonly maxLength: 64;
            readonly pattern: "^[a-z][a-z0-9-]*(\\.[a-z][a-z0-9-]*)+$";
        };
        readonly ref: {
            readonly $ref: "#/$defs/JournalRef";
        };
        readonly actor: {
            readonly $ref: "#/$defs/JournalActor";
        };
        readonly runId: {
            readonly description: "The run this entry belongs to, if any.";
            readonly type: "string";
            readonly minLength: 1;
            readonly maxLength: 128;
            readonly pattern: "^[A-Za-z0-9_-]+$";
        };
        readonly corrects: {
            readonly description: "Id of an earlier entry this one corrects.";
            readonly type: "string";
            readonly minLength: 1;
            readonly maxLength: 128;
            readonly pattern: "^[A-Za-z0-9_-]+$";
        };
    };
    readonly $defs: {
        readonly JournalShard: {
            readonly title: "JournalShard";
            readonly description: "Shard key: one journal file per device/agent/project/date.";
            readonly type: "object";
            readonly additionalProperties: false;
            readonly required: readonly ["device", "agent", "project", "date"];
            readonly properties: {
                readonly device: {
                    readonly $ref: "common.schema.json#/$defs/Identifier";
                };
                readonly agent: {
                    readonly $ref: "common.schema.json#/$defs/Identifier";
                };
                readonly project: {
                    readonly $ref: "common.schema.json#/$defs/Identifier";
                };
                readonly date: {
                    readonly description: "UTC calendar date, YYYY-MM-DD.";
                    readonly type: "string";
                    readonly format: "date";
                };
            };
        };
        readonly JournalActor: {
            readonly title: "JournalActor";
            readonly description: "Who caused the event, when that is not plain from `role` (e.g. who deleted a message): a kind and an id, never a name or other free text. Optional.";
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
                    readonly maxLength: 128;
                    readonly pattern: "^[A-Za-z0-9_.:-]+$";
                };
            };
        };
        readonly JournalRef: {
            readonly title: "JournalRef";
            readonly description: "Where the content of the event lives. The content is in its own file, which real deletion removes; the journal line only points at it.";
            readonly type: "object";
            readonly additionalProperties: false;
            readonly required: readonly ["kind", "id"];
            readonly properties: {
                readonly kind: {
                    readonly description: "What the ref points at.";
                    readonly type: "string";
                    readonly enum: readonly ["message", "memory", "run"];
                };
                readonly id: {
                    readonly type: "string";
                    readonly minLength: 1;
                    readonly maxLength: 128;
                    readonly pattern: "^[A-Za-z0-9_-]+$";
                };
                readonly path: {
                    readonly description: "The content file, relative to the store root: '/'-separated segments of letters, digits, '.', '_' and '-', no segment starting with '.', no leading '/', no spaces. Optional; a writer whose path does not fit omits it and the id alone locates the content.";
                    readonly type: "string";
                    readonly minLength: 1;
                    readonly maxLength: 256;
                    readonly pattern: "^[A-Za-z0-9_-][A-Za-z0-9._-]*(/[A-Za-z0-9_-][A-Za-z0-9._-]*)*$";
                };
            };
        };
    };
};
