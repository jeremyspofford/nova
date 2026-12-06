import type { Identifier, Semver, ServiceHealth, Timestamp } from "./common.ts";
import type { ServiceManifest } from "./service-manifest.ts";
/** installing: first install in progress. running: the active version is started (its health is reported separately). exited: the active version's process stopped on its own (crashed or quit) and is not running; an update or a hub restart brings it back. stopped: deliberately not running. updating: a new version is staged and being health-checked. rolling-back: returning to an earlier version. failed: the service could not be brought back to a running version; it needs attention. */
export type ServiceState = "installing" | "running" | "exited" | "stopped" | "updating" | "rolling-back" | "failed";
export interface ServiceVersion {
    version: Semver;
    /** The manifest this version was installed from. */
    manifest: ServiceManifest;
    installedAt: Timestamp;
    /** active: running now. staged: under trial during an update. superseded: replaced by a newer version; a rollback target. failed: did not start or did not pass its health check. */
    status: "active" | "staged" | "superseded" | "failed";
    /** Plain-words reason, e.g. why a version failed. */
    note?: string;
}
/** The last install, update, rollback or recovery, and how it ended. */
export interface ServiceChange {
    action: "install" | "update" | "rollback" | "recover";
    /** succeeded: done as asked. rolled-back: an update failed and the previous version is running again. failed: no version could be brought up. */
    outcome: "succeeded" | "rolled-back" | "failed";
    fromVersion?: Semver;
    toVersion?: Semver;
    at: Timestamp;
    /** Plain words. Never contains secrets. */
    message?: string;
}
/** One installed service as the Service Manager keeps it: the active version, a staged version during an update, the version history used for rollback (#42), and the latest health. The Service Manager stores one record per service as a plain JSON file; the file is the truth and the in-memory registry is rebuilt from it on restart. The hub API returns the same shape. */
export interface ServiceRecord {
    serviceId: Identifier;
    state: ServiceState;
    /** The version that is (or should be) running. */
    active: ServiceVersion;
    /** The version being tried during an update; absent otherwise. */
    staged?: ServiceVersion;
    /** Earlier versions, newest first: superseded ones (rollback targets) and failed ones (kept for the record). */
    history: ServiceVersion[];
    /** Latest health of the active version. 'unknown' until the first check after a (re)start. */
    health: ServiceHealth;
    lastChange?: ServiceChange;
    installedAt: Timestamp;
    updatedAt: Timestamp;
}
/** The JSON Schema (draft 2020-12) these types are generated from. */
export declare const serviceRecordSchema: {
    readonly $schema: "https://json-schema.org/draft/2020-12/schema";
    readonly $id: "https://nova.invalid/contracts/schemas/service-record.schema.json";
    readonly title: "ServiceRecord";
    readonly description: "One installed service as the Service Manager keeps it: the active version, a staged version during an update, the version history used for rollback (#42), and the latest health. The Service Manager stores one record per service as a plain JSON file; the file is the truth and the in-memory registry is rebuilt from it on restart. The hub API returns the same shape.";
    readonly type: "object";
    readonly additionalProperties: false;
    readonly required: readonly ["serviceId", "state", "active", "history", "health", "installedAt", "updatedAt"];
    readonly properties: {
        readonly serviceId: {
            readonly $ref: "common.schema.json#/$defs/Identifier";
        };
        readonly state: {
            readonly $ref: "#/$defs/ServiceState";
        };
        readonly active: {
            readonly description: "The version that is (or should be) running.";
            readonly $ref: "#/$defs/ServiceVersion";
        };
        readonly staged: {
            readonly description: "The version being tried during an update; absent otherwise.";
            readonly $ref: "#/$defs/ServiceVersion";
        };
        readonly history: {
            readonly description: "Earlier versions, newest first: superseded ones (rollback targets) and failed ones (kept for the record).";
            readonly type: "array";
            readonly items: {
                readonly $ref: "#/$defs/ServiceVersion";
            };
        };
        readonly health: {
            readonly description: "Latest health of the active version. 'unknown' until the first check after a (re)start.";
            readonly $ref: "common.schema.json#/$defs/ServiceHealth";
        };
        readonly lastChange: {
            readonly $ref: "#/$defs/ServiceChange";
        };
        readonly installedAt: {
            readonly $ref: "common.schema.json#/$defs/Timestamp";
        };
        readonly updatedAt: {
            readonly $ref: "common.schema.json#/$defs/Timestamp";
        };
    };
    readonly $defs: {
        readonly ServiceState: {
            readonly title: "ServiceState";
            readonly description: "installing: first install in progress. running: the active version is started (its health is reported separately). exited: the active version's process stopped on its own (crashed or quit) and is not running; an update or a hub restart brings it back. stopped: deliberately not running. updating: a new version is staged and being health-checked. rolling-back: returning to an earlier version. failed: the service could not be brought back to a running version; it needs attention.";
            readonly type: "string";
            readonly enum: readonly ["installing", "running", "exited", "stopped", "updating", "rolling-back", "failed"];
        };
        readonly ServiceVersion: {
            readonly title: "ServiceVersion";
            readonly type: "object";
            readonly additionalProperties: false;
            readonly required: readonly ["version", "manifest", "installedAt", "status"];
            readonly properties: {
                readonly version: {
                    readonly $ref: "common.schema.json#/$defs/Semver";
                };
                readonly manifest: {
                    readonly description: "The manifest this version was installed from.";
                    readonly $ref: "service-manifest.schema.json";
                };
                readonly installedAt: {
                    readonly $ref: "common.schema.json#/$defs/Timestamp";
                };
                readonly status: {
                    readonly description: "active: running now. staged: under trial during an update. superseded: replaced by a newer version; a rollback target. failed: did not start or did not pass its health check.";
                    readonly type: "string";
                    readonly enum: readonly ["active", "staged", "superseded", "failed"];
                };
                readonly note: {
                    readonly description: "Plain-words reason, e.g. why a version failed.";
                    readonly type: "string";
                    readonly maxLength: 1024;
                };
            };
        };
        readonly ServiceChange: {
            readonly title: "ServiceChange";
            readonly description: "The last install, update, rollback or recovery, and how it ended.";
            readonly type: "object";
            readonly additionalProperties: false;
            readonly required: readonly ["action", "outcome", "at"];
            readonly properties: {
                readonly action: {
                    readonly type: "string";
                    readonly enum: readonly ["install", "update", "rollback", "recover"];
                };
                readonly outcome: {
                    readonly description: "succeeded: done as asked. rolled-back: an update failed and the previous version is running again. failed: no version could be brought up.";
                    readonly type: "string";
                    readonly enum: readonly ["succeeded", "rolled-back", "failed"];
                };
                readonly fromVersion: {
                    readonly $ref: "common.schema.json#/$defs/Semver";
                };
                readonly toVersion: {
                    readonly $ref: "common.schema.json#/$defs/Semver";
                };
                readonly at: {
                    readonly $ref: "common.schema.json#/$defs/Timestamp";
                };
                readonly message: {
                    readonly description: "Plain words. Never contains secrets.";
                    readonly type: "string";
                    readonly maxLength: 1024;
                };
            };
        };
    };
};
