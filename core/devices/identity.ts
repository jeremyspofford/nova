// Ed25519 identity helpers for the device registry: key fingerprints, the
// hub's own key, signature checks. The wire rules (message layout,
// fingerprint format) are in contracts/ports/device-registry.port.ts; the
// same rules are implemented in Go in apps/novad/internal/identity and both
// are held to tests/fixtures/device-identity/vectors.json.

import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify, type KeyObject } from "node:crypto";

const B64URL_KEY = /^[A-Za-z0-9_-]{43}$/;

/** Fingerprint of a raw Ed25519 public key (base64url): first 16 bytes of SHA-256, hex, eight groups of four. */
export function fingerprintOf(publicKeyB64url: string): string {
  const raw = Buffer.from(publicKeyB64url, "base64url");
  const hex = createHash("sha256").update(raw).digest("hex").slice(0, 32);
  return hex.match(/.{4}/g)!.join("-");
}

/** A KeyObject for a raw Ed25519 public key in base64url, or undefined when it is not one. */
export function publicKeyObject(publicKeyB64url: string): KeyObject | undefined {
  if (!B64URL_KEY.test(publicKeyB64url)) return undefined;
  try {
    return createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: publicKeyB64url }, format: "jwk" });
  } catch {
    return undefined;
  }
}

/** True when `signatureB64url` is a valid Ed25519 signature of `message` (UTF-8) by the key. Never throws. */
export function verifySignature(publicKeyB64url: string, message: string, signatureB64url: string): boolean {
  const key = publicKeyObject(publicKeyB64url);
  if (!key || !/^[A-Za-z0-9_-]{86}$/.test(signatureB64url)) return false;
  try {
    return verify(null, Buffer.from(message, "utf8"), key, Buffer.from(signatureB64url, "base64url"));
  } catch {
    return false;
  }
}

/** An Ed25519 key pair: the private key as PKCS#8 DER (base64url), the public key raw (base64url). */
export interface StoredKeyPair {
  privateKeyPkcs8: string;
  publicKey: string;
}

export function newKeyPair(): StoredKeyPair {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  return {
    privateKeyPkcs8: privateKey.export({ format: "der", type: "pkcs8" }).toString("base64url"),
    publicKey: (publicKey.export({ format: "jwk" }) as { x: string }).x,
  };
}

/** Signs `message` (UTF-8) with a stored key pair; base64url signature. */
export function signWith(pair: StoredKeyPair, message: string): string {
  const key = createPrivateKey({ key: Buffer.from(pair.privateKeyPkcs8, "base64url"), format: "der", type: "pkcs8" });
  return sign(null, Buffer.from(message, "utf8"), key).toString("base64url");
}

export const sha256Hex = (data: Uint8Array | string): string => createHash("sha256").update(data).digest("hex");
