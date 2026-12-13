// The hub's device registry: contracts/ports/device-registry.port.ts. Every
// guarantee is documented on the port; this file keeps them.
//
// Storage, under <dataDir>/devices/ (directory 0700, files 0600):
//   hub-identity.json  the hub's Ed25519 key pair, made on first start
//   devices.json       { "devices": DeviceRecord[], "lastAccepted": { keyId: ms },
//                        "unpaired": [{ deviceId, fingerprint, unpairedAt }] }:
//                      the paired devices, per device key the time stamp of the
//                      last signed request accepted (the replay floor after a
//                      restart), and a record of every unpairing (ids, a key
//                      fingerprint and a time, nothing else). The records are
//                      what keeps an unpaired machine unpaired when an older
//                      backup is restored (devices/restore-deletions.ts), on
//                      this hub or one set up again from a backup. A device the
//                      file holds that an unpairing record covers (same device
//                      id or key fingerprint, paired before it) is not loaded.
//
// Phones (kind "phone", owner 2026-12-06): paired the same way, from a pairing
// the owner started as a phone pairing (one at a time; the claim must say the
// same kind). A phone signs in as the owner (core/hub/auth.ts PairedPhoneAuth);
// it sends no heartbeat, gets no peers and is never a peer, and its lastSeenAt
// is the last signed request, saved at most once a minute. Wrong codes never
// cancel a phone pairing (the owner's confirmation guards it), and are logged
// once a minute with a count.
//
// Pairings live in memory only: they are short-lived, and a hub restart ends
// every pairing in progress (the owner starts a new one). A pairing code is
// kept only as a SHA-256 digest, and only until it is claimed.
//
// Presence and health are computed when read, from the last heartbeat's time
// and the last report's checks: a record never carries a cached "online".
// After a restart every device reads offline / health unknown until its next
// signed heartbeat: the hub never shows a status it has not just heard. The
// sweep only turns changes nobody asked about into events.
//
// Replay across a restart: the nonce memory is in memory, so after a restart
// a request is refused when it is stamped before the hub started, or not
// after the last request accepted from that key before the restart.
//
// Core imports contracts only: the schema validators (Ajv, packages/shared)
// and the event bus are handed in by the composition root.

import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { randomBytes, randomInt } from "node:crypto";
import { join } from "node:path";
import {
  NovaConflictError,
  NovaInvalidInputError,
  NovaNotFoundError,
  NovaPermissionDeniedError,
  NovaUnavailableError,
  type NovaError,
} from "@nova/contracts/errors/errors";
import { err, ok, type Result } from "@nova/contracts/errors/result";
import type { BaseEvent } from "@nova/contracts/events/base-events";
import {
  MAX_FAILED_CLAIMS,
  SIGNATURE_MAX_SKEW_MS,
  deviceSignatureMessage,
  hubAnswerMessage,
  hubClaimMessage,
  parseDeviceSignatureHeader,
  type DeviceAuthResult,
  type DeviceCaller,
  type DeviceRegistryPort,
  type DeviceRequest,
  type NewPairing,
} from "@nova/contracts/ports/device-registry.port";
import type { EventBusPort } from "@nova/contracts/ports/event-bus.port";
import type { HealthStatus, ServiceHealth } from "@nova/contracts/schemas/common";
import type { DeviceAuthRefusal, DeviceKind, DeviceRecord, DeviceReport, HeartbeatResponse, Peer, Presence } from "@nova/contracts/schemas/device";
import type { HubIdentity, Pairing, PairingClaimRequest, PairingClaimResponse, PairingStatus } from "@nova/contracts/schemas/pairing";
import { fingerprintOf, newKeyPair, sha256Hex, signWith, verifySignature, type StoredKeyPair } from "./identity.ts";

/** Schema validators, wired in by the composition root (packages/shared/src/device-validator.ts). */
export interface DeviceValidators {
  claim(input: unknown): Result<PairingClaimRequest, NovaInvalidInputError>;
  report(input: unknown): Result<DeviceReport, NovaInvalidInputError>;
  record(input: unknown): Result<DeviceRecord, NovaInvalidInputError>;
}

export interface DeviceRegistryOptions {
  dataDir: string;
  bus: EventBusPort;
  /** Namespace of device events. */
  eventNamespace: string;
  validate: DeviceValidators;
  /** How long a pairing code (and an unconfirmed claim) lives. Default 10 minutes. */
  pairingTtlMs?: number;
  /** Heartbeat interval asked of devices. Default 15 s. */
  heartbeatMs?: number;
  /** No heartbeat for this long: offline. Default 3 heartbeats + 5 s. */
  offlineAfterMs?: number;
  /** Clock (ms since the epoch). Default Date.now. */
  now?: () => number;
  /** Lines never contain a pairing code, a key or a signature. */
  log?: (line: string) => void;
  /** Draws an id suffix (10 characters). Default: random Crockford base32. For tests. */
  randomId?: () => string;
}

