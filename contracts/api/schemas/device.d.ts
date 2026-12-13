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
/** machine: a computer running novad; it has none of the owner's powers. phone: the owner's phone; its signed requests are the owner's, until the owner removes it (owner, 2026-12-06). */
export type DeviceKind = "machine" | "phone";
/** online: the hub heard a signed heartbeat within the offline window. offline: it did not. */
export type Presence = "online" | "offline";
/** One named check novad ran, e.g. 'mesh' or 'disk'. Status only: no free text. */
export interface HealthCheckResult {
    name: Identifier;
    status: HealthStatus;
}
/** The device's own health: the worst of its checks (healthy < unknown < degraded < unhealthy). With no checks the status is 'unknown': novad never reports 'healthy' without at least one check that ran. The hub refuses a report whose status is not the worst of its checks. */
export type DeviceHealthReport = {
    status: "unknown";
    checks: HealthCheckResult[];
} | {
    status: "healthy" | "degraded" | "unhealthy";
    checks: [HealthCheckResult, ...HealthCheckResult[]];
};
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
/** The last report the hub received from a device, kept with the time it arrived. */
export interface LastReport {
    reportedAt: Timestamp;
    /** true while the device is offline: the report is history, not the device's current state. */
    stale: boolean;
    report: DeviceReport;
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
    /** What it is; left out, a machine. Set by the pairing the owner started, never by the device's word. */
    kind?: DeviceKind;
    /** Computed when read, from lastSeenAt and the offline window: never a cached value. */
    presence: Presence;
    /** When the hub last heard from the device (a signed heartbeat). Absent until the first one. */
    lastSeenAt?: Timestamp;
    /** The hub's honest view of the device's health, computed by the hub (never taken from the device's word): the worst of the checks in the report it last received while the device is online, 'unknown' with no checks, and 'unknown' while it is offline or has not reported yet. A stale 'healthy' is never shown. */
    health: HealthStatus;
    /** The last report the device sent and when. While the device is offline it is marked stale: what the device said then, not its state now. */
    lastReport?: LastReport;
}
/** Another paired device, as the hub introduces it to a device. While the peer is online: its key (to check that the machine answering a probe is really it) and its mesh status (to reach it directly). An offline peer comes without mesh addresses or port: they may be out of date. */
export type Peer = {
    deviceId: Identifier;
    name: DeviceName;
    presence: "online";
    fingerprint: KeyFingerprint;
    /** The peer's mesh status from its current report. Online peers only. */
    mesh?: MeshStatus;
    /** Port of the peer's novad status endpoint. Online peers only. */
    listenPort?: number;
    /** The peer's device key: a probe counts only when the answer is signed with it. */
    publicKey: DevicePublicKey;
} | {
    deviceId: Identifier;
    name: DeviceName;
    presence: "offline";
    fingerprint: KeyFingerprint;
    mesh?: never;
    listenPort?: never;
    /** The peer's device key: a probe counts only when the answer is signed with it. */
    publicKey: DevicePublicKey;
};
/** The hub's answer to a heartbeat: when to send the next one, and the other paired devices. */
export interface HeartbeatResponse {
    /** Send the next heartbeat after this many milliseconds. */
    heartbeatMs: number;
    peers: Peer[];
}
/** Why the hub refused a signed device request (the 'refusal' next to 'error' in a 401 answer on /api/device/). Machine-readable, so novad can tell an unpaired machine from a clock that drifted. novad forgets its key only for 'unknown-device', and only when the answer is signed with the hub key it pinned (see contracts/ports/device-registry.port.ts). */
export interface DeviceAuthRefusal {
    /** unsigned: no signature header. malformed: a header that does not parse. unknown-device: the hub knows no device (or pairing) with that key id; it was unpaired, or the pairing ended. clock-skew: the request's time is outside the allowed window of the hub's clock (hubTime says what the hub's clock read). predates-restart: the request is stamped before the hub last started, or before the last request the hub accepted from that key before it restarted (a possible replay across a restart). replay: the nonce was used already. bad-signature: the signature does not check out with the key on record. */
    reason: "unsigned" | "malformed" | "unknown-device" | "clock-skew" | "predates-restart" | "replay" | "bad-signature";
    /** The hub's clock when it refused, so the device can report its offset. */
    hubTime: Timestamp;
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
        readonly kind: {
            readonly description: "What it is; left out, a machine. Set by the pairing the owner started, never by the device's word.";
            readonly $ref: "#/$defs/DeviceKind";
        };
        readonly presence: {
            readonly description: "Computed when read, from lastSeenAt and the offline window: never a cached value.";
            readonly $ref: "#/$defs/Presence";
        };
        readonly lastSeenAt: {
            readonly description: "When the hub last heard from the device (a signed heartbeat). Absent until the first one.";
            readonly $ref: "common.schema.json#/$defs/Timestamp";
        };
        readonly health: {
            readonly description: "The hub's honest view of the device's health, computed by the hub (never taken from the device's word): the worst of the checks in the report it last received while the device is online, 'unknown' with no checks, and 'unknown' while it is offline or has not reported yet. A stale 'healthy' is never shown.";
            readonly $ref: "common.schema.json#/$defs/HealthStatus";
        };
        readonly lastReport: {
            readonly description: "The last report the device sent and when. While the device is offline it is marked stale: what the device said then, not its state now.";
            readonly $ref: "#/$defs/LastReport";
        };
    };
    readonly $defs: {
        readonly DeviceKind: {
            readonly title: "DeviceKind";
            readonly description: "machine: a computer running novad; it has none of the owner's powers. phone: the owner's phone; its signed requests are the owner's, until the owner removes it (owner, 2026-12-06).";
            readonly type: "string";
            readonly enum: readonly ["machine", "phone"];
        };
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
            readonly description: "The device's own health: the worst of its checks (healthy < unknown < degraded < unhealthy). With no checks the status is 'unknown': novad never reports 'healthy' without at least one check that ran. The hub refuses a report whose status is not the worst of its checks.";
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
            readonly oneOf: readonly [{
                readonly description: "Nothing to go on, or the worst check is unknown.";
                readonly properties: {
                    readonly status: {
                        readonly const: "unknown";
                    };
                };
            }, {
                readonly description: "A verdict: needs at least one check that ran.";
                readonly required: readonly ["checks"];
                readonly properties: {
                    readonly status: {
                        readonly enum: readonly ["healthy", "degraded", "unhealthy"];
                    };
                    readonly checks: {
                        readonly minItems: 1;
                    };
                };
            }];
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
            readonly description: "Another paired device, as the hub introduces it to a device. While the peer is online: its key (to check that the machine answering a probe is really it) and its mesh status (to reach it directly). An offline peer comes without mesh addresses or port: they may be out of date.";
            readonly type: "object";
            readonly additionalProperties: false;
            readonly required: readonly ["deviceId", "name", "presence", "fingerprint", "publicKey"];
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
                    readonly description: "The peer's mesh status from its current report. Online peers only.";
                    readonly $ref: "#/$defs/MeshStatus";
                };
                readonly listenPort: {
                    readonly description: "Port of the peer's novad status endpoint. Online peers only.";
                    readonly type: "integer";
                    readonly minimum: 1;
                    readonly maximum: 65535;
                };
                readonly publicKey: {
                    readonly description: "The peer's device key: a probe counts only when the answer is signed with it.";
                    readonly $ref: "#/$defs/DevicePublicKey";
                };
            };
            readonly oneOf: readonly [{
                readonly description: "Online: how to reach it.";
                readonly properties: {
                    readonly presence: {
                        readonly const: "online";
                    };
                };
            }, {
                readonly description: "Offline: no addresses.";
                readonly properties: {
                    readonly presence: {
                        readonly const: "offline";
                    };
                    readonly mesh: false;
                    readonly listenPort: false;
                };
            }];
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
        readonly LastReport: {
            readonly title: "LastReport";
            readonly description: "The last report the hub received from a device, kept with the time it arrived.";
            readonly type: "object";
            readonly additionalProperties: false;
            readonly required: readonly ["reportedAt", "stale", "report"];
            readonly properties: {
                readonly reportedAt: {
                    readonly $ref: "common.schema.json#/$defs/Timestamp";
                };
                readonly stale: {
                    readonly description: "true while the device is offline: the report is history, not the device's current state.";
                    readonly type: "boolean";
                };
                readonly report: {
                    readonly $ref: "#/$defs/DeviceReport";
                };
            };
        };
        readonly DeviceAuthRefusal: {
            readonly title: "DeviceAuthRefusal";
            readonly description: "Why the hub refused a signed device request (the 'refusal' next to 'error' in a 401 answer on /api/device/). Machine-readable, so novad can tell an unpaired machine from a clock that drifted. novad forgets its key only for 'unknown-device', and only when the answer is signed with the hub key it pinned (see contracts/ports/device-registry.port.ts).";
            readonly type: "object";
            readonly additionalProperties: false;
            readonly required: readonly ["reason", "hubTime"];
            readonly properties: {
                readonly reason: {
                    readonly description: "unsigned: no signature header. malformed: a header that does not parse. unknown-device: the hub knows no device (or pairing) with that key id; it was unpaired, or the pairing ended. clock-skew: the request's time is outside the allowed window of the hub's clock (hubTime says what the hub's clock read). predates-restart: the request is stamped before the hub last started, or before the last request the hub accepted from that key before it restarted (a possible replay across a restart). replay: the nonce was used already. bad-signature: the signature does not check out with the key on record.";
                    readonly type: "string";
                    readonly enum: readonly ["unsigned", "malformed", "unknown-device", "clock-skew", "predates-restart", "replay", "bad-signature"];
                };
                readonly hubTime: {
                    readonly description: "The hub's clock when it refused, so the device can report its offset.";
                    readonly $ref: "common.schema.json#/$defs/Timestamp";
                };
            };
        };
    };
};
