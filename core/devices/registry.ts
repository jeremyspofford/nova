// The hub's device registry: contracts/ports/device-registry.port.ts. Every
// guarantee is documented on the port; this file keeps them.
//
// Storage, under <dataDir>/devices/ (directory 0700, files 0600):
//   hub-identity.json  the hub's Ed25519 key pair, made on first start
//   devices.json       { "devices": DeviceRecord[] }, the truth for paired devices
//
// Pairings live in memory only: they are short-lived, and a hub restart ends
// every pairing in progress (the owner starts a new one). A pairing code is
// kept only as a SHA-256 digest, and only until it is claimed.
//
// After a restart every device reads offline / health unknown until its next
// signed heartbeat: the hub never shows a status it has not just heard.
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
  type NovaError,
} from "@nova/contracts/errors/errors";
import { err, ok, type Result } from "@nova/contracts/errors/result";
import type { BaseEvent } from "@nova/contracts/events/base-events";
import {
  DEVICE_SIGNATURE_SCHEME,
  MAX_FAILED_CLAIMS,
  SIGNATURE_MAX_SKEW_MS,
  deviceSignatureMessage,
  hubClaimMessage,
  type DeviceCaller,
  type DeviceRegistryPort,
  type DeviceRequest,
  type NewPairing,
} from "@nova/contracts/ports/device-registry.port";
import type { EventBusPort } from "@nova/contracts/ports/event-bus.port";
import type { HealthStatus, ServiceHealth } from "@nova/contracts/schemas/common";
import type { DeviceRecord, DeviceReport, HeartbeatResponse, Peer, Presence } from "@nova/contracts/schemas/device";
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
}

/** Crockford base32: no I, L, O, U. */
const CODE_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const ID_ALPHABET = "0123456789abcdefghjkmnpqrstvwxyz";

const randomFrom = (alphabet: string, n: number) => Array.from({ length: n }, () => alphabet[randomInt(alphabet.length)]).join("");

/** "k7qm-3xwd", "K7QM3XWD" -> "K7QM3XWD". */
const normalizeCode = (code: string) => code.toUpperCase().replace(/-/g, "");

const WRONG_CODE = "that pairing code is not valid: it may be mistyped, used already or expired. Start a new pairing on the hub.";
const deny = (message: string) => err(new NovaPermissionDeniedError(message, { reason: "permission" }));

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
  record: DeviceRecord;
  /** ms of the last heartbeat (also in record.lastSeenAt). */
  lastSeen?: number;
}

