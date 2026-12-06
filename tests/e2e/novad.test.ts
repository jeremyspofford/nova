// Phase 1 item 1, end to end: a real hub (as its composition root wires it)
// and real novad processes (apps/novad, built from source here), two of them
// standing in for two machines on loopback.
//
//   pair (code on stdin, owner confirms the fingerprint) -> run -> both online
//   -> the hub introduces them -> each reaches the other directly -> unpair
//   -> the unpaired one stops and forgets, the other no longer sees it
//   -> the last one stops -> offline, health unknown
//
// and, across all of it, the pairing codes and the device keys never appear
// in a log line, an event, a process's arguments or output, or an API answer
// (other than the one that hands the code to the owner).
//
// The mesh here is novad's "loopback-dev" stand-in, which reports itself as
// such; a real Tailscale/Headscale mesh between two machines is an owner step.

import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { BaseEvent } from "@nova/contracts/events/base-events";
import type { DeviceRecord } from "@nova/contracts/schemas/device";
import { buildHub, type Hub } from "@nova/core/hub/composition-root/build";
import { parseHubConfig } from "@nova/core/hub/composition-root/config";
import { waitFor } from "../contract/wait.ts";

const repo = join(import.meta.dirname, "../..");

/** go on PATH, $GO, or the user-local install. A missing toolchain fails the test, never skips it. */
function findGo(): string {
  for (const c of [process.env["GO"], "go", join(homedir(), ".local/go/bin/go"), "/usr/local/go/bin/go"]) {
    if (c && spawnSync(c, ["version"]).status === 0) return c;
  }
  throw new Error("the Go toolchain is needed to build novad for this test (set GO=/path/to/go)");
}

let work: string;
let novadBin: string;
let hub: Hub;
const hubLog: string[] = [];
const events: BaseEvent[] = [];
/** Every response body the test saw, except the ones that hand the owner a code. */
const answers: string[] = [];
const codes: string[] = [];
const procs: Proc[] = [];

interface Proc {
  child: ChildProcessWithoutNullStreams;
  args: string[];
  out: () => string;
  err: () => string;
  exited: Promise<number | null>;
}

function novad(args: string[]): Proc {
  const child = spawn(novadBin, args, { stdio: ["pipe", "pipe", "pipe"] });
  let out = "";
  let err = "";
  child.stdout.on("data", (d: Buffer) => (out += d.toString()));
  child.stderr.on("data", (d: Buffer) => (err += d.toString()));
  const exited = new Promise<number | null>((resolve) => child.on("exit", (code) => resolve(code)));
  const p = { child, args, out: () => out, err: () => err, exited };
  procs.push(p);
  return p;
}

const owner = async (path: string, init: { method?: string; body?: unknown } = {}, record = true) => {
  const res = await fetch(new URL(path, hub.url()), {
    method: init.method ?? "GET",
    headers: {
      authorization: `Bearer ${hub.devToken}`,
      ...(init.body !== undefined ? { "content-type": "application/json" } : {}),
    },
    ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
  });
  const text = await res.text();
  if (record) answers.push(text);
  return { status: res.status, body: JSON.parse(text) as Record<string, unknown> };
};

interface Started {
  pairingId: string;
  code: string;
  command: string;
  hubFingerprint: string;
}
async function startPairing(): Promise<Started> {
  const r = await owner("/api/pairings", { method: "POST" }, false);
  expect(r.status).toBe(201);
  const b = r.body as { pairing: { pairingId: string }; code: string; command: string; hub: { fingerprint: string } };
  codes.push(b.code);
  expect(b.command).not.toContain(b.code);
  return { pairingId: b.pairing.pairingId, code: b.code, command: b.command, hubFingerprint: b.hub.fingerprint };
}

