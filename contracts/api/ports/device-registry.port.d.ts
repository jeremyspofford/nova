import type { NovaPermissionDeniedError } from "../errors/errors.ts";
import type { DeviceAuthRefusal, DeviceRecord, HeartbeatResponse } from "../schemas/device.ts";
import type { HubIdentity, Pairing, PairingClaimResponse, PairingCode, PairingStatus } from "../schemas/pairing.ts";
import type { Identifier } from "../schemas/common.ts";
import type { Err, Ok, Result, ServiceHealth } from "./primitives.ts";
/** Authorization scheme of a signed device request. */
export declare const DEVICE_SIGNATURE_SCHEME = "Nova-Device-Sig-V1";
/** A signed request's ts may differ from the hub's clock by at most this. */
export declare const SIGNATURE_MAX_SKEW_MS = 120000;
/** Wrong codes in a row after which every pairing waiting for a claim is cancelled. */
export declare const MAX_FAILED_CLAIMS = 5;
/**
 * The exact bytes (UTF-8) a device signs for a request. `path` includes the
 * query string; `bodySha256Hex` is the lower-case hex SHA-256 of the raw body
 * (of the empty string for a request without one).
 */
export declare function deviceSignatureMessage(parts: {
    method: string;
    path: string;
    keyId: string;
    ts: string;
    nonce: string;
    bodySha256Hex: string;
}): string;
/** The exact bytes (UTF-8) the hub signs in a PairingClaimResponse (hubSignature). */
export declare function hubClaimMessage(parts: {
    pairingId: string;
    devicePublicKey: string;
    nonce: string;
    fingerprint: string;
}): string;
/** Response header of a signed hub answer (lower-case, as node:http and Go's canonical form both match it). */
export declare const HUB_ANSWER_SIGNATURE_HEADER = "nova-hub-signature";
/**
 * The exact bytes (UTF-8) the hub signs for its answer to a device request:
 * the request's key id and nonce, the HTTP status, and the lower-case hex
 * SHA-256 of the answer's body.
 */
export declare function hubAnswerMessage(parts: {
    keyId: string;
    nonce: string;
    status: number;
    bodySha256Hex: string;
}): string;
/** A peer-probe challenge: 16 random bytes, base64url (22 characters). */
export declare const PROBE_CHALLENGE_PATTERN: RegExp;
/** The exact bytes (UTF-8) a device signs, with its device key, to answer a peer's probe challenge. */
export declare function peerProbeMessage(parts: {
    deviceId: string;
    challenge: string;
}): string;
/**
 * What a person compares when pairing a phone, e.g. "482 913": both screens
 * work it out from the key's fingerprint. Six digits are enough because it
 * shows only after the hub took a claim: whoever claims with an overheard code
 * has no number on the owner's phone to aim for.
 */
export declare function pairingNumber(fingerprint: string): string;
/** The parts of a signed request's Authorization header. */
export interface DeviceSignatureHeader {
    keyId: string;
    ts: string;
    nonce: string;
    sig: string;
}
/** Parses an Authorization header of the scheme above; undefined when it is not one. Never throws. */
export declare function parseDeviceSignatureHeader(header: unknown): DeviceSignatureHeader | undefined;
/** authenticate()'s answer: the caller, or a refusal saying why. */
export type DeviceAuthResult = Ok<DeviceCaller> | (Err<NovaPermissionDeniedError> & {
    readonly refusal: DeviceAuthRefusal;
});
/** A newly started pairing: the code is handed to the owner once and kept nowhere in clear. */
export interface NewPairing {
    pairing: Pairing;
    code: PairingCode;
    hub: HubIdentity;
}
/** A device request as authenticate() sees it. */
export interface DeviceRequest {
    method: string;
    /** Path with query string, exactly as sent, e.g. "/api/device/heartbeat". */
    path: string;
    /** Header names lower-cased, as node:http gives them. */
    headers: Record<string, string | string[] | undefined>;
    /** The raw request body (empty for none). */
    body: Uint8Array;
}
/** Who signed a device request. */
export type DeviceCaller = {
    kind: "device";
    deviceId: Identifier;
} | {
    kind: "pairing";
    pairingId: Identifier;
};
export interface DeviceRegistryPort {
    /** The hub's identity key (made on first start, kept across restarts). */
    hubIdentity(): Promise<Result<HubIdentity>>;
    /** Starts a pairing: a fresh code, valid until the pairing's expiresAt. */
    createPairing(): Promise<Result<NewPairing>>;
    /** Starts a pairing of the owner's phone, cancelling an unfinished one. A registry without it pairs no phones. */
    createPhonePairing?(): Promise<Result<NewPairing>>;
    /** Pairings not yet ended (open or claimed), newest first. */
    listPairings(): Promise<Result<Pairing[]>>;
    /** NovaNotFoundError for an unknown pairing. */
    getPairing(pairingId: Identifier): Promise<Result<Pairing>>;
    /**
     * Confirms a claimed pairing when `fingerprint` is the claimed key's: the
     * device is registered. A different fingerprint cancels the pairing
     * (NovaConflictError). NovaConflictError also for a pairing not in
     * "claimed" (open, ended, expired).
     */
    confirmPairing(pairingId: Identifier, fingerprint: string): Promise<Result<DeviceRecord>>;
    /** Cancels an open or claimed pairing. NovaConflictError when it has already ended. */
    cancelPairing(pairingId: Identifier): Promise<Result<Pairing>>;
    listDevices(): Promise<Result<DeviceRecord[]>>;
    /** NovaNotFoundError for an unknown device. */
    getDevice(deviceId: Identifier): Promise<Result<DeviceRecord>>;
    /** Removes the device; its key is refused from now on. NovaNotFoundError for an unknown device. */
    unpair(deviceId: Identifier, by: "owner" | "device"): Promise<Result<void>>;
    /**
     * A machine claims a pairing with its code. `request` is the parsed body,
     * validated here against PairingClaimRequest (NovaInvalidInputError, never
     * echoing the code). A wrong, spent or expired code: NovaPermissionDeniedError.
     */
    claimPairing(request: unknown): Promise<Result<PairingClaimResponse>>;
    /** Verifies a signed request (see the top of this file); a refusal says why. */
    authenticate(request: DeviceRequest): Promise<DeviceAuthResult>;
    /** The hub key's signature (base64url) over hubAnswerMessage(parts), for HUB_ANSWER_SIGNATURE_HEADER. */
    signAnswer(parts: {
        keyId: string;
        nonce: string;
        status: number;
        bodySha256Hex: string;
    }): string;
    /** For a "pairing" caller: how its pairing stands. */
    pairingStatus(pairingId: Identifier): Promise<Result<PairingStatus>>;
    /**
     * For a "device" caller: records the report (validated against
     * DeviceReport, and its status must be the worst of its checks), marks the
     * device online, and answers with the peers.
     */
    heartbeat(deviceId: Identifier, report: unknown): Promise<Result<HeartbeatResponse>>;
    health(): Promise<ServiceHealth>;
}
