// Device registry port: pairing machines with the hub, knowing who they are,
// and keeping their presence (identity & pairing, BUILD thin; novad, #5a;
// docs/spec/13-build-vs-integrate-map-v3.md). The hub calls it from its HTTP
// API; novad (apps/novad, Go) is the client on every machine.
//
// This is the device layer. Web sign-in for people is RequestAuthPort
// (Authentik, #27); the two never share credentials. The mesh itself is
// Tailscale/Headscale (#3): Nova integrates it, never builds it. novad reads
// the local mesh client and reports it (MeshStatus), and the hub introduces
// paired devices to each other (Peer), so they can talk directly over the mesh.
//
// Pairing (the "copyable command" form; a QR code for a phone carries the
// same three things: hub URL, hub fingerprint, code):
//
//   1. The owner, signed in, starts a pairing on the hub: createPairing()
//      gives a pairing code (single use, short-lived) and the hub's identity.
//   2. On the machine:  novad pair --hub <url> --hub-fingerprint <fp>
//      novad asks for the code, makes an Ed25519 key pair (the private key
//      never leaves the machine), and claims: claimPairing({ code, publicKey,
//      name, platform, nonce }). The hub signs the claim back with its own
//      key; novad refuses a hub whose key does not match the fingerprint.
//      novad prints the fingerprint of its own key.
//   3. The owner compares that fingerprint with the one the hub shows and
//      confirms with it: confirmPairing(id, fingerprint). A fingerprint that
//      differs cancels the pairing: another machine may have claimed the code.
//   4. novad polls pairingStatus() (signed with its new key) and learns its
//      device id. From then on every request it makes is signed.
//
// Request signing (every device request after the claim). There is no bearer
// credential: a captured request cannot be replayed, and nothing reusable
// ever crosses the network after the one-time code.
//
//   Authorization: Nova-Device-Sig-V1 key="<keyId>", ts="<unix ms>", nonce="<n>", sig="<s>"
//
//   keyId  "device:<deviceId>" once paired, "pairing:<pairingId>" while waiting
//          for the owner's confirmation.
//   nonce  16 random bytes, base64url (22 characters); used once per key.
//   sig    Ed25519 signature, base64url, over deviceSignatureMessage(...).
//   The request's time must be within SIGNATURE_MAX_SKEW_MS of the hub's clock.
//
// Fingerprints: the first 16 bytes of SHA-256 over the raw 32-byte public
// key, lower-case hex in eight groups of four (KeyFingerprint). Shared test
// vectors for every language: tests/fixtures/device-identity/vectors.json.
//
// Guarantees every implementation keeps (contract suite: tests/contract/device-registry/):
// - A pairing code is accepted once, before its expiry, and never appears in
//   a record, an event, an error, health() or a log line. A wrong or spent
//   code is NovaPermissionDeniedError, the same for every case. After
//   MAX_FAILED_CLAIMS wrong codes in a row, every pairing still waiting for a
//   claim is cancelled, so a code cannot be guessed.
// - Confirmation needs the fingerprint of the claimed key; a different one
//   cancels the pairing (NovaConflictError).
// - authenticate() never throws, and gives NovaPermissionDeniedError for a
//   missing, malformed, unknown, expired-time, replayed or wrongly signed
//   request, and for an unpaired device's key.
// - Presence: a device is online from its first signed heartbeat and goes
//   offline when none arrives within the offline window. Its health is what
//   it last reported while online and "unknown" while offline.
// - Events (contracts/events/base-events.schema.json) carry ids and statuses
//   only: device.pairing-claimed, device.paired, device.unpaired,
//   device.presence-changed, device.health-changed.
// - A device never appears in its own peer list; an unpaired device appears in
//   nobody's.

import type { DeviceRecord, HeartbeatResponse } from "../schemas/device.ts";
import type { HubIdentity, Pairing, PairingClaimResponse, PairingCode, PairingStatus } from "../schemas/pairing.ts";
import type { Identifier } from "../schemas/common.ts";
import type { Result, ServiceHealth } from "./primitives.ts";

/** Authorization scheme of a signed device request. */
export const DEVICE_SIGNATURE_SCHEME = "Nova-Device-Sig-V1";

/** A signed request's ts may differ from the hub's clock by at most this. */
export const SIGNATURE_MAX_SKEW_MS = 120_000;

/** Wrong codes in a row after which every pairing waiting for a claim is cancelled. */
export const MAX_FAILED_CLAIMS = 5;

/**
 * The exact bytes (UTF-8) a device signs for a request. `path` includes the
 * query string; `bodySha256Hex` is the lower-case hex SHA-256 of the raw body
 * (of the empty string for a request without one).
 */
export function deviceSignatureMessage(parts: {
  method: string;
  path: string;
  keyId: string;
  ts: string;
  nonce: string;
  bodySha256Hex: string;
}): string {
  return ["nova-device-sig-v1", parts.method.toUpperCase(), parts.path, parts.keyId, parts.ts, parts.nonce, parts.bodySha256Hex].join("\n");
}

/** The exact bytes (UTF-8) the hub signs in a PairingClaimResponse (hubSignature). */
export function hubClaimMessage(parts: { pairingId: string; devicePublicKey: string; nonce: string; fingerprint: string }): string {
  return ["nova-hub-claim-v1", parts.pairingId, parts.devicePublicKey, parts.nonce, parts.fingerprint].join("\n");
}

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
export type DeviceCaller = { kind: "device"; deviceId: Identifier } | { kind: "pairing"; pairingId: Identifier };

export interface DeviceRegistryPort {
  /** The hub's identity key (made on first start, kept across restarts). */
  hubIdentity(): Promise<Result<HubIdentity>>;

  // Owner side: the hub API calls these for a signed-in owner only.

  /** Starts a pairing: a fresh code, valid until the pairing's expiresAt. */
  createPairing(): Promise<Result<NewPairing>>;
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

  // Device side: novad calls these through the hub's /api/device/ routes.

  /**
   * A machine claims a pairing with its code. `request` is the parsed body,
   * validated here against PairingClaimRequest (NovaInvalidInputError, never
   * echoing the code). A wrong, spent or expired code: NovaPermissionDeniedError.
   */
  claimPairing(request: unknown): Promise<Result<PairingClaimResponse>>;
  /** Verifies a signed request (see the top of this file). */
  authenticate(request: DeviceRequest): Promise<Result<DeviceCaller>>;
  /** For a "pairing" caller: how its pairing stands. */
  pairingStatus(pairingId: Identifier): Promise<Result<PairingStatus>>;
  /**
   * For a "device" caller: records the report (validated against
   * DeviceReport), marks the device online, and answers with the peers.
   */
  heartbeat(deviceId: Identifier, report: unknown): Promise<Result<HeartbeatResponse>>;

  health(): Promise<ServiceHealth>;
}
