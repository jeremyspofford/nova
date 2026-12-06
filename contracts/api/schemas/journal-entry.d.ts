import type { Identifier, Namespace, Timestamp } from "./common.ts";
/** Shard key: one journal file per device/agent/project/date. */
export interface JournalShard {
    device: Identifier;
    agent: Identifier;
    project: Identifier;
    /** UTC calendar date, YYYY-MM-DD. */
    date: string;
}
/** One line of the journal (#18). Every message is appended to a journal file sharded by device/agent/project/date. Append-only: an entry is never edited or removed in place; a correction is a new entry that names the one it corrects. Hub ingest consolidates journals into central memory. */
export interface JournalEntry {
    id: string;
    shard: JournalShard;
    /** Position in the shard, starting at 0, strictly increasing with no gaps. */
    seq: number;
    time: Timestamp;
    namespace: Namespace;
    sessionId: string;
    role: "owner" | "agent" | "system" | "tool";
    content: string;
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
    readonly description: "One line of the journal (#18). Every message is appended to a journal file sharded by device/agent/project/date. Append-only: an entry is never edited or removed in place; a correction is a new entry that names the one it corrects. Hub ingest consolidates journals into central memory.";
    readonly type: "object";
    readonly additionalProperties: false;
    readonly required: readonly ["id", "shard", "seq", "time", "namespace", "sessionId", "role", "content"];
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
        };
        readonly role: {
            readonly type: "string";
            readonly enum: readonly ["owner", "agent", "system", "tool"];
        };
        readonly content: {
            readonly type: "string";
        };
        readonly runId: {
            readonly description: "The run this entry belongs to, if any.";
            readonly type: "string";
            readonly minLength: 1;
            readonly maxLength: 128;
        };
        readonly corrects: {
            readonly description: "Id of an earlier entry this one corrects.";
            readonly type: "string";
            readonly minLength: 1;
            readonly maxLength: 128;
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
    };
};
