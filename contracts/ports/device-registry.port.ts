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
// Pairing a phone (owner, 2026-12-06: "Pair my phone"). The same steps, with
// createPhonePairing() in place of createPairing(); the phone is the installed
// console (apps/console), and the owner types the code in it. Both screens
// then show pairingNumber(fingerprint): the phone of its own key, the hub's
// own machine of the key that claimed. A paired phone's signed requests are
// the owner's (RequestAuthPort), so:
//   - the kind (DeviceKind) comes from the pairing the owner started; a claim
//     of another kind is a wrong code. A machine's key never becomes a phone's.
//   - one phone pairing at a time: starting one cancels an unfinished one.
//   - wrong phone codes cancel nothing, so nobody can keep the owner from
//     pairing by sending them: a code is 40 random bits and lives minutes, and
//     guessing it only gets a claim the owner still has to confirm. Wrong
//     machine codes cancel machine pairings only, as before.
//   - a phone is not a machine: heartbeat() refuses it and it is nobody's peer.
//   - lastSeenAt is its last signed request.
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
//   The request's time must be within SIGNATURE_MAX_SKEW_MS of the hub's clock,
//   and not before the hub last started (nor before the last request the hub
//   accepted from that key before it restarted): a captured request cannot be
//   replayed across a hub restart, when the hub's nonce memory is empty.
//
// A refused request is told why (DeviceAuthRefusal in
// contracts/schemas/device.schema.json, as "refusal" next to "error" in the
// 401 answer): unknown-device, clock-skew (with the hub's time), replay,
// predates-restart, bad-signature, malformed, unsigned.
//
// Hub answers are signed too. Every answer to a request whose signature
// header parses carries
//
//   Nova-Hub-Signature: <Ed25519 signature by the hub key, base64url, over hubAnswerMessage(...)>
//
// bound to the request's key id and nonce, the HTTP status and the body. novad
// checks it against the hub key it pinned at pairing:
//   - a 2xx answer without a good signature is not used (peers, device id);
//   - only a correctly signed "unknown-device" refusal makes novad forget its
//     key. Any other refusal, or an unsigned one (anyone on the path can
//     forge a 401 over plain HTTP), leaves the key alone: novad reports what
//     happened, backs off and retries.
//
// Peer probes: a peer counts as reachable only when its novad, asked on a
// mesh address with a fresh challenge, answers with a signature over
// peerProbeMessage(...) by the device key the hub introduced (Peer.publicKey).
//
// Fingerprints: the first 16 bytes of SHA-256 over the raw 32-byte public
// key, lower-case hex in eight groups of four (KeyFingerprint). Shared test
// vectors for every language: tests/fixtures/device-identity/vectors.json.
//
// Guarantees every implementation keeps (contract suite: tests/contract/device-registry/):
// - A pairing code is accepted once, before its expiry, and never appears in
//   a record, an event, an error, health() or a log line. A wrong or spent
//   code is NovaPermissionDeniedError, the same for every case. After
//   MAX_FAILED_CLAIMS wrong codes in a row, every machine pairing still
//   waiting for a claim is cancelled, so a code cannot be guessed (a phone's:
//   see above).
// - Confirmation needs the fingerprint of the claimed key; a different one
//   cancels the pairing (NovaConflictError).
// - authenticate() never throws, and gives NovaPermissionDeniedError with the
//   refusal's reason for a missing, malformed, unknown, expired-time,
//   pre-restart, replayed or wrongly signed request, and for an unpaired
//   device's key (unknown-device).
// - signAnswer() signs with the hub key that hubIdentity() names.
// - Presence is computed when read: online while the last signed heartbeat
//   is within the offline window, offline after (and after a hub restart,
//   until the next heartbeat). The offline events come from a sweep.
// - Health is computed by the hub from the report's checks: the worst of
//   them, "unknown" with none, and "unknown" while the device is offline. A
//   report whose status is not the worst of its checks is refused. An offline
//   device's last report is kept, marked stale.
// - A key may hold one pairing at a time: it cannot claim a second pairing
//   while one it claimed is waiting or while it is paired.
// - Events (contracts/events/base-events.schema.json) carry ids and statuses
//   only: device.pairing-claimed, device.paired, device.unpaired,
//   device.presence-changed, device.health-changed.
// - A device never appears in its own peer list; an unpaired device appears in
//   nobody's; an offline peer comes without mesh addresses or port.

