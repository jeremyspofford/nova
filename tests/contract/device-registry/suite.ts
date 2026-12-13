// Contract suite for contracts/ports/device-registry.port.ts. Every device
// registry (the hub's file-backed one today, any later one) runs these
// identical cases. The suite speaks the wire protocol itself: it makes
// Ed25519 keys and signs requests exactly as the port describes (and as
// novad does), so it also pins the protocol. The identity rules are checked
// against tests/fixtures/device-identity/vectors.json first.
//
// Entry point:
//
//   deviceRegistryContract("file", async () => {
//     const registry = ...;                      // with the harness's clock and bus
//     return {
//       registry,
//       events: () => published,                 // every event the registry published
//       logs: () => lines,                       // every line it logged
//       advance: async (ms) => { clock += ms; await registry.sweep(); },
//       tick: (ms) => { clock += ms; },           // the clock only, no sweep
//       restart: async () => { ... },            // close and reopen on the same storage, same clock
//       identity: { fingerprint, verify },       // the implementation's own key helpers
//       pairingTtlMs: 60_000,
//       offlineAfterMs: 1_000,
//       cleanup: async () => { ... },
//     };
//   });
//
// What the suite holds every implementation to: the guarantees on the port.

import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, sign, verify, type KeyObject } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { BaseEvent } from "@nova/contracts/events/base-events";
import {
  DEVICE_SIGNATURE_SCHEME,
  MAX_FAILED_CLAIMS,
  SIGNATURE_MAX_SKEW_MS,
  deviceSignatureMessage,
  hubClaimMessage,
  hubAnswerMessage,
  pairingNumber,
  peerProbeMessage,
  type DeviceAuthResult,
  type DeviceRegistryPort,
  type DeviceRequest,
} from "@nova/contracts/ports/device-registry.port";
import type { DeviceAuthRefusal } from "@nova/contracts/schemas/device";
import type { DeviceReport } from "@nova/contracts/schemas/device";
import { pairingSchema } from "@nova/contracts/schemas/pairing";

export interface DeviceRegistryHarness {
  /** The registry under test; restart() replaces it. */
  registry: DeviceRegistryPort;
  /** Events published so far, in order. */
  events(): BaseEvent[];
  /** Lines logged so far. */
  logs(): string[];
  /** Moves the registry's clock forward and lets it notice (expiry, offline). */
  advance(ms: number): Promise<void>;
  /** Moves the clock only: nothing runs (no sweep). */
  tick(ms: number): void;
  /** Closes the registry and opens it again on the same storage and clock (a hub restart): sets `registry`. */
  restart(): Promise<void>;
  /** The implementation's own key helpers, held to the shared vectors. */
  identity: {
    fingerprint(publicKeyB64url: string): string;
    verify(publicKeyB64url: string, message: string, signatureB64url: string): boolean;
  };
  /** The registry's clock now (ms). Signed requests use it. */
  now(): number;
  pairingTtlMs: number;
  offlineAfterMs: number;
  cleanup(): Promise<void>;
}

// ---- the wire protocol, as a client implements it ----

const vectors = JSON.parse(readFileSync(join(import.meta.dirname, "../../fixtures/device-identity/vectors.json"), "utf8")) as {
  seedHex: string;
  publicKey: string;
  fingerprint: string;
  request: { method: string; path: string; keyId: string; ts: string; nonce: string; body: string; bodySha256Hex: string; message: string; signature: string };
  claim: { pairingId: string; devicePublicKey: string; nonce: string; fingerprint: string; message: string; signature: string };
  hubAnswer: { keyId: string; nonce: string; status: number; body: string; bodySha256Hex: string; message: string; signature: string };
  peerProbe: { deviceId: string; challenge: string; message: string; signature: string };
};

/** The vectors' RFC 8032 key as a test device. */
function vectorDevice(): TestDevice {
  const pkcs8 = Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), Buffer.from(vectors.seedHex, "hex")]);
  const privateKey = createPrivateKey({ key: pkcs8, format: "der", type: "pkcs8" });
  const publicKey = (createPublicKey(privateKey).export({ format: "jwk" }) as { x: string }).x;
  return { privateKey, publicKey, fingerprint: fingerprint(publicKey) };
}

export function fingerprint(publicKeyB64url: string): string {
  return createHash("sha256").update(Buffer.from(publicKeyB64url, "base64url")).digest("hex").slice(0, 32).match(/.{4}/g)!.join("-");
}

export interface TestDevice {
  privateKey: KeyObject;
  publicKey: string;
  fingerprint: string;
}

export function newTestDevice(): TestDevice {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const pub = (publicKey.export({ format: "jwk" }) as { x: string }).x;
  return { privateKey, publicKey: pub, fingerprint: fingerprint(pub) };
}

const b64 = (n: number) => randomBytes(n).toString("base64url");

