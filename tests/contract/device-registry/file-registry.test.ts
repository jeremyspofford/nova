// The hub's device registry (core/devices/registry.ts) against the port's
// contract suite, wired as the composition root wires it: the real event bus
// with the real event validator, the real schema validators.

import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BaseEvent } from "@nova/contracts/events/base-events";
import { FileDeviceRegistry } from "@nova/core/devices/registry";
import { InProcessEventBus } from "@nova/core/hub/event-bus";
import { deviceValidators } from "@nova/shared/device-validator";
import { validateEvent } from "@nova/shared/event-validator";
import { deviceRegistryContract, newTestDevice, report, signedRequest } from "./suite.ts";

deviceRegistryContract("file-backed (core/devices)", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "nova-devices-"));
  let clock = Date.parse("2026-12-06T12:00:00Z");
  const published: BaseEvent[] = [];
  const lines: string[] = [];
  const bus = new InProcessEventBus({ validate: validateEvent });
  // Record what the bus accepted (publish validates first).
  const publish = bus.publish.bind(bus);
  bus.publish = async (e) => {
    const r = await publish(e);
    if (r.ok) published.push(e);
    else lines.push(`BUS REFUSED ${e.type}`);
    return r;
  };
  const registry = await FileDeviceRegistry.open({
    dataDir,
    bus,
    eventNamespace: "system",
    validate: deviceValidators,
    pairingTtlMs: 60_000,
    heartbeatMs: 500,
    offlineAfterMs: 2_000,
    now: () => clock,
    log: (l) => lines.push(l),
    sweep: false,
  });
  return {
    registry,
    events: () => published,
    logs: () => lines,
    now: () => clock,
    advance: async (ms) => {
      clock += ms;
      await registry.sweep();
    },
    pairingTtlMs: 60_000,
    offlineAfterMs: 2_000,
    cleanup: async () => {
      registry.close();
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
});

describe("file-backed registry: what survives a hub restart", () => {
  it("keeps the hub key and the devices (0600 files), forgets pairings, and reads every device offline until it beats", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "nova-devices-"));
    const bus = new InProcessEventBus({ validate: validateEvent });
    const open = () => FileDeviceRegistry.open({ dataDir, bus, eventNamespace: "system", validate: deviceValidators, sweep: false });
    try {
      const r1 = await open();
      const hub1 = await r1.hubIdentity();
      const dev = newTestDevice();
      const p = await r1.createPairing();
      if (!p.ok) throw p.error;
      await r1.claimPairing({ code: p.value.code, publicKey: dev.publicKey, name: "Dell XPS", platform: { os: "linux", arch: "amd64" }, nonce: "AAAAAAAAAAAAAAAAAAAAAA" });
      const d = await r1.confirmPairing(p.value.pairing.pairingId, dev.fingerprint);
      if (!d.ok) throw d.error;
      const open2 = await r1.createPairing();
      if (!open2.ok) throw open2.error;
      await r1.heartbeat(d.value.deviceId, report());
      expect((await r1.getDevice(d.value.deviceId)).ok && (await r1.getDevice(d.value.deviceId))).toMatchObject({ value: { presence: "online" } });
      r1.close();

      for (const f of ["hub-identity.json", "devices.json"]) expect(statSync(join(dataDir, "devices", f)).mode & 0o777).toBe(0o600);
      expect(statSync(join(dataDir, "devices")).mode & 0o777).toBe(0o700);
      const onDisk = readFileSync(join(dataDir, "devices", "devices.json"), "utf8");
      expect(onDisk).not.toContain(p.value.code.replace("-", ""));
      expect(onDisk).not.toContain(open2.value.code.replace("-", ""));

      const r2 = await open();
      expect(await r2.hubIdentity()).toEqual(hub1);
      const back = await r2.getDevice(d.value.deviceId);
      expect(back.ok && back.value).toMatchObject({ presence: "offline", health: "unknown", fingerprint: dev.fingerprint });
      expect(await r2.listPairings()).toEqual({ ok: true, value: [] });
      const late = await r2.claimPairing({ code: open2.value.code, publicKey: newTestDevice().publicKey, name: "x", platform: { os: "linux", arch: "amd64" }, nonce: "AAAAAAAAAAAAAAAAAAAAAA" });
      expect(late.ok).toBe(false);
      const auth = await r2.authenticate(signedRequest(dev, `device:${d.value.deviceId}`, "POST", "/api/device/heartbeat", report()));
      expect(auth.ok).toBe(true);
      r2.close();
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