/** Runs the hub's copyable command (plus a state dir) and types the code. */
function runPairCommand(p: Started, stateDir: string, name: string, extra: string[] = []): Proc {
  const [bin, ...args] = p.command.split(" ");
  expect(bin).toBe("novad");
  const proc = novad([...args, "--name", name, "--state-dir", stateDir, "--poll", "100ms", ...extra]);
  proc.child.stdin.write(`${p.code}\n`);
  return proc;
}

const FP = /fingerprint reads:\s+([0-9a-f]{4}(?:-[0-9a-f]{4}){7})/;

/** Pair one machine all the way, as the owner would. */
async function pairMachine(stateDir: string, name: string): Promise<string> {
  const p = await startPairing();
  const proc = runPairCommand(p, stateDir, name);
  await waitFor(`novad pair (${name}) printing its fingerprint`, () => FP.test(proc.out()), 10_000, 50);
  const fingerprint = FP.exec(proc.out())![1]!;
  // The fingerprint step: what the hub shows is what the machine printed.
  const shown = await owner(`/api/pairings/${p.pairingId}`);
  expect(shown.body).toMatchObject({ state: "claimed", claim: { name, fingerprint } });
  const confirmed = await owner(`/api/pairings/${p.pairingId}/confirm`, { method: "POST", body: { fingerprint: fingerprint.toUpperCase().replace(/-/g, " ") } });
  expect(confirmed.status).toBe(200);
  expect(await proc.exited).toBe(0);
  const deviceId = (confirmed.body as unknown as DeviceRecord).deviceId;
  expect(proc.out()).toContain(`Paired as ${deviceId}`);
  return deviceId;
}

async function startRun(stateDir: string): Promise<{ proc: Proc; port: number }> {
  const proc = novad(["run", "--state-dir", stateDir, "--mesh", "loopback-dev", "--listen", "127.0.0.1:0"]);
  const re = /local status on http:\/\/127\.0\.0\.1:(\d+)\/health/;
  await waitFor("novad run listening", () => re.test(proc.err()), 10_000, 50);
  return { proc, port: Number(re.exec(proc.err())![1]) };
}

const devices = async () => ((await owner("/api/devices")).body["devices"] as DeviceRecord[]);
const localHealth = async (port: number) => {
  const text = await (await fetch(`http://127.0.0.1:${port}/health`)).text();
  answers.push(text);
  return JSON.parse(text) as { deviceId: string; status: string; hub: string; mesh: { provider: string }; peers: { deviceId: string; presence: string; reachable: boolean }[] };
};

beforeAll(async () => {
  work = mkdtempSync(join(tmpdir(), "nova-novad-e2e-"));
  novadBin = join(work, "novad");
  const build = spawnSync(findGo(), ["build", "-o", novadBin, "./cmd/novad"], { cwd: join(repo, "apps/novad"), encoding: "utf8" });
  if (build.status !== 0) throw new Error(`go build failed:\n${build.stderr}`);
  const config = parseHubConfig(
    {
      listen: { host: "127.0.0.1", port: 0 },
      dataDir: join(work, "hub"),
      devices: { heartbeatMs: 200, offlineAfterMs: 1500, pairingTtlMs: 60_000 },
    },
    work,
  );
  hub = await buildHub(config, { devAuth: true, version: "0.1.0-test", log: (l) => hubLog.push(l) });
  hub.bus.subscribe({ namespaces: ["system"], types: ["device.*"] }, (e) => void events.push(e));
  await hub.listen();
}, 120_000);

afterAll(async () => {
  for (const p of procs) if (p.child.exitCode === null) p.child.kill("SIGKILL");
  await hub?.close();
  rmSync(work, { recursive: true, force: true });
});