/** A request signed the way novad signs it. */
export function signedRequest(
  device: TestDevice,
  keyId: string,
  method: string,
  path: string,
  body: unknown,
  opts: { ts?: number; nonce?: string } = {},
): DeviceRequest {
  const raw = body === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(body));
  const ts = String(opts.ts ?? Date.now());
  const nonce = opts.nonce ?? b64(16);
  const message = deviceSignatureMessage({ method, path, keyId, ts, nonce, bodySha256Hex: createHash("sha256").update(raw).digest("hex") });
  const sig = sign(null, Buffer.from(message), device.privateKey).toString("base64url");
  return {
    method,
    path,
    headers: { authorization: `${DEVICE_SIGNATURE_SCHEME} key="${keyId}", ts="${ts}", nonce="${nonce}", sig="${sig}"` },
    body: raw,
  };
}

export const report = (over: Partial<DeviceReport> = {}): DeviceReport => ({
  novadVersion: "0.1.0",
  platform: { os: "linux", arch: "amd64" },
  health: { status: "healthy", checks: [{ name: "mesh", status: "healthy" }] },
  mesh: { provider: "tailscale", state: "running", addresses: ["100.64.0.7", "fd7a:115c:a1e0::7"], dnsName: "dell.tailnet-1234.ts.net" },
  uptimeSeconds: 12,
  reachablePeers: [],
  ...over,
});

const CODE = new RegExp(pairingSchema.$defs.PairingCode.pattern);

