import type { Identifier, Timestamp } from "./common.ts";
import type { DeviceKind, DeviceName, DevicePublicKey, KeyFingerprint, Platform } from "./device.ts";
/** What the claiming machine said about itself. The fingerprint is what the owner compares with the one novad prints. */
export interface PairingClaim {
    name: DeviceName;
    platform: Platform;
    fingerprint: KeyFingerprint;
    claimedAt: Timestamp;
}
/** One pairing of a machine with the hub (identity & pairing, docs/spec/13-build-vs-integrate-map-v3.md). The owner starts it on the hub and gets a short-lived, single-use pairing code; the machine claims it with the code and its new public key; the owner compares the key fingerprint novad prints with the one the hub shows and confirms. The code itself is never part of a pairing record, an event, a log line or an error. */
export type Pairing = {
    pairingId: Identifier;
    /** open: waiting for a machine to claim the code. claimed: a machine claimed it; waiting for the owner to compare fingerprints and confirm. confirmed: the machine is paired (deviceId). cancelled: the owner cancelled it, or too many wrong codes were tried. expired: not confirmed in time. */
    state: "open";
    /** What the owner is pairing; left out, a machine. Only a claim that says the same kind is accepted. */
    kind?: DeviceKind;
    createdAt: Timestamp;
    /** After this the code is refused and an unconfirmed claim lapses. */
    expiresAt: Timestamp;
    claim?: never;
    deviceId?: never;
} | {
    pairingId: Identifier;
    /** open: waiting for a machine to claim the code. claimed: a machine claimed it; waiting for the owner to compare fingerprints and confirm. confirmed: the machine is paired (deviceId). cancelled: the owner cancelled it, or too many wrong codes were tried. expired: not confirmed in time. */
    state: "claimed";
    /** What the owner is pairing; left out, a machine. Only a claim that says the same kind is accepted. */
    kind?: DeviceKind;
    createdAt: Timestamp;
    /** After this the code is refused and an unconfirmed claim lapses. */
    expiresAt: Timestamp;
    claim: PairingClaim;
    deviceId?: never;
} | {
    pairingId: Identifier;
    /** open: waiting for a machine to claim the code. claimed: a machine claimed it; waiting for the owner to compare fingerprints and confirm. confirmed: the machine is paired (deviceId). cancelled: the owner cancelled it, or too many wrong codes were tried. expired: not confirmed in time. */
    state: "confirmed";
    /** What the owner is pairing; left out, a machine. Only a claim that says the same kind is accepted. */
    kind?: DeviceKind;
    createdAt: Timestamp;
    /** After this the code is refused and an unconfirmed claim lapses. */
    expiresAt: Timestamp;
    claim: PairingClaim;
    /** The paired device, once confirmed. */
    deviceId: Identifier;
} | {
    pairingId: Identifier;
    /** open: waiting for a machine to claim the code. claimed: a machine claimed it; waiting for the owner to compare fingerprints and confirm. confirmed: the machine is paired (deviceId). cancelled: the owner cancelled it, or too many wrong codes were tried. expired: not confirmed in time. */
    state: "cancelled" | "expired";
    /** What the owner is pairing; left out, a machine. Only a claim that says the same kind is accepted. */
    kind?: DeviceKind;
    createdAt: Timestamp;
    /** After this the code is refused and an unconfirmed claim lapses. */
    expiresAt: Timestamp;
    claim?: PairingClaim;
    deviceId?: never;
};
/** A pairing code as the owner reads it: eight characters of Crockford base32 (no I, L, O, U), optionally split in two by a hyphen, e.g. 'K7QM-3XWD'. Single use, short-lived. A credential: never logged, never echoed in an error or event. */
export type PairingCode = string;
/** The hub's own Ed25519 identity key. Its fingerprint is printed in the pairing command, and novad refuses a hub whose key does not match it. */
export interface HubIdentity {
    publicKey: DevicePublicKey;
    fingerprint: KeyFingerprint;
}
/** Body of POST /api/device/claim: the machine presents the code and the public key it will sign with from now on. */
export interface PairingClaimRequest {
    code: PairingCode;
    publicKey: DevicePublicKey;
    name: DeviceName;
    platform: Platform;
    /** What is claiming; left out, a machine (novad). It must be the kind the owner started the pairing for. */
    kind?: DeviceKind;
    /** 16 random bytes, base64url: the hub signs it back so novad knows which hub answered. */
    nonce: string;
}
/** The hub's answer to a claim. hubSignature is the hub key's Ed25519 signature (base64url) over the claim message (see contracts/ports/device-registry.port.ts). */
export interface PairingClaimResponse {
    pairingId: Identifier;
    /** The fingerprint of the key the hub received: what the owner will be asked to compare. */
    fingerprint: KeyFingerprint;
    expiresAt: Timestamp;
    hub: HubIdentity;
    hubSignature: string;
}
/** What a claiming machine may learn about its own pairing (GET /api/device/pairing, signed with the claimed key). */
export type PairingStatus = {
    pairingId: Identifier;
    state: "confirmed";
    deviceId: Identifier;
} | {
    pairingId: Identifier;
    state: "claimed" | "cancelled" | "expired";
    deviceId?: never;
};
/** The JSON Schema (draft 2020-12) these types are generated from. */
export declare const pairingSchema: {
    readonly $schema: "https://json-schema.org/draft/2020-12/schema";
    readonly $id: "https://nova.invalid/contracts/schemas/pairing.schema.json";
    readonly title: "Pairing";
    readonly description: "One pairing of a machine with the hub (identity & pairing, docs/spec/13-build-vs-integrate-map-v3.md). The owner starts it on the hub and gets a short-lived, single-use pairing code; the machine claims it with the code and its new public key; the owner compares the key fingerprint novad prints with the one the hub shows and confirms. The code itself is never part of a pairing record, an event, a log line or an error.";
    readonly type: "object";
    readonly additionalProperties: false;
    readonly required: readonly ["pairingId", "state", "createdAt", "expiresAt"];
    readonly properties: {
        readonly pairingId: {
            readonly $ref: "common.schema.json#/$defs/Identifier";
        };
        readonly state: {
            readonly description: "open: waiting for a machine to claim the code. claimed: a machine claimed it; waiting for the owner to compare fingerprints and confirm. confirmed: the machine is paired (deviceId). cancelled: the owner cancelled it, or too many wrong codes were tried. expired: not confirmed in time.";
            readonly type: "string";
            readonly enum: readonly ["open", "claimed", "confirmed", "cancelled", "expired"];
        };
        readonly kind: {
            readonly description: "What the owner is pairing; left out, a machine. Only a claim that says the same kind is accepted.";
            readonly $ref: "device.schema.json#/$defs/DeviceKind";
        };
        readonly createdAt: {
            readonly $ref: "common.schema.json#/$defs/Timestamp";
        };
        readonly expiresAt: {
            readonly description: "After this the code is refused and an unconfirmed claim lapses.";
            readonly $ref: "common.schema.json#/$defs/Timestamp";
        };
        readonly claim: {
            readonly $ref: "#/$defs/PairingClaim";
        };
        readonly deviceId: {
            readonly description: "The paired device, once confirmed.";
            readonly $ref: "common.schema.json#/$defs/Identifier";
        };
    };
    readonly oneOf: readonly [{
        readonly description: "Nobody has claimed the code yet.";
        readonly properties: {
            readonly state: {
                readonly const: "open";
            };
            readonly claim: false;
            readonly deviceId: false;
        };
    }, {
        readonly description: "Claimed; the owner has not confirmed.";
        readonly required: readonly ["claim"];
        readonly properties: {
            readonly state: {
                readonly const: "claimed";
            };
            readonly deviceId: false;
        };
    }, {
        readonly description: "Confirmed: the device exists.";
        readonly required: readonly ["claim", "deviceId"];
        readonly properties: {
            readonly state: {
                readonly const: "confirmed";
            };
        };
    }, {
        readonly description: "Ended without a device.";
        readonly properties: {
            readonly state: {
                readonly enum: readonly ["cancelled", "expired"];
            };
            readonly deviceId: false;
        };
    }];
    readonly $defs: {
        readonly PairingClaim: {
            readonly title: "PairingClaim";
            readonly description: "What the claiming machine said about itself. The fingerprint is what the owner compares with the one novad prints.";
            readonly type: "object";
            readonly additionalProperties: false;
            readonly required: readonly ["name", "platform", "fingerprint", "claimedAt"];
            readonly properties: {
                readonly name: {
                    readonly $ref: "device.schema.json#/$defs/DeviceName";
                };
                readonly platform: {
                    readonly $ref: "device.schema.json#/$defs/Platform";
                };
                readonly fingerprint: {
                    readonly $ref: "device.schema.json#/$defs/KeyFingerprint";
                };
                readonly claimedAt: {
                    readonly $ref: "common.schema.json#/$defs/Timestamp";
                };
            };
        };
        readonly PairingCode: {
            readonly title: "PairingCode";
            readonly description: "A pairing code as the owner reads it: eight characters of Crockford base32 (no I, L, O, U), optionally split in two by a hyphen, e.g. 'K7QM-3XWD'. Single use, short-lived. A credential: never logged, never echoed in an error or event.";
            readonly type: "string";
            readonly minLength: 8;
            readonly maxLength: 9;
            readonly pattern: "^[0-9A-HJKMNP-TV-Z]{4}-?[0-9A-HJKMNP-TV-Z]{4}$";
        };
        readonly HubIdentity: {
            readonly title: "HubIdentity";
            readonly description: "The hub's own Ed25519 identity key. Its fingerprint is printed in the pairing command, and novad refuses a hub whose key does not match it.";
            readonly type: "object";
            readonly additionalProperties: false;
            readonly required: readonly ["publicKey", "fingerprint"];
            readonly properties: {
                readonly publicKey: {
                    readonly $ref: "device.schema.json#/$defs/DevicePublicKey";
                };
                readonly fingerprint: {
                    readonly $ref: "device.schema.json#/$defs/KeyFingerprint";
                };
            };
        };
        readonly PairingClaimRequest: {
            readonly title: "PairingClaimRequest";
            readonly description: "Body of POST /api/device/claim: the machine presents the code and the public key it will sign with from now on.";
            readonly type: "object";
            readonly additionalProperties: false;
            readonly required: readonly ["code", "publicKey", "name", "platform", "nonce"];
            readonly properties: {
                readonly code: {
                    readonly $ref: "#/$defs/PairingCode";
                };
                readonly publicKey: {
                    readonly $ref: "device.schema.json#/$defs/DevicePublicKey";
                };
                readonly name: {
                    readonly $ref: "device.schema.json#/$defs/DeviceName";
                };
                readonly platform: {
                    readonly $ref: "device.schema.json#/$defs/Platform";
                };
                readonly kind: {
                    readonly description: "What is claiming; left out, a machine (novad). It must be the kind the owner started the pairing for.";
                    readonly $ref: "device.schema.json#/$defs/DeviceKind";
                };
                readonly nonce: {
                    readonly description: "16 random bytes, base64url: the hub signs it back so novad knows which hub answered.";
                    readonly type: "string";
                    readonly minLength: 22;
                    readonly maxLength: 22;
                    readonly pattern: "^[A-Za-z0-9_-]{22}$";
                };
            };
        };
        readonly PairingClaimResponse: {
            readonly title: "PairingClaimResponse";
            readonly description: "The hub's answer to a claim. hubSignature is the hub key's Ed25519 signature (base64url) over the claim message (see contracts/ports/device-registry.port.ts).";
            readonly type: "object";
            readonly additionalProperties: false;
            readonly required: readonly ["pairingId", "fingerprint", "expiresAt", "hub", "hubSignature"];
            readonly properties: {
                readonly pairingId: {
                    readonly $ref: "common.schema.json#/$defs/Identifier";
                };
                readonly fingerprint: {
                    readonly description: "The fingerprint of the key the hub received: what the owner will be asked to compare.";
                    readonly $ref: "device.schema.json#/$defs/KeyFingerprint";
                };
                readonly expiresAt: {
                    readonly $ref: "common.schema.json#/$defs/Timestamp";
                };
                readonly hub: {
                    readonly $ref: "#/$defs/HubIdentity";
                };
                readonly hubSignature: {
                    readonly type: "string";
                    readonly minLength: 86;
                    readonly maxLength: 86;
                    readonly pattern: "^[A-Za-z0-9_-]{86}$";
                };
            };
        };
        readonly PairingStatus: {
            readonly title: "PairingStatus";
            readonly description: "What a claiming machine may learn about its own pairing (GET /api/device/pairing, signed with the claimed key).";
            readonly type: "object";
            readonly additionalProperties: false;
            readonly required: readonly ["pairingId", "state"];
            readonly properties: {
                readonly pairingId: {
                    readonly $ref: "common.schema.json#/$defs/Identifier";
                };
                readonly state: {
                    readonly type: "string";
                    readonly enum: readonly ["claimed", "confirmed", "cancelled", "expired"];
                };
                readonly deviceId: {
                    readonly $ref: "common.schema.json#/$defs/Identifier";
                };
            };
            readonly oneOf: readonly [{
                readonly required: readonly ["deviceId"];
                readonly properties: {
                    readonly state: {
                        readonly const: "confirmed";
                    };
                };
            }, {
                readonly properties: {
                    readonly state: {
                        readonly enum: readonly ["claimed", "cancelled", "expired"];
                    };
                    readonly deviceId: false;
                };
            }];
        };
    };
};
