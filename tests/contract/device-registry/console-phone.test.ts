// The console restates the device-identity rules (it imports no contract):
// apps/console/src/phone.ts. Held here to the port and its shared vectors.
import { describe, expect, it } from "vitest";
import { pairingNumber } from "@nova/contracts/ports/device-registry.port";
import { numberOf, numberOfFingerprint, signedMessage } from "../../../apps/console/src/phone.ts";
import vectors from "../../fixtures/device-identity/vectors.json" with { type: "json" };

describe("the console's phone: the contract's rules, restated", () => {
  it("the signed message", async () => {
    const { method, path, keyId, ts, nonce, body, message } = vectors.request;
    expect(await signedMessage({ method, target: path, keyId, ts, nonce, body })).toBe(message);
  });
  it("the number both screens show", async () => {
    expect(await numberOf(vectors.publicKey)).toBe(pairingNumber(vectors.fingerprint));
    for (const f of [vectors.fingerprint, "0000-0000-0000-0000-0000-0000-0000-0000", "ffff-ffff-ffff-ffff-ffff-ffff-ffff-ffff", "0000-0000-0007-0000-0000-0000-0000-0000"]) expect(numberOfFingerprint(f)).toBe(pairingNumber(f));
  });
});
