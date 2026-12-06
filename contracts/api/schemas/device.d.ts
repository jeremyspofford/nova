import type { HealthStatus, Identifier, Semver, Timestamp } from "./common.ts";
/** The name the owner knows the machine by, e.g. 'Dell XPS' or 'work-laptop'. Shown in the console; never put in an event. */
export type DeviceName = string;
/** An Ed25519 public key: the raw 32 bytes, base64url without padding (43 characters). */
export type DevicePublicKey = string;
/** What a person compares: the first 16 bytes of SHA-256 over the raw public key, lower-case hex in eight groups of four, e.g. '3f2a-91c0-...'. */
export type KeyFingerprint = string;
/** Operating system and CPU architecture, as Go names them (GOOS / GOARCH), e.g. 'linux' / 'amd64'. */
export interface Platform {
    os: string;
    arch: string;
}
/** online: the hub heard a signed heartbeat within the offline window. offline: it did not. */
export type Presence = "online" | "offline";
/** One named check novad ran, e.g. 'mesh' or 'disk'. Status only: no free text. */
export interface HealthCheckResult {
    name: Identifier;
    status: HealthStatus;
}
/** The device's own health: the worst of its checks. novad never reports 'healthy' without at least one check that ran. */
export interface DeviceHealthReport {
    status: HealthStatus;
    checks: HealthCheckResult[];
}
/** What the device's mesh client says about itself (#3: Tailscale, or Headscale as the coordination server). Nova does not build the mesh; novad reads the local client and reports it as it is. */
export interface MeshStatus {
    /** Which mesh client was read: 'tailscale' (the Tailscale client, whether its coordination server is Tailscale's or a Headscale), 'none' (mesh switched off), or a development stand-in that names itself, e.g. 'loopback-dev'. */
    provider: Identifier;
    /** running: connected, with addresses. needs-login: installed but not signed in to a coordination server. stopped / starting: as the client says. not-installed: no client found. error: the client could not be read. off: mesh switched off for this device. */
    state: "running" | "needs-login" | "stopped" | "starting" | "not-installed" | "error" | "off";
    /** The device's mesh addresses (IPv4 / IPv6), empty when not running. */
    addresses: string[];
    /** The device's mesh DNS name, e.g. 'dell.tailnet-1234.ts.net'. */
    dnsName?: string;
}
/** What novad sends with every heartbeat. Machine facts and statuses only: no file names, no user content. */
export interface DeviceReport {
    novadVersion: Semver;
    platform: Platform;
    health: DeviceHealthReport;
    mesh: MeshStatus;
    /** How long this novad process has run. */
    uptimeSeconds: number;
    /** Port of novad's local status endpoint (GET /health), when it listens on one. Peers probe it on the device's mesh addresses. */
    listenPort?: number;
    /** Peers this device reached directly over the mesh (their novad answered with their own device id) at its last probe. */
    reachablePeers: Identifier[];
}
/** One paired machine as the hub's device registry keeps it (identity & pairing, docs/spec/13-build-vs-integrate-map-v3.md; novad, #5a). The registry stores the records as a plain JSON file; the hub API returns the same shape. The public key is the device's identity: every request novad makes after pairing is signed with the matching private key, which never leaves the device. */
export interface DeviceRecord {
    deviceId: Identifier;
    name: DeviceName;
    publicKey: DevicePublicKey;
    /** Fingerprint of publicKey; the one the owner compared when pairing. */
    fingerprint: KeyFingerprint;
    pairedAt: Timestamp;
    platform: Platform;
    presence: Presence;
    /** When the hub last heard from the device (a signed heartbeat). Absent until the first one. */
    lastSeenAt?: Timestamp;
    /** The hub's honest view of the device's health: the status the device last reported while it is online, 'unknown' while it is offline or has not reported yet. A stale 'healthy' is never shown. */
    health: HealthStatus;
    /** The last report the device sent, as received. */
    report?: DeviceReport;
}
/** Another paired device, as the hub introduces it to a device: enough to reach it directly over the mesh. */
export interface Peer {
    deviceId: Identifier;
    name: DeviceName;
    presence: Presence;
    fingerprint: KeyFingerprint;
    /** The peer's last reported mesh status. Absent until it has reported. */
    mesh?: MeshStatus;
    listenPort?: number;
}
/** The hub's answer to a heartbeat: when to send the next one, and the other paired devices. */
export interface HeartbeatResponse {
    /** Send the next heartbeat after this many milliseconds. */
    heartbeatMs: number;
    peers: Peer[];
}
/** The JSON Schema (draft 2020-12) these types are generated from. */
export declare const deviceSchema: {
    readonly $schema: "https://json-schema.org/draft/2020-12/schema";
    readonly $id: "https://nova.invalid/contracts/schemas/device.schema.json";
    readonly title: "DeviceRecord";
    readonly description: "One paired machine as the hub's device registry keeps it (identity & pairing, docs/spec/13-build-vs-integrate-map-v3.md; novad, #5a). The registry stores the records as a plain JSON file; the hub API returns the same shape. The public key is the device's identity: every request novad makes after pairing is signed with the matching private key, which never leaves the device.";
    readonly type: "object";
    readonly additionalProperties: false;
    readonly required: readonly ["deviceId", "name", "publicKey", "fingerprint", "pairedAt", "platform", "presence", "health"];
    readonly properties: {
        readonly deviceId: {
            readonly $ref: "common.schema.json#/$defs/Identifier";
        };
        readonly name: {
            readonly $ref: "#/$defs/DeviceName";
        };
        readonly publicKey: {
            readonly $ref: "#/$defs/DevicePublicKey";
        };
        readonly fingerprint: {
            readonly description: "Fingerprint of publicKey; the one the owner compared when pairing.";
            readonly $ref: "#/$defs/KeyFingerprint";
        };
        readonly pairedAt: {
            readonly $ref: "common.schema.json#/$defs/Timestamp";
        };
        readonly platform: {
            readonly $ref: "#/$defs/Platform";
        };
        readonly presence: {
            readonly $ref: "#/$defs/Presence";
        };
        readonly lastSeenAt: {
            readonly description: "When the hub last heard from the device (a signed heartbeat). Absent until the first one.";
            readonly $ref: "common.schema.json#/$defs/Timestamp";
        };
        readonly health: {
            readonly description: "The hub's honest view of the device's health: the status the device last reported while it is online, 'unknown' while it is offline or has not reported yet. A stale 'healthy' is never shown.";
            readonly $ref: "common.schema.json#/$defs/HealthStatus";
        };
        readonly report: {
            readonly description: "The last report the device sent, as received.";
            readonly $ref: "#/$defs/DeviceReport";
        };
    };
    readonly $defs: {
        readonly DeviceName: {
            readonly title: "DeviceName";
            readonly description: "The name the owner knows the machine by, e.g. 'Dell XPS' or 'work-laptop'. Shown in the console; never put in an event.";
            readonly type: "string";
            readonly minLength: 1;
            readonly maxLength: 64;
            readonly pattern: "^[A-Za-z0-9][A-Za-z0-9 ._'-]*$";
        };
        readonly DevicePublicKey: {
            readonly title: "DevicePublicKey";
            readonly description: "An Ed25519 public key: the raw 32 bytes, base64url without padding (43 characters).";
            readonly type: "string";
            readonly minLength: 43;
            readonly maxLength: 43;
            readonly pattern: "^[A-Za-z0-9_-]{43}$";
        };
        readonly KeyFingerprint: {
            readonly title: "KeyFingerprint";
            readonly description: "What a person compares: the first 16 bytes of SHA-256 over the raw public key, lower-case hex in eight groups of four, e.g. '3f2a-91c0-...'.";
            readonly type: "string";
            readonly minLength: 39;
            readonly maxLength: 39;
            readonly pattern: "^[0-9a-f]{4}(-[0-9a-f]{4}){7}$";
        };
        readonly Platform: {
            readonly title: "Platform";
            readonly description: "Operating system and CPU architecture, as Go names them (GOOS / GOARCH), e.g. 'linux' / 'amd64'.";
            readonly type: "object";
            readonly additionalProperties: false;
            readonly required: readonly ["os", "arch"];
            readonly properties: {
                readonly os: {
                    readonly type: "string";
                    readonly minLength: 1;
                    readonly maxLength: 32;
                    readonly pattern: "^[a-z0-9]+$";
                };
                readonly arch: {
                    readonly type: "string";
                    readonly minLength: 1;
                    readonly maxLength: 32;
                    readonly pattern: "^[a-z0-9]+$";
                };
            };
        };
        readonly Presence: {
            readonly title: "Presence";
            readonly description: "online: the hub heard a signed heartbeat within the offline window. offline: it did not.";
            readonly type: "string";
            readonly enum: readonly ["online", "offline"];
        };
        readonly MeshStatus: {
            readonly title: "MeshStatus";
            readonly description: "What the device's mesh client says about itself (#3: Tailscale, or Headscale as the coordination server). Nova does not build the mesh; novad reads the local client and reports it as it is.";
            readonly type: "object";
            readonly additionalProperties: false;
            readonly required: readonly ["provider", "state", "addresses"];
            readonly properties: {
                readonly provider: {
                    readonly description: "Which mesh client was read: 'tailscale' (the Tailscale client, whether its coordination server is Tailscale's or a Headscale), 'none' (mesh switched off), or a development stand-in that names itself, e.g. 'loopback-dev'.";
                    readonly $ref: "common.schema.json#/$defs/Identifier";
                };
                readonly state: {
                    readonly description: "running: connected, with addresses. needs-login: installed but not signed in to a coordination server. stopped / starting: as the client says. not-installed: no client found. error: the client could not be read. off: mesh switched off for this device.";
                    readonly type: "string";
                    readonly enum: readonly ["running", "needs-login", "stopped", "starting", "not-installed", "error", "off"];
                };
                readonly addresses: {
                    readonly description: "The device's mesh addresses (IPv4 / IPv6), empty when not running.";
                    readonly type: "array";
                    readonly items: {
                        readonly type: "string";
                        readonly minLength: 2;
                        readonly maxLength: 45;
                        readonly pattern: "^[0-9A-Fa-f:.]+$";
                    };
                    readonly maxItems: 8;
                    readonly uniqueItems: true;
                };
                readonly dnsName: {
                    readonly description: "The device's mesh DNS name, e.g. 'dell.tailnet-1234.ts.net'.";
                    readonly type: "string";
                    readonly minLength: 1;
                    readonly maxLength: 253;
                    readonly pattern: "^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?$";
                };
            };
        };
        readonly HealthCheckResult: {
            readonly title: "HealthCheckResult";
            readonly description: "One named check novad ran, e.g. 'mesh' or 'disk'. Status only: no free text.";
            readonly type: "object";
            readonly additionalProperties: false;
            readonly required: readonly ["name", "status"];
            readonly properties: {
                readonly name: {
                    readonly $ref: "common.schema.json#/$defs/Identifier";
                };
                readonly status: {
                    readonly $ref: "common.schema.json#/$defs/HealthStatus";
                };
            };
        };
        readonly DeviceHealthReport: {
            readonly title: "DeviceHealthReport";
            readonly description: "The device's own health: the worst of its checks. novad never reports 'healthy' without at least one check that ran.";
            readonly type: "object";
            readonly additionalProperties: false;
            readonly required: readonly ["status", "checks"];
            readonly properties: {
                readonly status: {
                    readonly $ref: "common.schema.json#/$defs/HealthStatus";
                };
                readonly checks: {
                    readonly type: "array";
                    readonly items: {
                        readonly $ref: "#/$defs/HealthCheckResult";
                    };
                    readonly maxItems: 16;
                };
            };
        };
        readonly DeviceReport: {
            readonly title: "DeviceReport";
            readonly description: "What novad sends with every heartbeat. Machine facts and statuses only: no file names, no user content.";
            readonly type: "object";
            readonly additionalProperties: false;
            readonly required: readonly ["novadVersion", "platform", "health", "mesh", "uptimeSeconds", "reachablePeers"];
            readonly properties: {
                readonly novadVersion: {
                    readonly $ref: "common.schema.json#/$defs/Semver";
                };
                readonly platform: {
                    readonly $ref: "#/$defs/Platform";
                };
                readonly health: {
                    readonly $ref: "#/$defs/DeviceHealthReport";
                };
                readonly mesh: {
                    readonly $ref: "#/$defs/MeshStatus";
                };
                readonly uptimeSeconds: {
                    readonly description: "How long this novad process has run.";
                    readonly type: "integer";
                    readonly minimum: 0;
                };
                readonly listenPort: {
                    readonly description: "Port of novad's local status endpoint (GET /health), when it listens on one. Peers probe it on the device's mesh addresses.";
                    readonly type: "integer";
                    readonly minimum: 1;
                    readonly maximum: 65535;
                };
                readonly reachablePeers: {
                    readonly description: "Peers this device reached directly over the mesh (their novad answered with their own device id) at its last probe.";
                    readonly type: "array";
                    readonly items: {
                        readonly $ref: "common.schema.json#/$defs/Identifier";
                    };
                    readonly maxItems: 64;
                    readonly uniqueItems: true;
                };
            };
        };
        readonly Peer: {
            readonly title: "Peer";
            readonly description: "Another paired device, as the hub introduces it to a device: enough to reach it directly over the mesh.";
            readonly type: "object";
            readonly additionalProperties: false;
            readonly required: readonly ["deviceId", "name", "presence", "fingerprint"];
            readonly properties: {
                readonly deviceId: {
                    readonly $ref: "common.schema.json#/$defs/Identifier";
                };
                readonly name: {
                    readonly $ref: "#/$defs/DeviceName";
                };
                readonly presence: {
                    readonly $ref: "#/$defs/Presence";
                };
                readonly fingerprint: {
                    readonly $ref: "#/$defs/KeyFingerprint";
                };
                readonly mesh: {
                    readonly description: "The peer's last reported mesh status. Absent until it has reported.";
                    readonly $ref: "#/$defs/MeshStatus";
                };
                readonly listenPort: {
                    readonly type: "integer";
                    readonly minimum: 1;
                    readonly maximum: 65535;
                };
            };
        };
        readonly HeartbeatResponse: {
            readonly title: "HeartbeatResponse";
            readonly description: "The hub's answer to a heartbeat: when to send the next one, and the other paired devices.";
            readonly type: "object";
            readonly additionalProperties: false;
            readonly required: readonly ["heartbeatMs", "peers"];
            readonly properties: {
                readonly heartbeatMs: {
                    readonly description: "Send the next heartbeat after this many milliseconds.";
                    readonly type: "integer";
                    readonly minimum: 100;
                    readonly maximum: 3600000;
                };
                readonly peers: {
                    readonly type: "array";
                    readonly items: {
                        readonly $ref: "#/$defs/Peer";
                    };
                    readonly maxItems: 256;
                };
            };
        };
    };
};