/** Crockford base32: no I, L, O, U. */
const CODE_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const ID_ALPHABET = "0123456789abcdefghjkmnpqrstvwxyz";

const randomFrom = (alphabet: string, n: number) => Array.from({ length: n }, () => alphabet[randomInt(alphabet.length)]).join("");

/** "k7qm-3xwd", "K7QM3XWD" -> "K7QM3XWD". */
const normalizeCode = (code: string) => code.toUpperCase().replace(/-/g, "");

const WRONG_CODE = "that pairing code is not valid: it may be mistyped, used already or expired. Start a new pairing on the hub.";
const deny = (message: string) => err(new NovaPermissionDeniedError(message, { reason: "permission" }));

/** How long refusals of one reason are counted before the next one is logged again. */
const REFUSAL_LOG_WINDOW_MS = 60_000;

const REFUSAL_TEXT: Record<DeviceAuthRefusal["reason"], string> = {
  unsigned: "this request is not signed",
  malformed: "this request's signature header does not parse",
  "unknown-device": "the hub does not know this key: the device was unpaired, or the pairing ended",
  "clock-skew": "this request's time is too far from the hub's clock; check the machine's clock",
  "predates-restart": "this request is stamped before the hub last started; it may be a replay",
  replay: "this request was seen already",
  "bad-signature": "this request's signature does not check out",
};

/** How often "last used" of a phone is written down at most. */
const PHONE_SAVE_MS = 60_000;

/** Left out, a machine. */
const kindOf = (x: { kind?: DeviceKind }): DeviceKind => x.kind ?? "machine";

const HEALTH_RANK: Record<HealthStatus, number> = { healthy: 0, unknown: 1, degraded: 2, unhealthy: 3 };

/** The worst of the checks; "unknown" with none. */
export function worstOfChecks(checks: readonly { status: HealthStatus }[]): HealthStatus {
  if (checks.length === 0) return "unknown";
  return checks.reduce<HealthStatus>((w, c) => (HEALTH_RANK[c.status] > HEALTH_RANK[w] ? c.status : w), "healthy");
}

interface PairingEntry {
  pairing: Pairing;
  /** SHA-256 of the normalized code, until the code is claimed or the pairing ends. */
  codeDigest?: string;
  /** The claimed public key. */
  publicKey?: string;
  /** When an ended pairing is forgotten. */
  forgetAt?: number;
}

interface DeviceEntry {
  /** What is kept: presence, health and lastReport.stale are recomputed by #view(). */
  record: DeviceRecord;
  /** ms of the last heartbeat since this hub started (also in record.lastSeenAt). */
  lastSeen?: number;
  /** The presence and health last turned into events. */
  announced: { presence: Presence; health: HealthStatus };
}

export class FileDeviceRegistry implements DeviceRegistryPort {
  readonly #dir: string;
  readonly #bus: EventBusPort;
  readonly #ns: string;
  readonly #validate: DeviceValidators;
  readonly #ttl: number;
  readonly #heartbeatMs: number;
  readonly #offlineAfter: number;
  readonly #now: () => number;
  readonly #log: (line: string) => void;
  readonly #hubKey: StoredKeyPair;
  readonly #devices = new Map<string, DeviceEntry>();
  readonly #pairings = new Map<string, PairingEntry>();
  /** keyId -> nonce -> ms after which it may be forgotten. */
  readonly #nonces = new Map<string, Map<string, number>>();
  /** Device keyId -> ts of the last accepted request (persisted). */
  readonly #lastAccepted = new Map<string, number>();
  /** Device keyId -> the replay floor loaded at start: lastAccepted before the restart. */
  readonly #floor = new Map<string, number>();
  /** Every unpairing: deviceId, key fingerprint, when (persisted; never shrinks). */
  readonly #unpaired: UnpairingRecord[] = [];
  /** When this hub started (ms): requests stamped earlier are refused. */
  readonly #startedAt: number;
  readonly #randomId: () => string;
  /** reason -> refusals counted since the last line logged for it. */
  readonly #refusals = new Map<string, { since: number; count: number }>();
  #failedClaims = 0;
  /** A phone was used since devices.json was last written (at #savedAt). */
  #unsaved = false;
  #savedAt = 0;
  #timer: NodeJS.Timeout | undefined;

