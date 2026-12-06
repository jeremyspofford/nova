// The hub's device routes over HTTP (core/hub/server.ts): signed answers,
// machine-readable refusals, and the pairing command's address. novad's side
// of the same rules is in apps/novad (hubclient), end to end in novad.test.ts.

import { createHash, createPublicKey, verify } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { HUB_ANSWER_SIGNATURE_HEADER, SIGNATURE_MAX_SKEW_MS, hubAnswerMessage, parseDeviceSignatureHeader, type DeviceRequest } from "@nova/contracts/ports/device-registry.port";
import { buildHub, type Hub } from "@nova/core/hub/composition-root/build";
import { parseHubConfig } from "@nova/core/hub/composition-root/config";
import { newTestDevice, report, signedRequest, type TestDevice } from "../contract/device-registry/suite.ts";

let work: string;
let hub: Hub;
let hubKey: string;

beforeAll(async () => {
  work = mkdtempSync(join(tmpdir(), "nova-hub-devices-"));
  const config = parseHubConfig({ listen: { host: "127.0.0.1", port: 0 }, dataDir: join(work, "hub") }, work);
  hub = await buildHub(config, { devAuth: true, version: "0.1.0-test", log: () => {} });
  await hub.listen();
  const id = await hub.devices.hubIdentity();
  if (!id.ok) throw id.error;
  hubKey = id.value.publicKey;
});

afterAll(async () => {
  await hub?.close();
  rmSync(work, { recursive: true, force: true });
});

const owner = async (path: string, init: { method?: string; body?: unknown; headers?: Record<string, string> } = {}) => {
  const res = await fetch(new URL(path, hub.url()), {
    method: init.method ?? "GET",
    headers: {
      authorization: `Bearer ${hub.devToken}`,
      ...(init.body !== undefined ? { "content-type": "application/json" } : {}),
      ...init.headers,
    },
    ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
};

/** Sends a DeviceRequest built by the suite's signer to the real hub. */
async function send(req: DeviceRequest) {
  const headers: Record<string, string> = {};
  if (typeof req.headers["authorization"] === "string") headers["authorization"] = req.headers["authorization"];
  if (req.body.length > 0) headers["content-type"] = "application/json";
  const res = await fetch(new URL(req.path, hub.url()), { method: req.method, headers, ...(req.body.length > 0 ? { body: Buffer.from(req.body).toString("utf8") } : {}) });
  const text = await res.text();
  return { status: res.status, text, body: JSON.parse(text) as Record<string, unknown>, signature: res.headers.get(HUB_ANSWER_SIGNATURE_HEADER) };
}

/** True when the answer carries a good hub signature for this request. */
function signedByHub(req: DeviceRequest, answer: { status: number; text: string; signature: string | null }): boolean {
  const h = parseDeviceSignatureHeader(req.headers["authorization"]);
  if (!h || !answer.signature) return false;
  const message = hubAnswerMessage({ keyId: h.keyId, nonce: h.nonce, status: answer.status, bodySha256Hex: createHash("sha256").update(answer.text).digest("hex") });
  const key = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: hubKey }, format: "jwk" });
  return verify(null, Buffer.from(message), key, Buffer.from(answer.signature, "base64url"));
}

async function pairDevice(dev: TestDevice): Promise<string> {
  const started = await owner("/api/pairings", { method: "POST" });
  const { pairing, code } = started.body as { pairing: { pairingId: string }; code: string };
  const claim = await fetch(new URL("/api/device/claim", hub.url()), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ code, publicKey: dev.publicKey, name: "test", platform: { os: "linux", arch: "amd64" }, nonce: "AAAAAAAAAAAAAAAAAAAAAA" }),
  });
  expect(claim.status).toBe(201);
  const confirmed = await owner(`/api/pairings/${pairing.pairingId}/confirm`, { method: "POST", body: { fingerprint: dev.fingerprint } });
  expect(confirmed.status).toBe(200);
  return confirmed.body["deviceId"] as string;
}

describe("hub device routes: signed answers and refusal reasons", () => {
  it("a heartbeat's answer is signed with the hub key, bound to the request's nonce", async () => {
    const dev = newTestDevice();
    const id = await pairDevice(dev);
    const req = signedRequest(dev, `device:${id}`, "POST", "/api/device/heartbeat", report());
    const a = await send(req);
    expect(a.status).toBe(200);
    expect(signedByHub(req, a)).toBe(true);
    // The same signature does not fit another request's nonce.
    const other = signedRequest(dev, `device:${id}`, "POST", "/api/device/heartbeat", report());
    expect(signedByHub(other, a)).toBe(false);
  });

  it("an unknown key gets a signed unknown-device refusal", async () => {
    const req = signedRequest(newTestDevice(), "device:dev-nosuchdevice", "POST", "/api/device/heartbeat", report());
    const a = await send(req);
    expect(a.status).toBe(401);
    expect(a.body["refusal"]).toMatchObject({ reason: "unknown-device" });
    expect(a.body["error"]).toMatchObject({ code: "permission-denied" });
    expect(signedByHub(req, a)).toBe(true);
  });

  it("clock skew is its own reason, with the hub's time, never unknown-device", async () => {
    const dev = newTestDevice();
    const id = await pairDevice(dev);
    const req = signedRequest(dev, `device:${id}`, "POST", "/api/device/heartbeat", report(), { ts: Date.now() + SIGNATURE_MAX_SKEW_MS + 60_000 });
    const before = Date.now();
    const a = await send(req);
    expect(a.status).toBe(401);
    const refusal = a.body["refusal"] as { reason: string; hubTime: string };
    expect(refusal.reason).toBe("clock-skew");
    expect(Math.abs(Date.parse(refusal.hubTime) - before)).toBeLessThan(5_000);
    expect(signedByHub(req, a)).toBe(true);
  });

  it("an unsigned request is refused as unsigned, and the answer carries no signature", async () => {
    const a = await send({ method: "POST", path: "/api/device/heartbeat", headers: {}, body: Buffer.from(JSON.stringify(report())) });
    expect(a.status).toBe(401);
    expect(a.body["refusal"]).toMatchObject({ reason: "unsigned" });
    expect(a.signature).toBeNull();
  });

  it("a paired device asking the pairing route is refused (403), still signed", async () => {
    const dev = newTestDevice();
    const id = await pairDevice(dev);
    const req = signedRequest(dev, `device:${id}`, "GET", "/api/device/pairing", undefined);
    const a = await send(req);
    expect(a.status).toBe(403);
    expect(signedByHub(req, a)).toBe(true);
  });
});

describe("the pairing command names the address the owner used", () => {
  const commandFor = async (headers: Record<string, string>) => {
    const r = await owner("/api/pairings", { method: "POST", headers });
    expect(r.status).toBe(201);
    return r.body["command"] as string;
  };
  it("http by default, https when the owner's browser came over https or a local TLS proxy says so", async () => {
    const host = new URL(hub.url()).host;
    expect(await commandFor({})).toContain(`--hub http://${host} `);
    expect(await commandFor({ origin: `https://${host}` })).toContain(`--hub https://${host} `);
    expect(await commandFor({ "x-forwarded-proto": "https" })).toContain(`--hub https://${host} `);
  });
});