describe("novad + pairing + presence, two machines on loopback", () => {
  const dirA = () => join(work, "machine-a");
  const dirB = () => join(work, "machine-b");
  let idA = "";
  let idB = "";
  const seeds: string[] = [];

  it("pairs two machines: code on stdin, the owner confirms the fingerprint novad printed", async () => {
    idA = await pairMachine(dirA(), "Dell XPS");
    idB = await pairMachine(dirB(), "work-laptop");
    expect(idA).not.toBe(idB);
    for (const dir of [dirA(), dirB()]) {
      expect(statSync(dir).mode & 0o777).toBe(0o700);
      const file = join(dir, "novad-state.json");
      expect(statSync(file).mode & 0o777).toBe(0o600);
      seeds.push((JSON.parse(readFileSync(file, "utf8")) as { keySeed: string }).keySeed);
    }
    const list = await devices();
    expect(list.map((d) => [d.name, d.presence, d.health])).toEqual([
      ["Dell XPS", "offline", "unknown"],
      ["work-laptop", "offline", "unknown"],
    ]);
    expect(events.filter((e) => e.type === "device.paired").map((e) => e.payload)).toHaveLength(2);
  });

  let a: { proc: Proc; port: number };
  let b: { proc: Proc; port: number };

  it("runs both: online, healthy, introduced by the hub, and each reaches the other directly", async () => {
    a = await startRun(dirA());
    b = await startRun(dirB());
    await waitFor("both devices online and reaching each other", async () => {
        const list = await devices();
        const ra = list.find((d) => d.deviceId === idA);
        const rb = list.find((d) => d.deviceId === idB);
        return ra?.presence === "online" && rb?.presence === "online" && !!ra.lastReport?.report.reachablePeers.includes(idB) && !!rb.lastReport?.report.reachablePeers.includes(idA);
      }, 15_000, 50);
    const list = await devices();
    for (const d of list) {
      expect(d.health).toBe("healthy");
      expect(d.lastReport).toMatchObject({ stale: false, report: { mesh: { provider: "loopback-dev", state: "running", addresses: ["127.0.0.1"] }, novadVersion: "0.1.0" } });
      expect(d.lastReport!.report.health.checks.map((c) => c.name)).toEqual(["mesh", "state-dir"]);
    }
    const ha = await localHealth(a.port);
    expect(ha).toMatchObject({ deviceId: idA, status: "healthy", hub: "reachable", mesh: { provider: "loopback-dev" } });
    expect(ha.peers).toEqual([{ deviceId: idB, presence: "online", reachable: true }]);
    const hb = await localHealth(b.port);
    expect(hb.peers).toEqual([{ deviceId: idA, presence: "online", reachable: true }]);
    const online = events.filter((e) => e.type === "device.presence-changed").map((e) => e.payload);
    expect(online).toEqual(expect.arrayContaining([
      { deviceId: idA, previous: "offline", current: "online" },
      { deviceId: idB, previous: "offline", current: "online" },
    ]));
  });

  it("unpair on the hub: that novad stops and forgets its key; the other stops seeing it", async () => {
    const r = await owner(`/api/devices/${idB}/unpair`, { method: "POST" });
    expect(r.status).toBe(200);
    expect(await b.proc.exited).toBe(3);
    expect(b.proc.err()).toContain("no longer knows this machine");
    expect(existsSync(join(dirB(), "novad-state.json"))).toBe(false);
    await waitFor("A's peer list empty", async () => (await localHealth(a.port)).peers.length === 0, 10_000, 50);
    expect((await devices()).map((d) => d.deviceId)).toEqual([idA]);
    expect(events.filter((e) => e.type === "device.unpaired").map((e) => e.payload)).toEqual([{ deviceId: idB, by: "owner" }]);
  });

  it("a stopped novad goes offline, and its health reads unknown rather than a stale healthy", async () => {
    a.proc.child.kill("SIGTERM");
    expect(await a.proc.exited).toBe(0);
    await waitFor("A offline", async () => (await devices())[0]?.presence === "offline", 10_000, 50);
    expect((await devices())[0]).toMatchObject({ deviceId: idA, presence: "offline", health: "unknown", lastReport: { stale: true } });
    // Presence is computed on read; the change events come from the registry's
    // periodic sweep and the bus delivers them asynchronously, so they can
    // trail the read above by up to one sweep interval. Wait for the event.
    const lastHealth = () => {
      const e = events.filter((x) => x.type === "device.health-changed" && x.payload.deviceId === idA).at(-1);
      return e?.type === "device.health-changed" ? e.payload : undefined;
    };
    await waitFor("A health-changed to unknown", () => lastHealth()?.current === "unknown", 5_000, 25);
    expect(lastHealth()).toMatchObject({ current: "unknown" });
  });

  it("refuses a hub whose key is not the one in the pairing command, and saves nothing", async () => {
    const p = await startPairing();
    const wrongFp = p.hubFingerprint.replace(/^./, (c) => (c === "0" ? "1" : "0"));
    const proc = runPairCommand({ ...p, command: p.command.replace(p.hubFingerprint, wrongFp) }, join(work, "machine-c"), "imposter-test");
    expect(await proc.exited).toBe(1);
    expect(proc.err()).toContain("not the one in the pairing command");
    expect(existsSync(join(work, "machine-c", "novad-state.json"))).toBe(false);
  });

  it("a fingerprint that does not match cancels the pairing, and novad says so", async () => {
    const p = await startPairing();
    const proc = runPairCommand(p, join(work, "machine-d"), "mitm-test");
    await waitFor("fingerprint printed", () => FP.test(proc.out()), 10_000, 50);
    const r = await owner(`/api/pairings/${p.pairingId}/confirm`, { method: "POST", body: { fingerprint: "0000-0000-0000-0000-0000-0000-0000-0000" } });
    expect(r.status).toBe(409);
    expect(await proc.exited).toBe(1);
    expect(proc.err()).toContain("cancelled");
    expect((await devices()).map((d) => d.deviceId)).toEqual([idA]);
  });

  it("guessing codes: wrong codes are refused alike, and the open pairing is cancelled after five", async () => {
    const p = await startPairing();
    const claim = (code: string) =>
      fetch(new URL("/api/device/claim", hub.url()), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code, publicKey: "11qYAYKxCrfVS_7TyWQHOg7hcvPapiMlrwIaaPcHURo", name: "guesser", platform: { os: "linux", arch: "amd64" }, nonce: "AAAAAAAAAAAAAAAAAAAAAA" }),
      }).then(async (res) => {
        const text = await res.text();
        answers.push(text);
        return res.status;
      });
    for (const g of ["0000-0001", "0000-0002", "0000-0003", "0000-0004", "0000-0005"]) expect(await claim(g)).toBe(403);
    expect((await owner(`/api/pairings/${p.pairingId}`)).body["state"]).toBe("cancelled");
    expect(await claim(p.code)).toBe(403);
  });

  it("never leaks a pairing code or a device key", () => {
    const surfaces = {
      "hub log": hubLog.join("\n"),
      events: JSON.stringify(events),
      "API answers": answers.join("\n"),
      "novad output": procs.map((p) => p.out() + p.err()).join("\n"),
      "novad arguments": procs.map((p) => p.args.join(" ")).join("\n"),
    };
    expect(codes.length).toBeGreaterThanOrEqual(5);
    expect(seeds).toHaveLength(2);
    for (const [where, text] of Object.entries(surfaces)) {
      for (const c of codes) {
        expect(text, `pairing code in ${where}`).not.toContain(c);
        expect(text, `pairing code in ${where}`).not.toContain(c.replace("-", ""));
      }
      for (const s of seeds) expect(text, `device key in ${where}`).not.toContain(s);
    }
    // Events: ids and statuses only.
    for (const name of ["Dell XPS", "work-laptop", "127.0.0.1"]) expect(surfaces.events).not.toContain(name);
    // The hub's own key file stays private.
    expect(statSync(join(work, "hub", "devices", "hub-identity.json")).mode & 0o777).toBe(0o600);
  });
});