  private constructor(options: DeviceRegistryOptions, hubKey: StoredKeyPair) {
    this.#dir = join(options.dataDir, "devices");
    this.#bus = options.bus;
    this.#ns = options.eventNamespace;
    this.#validate = options.validate;
    this.#ttl = options.pairingTtlMs ?? 10 * 60_000;
    this.#heartbeatMs = options.heartbeatMs ?? 15_000;
    this.#offlineAfter = options.offlineAfterMs ?? this.#heartbeatMs * 3 + 5_000;
    this.#now = options.now ?? Date.now;
    this.#log = options.log ?? (() => {});
    this.#randomId = options.randomId ?? (() => randomFrom(ID_ALPHABET, 10));
    this.#hubKey = hubKey;
    this.#startedAt = this.#now();
  }

  /** Opens (or creates) the registry in dataDir and starts the presence sweep. */
  static async open(options: DeviceRegistryOptions & { sweep?: boolean }): Promise<FileDeviceRegistry> {
    const dir = join(options.dataDir, "devices");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
    const keyFile = join(dir, "hub-identity.json");
    let hubKey: StoredKeyPair;
    if (existsSync(keyFile)) {
      hubKey = JSON.parse(readFileSync(keyFile, "utf8")) as StoredKeyPair;
    } else {
      hubKey = newKeyPair();
      writePrivate(keyFile, JSON.stringify(hubKey));
    }
    const registry = new FileDeviceRegistry(options, hubKey);
    registry.#load();
    if (options.sweep !== false) {
      registry.#timer = setInterval(() => void registry.sweep(), Math.max(50, Math.min(registry.#heartbeatMs, registry.#offlineAfter) / 2));
      registry.#timer.unref();
    }
    return registry;
  }