export function deviceRegistryContract(name: string, make: () => Promise<DeviceRegistryHarness>): void {
  describe(`DeviceRegistryPort contract: ${name}`, () => {
    let h: DeviceRegistryHarness;
    const codes: string[] = [];
    afterEach(async () => {
      // Whatever a case did: no pairing code anywhere it must never be.
      if (h) {
        const surfaces = [
          JSON.stringify(h.events()),
          h.logs().join("\n"),
          JSON.stringify(await h.registry.health()),
          JSON.stringify(await h.registry.listPairings()),
          JSON.stringify(await h.registry.listDevices()),
        ].join("\n");
        for (const c of codes) {
          expect(surfaces).not.toContain(c);
          expect(surfaces).not.toContain(c.replace("-", ""));
        }
        await h.cleanup();
      }
      codes.length = 0;
    });
    const start = async () => {
      h = await make();
      return h;
    };
    const newPairing = async () => {
      const r = await h.registry.createPairing();
      if (!r.ok) throw r.error;
      codes.push(r.value.code);
      return r.value;
    };
    const claim = (code: string, device: TestDevice, nonce = b64(16), name = "Dell XPS") =>
      h.registry.claimPairing({ code, publicKey: device.publicKey, name, platform: { os: "linux", arch: "amd64" }, nonce });
    /** Pair a device all the way; returns its id. */
    const pair = async (device: TestDevice, name = "Dell XPS") => {
      const p = await newPairing();
      const c = await claim(p.code, device, undefined, name);
      if (!c.ok) throw c.error;
      const d = await h.registry.confirmPairing(p.pairing.pairingId, device.fingerprint);
      if (!d.ok) throw d.error;
      return d.value.deviceId;
    };
    const auth = (req: DeviceRequest) => h.registry.authenticate(req);
    const beat = async (device: TestDevice, deviceId: string, r: DeviceReport = report()) => {
      const req = signedRequest(device, `device:${deviceId}`, "POST", "/api/device/heartbeat", r, { ts: h.now() });
      const a = await auth(req);
      if (!a.ok) throw a.error;
      return h.registry.heartbeat(deviceId, r);
    };
    const eventsOf = (type: string) => h.events().filter((e) => e.type === type);

    it("the identity rules reproduce the shared vectors, in the contract and in the registry under test", async () => {
      // The contract's message builders.
      const { body: _b, message, signature, ...parts } = vectors.request;
      expect(deviceSignatureMessage(parts)).toBe(message);
      const { message: cm, signature: cs, ...claimParts } = vectors.claim;
      expect(hubClaimMessage(claimParts)).toBe(cm);
      const { body: ab, message: am, signature: as, ...answerParts } = vectors.hubAnswer;
      expect(createHash("sha256").update(ab).digest("hex")).toBe(answerParts.bodySha256Hex);
      expect(hubAnswerMessage(answerParts)).toBe(am);
      const { message: pm, signature: ps, ...probeParts } = vectors.peerProbe;
      expect(peerProbeMessage(probeParts)).toBe(pm);

      // The implementation's own helpers.
      await start();
      expect(h.identity.fingerprint(vectors.publicKey)).toBe(vectors.fingerprint);
      for (const [msg, sig] of [[message, signature], [cm, cs], [am, as], [pm, ps]] as const) {
        expect(h.identity.verify(vectors.publicKey, msg, sig), msg.split("\n")[0]).toBe(true);
        expect(h.identity.verify(vectors.publicKey, `${msg}x`, sig)).toBe(false);
        expect(h.identity.verify(newTestDevice().publicKey, msg, sig)).toBe(false);
      }

      // The registry itself: the vector key pairs with the vector fingerprint
      // and its signed requests authenticate.
      const dev = vectorDevice();
      expect(dev.publicKey).toBe(vectors.publicKey);
      const p = await newPairing();
      const c = await claim(p.code, dev);
      expect(c.ok && c.value.fingerprint).toBe(vectors.fingerprint);
      const d = await h.registry.confirmPairing(p.pairing.pairingId, vectors.fingerprint);
      expect(d.ok && d.value.fingerprint).toBe(vectors.fingerprint);
      if (!d.ok) return;
      const req = signedRequest(dev, `device:${d.value.deviceId}`, "POST", "/api/device/heartbeat", JSON.parse(vectors.request.body), { ts: h.now() });
      expect(await auth(req)).toEqual({ ok: true, value: { kind: "device", deviceId: d.value.deviceId } });
    });

    it("signs its answers with the key hubIdentity() names", async () => {
      await start();
      const hub = await h.registry.hubIdentity();
      if (!hub.ok) throw hub.error;
      const parts = { keyId: "device:dev-0123456789", nonce: "CCCCCCCCCCCCCCCCCCCCCC", status: 401, bodySha256Hex: createHash("sha256").update("{}").digest("hex") };
      const sig = h.registry.signAnswer(parts);
      const key = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: hub.value.publicKey }, format: "jwk" });
      expect(verify(null, Buffer.from(hubAnswerMessage(parts)), key, Buffer.from(sig, "base64url"))).toBe(true);
      expect(verify(null, Buffer.from(hubAnswerMessage({ ...parts, status: 200 })), key, Buffer.from(sig, "base64url"))).toBe(false);
    });

    it("has a stable hub identity whose fingerprint matches its key", async () => {
      await start();
      const a = await h.registry.hubIdentity();
      const b = await h.registry.hubIdentity();
      expect(a.ok && b.ok).toBe(true);
      if (!a.ok || !b.ok) return;
      expect(a.value).toEqual(b.value);
      expect(a.value.fingerprint).toBe(fingerprint(a.value.publicKey));
    });

    it("starts a pairing with a single-use code that the pairing record never shows", async () => {
      await start();
      const p = await newPairing();
      expect(p.code).toMatch(CODE);
      expect(p.pairing.state).toBe("open");
      expect(Date.parse(p.pairing.expiresAt) - Date.parse(p.pairing.createdAt)).toBe(h.pairingTtlMs);
      const listed = await h.registry.listPairings();
      expect(listed.ok && listed.value.map((x) => x.pairingId)).toEqual([p.pairing.pairingId]);
    });

    it("pairs: claim (hub signs it back) -> owner confirms the fingerprint -> device exists", async () => {
      await start();
      const hub = await h.registry.hubIdentity();
      if (!hub.ok) throw hub.error;
      const p = await newPairing();
      const dev = newTestDevice();
      const nonce = b64(16);
      const c = await claim(p.code, dev, nonce);
      expect(c.ok).toBe(true);
      if (!c.ok) return;
      expect(c.value.pairingId).toBe(p.pairing.pairingId);
      expect(c.value.fingerprint).toBe(dev.fingerprint);
      expect(c.value.hub).toEqual(hub.value);
      const msg = hubClaimMessage({ pairingId: c.value.pairingId, devicePublicKey: dev.publicKey, nonce, fingerprint: dev.fingerprint });
      const hubKey = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: hub.value.publicKey }, format: "jwk" });
      expect(verify(null, Buffer.from(msg), hubKey, Buffer.from(c.value.hubSignature, "base64url"))).toBe(true);
      expect(eventsOf("device.pairing-claimed").map((e) => e.payload)).toEqual([{ pairingId: p.pairing.pairingId }]);

      const got = await h.registry.getPairing(p.pairing.pairingId);
      expect(got.ok && got.value.state).toBe("claimed");
      expect(got.ok && got.value.claim?.fingerprint).toBe(dev.fingerprint);

      // While waiting, the machine asks with its new key.
      const keyId = `pairing:${p.pairing.pairingId}`;
      const waiting = await auth(signedRequest(dev, keyId, "GET", "/api/device/pairing", undefined, { ts: h.now() }));
      expect(waiting).toEqual({ ok: true, value: { kind: "pairing", pairingId: p.pairing.pairingId } });
      expect(await h.registry.pairingStatus(p.pairing.pairingId)).toEqual({ ok: true, value: { pairingId: p.pairing.pairingId, state: "claimed" } });

      const d = await h.registry.confirmPairing(p.pairing.pairingId, dev.fingerprint);
      expect(d.ok).toBe(true);
      if (!d.ok) return;
      expect(d.value).toMatchObject({ name: "Dell XPS", publicKey: dev.publicKey, fingerprint: dev.fingerprint, presence: "offline", health: "unknown" });
      expect(eventsOf("device.paired").map((e) => e.payload)).toEqual([{ deviceId: d.value.deviceId, pairingId: p.pairing.pairingId }]);
      expect(await h.registry.pairingStatus(p.pairing.pairingId)).toEqual({
        ok: true,
        value: { pairingId: p.pairing.pairingId, state: "confirmed", deviceId: d.value.deviceId },
      });
      const listed = await h.registry.listDevices();
      expect(listed.ok && listed.value.map((x) => x.deviceId)).toEqual([d.value.deviceId]);
      const open = await h.registry.listPairings();
      expect(open.ok && open.value).toEqual([]);
    });

    it("accepts a code once; a spent, wrong or expired code is the same refusal and never echoed", async () => {
      await start();
      const p = await newPairing();
      expect((await claim(p.code, newTestDevice())).ok).toBe(true);
      const again = await claim(p.code, newTestDevice());
      const wrong = await claim(p.code.replace(/^./, (ch) => (ch === "A" ? "B" : "A")), newTestDevice());
      const q = await newPairing();
      await h.advance(h.pairingTtlMs + 1);
      const expired = await claim(q.code, newTestDevice());
      for (const r of [again, wrong, expired]) {
        expect(r.ok).toBe(false);
        if (r.ok) continue;
        expect(r.error.code).toBe("permission-denied");
        expect(r.error.message).toBe((again as { ok: false; error: Error }).error.message);
        const wire = JSON.stringify(r.error.toWire()) + r.error.message;
        for (const c of [p.code, q.code]) expect(wire).not.toContain(c.replace("-", ""));
      }
      const qs = await h.registry.getPairing(q.pairing.pairingId);
      expect(qs.ok && qs.value.state).toBe("expired");
    });

    it("refuses a malformed claim without quoting it", async () => {
      await start();
      const r = await h.registry.claimPairing({ code: "not a code ZZZZ", publicKey: "x", name: "", platform: {}, nonce: "n" });
      expect(r.ok).toBe(false);
      if (r.ok) return;
      expect(r.error.code).toBe("invalid-input");
      expect(JSON.stringify(r.error.toWire())).not.toContain("ZZZZ");
    });

    it(`cancels every open pairing after ${MAX_FAILED_CLAIMS} wrong codes in a row`, async () => {
      await start();
      const p = await newPairing();
      for (let i = 0; i < MAX_FAILED_CLAIMS; i++) {
        const guess = `${String(i).padStart(4, "0")}-0000`;
        if (guess.replace("-", "") === p.code.replace("-", "")) continue;
        expect((await claim(guess, newTestDevice())).ok).toBe(false);
      }
      const s = await h.registry.getPairing(p.pairing.pairingId);
      expect(s.ok && s.value.state).toBe("cancelled");
      const late = await claim(p.code, newTestDevice());
      expect(late.ok || late.error.code).toBe("permission-denied");
    });

    it("a fingerprint that differs cancels the pairing; confirming an unclaimed or ended pairing is a conflict", async () => {
      await start();
      const p = await newPairing();
      expect((await h.registry.confirmPairing(p.pairing.pairingId, newTestDevice().fingerprint)).ok || "conflict").toBe("conflict");
      const dev = newTestDevice();
      await claim(p.code, dev);
      const other = newTestDevice();
      const r = await h.registry.confirmPairing(p.pairing.pairingId, other.fingerprint);
      expect(r.ok || r.error.code).toBe("conflict");
      const s = await h.registry.getPairing(p.pairing.pairingId);
      expect(s.ok && s.value.state).toBe("cancelled");
      const retry = await h.registry.confirmPairing(p.pairing.pairingId, dev.fingerprint);
      expect(retry.ok || retry.error.code).toBe("conflict");
      const devs = await h.registry.listDevices();
      expect(devs.ok && devs.value).toEqual([]);
      expect(eventsOf("device.paired")).toEqual([]);
      const st = await h.registry.pairingStatus(p.pairing.pairingId);
      expect(st.ok && st.value.state).toBe("cancelled");
    });

    it("a cancelled pairing refuses its code; an unconfirmed claim lapses at expiry", async () => {
      await start();
      const p = await newPairing();
      expect((await h.registry.cancelPairing(p.pairing.pairingId)).ok).toBe(true);
      expect((await claim(p.code, newTestDevice())).ok).toBe(false);
      expect((await h.registry.cancelPairing(p.pairing.pairingId)).ok).toBe(false);
      const q = await newPairing();
      const dev = newTestDevice();
      await claim(q.code, dev);
      await h.advance(h.pairingTtlMs + 1);
      const r = await h.registry.confirmPairing(q.pairing.pairingId, dev.fingerprint);
      expect(r.ok || r.error.code).toBe("conflict");
      expect((await h.registry.getPairing("pair-nosuchthing")).ok || "nf").toBe("nf");
    });

    it("authenticates signed requests and refuses everything else with the reason, without throwing", async () => {
      await start();
      const dev = newTestDevice();
      const id = await pair(dev);
      const keyId = `device:${id}`;
      const good = signedRequest(dev, keyId, "POST", "/api/device/heartbeat", report(), { ts: h.now() });
      expect(await auth(good)).toEqual({ ok: true, value: { kind: "device", deviceId: id } });

      const hubTime = new Date(h.now()).toISOString();
      const refused = async (req: DeviceRequest, reason: DeviceAuthRefusal["reason"], why: string) => {
        const r: DeviceAuthResult = await auth(req);
        expect(r.ok, why).toBe(false);
        if (r.ok) return;
        expect(r.error.code, why).toBe("permission-denied");
        expect(r.refusal, why).toEqual({ reason, hubTime });
      };
      await refused(good, "replay", "replayed");
      await refused(signedRequest(dev, keyId, "POST", "/api/device/heartbeat", report(), { ts: h.now() - SIGNATURE_MAX_SKEW_MS - 1000 }), "clock-skew", "old");
      await refused(signedRequest(dev, keyId, "POST", "/api/device/heartbeat", report(), { ts: h.now() + SIGNATURE_MAX_SKEW_MS + 1000 }), "clock-skew", "future");
      await refused(signedRequest(newTestDevice(), keyId, "POST", "/api/device/heartbeat", report(), { ts: h.now() }), "bad-signature", "other key");
      await refused(signedRequest(dev, "device:dev-nosuchdevice", "POST", "/api/device/heartbeat", report(), { ts: h.now() }), "unknown-device", "unknown device");
      await refused(signedRequest(dev, "pairing:pair-nosuchthing", "GET", "/api/device/pairing", undefined, { ts: h.now() }), "unknown-device", "unknown pairing");
      const tampered = signedRequest(dev, keyId, "POST", "/api/device/heartbeat", report(), { ts: h.now() });
      await refused({ ...tampered, body: Buffer.from(JSON.stringify(report({ uptimeSeconds: 999 }))) }, "bad-signature", "tampered body");
      const moved = signedRequest(dev, keyId, "POST", "/api/device/heartbeat", report(), { ts: h.now() });
      await refused({ ...moved, path: "/api/device/unpair" }, "bad-signature", "other path");
      await refused({ ...moved, method: "PUT" }, "bad-signature", "other method");
      for (const header of ["", "Bearer abc", `${DEVICE_SIGNATURE_SCHEME} key="device:${id}"`, ["a", "b"], "x".repeat(10_000)]) {
        await refused({ method: "GET", path: "/", headers: { authorization: header }, body: Buffer.alloc(0) }, "malformed", `header ${String(header).slice(0, 20)}`);
      }
      await refused({ method: "GET", path: "/", headers: { authorization: undefined }, body: Buffer.alloc(0) }, "unsigned", "undefined header");
      await refused({ method: "GET", path: "/", headers: {}, body: Buffer.alloc(0) }, "unsigned", "no header");
    });

    it("refused requests are logged in aggregate, not one line each", async () => {
      await start();
      const dev = newTestDevice();
      const id = await pair(dev);
      const before = h.logs().length;
      for (let i = 0; i < 50; i++) {
        await auth(signedRequest(newTestDevice(), `device:${id}`, "POST", "/api/device/heartbeat", report(), { ts: h.now() }));
      }
      const burst = h.logs().slice(before).filter((l) => l.includes("refused"));
      expect(burst.length).toBeGreaterThanOrEqual(1);
      expect(burst.length).toBeLessThanOrEqual(2);
      h.tick(5 * 60_000);
      await auth(signedRequest(newTestDevice(), `device:${id}`, "POST", "/api/device/heartbeat", report(), { ts: h.now() }));
      const later = h.logs().slice(before + burst.length);
      expect(later.join("\n")).toMatch(/bad-signature/);
      expect(later.join("\n")).toMatch(/49 more/);
    });

    it("refuses a request stamped before the hub restarted, even within the time window", async () => {
      await start();
      const dev = newTestDevice();
      const id = await pair(dev);
      const keyId = `device:${id}`;
      // This device's clock runs a minute ahead of the hub's: allowed.
      const ahead = signedRequest(dev, keyId, "POST", "/api/device/heartbeat", report(), { ts: h.now() + 60_000 });
      expect((await auth(ahead)).ok).toBe(true);
      expect((await h.registry.heartbeat(id, report())).ok).toBe(true);
      const early = signedRequest(dev, keyId, "POST", "/api/device/heartbeat", report(), { ts: h.now() - 5_000 });
      h.tick(10_000);
      await h.restart();
      h.tick(10_000);
      // A request captured before the restart: its nonce is no longer remembered, but its time gives it away.
      const r1 = await auth(early);
      expect(!r1.ok && r1.refusal.reason).toBe("predates-restart");
      // Captured from the device whose clock runs ahead: after the restart, still inside the window, but
      // not after the last request the hub accepted from that key before restarting.
      const r2 = await auth(ahead);
      expect(!r2.ok && r2.refusal.reason).toBe("predates-restart");
      // A fresh request is fine.
      expect((await auth(signedRequest(dev, keyId, "POST", "/api/device/heartbeat", report(), { ts: h.now() + 61_000 }))).ok).toBe(true);
    });

    it("heartbeats bring a device online with the health its checks give and introduce the peers", async () => {
      await start();
      const a = newTestDevice();
      const b = newTestDevice();
      const idA = await pair(a, "Dell XPS");
      const idB = await pair(b, "work-laptop");
      const r = await beat(a, idA, report({ reachablePeers: [idB, idA, "dev-unknowndevice"], listenPort: 7310 }));
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.value.heartbeatMs).toBeGreaterThanOrEqual(100);
      // B never reported and is offline: no addresses for it.
      expect(r.value.peers).toEqual([{ deviceId: idB, name: "work-laptop", presence: "offline", fingerprint: b.fingerprint, publicKey: b.publicKey }]);
      const recA = await h.registry.getDevice(idA);
      expect(recA.ok && recA.value).toMatchObject({ presence: "online", health: "healthy" });
      expect(recA.ok && recA.value.lastReport).toMatchObject({ stale: false, reportedAt: new Date(h.now()).toISOString() });
      expect(recA.ok && recA.value.lastReport?.report.reachablePeers).toEqual([idB]);
      expect(recA.ok && typeof recA.value.lastSeenAt).toBe("string");

      const rb = await beat(b, idB, report({ health: { status: "degraded", checks: [{ name: "mesh", status: "degraded" }] } }));
      expect(rb.ok && rb.value.peers).toEqual([
        { deviceId: idA, name: "Dell XPS", presence: "online", fingerprint: a.fingerprint, publicKey: a.publicKey, mesh: report().mesh, listenPort: 7310 },
      ]);
      expect(eventsOf("device.presence-changed").map((e) => e.payload)).toEqual([
        { deviceId: idA, previous: "offline", current: "online" },
        { deviceId: idB, previous: "offline", current: "online" },
      ]);
      expect(eventsOf("device.health-changed").map((e) => e.payload)).toEqual([
        { deviceId: idA, previous: "unknown", current: "healthy" },
        { deviceId: idB, previous: "unknown", current: "degraded" },
      ]);
      const bad = await h.registry.heartbeat(idA, { ...report(), extra: "field" });
      expect(bad.ok || bad.error.code).toBe("invalid-input");
      const unknown = await h.registry.heartbeat("dev-nosuchdevice", report());
      expect(unknown.ok || unknown.error.code).toBe("not-found");
    });

    it("health is the worst of the checks: a report that claims better, or a verdict without checks, is refused", async () => {
      await start();
      const a = newTestDevice();
      const id = await pair(a);
      const refused = async (health: unknown, why: string) => {
        const r = await h.registry.heartbeat(id, { ...report(), health });
        expect(r.ok || r.error.code, why).toBe("invalid-input");
      };
      await refused({ status: "healthy", checks: [] }, "healthy with no checks");
      await refused({ status: "healthy", checks: [{ name: "mesh", status: "healthy" }, { name: "disk", status: "unhealthy" }] }, "claims better than its checks");
      await refused({ status: "unhealthy", checks: [{ name: "mesh", status: "healthy" }] }, "claims worse than its checks");
      await refused({ status: "unknown", checks: [{ name: "mesh", status: "healthy" }] }, "unknown with checks that ran");
      const health = async () => {
        const d = await h.registry.getDevice(id);
        return d.ok ? d.value.health : "missing";
      };
      expect((await beat(a, id, report({ health: { status: "unknown", checks: [] } }))).ok).toBe(true);
      expect(await health()).toBe("unknown");
      const mixed: DeviceReport["health"] = { status: "unhealthy", checks: [{ name: "mesh", status: "degraded" }, { name: "disk", status: "unhealthy" }, { name: "x", status: "unknown" }] };
      expect((await beat(a, id, report({ health: mixed }))).ok).toBe(true);
      expect(await health()).toBe("unhealthy");
      const withUnknown: DeviceReport["health"] = { status: "unknown", checks: [{ name: "mesh", status: "healthy" }, { name: "x", status: "unknown" }] };
      expect((await beat(a, id, report({ health: withUnknown }))).ok).toBe(true);
      expect(await health()).toBe("unknown");
    });

    it("presence is computed when read: a silent device reads offline at once, its last report kept as stale", async () => {
      await start();
      const a = newTestDevice();
      const b = newTestDevice();
      const id = await pair(a);
      const idB = await pair(b, "work-laptop");
      await beat(a, id, report({ listenPort: 7310 }));
      const seenAt = new Date(h.now()).toISOString();
      h.tick(Math.floor(h.offlineAfterMs / 2));
      expect((await h.registry.getDevice(id))).toMatchObject({ value: { presence: "online" } });
      // No sweep has run: the read alone must not show a stale "online".
      h.tick(h.offlineAfterMs);
      const rec = await h.registry.getDevice(id);
      expect(rec.ok && rec.value).toMatchObject({ presence: "offline", health: "unknown", lastSeenAt: seenAt, lastReport: { stale: true, reportedAt: seenAt } });
      const listed = await h.registry.listDevices();
      expect(listed.ok && listed.value.find((d) => d.deviceId === id)?.presence).toBe("offline");
      // Peers are not given an offline device's addresses.
      const rb = await beat(b, idB);
      expect(rb.ok && rb.value.peers).toEqual([{ deviceId: id, name: "Dell XPS", presence: "offline", fingerprint: a.fingerprint, publicKey: a.publicKey }]);
    });

    it("a silent device goes offline (with events) and its health reads unknown, never a stale healthy", async () => {
      await start();
      const a = newTestDevice();
      const id = await pair(a);
      await beat(a, id);
      await h.advance(Math.floor(h.offlineAfterMs / 2));
      expect((await h.registry.getDevice(id)).ok && (await h.registry.getDevice(id))).toMatchObject({ value: { presence: "online" } });
      await h.advance(h.offlineAfterMs);
      const rec = await h.registry.getDevice(id);
      expect(rec.ok && rec.value).toMatchObject({ presence: "offline", health: "unknown" });
      expect(eventsOf("device.presence-changed").at(-1)?.payload).toEqual({ deviceId: id, previous: "online", current: "offline" });
      expect(eventsOf("device.health-changed").at(-1)?.payload).toEqual({ deviceId: id, previous: "healthy", current: "unknown" });
      await beat(a, id);
      const back = await h.registry.getDevice(id);
      expect(back.ok && back.value).toMatchObject({ presence: "online", health: "healthy", lastReport: { stale: false } });
      expect(eventsOf("device.presence-changed").at(-1)?.payload).toEqual({ deviceId: id, previous: "offline", current: "online" });
    });

    it("a key holds one pairing at a time: no second claim while one is waiting or paired", async () => {
      await start();
      const dev = newTestDevice();
      const p1 = await newPairing();
      expect((await claim(p1.code, dev)).ok).toBe(true);
      const p2 = await newPairing();
      const second = await claim(p2.code, dev);
      expect(second.ok || second.error.code).toBe("conflict");
      const s1 = await h.registry.getPairing(p1.pairing.pairingId);
      expect(s1.ok && s1.value.state).toBe("claimed");
      expect((await h.registry.confirmPairing(p1.pairing.pairingId, dev.fingerprint)).ok).toBe(true);
      const p3 = await newPairing();
      const third = await claim(p3.code, dev);
      expect(third.ok || third.error.code).toBe("conflict");
      const devs = await h.registry.listDevices();
      expect(devs.ok && devs.value).toHaveLength(1);
    });

    it("unpair: the key is refused from then on and the device leaves every peer list", async () => {
      await start();
      const a = newTestDevice();
      const b = newTestDevice();
      const idA = await pair(a);
      const idB = await pair(b, "work-laptop");
      await beat(b, idB);
      expect((await h.registry.unpair(idB, "owner")).ok).toBe(true);
      const after = await auth(signedRequest(b, `device:${idB}`, "POST", "/api/device/heartbeat", report(), { ts: h.now() }));
      expect(after.ok || after.error.code).toBe("permission-denied");
      expect(!after.ok && after.refusal.reason).toBe("unknown-device");
      const r = await beat(a, idA);
      expect(r.ok && r.value.peers).toEqual([]);
      expect(eventsOf("device.unpaired").map((e) => e.payload)).toEqual([{ deviceId: idB, by: "owner" }]);
      expect((await h.registry.unpair(idB, "owner")).ok).toBe(false);
      expect((await h.registry.getDevice(idB)).ok).toBe(false);
    });

    describe("a phone", () => {
      const startPhone = async () => {
        if (!h.registry.createPhonePairing) throw new Error("this registry pairs no phones");
        const r = await h.registry.createPhonePairing();
        if (!r.ok) throw r.error;
        codes.push(r.value.code);
        return r.value;
      };
      const claimAs = (kind: "phone" | "machine" | undefined, code: string, device: TestDevice, name = "iPhone") =>
        h.registry.claimPairing({ code, publicKey: device.publicKey, name, platform: { os: "ios", arch: "unknown" }, nonce: b64(16), ...(kind ? { kind } : {}) });
      const pairPhone = async (device: TestDevice) => {
        const p = await startPhone();
        const c = await claimAs("phone", p.code, device);
        if (!c.ok) throw c.error;
        const d = await h.registry.confirmPairing(p.pairing.pairingId, device.fingerprint);
        if (!d.ok) throw d.error;
        return d.value;
      };

      it("is a phone because the owner started its pairing as one, in every state and after a restart", async () => {
        await start();
        const p = await startPhone();
        expect(p.pairing.kind).toBe("phone");
        const dev = newTestDevice();
        expect((await claimAs("phone", p.code, dev)).ok).toBe(true);
        const claimed = await h.registry.getPairing(p.pairing.pairingId);
        expect(claimed.ok && claimed.value).toMatchObject({ state: "claimed", kind: "phone" });
        const d = await h.registry.confirmPairing(p.pairing.pairingId, dev.fingerprint);
        expect(d.ok && d.value.kind).toBe("phone");
        await h.restart();
        const listed = await h.registry.listDevices();
        expect(listed.ok && listed.value.map((x) => x.kind)).toEqual(["phone"]);
      });

      it("a code works only for the kind it was made for; the other kind is a wrong code", async () => {
        await start();
        const phone = await startPhone();
        const machine = await newPairing();
        for (const r of [await claimAs(undefined, phone.code, newTestDevice()), await claimAs("machine", phone.code, newTestDevice()), await claimAs("phone", machine.code, newTestDevice())]) {
          expect(r.ok || r.error.code).toBe("permission-denied");
        }
        const viaMachine = await claimAs(undefined, machine.code, newTestDevice());
        expect(viaMachine.ok).toBe(true);
        expect((await claimAs("phone", phone.code, newTestDevice())).ok).toBe(true);
        const got = await h.registry.getPairing(machine.pairing.pairingId);
        expect(got.ok && got.value.kind).toBe(undefined);
      });

      it("wrong phone codes cancel nothing, and are logged in aggregate; wrong machine codes leave a phone's pairing alone", async () => {
        await start();
        const phone = await startPhone();
        const machine = await newPairing();
        const before = h.logs().length;
        for (let i = 0; i < 50; i++) expect((await claimAs("phone", `${String(i).padStart(4, "0")}-ZZZZ`, newTestDevice())).ok).toBe(false);
        expect(h.logs().length - before).toBe(1);
        const m = await h.registry.getPairing(machine.pairing.pairingId);
        expect(m.ok && m.value.state).toBe("open");
        for (let i = 0; i < MAX_FAILED_CLAIMS; i++) await claimAs(undefined, `${String(i).padStart(4, "0")}-ZZZZ`, newTestDevice());
        expect((await claimAs("phone", phone.code, newTestDevice())).ok).toBe(true);
      });

      it("one pairing at a time: starting another ends the one before, claimed or not", async () => {
        await start();
        const machine = await newPairing();
        const one = await startPhone();
        const two = await startPhone();
        expect((await claimAs("phone", one.code, newTestDevice())).ok).toBe(false);
        const dev = newTestDevice();
        expect((await claimAs("phone", two.code, dev)).ok).toBe(true);
        await startPhone();
        const r = await h.registry.confirmPairing(two.pairing.pairingId, dev.fingerprint);
        expect(r.ok || r.error.code).toBe("conflict");
        const m = await h.registry.getPairing(machine.pairing.pairingId);
        expect(m.ok && m.value.state).toBe("open");
      });

      it("is not a machine: no heartbeat, nobody's peer; its last signed request is when it was last seen", async () => {
        await start();
        const dev = newTestDevice();
        const phone = await pairPhone(dev);
        expect(phone.lastSeenAt).toBeUndefined();
        const req = () => signedRequest(dev, `device:${phone.deviceId}`, "GET", "/api/sessions", undefined, { ts: h.now() });
        expect((await auth(req())).ok).toBe(true);
        const seen = new Date(h.now()).toISOString();
        const r = await h.registry.heartbeat(phone.deviceId, report());
        expect(r.ok || r.error.code).toBe("permission-denied");
        const machine = newTestDevice();
        const id = await pair(machine);
        const beatAnswer = await beat(machine, id, report({ reachablePeers: [phone.deviceId] }));
        expect(beatAnswer.ok && beatAnswer.value.peers).toEqual([]);
        await h.restart();
        const got = await h.registry.getDevice(phone.deviceId);
        expect(got.ok && got.value.lastSeenAt).toBe(seen);
      });

      it("stays paired across a restart, refuses a replay, and is refused once removed", async () => {
        await start();
        const dev = newTestDevice();
        const phone = await pairPhone(dev);
        const req = () => signedRequest(dev, `device:${phone.deviceId}`, "GET", "/api/sessions", undefined, { ts: h.now() });
        // Its clock ahead of the hub's: the time alone would let this one through again after the restart.
        const captured = signedRequest(dev, `device:${phone.deviceId}`, "GET", "/api/sessions", undefined, { ts: h.now() + 30_000 });
        expect((await auth(captured)).ok).toBe(true);
        h.tick(1);
        await h.restart();
        expect((await auth(captured)).ok).toBe(false);
        h.tick(40_000);
        expect((await auth(req())).ok).toBe(true);
        await h.registry.unpair(phone.deviceId, "owner");
        const after = await auth(req());
        expect(!after.ok && after.refusal.reason).toBe("unknown-device");
        await h.restart();
        expect((await auth(req())).ok).toBe(false);
      });

      it("the number both screens show", () => {
        expect(pairingNumber("0000-0000-0007-aaaa-aaaa-aaaa-aaaa-aaaa")).toBe("000 007");
        expect(pairingNumber("ffff-ffff-ffff-0000-0000-0000-0000-0000")).toBe("710 655");
      });
    });

    it("events carry ids and statuses only", async () => {
      await start();
      const a = newTestDevice();
      const id = await pair(a, "Katie's iPad");
      await beat(a, id);
      await h.registry.unpair(id, "device");
      const text = JSON.stringify(h.events());
      for (const s of ["Katie", a.publicKey, a.fingerprint, "100.64.0.7", "tailnet"]) expect(text).not.toContain(s);
      for (const e of h.events()) expect(e.type.startsWith("device.")).toBe(true);
    });
  });
}