import type { NovaPermissionDeniedError } from "../errors/errors.ts";
import type { DeviceAuthRefusal, DeviceRecord, HeartbeatResponse } from "../schemas/device.ts";
import type { HubIdentity, Pairing, PairingClaimResponse, PairingCode, PairingStatus } from "../schemas/pairing.ts";
import type { Identifier } from "../schemas/common.ts";
import type { Err, Ok, Result, ServiceHealth } from "./primitives.ts";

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

/** Response header of a signed hub answer (lower-case, as node:http and Go's canonical form both match it). */
export const HUB_ANSWER_SIGNATURE_HEADER = "nova-hub-signature";

/**
 * The exact bytes (UTF-8) the hub signs for its answer to a device request:
 * the request's key id and nonce, the HTTP status, and the lower-case hex
 * SHA-256 of the answer's body.
 */
export function hubAnswerMessage(parts: { keyId: string; nonce: string; status: number; bodySha256Hex: string }): string {
  return ["nova-hub-answer-v1", parts.keyId, parts.nonce, String(parts.status), parts.bodySha256Hex].join("\n");
}

/** A peer-probe challenge: 16 random bytes, base64url (22 characters). */
export const PROBE_CHALLENGE_PATTERN = /^[A-Za-z0-9_-]{22}$/;

/** The exact bytes (UTF-8) a device signs, with its device key, to answer a peer's probe challenge. */
export function peerProbeMessage(parts: { deviceId: string; challenge: string }): string {
  return ["nova-peer-probe-v1", parts.deviceId, parts.challenge].join("\n");
}

/**
 * What a person compares when pairing a phone, e.g. "482 913": both screens
 * work it out from the key's fingerprint. Six digits are enough because it
 * shows only after the hub took a claim: whoever claims with an overheard code
 * has no number on the owner's phone to aim for.
 */
export function pairingNumber(fingerprint: string): string {
  const n = String(Number.parseInt(fingerprint.replace(/[^0-9a-f]/gi, "").slice(0, 12), 16) % 1_000_000).padStart(6, "0");
  return `${n.slice(0, 3)} ${n.slice(3)}`;
}

/** The parts of a signed request's Authorization header. */
export interface DeviceSignatureHeader {
  keyId: string;
  ts: string;
  nonce: string;
  sig: string;
}

const SIGNATURE_HEADER = new RegExp(
  `^${DEVICE_SIGNATURE_SCHEME} key="((?:device|pairing):[a-z0-9]+(?:-[a-z0-9]+)*)", ts="(\\d{1,15})", nonce="([A-Za-z0-9_-]{22})", sig="([A-Za-z0-9_-]{86})"$`,
);

/** Parses an Authorization header of the scheme above; undefined when it is not one. Never throws. */
export function parseDeviceSignatureHeader(header: unknown): DeviceSignatureHeader | undefined {
  if (typeof header !== "string" || header.length > 400) return undefined;
  const m = SIGNATURE_HEADER.exec(header);
  if (!m) return undefined;
  return { keyId: m[1]!, ts: m[2]!, nonce: m[3]!, sig: m[4]! };
}

/** authenticate()'s answer: the caller, or a refusal saying why. */
export type DeviceAuthResult = Ok<DeviceCaller> | (Err<NovaPermissionDeniedError> & { readonly refusal: DeviceAuthRefusal });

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

  // Device side: novad calls these through the hub's /api/device/ routes.

  /**
   * A machine claims a pairing with its code. `request` is the parsed body,
   * validated here against PairingClaimRequest (NovaInvalidInputError, never
   * echoing the code). A wrong, spent or expired code: NovaPermissionDeniedError.
   */
  claimPairing(request: unknown): Promise<Result<PairingClaimResponse>>;
  /** Verifies a signed request (see the top of this file); a refusal says why. */
  authenticate(request: DeviceRequest): Promise<DeviceAuthResult>;
  /** The hub key's signature (base64url) over hubAnswerMessage(parts), for HUB_ANSWER_SIGNATURE_HEADER. */
  signAnswer(parts: { keyId: string; nonce: string; status: number; bodySha256Hex: string }): string;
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