  /** Stops the presence sweep; saves when each phone was last used. */
  close(): void {
    clearInterval(this.#timer);
    if (!this.#unsaved) return;
    try {
      this.#save();
    } catch {
      // What is lost is a minute of "last used"; a replay is still refused by its time.
    }
  }

  async hubIdentity(): Promise<Result<HubIdentity>> {
    return ok(this.#identity());
  }

  // ---- owner side ----

  async createPairing(): Promise<Result<NewPairing>> {
    return this.#startPairing("machine");
  }

  async createPhonePairing(): Promise<Result<NewPairing>> {
    this.#expire();
    for (const e of this.#pairings.values()) {
      if (kindOf(e.pairing) !== "phone" || (e.pairing.state !== "open" && e.pairing.state !== "claimed")) continue;
      this.#end(e, "cancelled");
      this.#log(`pairing ${e.pairing.pairingId} cancelled: another phone pairing is starting`);
    }
    return this.#startPairing("phone");
  }

  async #startPairing(kind: DeviceKind): Promise<Result<NewPairing>> {
    this.#expire();
    const code = randomFrom(CODE_ALPHABET, 8);
    const now = this.#now();
    const pairingId = this.#newId("pair", (id) => this.#pairings.has(id));
    if (pairingId === undefined) return err(new NovaUnavailableError("could not draw a free pairing id; try again"));
    const pairing: Pairing = {
      pairingId,
      state: "open",
      ...(kind === "phone" ? { kind } : {}),
      createdAt: iso(now),
      expiresAt: iso(now + this.#ttl),
    };
    this.#pairings.set(pairing.pairingId, { pairing, codeDigest: sha256Hex(code) });
    this.#log(`pairing ${pairing.pairingId} started (expires ${pairing.expiresAt})`);
    return ok({ pairing: structuredClone(pairing), code: `${code.slice(0, 4)}-${code.slice(4)}`, hub: this.#identity() });
  }

  async listPairings(): Promise<Result<Pairing[]>> {
    this.#expire();
    const live = [...this.#pairings.values()]
      .map((e) => e.pairing)
      .filter((p) => p.state === "open" || p.state === "claimed")
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return ok(structuredClone(live));
  }

  async getPairing(pairingId: string): Promise<Result<Pairing>> {
    this.#expire();
    const e = this.#pairings.get(pairingId);
    return e ? ok(structuredClone(e.pairing)) : err(new NovaNotFoundError("no such pairing"));
  }

  async confirmPairing(pairingId: string, fingerprint: string): Promise<Result<DeviceRecord>> {
    this.#expire();
    const e = this.#pairings.get(pairingId);
    if (!e) return err(new NovaNotFoundError("no such pairing"));
    const p = e.pairing;
    if (p.state !== "claimed" || e.publicKey === undefined) {
      return err(new NovaConflictError(`this pairing is ${p.state}; only a claimed pairing can be confirmed`));
    }
    if (normalizeFingerprint(fingerprint) !== p.claim.fingerprint) {
      this.#end(e, "cancelled");
      this.#log(`pairing ${pairingId} cancelled: the confirmed fingerprint does not match the claimed key`);
      return err(
        new NovaConflictError(
          "the fingerprints differ, so this pairing is cancelled: another machine may have claimed the code. Start a new pairing.",
        ),
      );
    }
    if ([...this.#devices.values()].some((d) => d.record.publicKey === e.publicKey)) {
      this.#end(e, "cancelled");
      return err(new NovaConflictError("that key is already paired; unpair the device first"));
    }
    const deviceId = this.#newId("dev", (id) => this.#devices.has(id));
    if (deviceId === undefined) return err(new NovaUnavailableError("could not draw a free device id; confirm again"));
    const record: DeviceRecord = {
      deviceId,
      name: p.claim.name,
      publicKey: e.publicKey,
      fingerprint: p.claim.fingerprint,
      pairedAt: iso(this.#now()),
      platform: p.claim.platform,
      ...(kindOf(p) === "phone" ? { kind: "phone" as const } : {}),
      presence: "offline",
      health: "unknown",
    };
    this.#devices.set(deviceId, { record, announced: { presence: "offline", health: "unknown" } });
    this.#save();
    e.pairing = { ...p, state: "confirmed", deviceId };
    e.forgetAt = this.#now() + this.#ttl;
    this.#log(`pairing ${pairingId} confirmed: device ${deviceId} (fingerprint ${record.fingerprint})`);
    await this.#emit({ type: "device.paired", payload: { deviceId, pairingId } });
    return ok(structuredClone(record));
  }

  async cancelPairing(pairingId: string): Promise<Result<Pairing>> {
    this.#expire();
    const e = this.#pairings.get(pairingId);
    if (!e) return err(new NovaNotFoundError("no such pairing"));
    if (e.pairing.state !== "open" && e.pairing.state !== "claimed") {
      return err(new NovaConflictError(`this pairing is already ${e.pairing.state}`));
    }
    this.#end(e, "cancelled");
    this.#log(`pairing ${pairingId} cancelled by the owner`);
    return ok(structuredClone(e.pairing));
  }

  async listDevices(): Promise<Result<DeviceRecord[]>> {
    const all = [...this.#devices.values()].map((d) => this.#view(d)).sort((a, b) => a.pairedAt.localeCompare(b.pairedAt));
    return ok(all);
  }

  async getDevice(deviceId: string): Promise<Result<DeviceRecord>> {
    const d = this.#devices.get(deviceId);
    return d ? ok(this.#view(d)) : err(new NovaNotFoundError("no such device"));
  }

  async unpair(deviceId: string, by: "owner" | "device"): Promise<Result<void>> {
    const gone = this.#devices.get(deviceId);
    if (!gone || !this.#devices.delete(deviceId)) return err(new NovaNotFoundError("no such device"));
    this.#unpaired.push({ deviceId, fingerprint: gone.record.fingerprint, unpairedAt: iso(this.#now()) });
    this.#nonces.delete(`device:${deviceId}`);
    this.#lastAccepted.delete(`device:${deviceId}`);
    this.#floor.delete(`device:${deviceId}`);
    this.#save();
    this.#log(`device ${deviceId} unpaired by the ${by}`);
    await this.#emit({ type: "device.unpaired", payload: { deviceId, by } });
    return ok(undefined);
  }

  // ---- device side ----

  async claimPairing(input: unknown): Promise<Result<PairingClaimResponse>> {
    this.#expire();
    const valid = this.#validate.claim(input);
    if (!valid.ok) return err(valid.error);
    const req = valid.value;
    const digest = sha256Hex(normalizeCode(req.code));
    const kind = kindOf(req);
    const entry = [...this.#pairings.values()].find((e) => e.codeDigest === digest && e.pairing.state === "open" && kindOf(e.pairing) === kind);
    if (!entry && kind === "phone") {
      // Cancels nothing: anyone who can reach the hub could otherwise keep the owner from pairing (the port says why that is safe).
      this.#countRefusal("wrong-phone-code", "phone pairing refused: wrong or spent code");
      return deny(WRONG_CODE);
    }
    if (!entry) {
      this.#failedClaims += 1;
      this.#log(`pairing claim refused: wrong or spent code (${this.#failedClaims} in a row)`);
      if (this.#failedClaims >= MAX_FAILED_CLAIMS) {
        let n = 0;
        for (const e of this.#pairings.values()) {
          if (e.pairing.state === "open" && kindOf(e.pairing) === "machine") {
            this.#end(e, "cancelled");
            n += 1;
          }
        }
        this.#failedClaims = 0;
        this.#log(`${MAX_FAILED_CLAIMS} wrong pairing codes in a row: cancelled ${n} open pairing(s)`);
      }
      return deny(WRONG_CODE);
    }
    if (kind === "machine") this.#failedClaims = 0;
    if ([...this.#devices.values()].some((d) => d.record.publicKey === req.publicKey)) {
      this.#end(entry, "cancelled");
      this.#log(`pairing ${entry.pairing.pairingId} cancelled: the claiming key is already paired`);
      return err(new NovaConflictError("that key is already paired; unpair the device first"));
    }
    const pending = [...this.#pairings.values()].find((e) => e.pairing.state === "claimed" && e.publicKey === req.publicKey);
    if (pending) {
      this.#end(entry, "cancelled");
      this.#log(`pairing ${entry.pairing.pairingId} cancelled: the claiming key already waits on pairing ${pending.pairing.pairingId}`);
      return err(new NovaConflictError("that key already claimed another pairing that is waiting for the owner; finish or cancel that one first"));
    }
    const fingerprint = fingerprintOf(req.publicKey);
    const p = entry.pairing;
    delete entry.codeDigest; // single use
    entry.publicKey = req.publicKey;
    entry.pairing = {
      pairingId: p.pairingId,
      state: "claimed",
      ...(p.kind ? { kind: p.kind } : {}),
      createdAt: p.createdAt,
      expiresAt: p.expiresAt,
      claim: { name: req.name, platform: req.platform, fingerprint, claimedAt: iso(this.#now()) },
    };
    this.#log(`pairing ${p.pairingId} claimed (key fingerprint ${fingerprint}); waiting for the owner to confirm`);
    await this.#emit({ type: "device.pairing-claimed", payload: { pairingId: p.pairingId } });
    const hub = this.#identity();
    return ok({
      pairingId: p.pairingId,
      fingerprint,
      expiresAt: p.expiresAt,
      hub,
      hubSignature: signWith(
        this.#hubKey,
        hubClaimMessage({ pairingId: p.pairingId, devicePublicKey: req.publicKey, nonce: req.nonce, fingerprint }),
      ),
    });
  }

  async authenticate(request: DeviceRequest): Promise<DeviceAuthResult> {
    try {
      return this.#authenticate(request);
    } catch {
      return this.#refuse("malformed", "the request could not be read");
    }
  }

  signAnswer(parts: { keyId: string; nonce: string; status: number; bodySha256Hex: string }): string {
    return signWith(this.#hubKey, hubAnswerMessage(parts));
  }

  #authenticate(request: DeviceRequest): DeviceAuthResult {
    const header = request.headers["authorization"];
    if (header === undefined) return this.#refuse("unsigned", "no signature");
    const parsed = parseDeviceSignatureHeader(header);
    if (!parsed) return this.#refuse("malformed", "malformed signature header");
    const { keyId, ts, nonce, sig } = parsed;
    const [kind, id] = keyId.split(":") as ["device" | "pairing", string];
    let publicKey: string | undefined;
    let caller: DeviceCaller;
    if (kind === "device") {
      publicKey = this.#devices.get(id)?.record.publicKey;
      caller = { kind: "device", deviceId: id };
    } else {
      this.#expire();
      publicKey = this.#pairings.get(id)?.publicKey;
      caller = { kind: "pairing", pairingId: id };
    }
    if (publicKey === undefined) return this.#refuse("unknown-device", keyId);
    const now = this.#now();
    const at = Number(ts);
    if (Math.abs(now - at) > SIGNATURE_MAX_SKEW_MS) {
      return this.#refuse("clock-skew", `${keyId}, ${Math.round((at - now) / 1000)} s off the hub's clock`);
    }
    const floor = Math.max(this.#startedAt - 1, this.#floor.get(keyId) ?? -Infinity);
    if (at <= floor) return this.#refuse("predates-restart", keyId);
    const seen = this.#nonces.get(keyId);
    if (seen?.has(nonce)) return this.#refuse("replay", keyId);
    const message = deviceSignatureMessage({
      method: request.method,
      path: request.path,
      keyId,
      ts,
      nonce,
      bodySha256Hex: sha256Hex(request.body),
    });
    if (!verifySignature(publicKey, message, sig)) return this.#refuse("bad-signature", keyId);
    const nonces = seen ?? new Map<string, number>();
    for (const [n, until] of nonces) if (until < now) nonces.delete(n);
    nonces.set(nonce, now + 2 * SIGNATURE_MAX_SKEW_MS);
    this.#nonces.set(keyId, nonces);
    if (kind === "device") {
      this.#lastAccepted.set(keyId, Math.max(at, this.#lastAccepted.get(keyId) ?? 0));
      const d = this.#devices.get(id)!;
      if (kindOf(d.record) === "phone") this.#phoneUsed(d, at);
    }
    return ok(caller);
  }

  /**
   * A phone sends no heartbeat: each signed request is when it was last used.
   * Saved at most once a minute, and on close; at once when the phone's clock
   * runs ahead, as only the saved time then refuses a replay after a crash.
   */
  #phoneUsed(d: DeviceEntry, at: number): void {
    const now = this.#now();
    d.lastSeen = now;
    d.record = { ...d.record, lastSeenAt: iso(now) };
    this.#unsaved = true;
    if (now - this.#savedAt < PHONE_SAVE_MS && at <= now) return;
    try {
      this.#save();
    } catch (e) {
      this.#log(`devices.json could not be saved (${(e as NodeJS.ErrnoException).code ?? "error"})`);
    }
  }

  /** A refusal with its reason. Logged once per reason per window, with a count of the ones in between. */
  #refuse(reason: DeviceAuthRefusal["reason"], detail: string): DeviceAuthResult {
    const now = this.#now();
    this.#countRefusal(reason, `device request refused: ${reason} (${detail})`);
    const error = new NovaPermissionDeniedError(REFUSAL_TEXT[reason], { reason: "permission" });
    return { ok: false, error, refusal: { reason, hubTime: iso(now) } };
  }

  #countRefusal(reason: string, line: string): void {
    const now = this.#now();
    const w = this.#refusals.get(reason);
    if (w === undefined || now - w.since >= REFUSAL_LOG_WINDOW_MS) {
      const more = w && w.count > 0 ? `; ${w.count} more refused for ${reason} in the ${Math.round((now - w.since) / 1000)} s before` : "";
      this.#log(`${line}${more}`);
      this.#refusals.set(reason, { since: now, count: 0 });
    } else {
      w.count += 1;
    }
  }

  /** Logs the counts of refusals whose window has passed (from the sweep). */
  #flushRefusals(): void {
    const now = this.#now();
    for (const [reason, w] of this.#refusals) {
      if (now - w.since < REFUSAL_LOG_WINDOW_MS) continue;
      if (w.count > 0) this.#log(`device requests refused: ${w.count} more for ${reason} in the last ${Math.round((now - w.since) / 1000)} s`);
      this.#refusals.delete(reason);
    }
  }

  async pairingStatus(pairingId: string): Promise<Result<PairingStatus>> {
    this.#expire();
    const e = this.#pairings.get(pairingId);
    if (!e) return err(new NovaNotFoundError("no such pairing"));
    const p = e.pairing;
    if (p.state === "confirmed") return ok({ pairingId, state: "confirmed", deviceId: p.deviceId });
    if (p.state === "open") return err(new NovaConflictError("this pairing has not been claimed"));
    return ok({ pairingId, state: p.state });
  }

  async heartbeat(deviceId: string, input: unknown): Promise<Result<HeartbeatResponse>> {
    const d = this.#devices.get(deviceId);
    if (!d) return err(new NovaNotFoundError("no such device"));
    if (kindOf(d.record) === "phone") return deny("a phone is not a machine: it sends no reports");
    const valid = this.#validate.report(input);
    if (!valid.ok) return err(valid.error);
    const report = structuredClone(valid.value);
    const worst = worstOfChecks(report.health.checks);
    if (report.health.status !== worst) {
      return err(
        new NovaInvalidInputError(`the report's health status must be the worst of its checks (${worst})`, [
          { path: "/health/status", message: `must be the worst of the checks: ${worst}` },
        ]),
      );
    }
    const now = this.#now();
    // A device can only name peers it may know of.
    report.reachablePeers = report.reachablePeers.filter((p) => {
      const peer = this.#devices.get(p);
      return p !== deviceId && peer !== undefined && kindOf(peer.record) === "machine";
    });
    d.lastSeen = now;
    d.record = { ...d.record, lastSeenAt: iso(now), lastReport: { reportedAt: iso(now), stale: false, report } };
    this.#save();
    await this.#announce(deviceId, d);
    const peers: Peer[] = [...this.#devices.values()]
      .filter((o) => o.record.deviceId !== deviceId && kindOf(o.record) === "machine")
      .map((o) => {
        const r = this.#view(o);
        const base = { deviceId: r.deviceId, name: r.name, fingerprint: r.fingerprint, publicKey: r.publicKey };
        if (r.presence === "offline") return { ...base, presence: "offline" as const };
        const last = r.lastReport!.report;
        return { ...base, presence: "online" as const, mesh: last.mesh, ...(last.listenPort !== undefined ? { listenPort: last.listenPort } : {}) };
      });
    return ok({ heartbeatMs: this.#heartbeatMs, peers: structuredClone(peers) });
  }

  async health(): Promise<ServiceHealth> {
    const online = [...this.#devices.values()].filter((d) => this.#presence(d) === "online").length;
    return {
      status: "healthy",
      checkedAt: iso(this.#now()),
      message: `${this.#devices.size} device(s) paired, ${online} online`,
    };
  }

  /** Turns presence and health changes into events, ends expired pairings, logs refusal counts. Runs on a timer; exposed for tests. */
  async sweep(): Promise<void> {
    this.#expire();
    this.#flushRefusals();
    const now = this.#now();
    for (const [id, d] of this.#devices) {
      if (d.announced.presence === "online" && this.#presence(d) === "offline") {
        this.#log(`device ${id} went offline (no heartbeat for ${Math.round((now - (d.lastSeen ?? now)) / 1000)} s)`);
      }
      await this.#announce(id, d);
    }
  }

  // ---- internals ----

  #presence(d: DeviceEntry): Presence {
    return d.lastSeen !== undefined && this.#now() - d.lastSeen <= this.#offlineAfter ? "online" : "offline";
  }

  /** The record as it reads now: presence from the last heartbeat, health from the last report's checks. */
  #view(d: DeviceEntry): DeviceRecord {
    const presence = this.#presence(d);
    const last = d.record.lastReport;
    const health = presence === "online" && last ? worstOfChecks(last.report.health.checks) : "unknown";
    return structuredClone({
      ...d.record,
      presence,
      health,
      ...(last ? { lastReport: { ...last, stale: presence !== "online" } } : {}),
    });
  }

  /** Emits what changed since the last announcement. */
  async #announce(deviceId: string, d: DeviceEntry): Promise<void> {
    const { presence, health } = this.#view(d);
    const before = d.announced;
    d.announced = { presence, health };
    await this.#changed(deviceId, before.presence, presence, before.health, health);
  }

  /** A fresh id with this prefix, drawn again while taken; undefined if no free one turns up. */
  #newId(prefix: string, taken: (id: string) => boolean): string | undefined {
    for (let i = 0; i < 32; i++) {
      const id = `${prefix}-${this.#randomId()}`;
      if (!taken(id)) return id;
    }
    return undefined;
  }

  #identity(): HubIdentity {
    return { publicKey: this.#hubKey.publicKey, fingerprint: fingerprintOf(this.#hubKey.publicKey) };
  }

  #end(e: PairingEntry, state: "cancelled" | "expired"): void {
    const p = e.pairing;
    delete e.codeDigest;
    e.pairing = {
      pairingId: p.pairingId,
      state,
      ...(p.kind ? { kind: p.kind } : {}),
      createdAt: p.createdAt,
      expiresAt: p.expiresAt,
      ...(p.claim ? { claim: p.claim } : {}),
    };
    e.forgetAt = this.#now() + this.#ttl;
  }

  /** Ends pairings past their expiry; forgets long-ended ones. */
  #expire(): void {
    const now = this.#now();
    for (const [id, e] of this.#pairings) {
      const p = e.pairing;
      if ((p.state === "open" || p.state === "claimed") && Date.parse(p.expiresAt) <= now) {
        this.#end(e, "expired");
        this.#log(`pairing ${id} expired`);
      } else if (e.forgetAt !== undefined && e.forgetAt <= now) {
        this.#pairings.delete(id);
        this.#nonces.delete(`pairing:${id}`);
      }
    }
  }

  async #changed(deviceId: string, prevPresence: Presence, presence: Presence, prevHealth: HealthStatus, health: HealthStatus): Promise<void> {
    if (prevPresence !== presence) {
      await this.#emit({ type: "device.presence-changed", payload: { deviceId, previous: prevPresence, current: presence } });
    }
    if (prevHealth !== health) {
      await this.#emit({ type: "device.health-changed", payload: { deviceId, previous: prevHealth, current: health } });
    }
  }

  async #emit(e: Pick<BaseEvent, "type" | "payload">): Promise<void> {
    const event = {
      specVersion: 1,
      id: randomBytes(12).toString("base64url"),
      time: iso(this.#now()),
      namespace: this.#ns,
      source: { kind: "core", id: "devices" },
      ...e,
    } as BaseEvent;
    const r = await this.#bus.publish(event);
    if (!r.ok) this.#log(`event ${e.type} refused by the bus: ${(r.error as NovaError).message}`);
  }

  #load(): void {
    const file = join(this.#dir, "devices.json");
    if (!existsSync(file)) return;
    const parsed = JSON.parse(readFileSync(file, "utf8")) as { devices?: unknown[]; lastAccepted?: Record<string, unknown>; unpaired?: unknown };
    this.#unpaired.push(...unpairingRecords(parsed.unpaired));
    for (const raw of parsed.devices ?? []) {
      const r = this.#validate.record(raw);
      if (!r.ok) {
        this.#log(`devices.json: skipped a record that does not match its schema`);
        continue;
      }
      if (unpairedBy(r.value, this.#unpaired)) {
        this.#log(`devices.json: device ${r.value.deviceId} was unpaired; not loaded`);
        continue;
      }
      // Nothing heard since the restart: offline, health unknown (no lastSeen).
      this.#devices.set(r.value.deviceId, { record: r.value, announced: { presence: "offline", health: "unknown" } });
    }
    for (const [keyId, ts] of Object.entries(parsed.lastAccepted ?? {})) {
      if (typeof ts !== "number" || !this.#devices.has(keyId.slice("device:".length))) continue;
      this.#floor.set(keyId, ts);
      this.#lastAccepted.set(keyId, ts);
    }
  }

  #save(): void {
    const devices = [...this.#devices.values()].map((d) => this.#view(d));
    const lastAccepted = Object.fromEntries(this.#lastAccepted);
    writePrivate(join(this.#dir, "devices.json"), `${JSON.stringify({ devices, lastAccepted, unpaired: this.#unpaired }, null, 2)}\n`);
    this.#unsaved = false;
    this.#savedAt = this.#now();
  }
}

/** A record that a device was unpaired: what identifies it, and when. No name, no key. */
export interface UnpairingRecord {
  deviceId: string;
  fingerprint: string;
  unpairedAt: string;
}

const RECORD_ID = /^[A-Za-z0-9_-]{1,128}$/;
const RECORD_FP = /^[0-9a-f]{4}(-[0-9a-f]{4}){7}$|^[A-Za-z0-9_-]{1,128}$/;

/** The well-formed unpairing records in a devices.json value (anything else is skipped). */
export function unpairingRecords(v: unknown): UnpairingRecord[] {
  if (!Array.isArray(v)) return [];
  const out: UnpairingRecord[] = [];
  for (const r of v) {
    if (r === null || typeof r !== "object") continue;
    const { deviceId, fingerprint, unpairedAt } = r as Record<string, unknown>;
    if (typeof deviceId !== "string" || !RECORD_ID.test(deviceId) || typeof fingerprint !== "string" || !RECORD_FP.test(fingerprint)) continue;
    if (typeof unpairedAt !== "string" || Number.isNaN(Date.parse(unpairedAt))) continue;
    out.push({ deviceId, fingerprint, unpairedAt });
  }
  return out;
}

/**
 * Whether an unpairing record covers a device: the same device id or the
 * same key fingerprint (an unpaired key stays unpaired, also on a hub set up
 * again), unpaired at or after it was paired. A machine paired again after
 * its unpairing is a new pairing, and stays.
 */
export function unpairedBy(d: { deviceId?: unknown; fingerprint?: unknown; pairedAt?: unknown }, records: readonly UnpairingRecord[]): boolean {
  const pairedAt = typeof d.pairedAt === "string" ? Date.parse(d.pairedAt) : Number.NaN;
  return records.some((u) => (u.deviceId === d.deviceId || u.fingerprint === d.fingerprint) && !(Date.parse(u.unpairedAt) < pairedAt));
}

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

/** "3F2A 91C0 ..." or "3f2a-91c0-..." -> "3f2a-91c0-...". */
function normalizeFingerprint(fp: string): string {
  const hex = fp.toLowerCase().replace(/[^0-9a-f]/g, "");
  return hex.length === 32 ? hex.match(/.{4}/g)!.join("-") : "";
}

/** Writes a file readable by this user only, atomically. */
function writePrivate(file: string, text: string): void {
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, text, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, file);
}