const SIG_HEADER = new RegExp(
  `^${DEVICE_SIGNATURE_SCHEME} key="((?:device|pairing):[a-z0-9]+(?:-[a-z0-9]+)*)", ts="(\\d{1,15})", nonce="([A-Za-z0-9_-]{22})", sig="([A-Za-z0-9_-]{86})"$`,
);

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
  #failedClaims = 0;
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
    this.#hubKey = hubKey;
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

  /** Stops the presence sweep. */
  close(): void {
    clearInterval(this.#timer);
  }

  async hubIdentity(): Promise<Result<HubIdentity>> {
    return ok(this.#identity());
  }

  // ---- owner side ----

  async createPairing(): Promise<Result<NewPairing>> {
    this.#expire();
    const code = randomFrom(CODE_ALPHABET, 8);
    const now = this.#now();
    const pairing: Pairing = {
      pairingId: `pair-${randomFrom(ID_ALPHABET, 10)}`,
      state: "open",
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
    const deviceId = `dev-${randomFrom(ID_ALPHABET, 10)}`;
    const record: DeviceRecord = {
      deviceId,
      name: p.claim.name,
      publicKey: e.publicKey,
      fingerprint: p.claim.fingerprint,
      pairedAt: iso(this.#now()),
      platform: p.claim.platform,
      presence: "offline",
      health: "unknown",
    };
    this.#devices.set(deviceId, { record });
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
    const all = [...this.#devices.values()].map((d) => d.record).sort((a, b) => a.pairedAt.localeCompare(b.pairedAt));
    return ok(structuredClone(all));
  }

  async getDevice(deviceId: string): Promise<Result<DeviceRecord>> {
    const d = this.#devices.get(deviceId);
    return d ? ok(structuredClone(d.record)) : err(new NovaNotFoundError("no such device"));
  }

  async unpair(deviceId: string, by: "owner" | "device"): Promise<Result<void>> {
    if (!this.#devices.delete(deviceId)) return err(new NovaNotFoundError("no such device"));
    this.#nonces.delete(`device:${deviceId}`);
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
    const entry = [...this.#pairings.values()].find((e) => e.codeDigest === digest && e.pairing.state === "open");
    if (!entry) {
      this.#failedClaims += 1;
      this.#log(`pairing claim refused: wrong or spent code (${this.#failedClaims} in a row)`);
      if (this.#failedClaims >= MAX_FAILED_CLAIMS) {
        let n = 0;
        for (const e of this.#pairings.values()) {
          if (e.pairing.state === "open") {
            this.#end(e, "cancelled");
            n += 1;
          }
        }
        this.#failedClaims = 0;
        this.#log(`${MAX_FAILED_CLAIMS} wrong pairing codes in a row: cancelled ${n} open pairing(s)`);
      }
      return deny(WRONG_CODE);
    }
    this.#failedClaims = 0;
    if ([...this.#devices.values()].some((d) => d.record.publicKey === req.publicKey)) {
      delete entry.codeDigest;
      this.#end(entry, "cancelled");
      return err(new NovaConflictError("that key is already paired; unpair the device first"));
    }
    const fingerprint = fingerprintOf(req.publicKey);
    const p = entry.pairing;
    delete entry.codeDigest; // single use
    entry.publicKey = req.publicKey;
    entry.pairing = {
      pairingId: p.pairingId,
      state: "claimed",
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

  async authenticate(request: DeviceRequest): Promise<Result<DeviceCaller>> {
    try {
      return this.#authenticate(request);
    } catch {
      return deny("this request is not signed by a paired device");
    }
  }

  #authenticate(request: DeviceRequest): Result<DeviceCaller> {
    const refuse = (why: string) => {
      this.#log(`device request refused: ${why}`);
      return deny("this request is not signed by a paired device") as Result<DeviceCaller>;
    };
    const header = request.headers["authorization"];
    if (typeof header !== "string") return refuse("no signature");
    const m = SIG_HEADER.exec(header);
    if (!m) return refuse("malformed signature header");
    const [, keyId, ts, nonce, sig] = m as unknown as [string, string, string, string, string];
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
    if (publicKey === undefined) return refuse(`unknown key ${keyId}`);
    const now = this.#now();
    if (Math.abs(now - Number(ts)) > SIGNATURE_MAX_SKEW_MS) return refuse(`time outside the allowed window (${keyId})`);
    const seen = this.#nonces.get(keyId);
    if (seen?.has(nonce)) return refuse(`replayed request (${keyId})`);
    const message = deviceSignatureMessage({
      method: request.method,
      path: request.path,
      keyId,
      ts,
      nonce,
      bodySha256Hex: sha256Hex(request.body),
    });
    if (!verifySignature(publicKey, message, sig)) return refuse(`bad signature (${keyId})`);
    const nonces = seen ?? new Map<string, number>();
    for (const [n, until] of nonces) if (until < now) nonces.delete(n);
    nonces.set(nonce, now + 2 * SIGNATURE_MAX_SKEW_MS);
    this.#nonces.set(keyId, nonces);
    return ok(caller);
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
    const valid = this.#validate.report(input);
    if (!valid.ok) return err(valid.error);
    const report = valid.value;
    const now = this.#now();
    const before = { presence: d.record.presence, health: d.record.health };
    d.lastSeen = now;
    d.record = { ...d.record, presence: "online", lastSeenAt: iso(now), health: report.health.status, report };
    // A device can only name peers it may know of.
    d.record.report!.reachablePeers = report.reachablePeers.filter((p) => p !== deviceId && this.#devices.has(p));
    this.#save();
    await this.#changed(deviceId, before.presence, "online", before.health, report.health.status);
    const peers: Peer[] = [...this.#devices.values()]
      .filter((o) => o.record.deviceId !== deviceId)
      .map(({ record: r }) => ({
        deviceId: r.deviceId,
        name: r.name,
        presence: r.presence,
        fingerprint: r.fingerprint,
        ...(r.report ? { mesh: r.report.mesh } : {}),
        ...(r.report?.listenPort !== undefined ? { listenPort: r.report.listenPort } : {}),
      }));
    return ok({ heartbeatMs: this.#heartbeatMs, peers: structuredClone(peers) });
  }

  async health(): Promise<ServiceHealth> {
    const online = [...this.#devices.values()].filter((d) => d.record.presence === "online").length;
    return {
      status: "healthy",
      checkedAt: iso(this.#now()),
      message: `${this.#devices.size} device(s) paired, ${online} online`,
    };
  }

  /** Marks silent devices offline and ends expired pairings. Runs on a timer; exposed for tests. */
  async sweep(): Promise<void> {
    this.#expire();
    const now = this.#now();
    for (const [id, d] of this.#devices) {
      if (d.record.presence !== "online") continue;
      if (d.lastSeen !== undefined && now - d.lastSeen <= this.#offlineAfter) continue;
      const health = d.record.health;
      d.record = { ...d.record, presence: "offline", health: "unknown" };
      this.#log(`device ${id} went offline (no heartbeat for ${Math.round((now - (d.lastSeen ?? now)) / 1000)} s)`);
      await this.#changed(id, "online", "offline", health, "unknown");
    }
  }

  // ---- internals ----

  #identity(): HubIdentity {
    return { publicKey: this.#hubKey.publicKey, fingerprint: fingerprintOf(this.#hubKey.publicKey) };
  }

  #end(e: PairingEntry, state: "cancelled" | "expired"): void {
    const p = e.pairing;
    delete e.codeDigest;
    e.pairing = {
      pairingId: p.pairingId,
      state,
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
    const parsed = JSON.parse(readFileSync(file, "utf8")) as { devices?: unknown[] };
    for (const raw of parsed.devices ?? []) {
      const r = this.#validate.record(raw);
      if (!r.ok) {
        this.#log(`devices.json: skipped a record that does not match its schema`);
        continue;
      }
      // Nothing heard since the restart: offline, health unknown.
      this.#devices.set(r.value.deviceId, { record: { ...r.value, presence: "offline", health: "unknown" } });
    }
  }

  #save(): void {
    const devices = [...this.#devices.values()].map((d) => d.record);
    writePrivate(join(this.#dir, "devices.json"), `${JSON.stringify({ devices }, null, 2)}\n`);
  }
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
