// The wipe-and-restore proof (Phase 1 item 5; MVP exit test: "a full
// wipe-and-restore has been demonstrated"). A real hub is filled (memory with
// a deleted memory, chat with a deleted message, a finished background run,
// a paired device), backed up through the owner API, its data folder is
// removed completely, the restore command puts it back, and the hub starts
// again on it: every file is back byte for byte, the deleted memory and
// message stay deleted, the journals are intact, and the device's key still
// works. Then the same with an OLDER snapshot: deletions made after it win.
//
// It all runs twice: on the test-only reference repository
// (tests/contract/backup/reference-repo.ts), and on the real engine, restic
// (backup-restore-restic.test.ts).

import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { appendFileSync, chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NovaUnavailableError } from "@nova/contracts/errors/errors";
import { err } from "@nova/contracts/errors/result";
import type { DeviceRequest } from "@nova/contracts/ports/device-registry.port";
import type { LlmProviderPort } from "@nova/contracts/ports/llm-provider.port";
import { lockIdentity, takeoverFile } from "@nova/core/backup/lock";
import { buildHub, type Hub } from "@nova/core/hub/composition-root/build";
import { parseHubConfig, type HubConfig } from "@nova/core/hub/composition-root/config";
import { restoreCommand } from "@nova/core/hub/composition-root/restore-command";
import { countFilesWorker } from "@nova/core/hub/composition-root/count-files-worker.dev";
import type { BackupPort } from "@nova/contracts/ports/backup.port";
import { referenceFixture } from "../contract/backup/reference-repo.ts";
import { readTree } from "../contract/backup/suite.ts";
import { newTestDevice, report, signedRequest, type TestDevice } from "../contract/device-registry/suite.ts";
import { ReferenceOpenAiClient } from "../contract/llm-provider/reference-client.ts";
import { ScriptedUpstream, UPSTREAM_KEY } from "../contract/llm-provider/scripted-upstream.ts";

// Some of these start a hub a dozen times; on CI one took 4.6 s of vitest's 5 s. A test that times out
// keeps running and spoils the next one's folders.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

/** Set by backup-restore-restic.test.ts. */
const RESTIC = process.env["NOVA_TEST_BACKUP_ENGINE"] === "restic";
const onRestic = RESTIC ? await import("../contract/backup/restic-fixture.ts") : undefined;
// On restic these run (the rest test what Nova does on top of any engine, and
// run on the reference engine only): the whole wipe and restore, a new
// machine, and a repository that is gone.
const ON_RESTIC = ["wipe and restore (the MVP exit test", "review 1: a new machine", "review 6 (B1): the backup repository is gone"];
const group = ((name: string, fn: () => void) => (RESTIC && !ON_RESTIC.some((p) => name.startsWith(p)) ? describe.skip : describe)(name, fn)) as (name: string, fn: () => void) => void;
if (RESTIC) vi.setConfig({ testTimeout: 120_000, hookTimeout: 60_000 });

let work: string;
let dataDir: string;
let stateDir: string;
let config: HubConfig;
let engine: BackupPort;
let repoDir: string;
let hub: Hub | undefined;
let upstream: ScriptedUpstream;

const devConfig = JSON.parse(readFileSync(join(import.meta.dirname, "../../core/hub/composition-root/hub.dev.json"), "utf8")) as Record<string, unknown>;
delete devConfig["llm"]; // tests reach no real gateway

beforeEach(async () => {
  work = mkdtempSync(join(tmpdir(), "nova-wipe-restore-"));
  dataDir = join(work, "hub");
  stateDir = join(work, "backup-state");
  const f = onRestic ? await onRestic.fastResticFixture() : await referenceFixture();
  engine = f.port;
  repoDir = f.repoDir;
  writeFileSync(join(work, "hub.json"), "{}\n");
  config = {
    ...parseHubConfig(
      {
        ...devConfig,
        listen: { host: "127.0.0.1", port: 0 },
        dataDir,
        memory: { device: "beelink" },
        backup: { repository: f.repoDir, passwordFile: f.keyFile, stateDir, afterDeleteMs: 0, timeZone: "America/New_York" },
      },
      work,
    ),
    configFile: join(work, "hub.json"),
  };
  upstream = await ScriptedUpstream.start([{ id: "gemma4", owned_by: "ollama" }]);
});

afterEach(async () => {
  await hub?.close();
  hub = undefined;
  await upstream.close();
  execFileSync("chmod", ["-R", "u+rwX", work]); // tests make read-only folders
  rmSync(work, { recursive: true, force: true });
});

async function startHub(): Promise<Hub> {
  const client = new ReferenceOpenAiClient({ baseUrl: upstream.url, apiKey: UPSTREAM_KEY, localModels: ["gemma4"] });
  hub = await buildHub(config, {
    devAuth: true,
    version: "0.1.0-test",
    log: () => {},
    providers: (): LlmProviderPort => client,
    workers: [countFilesWorker],
    backupEngine: () => engine,
  });
  await hub.listen();
  return hub;
}

async function stopHub(): Promise<void> {
  await hub?.close();
  hub = undefined;
}

const api = (path: string, init: RequestInit = {}) =>
  fetch(new URL(path, hub!.url()), { ...init, headers: { authorization: `Bearer ${hub!.devToken}`, ...(init.headers as Record<string, string>) } });
const postJson = (path: string, body: unknown) => api(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const json = async <T>(r: Response | Promise<Response>) => (await (await r).json()) as T;

async function sendSigned(req: DeviceRequest) {
  const headers: Record<string, string> = {};
  if (typeof req.headers["authorization"] === "string") headers["authorization"] = req.headers["authorization"];
  if (req.body.length > 0) headers["content-type"] = "application/json";
  const res = await fetch(new URL(req.path, hub!.url()), { method: req.method, headers, ...(req.body.length > 0 ? { body: Buffer.from(req.body).toString("utf8") } : {}) });
  return res.status;
}

async function pairDevice(dev: TestDevice): Promise<string> {
  const started = await json<{ pairing: { pairingId: string }; code: string }>(api("/api/pairings", { method: "POST" }));
  const claim = await fetch(new URL("/api/device/claim", hub!.url()), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ code: started.code, publicKey: dev.publicKey, name: "dell", platform: { os: "linux", arch: "amd64" }, nonce: "AAAAAAAAAAAAAAAAAAAAAA" }),
  });
  expect(claim.status).toBe(201);
  const confirmed = await json<{ deviceId: string }>(postJson(`/api/pairings/${started.pairing.pairingId}/confirm`, { fingerprint: dev.fingerprint }));
  return confirmed.deviceId;
}


async function writeMemory(body: string, title: string): Promise<string> {
  const r = await postJson("/api/memory", { namespace: "personal", body, title });
  expect(r.status).toBe(201);
  return (await r.json() as { id: string }).id;
}

async function chatTurn(sessionId: string, text: string, reply: string): Promise<void> {
  upstream.script({ kind: "reply", chunks: [reply], inputTokens: 10, outputTokens: 3 });
  const r = await postJson(`/api/sessions/${sessionId}/messages`, { text });
  expect(r.status).toBe(200);
  expect(await r.text()).toContain("event: reply");
}

const messagesOf = async (sessionId: string) => (await json<{ messages: { id: string; role: string; text: string }[] }>(api(`/api/sessions/${sessionId}/messages`))).messages;

/** The hub's data as a tree, without what is not backed up (logs, the dev token, temp folders). */
function dataTree(): Map<string, unknown> {
  const t = readTree(dataDir);
  for (const k of [...t.keys()]) {
    if (k === "logs" || k.startsWith("logs/") || k === "dev-auth-token" || /(^|\/)\.tmp(\/|$)/.test(k)) t.delete(k);
  }
  return t;
}

function grep(dir: string, needle: string): string[] {
  const hits: string[] = [];
  const walk = (d: string) => {
    for (const n of readdirSync(d)) {
      const p = join(d, n);
      const st = statSync(p, { throwIfNoEntry: false });
      if (!st) continue;
      if (st.isDirectory()) walk(p);
      else if (p.includes(needle) || readFileSync(p).includes(Buffer.from(needle))) hits.push(p);
    }
  };
  if (existsSync(dir)) walk(dir);
  return hits;
}

async function runRestore(word: string, snapshotId?: string): Promise<{ code: number; out: string }> {
  const output = new PassThrough();
  let out = "";
  output.on("data", (c: Buffer) => (out += c.toString("utf8")));
  const code = await restoreCommand({ config, engine: () => engine, input: Readable.from([`${word}\n`]), output, ...(snapshotId ? { snapshotId } : {}) });
  return { code, out };
}

/** Fills the hub: memories (one deleted), a chat session (one message deleted), a finished run, a paired device. */
async function populate() {
  const keep = await writeMemory("The Beelink mini PC is the always-on hub. 7a1e-keep", "Beelink is the hub");
  const gone = await writeMemory("My bank PIN is 4321-deleted-memory", "bank pin");
  expect((await api(`/api/memory/${gone}`, { method: "DELETE" })).status).toBe(200);

  const { session } = await json<{ session: { id: string } }>(postJson("/api/sessions", { namespace: "personal", project: "general" }));
  await chatTurn(session.id, "Which machine is the hub? 5b2c-kept-message", "The Beelink.");
  await chatTurn(session.id, "my card number is 9911-deleted-message", "Noted.");
  const msgs = await messagesOf(session.id);
  const secret = msgs.find((m) => m.text.includes("9911-deleted-message"))!;
  expect((await api(`/api/sessions/${session.id}/messages/${secret.id}`, { method: "DELETE" })).status).toBe(200);

  const countDir = join(work, "count-me");
  mkdirSync(countDir, { recursive: true });
  writeFileSync(join(countDir, "a.txt"), "aaa");
  writeFileSync(join(countDir, "b.txt"), "bbbbb");
  const spawned = await hub!.agents.spawn({
    kind: "worker",
    worker: "count-files",
    goal: "count the files in the test folder",
    input: { dir: countDir, stepMs: 1 },
    spawnedBy: { kind: "session", ref: "backup-test" },
    authority: { approvalTier: 1, namespaces: ["personal"] },
    budget: { limitCents: 50 },
  });
  if (!spawned.ok) throw spawned.error;
  const runId = spawned.value.id;
  for (let i = 0; i < 200; i++) {
    const v = await hub!.agents.get(runId);
    if (v.ok && v.value.run.status === "succeeded") break;
    await new Promise((r) => setTimeout(r, 20));
  }
  const run = await hub!.agents.get(runId);
  expect(run.ok && run.value.run.status).toBe("succeeded");

  const dev = newTestDevice();
  const deviceId = await pairDevice(dev);
  expect(await sendSigned(signedRequest(dev, `device:${deviceId}`, "POST", "/api/device/heartbeat", report()))).toBe(200);
  return { keep, gone, sessionId: session.id, secretId: secret.id, runId, dev, deviceId };
}

group("wipe and restore (the MVP exit test, proven by test)", () => {
  it("back up, wipe the data folder completely, restore: everything back byte for byte, deletions stay deleted, devices work", async () => {
    await startHub();
    const p = await populate();
    const hubKeyBefore = await hub!.devices.hubIdentity();
    const runBefore = await hub!.agents.get(p.runId);

    // Back up through the owner API, then prove the backup restores.
    const backedUp = await postJson("/api/backup/run", {});
    expect(backedUp.status).toBe(201);
    const run = (await backedUp.json()) as { outcome: string; snapshotId: string; files: number; changedDuringBackup: number };
    expect(run).toMatchObject({ outcome: "ok", changedDuringBackup: 0 });
    const proof = await json<{ outcome: string; checkedFiles: number; mismatched: number; missing: number }>(postJson("/api/backup/proof", {}));
    expect(proof).toMatchObject({ outcome: "passed", mismatched: 0, missing: 0 });
    expect(proof.checkedFiles).toBeGreaterThan(10);
    const health = await json<{ components: Record<string, { status: string }> }>(api("/health"));
    expect(health.components["backup"]?.status).toBe("healthy");

    // Nothing the owner deleted is in the data, and nothing at all is readable in the repository.
    expect(grep(dataDir, "4321-deleted-memory")).toEqual([]);
    expect(grep(dataDir, "9911-deleted-message")).toEqual([]);
    expect(grep(repoDir, "7a1e-keep")).toEqual([]);
    expect(grep(repoDir, "5b2c-kept-message")).toEqual([]);

    const before = dataTree();
    await stopHub();

    // Wipe: the whole data folder.
    rmSync(dataDir, { recursive: true, force: true });
    expect(existsSync(dataDir)).toBe(false);

    // A wrong word restores nothing.
    expect((await runRestore("yes")).code).toBe(1);
    expect(existsSync(dataDir)).toBe(false);

    const restored = await runRestore("restore");
    expect(restored.out).toContain("Restored memory, chat, agents, devices, services");
    expect(restored.code).toBe(0);

    // Byte for byte, mode for mode, every file that was backed up.
    expect(dataTree()).toEqual(before);
    expect(statSync(join(dataDir, "devices", "hub-identity.json")).mode & 0o777).toBe(0o600);

    // The hub starts on the restored data and serves it.
    await startHub();
    const kept = await json<{ id: string; body: string }>(api(`/api/memory/${p.keep}`));
    expect(kept.body).toContain("7a1e-keep");
    expect((await api(`/api/memory/${p.gone}`)).status).toBe(404);
    expect(grep(dataDir, "4321-deleted-memory")).toEqual([]);

    const msgs = await messagesOf(p.sessionId);
    expect(msgs.map((m) => [m.role, m.text])).toEqual([
      ["owner", "Which machine is the hub? 5b2c-kept-message"],
      ["agent", "The Beelink."],
      ["agent", "Noted."],
    ]);
    expect(msgs.some((m) => m.id === p.secretId)).toBe(false);

    // The journals are intact: the deletion lines are there, content-free.
    const journal = grep(join(dataDir, "memory", ".journal"), `"memory.deleted"`);
    expect(journal.length).toBe(1);
    expect(readFileSync(journal[0]!, "utf8")).toContain(p.gone);
    expect(grep(join(dataDir, "chat", ".journal"), `"message.deleted"`).length).toBe(1);

    const runAfter = await hub!.agents.get(p.runId);
    expect(runAfter.ok && runAfter.value.run).toEqual(runBefore.ok && runBefore.value.run);

    // Devices keep their keys: the same hub key, and the device's signed heartbeat is accepted.
    const hubKeyAfter = await hub!.devices.hubIdentity();
    expect(hubKeyAfter.ok && hubKeyAfter.value.publicKey).toBe(hubKeyBefore.ok && hubKeyBefore.value.publicKey);
    expect(await sendSigned(signedRequest(p.dev, `device:${p.deviceId}`, "POST", "/api/device/heartbeat", report()))).toBe(200);

    // The status (what the recovery page shows) records the restore.
    const status = await json<{ status: { lastRestore: { outcome: string; snapshotId: string } } }>(api("/api/backup"));
    expect(status.status.lastRestore).toMatchObject({ outcome: "ok", snapshotId: run.snapshotId });
  });

  it("restoring an OLDER snapshot: what was deleted after it stays deleted (tombstones win), and says so", async () => {
    await startHub();
    const a = await writeMemory("Kept memory 1c3d-older", "kept");
    const b = await writeMemory("Deleted later 8e8e-deleted-later", "deleted later");
    const { session } = await json<{ session: { id: string } }>(postJson("/api/sessions", { namespace: "personal", project: "general" }));
    await chatTurn(session.id, "message deleted later 6f6f-deleted-later", "OK.");
    const older = await json<{ snapshotId: string }>(postJson("/api/backup/run", {}));

    expect((await api(`/api/memory/${b}`, { method: "DELETE" })).status).toBe(200);
    const msg = (await messagesOf(session.id)).find((m) => m.text.includes("6f6f-deleted-later"))!;
    expect((await api(`/api/sessions/${session.id}/messages/${msg.id}`, { method: "DELETE" })).status).toBe(200);
    expect((await postJson("/api/backup/run", {})).status).toBe(201);
    await stopHub();

    rmSync(dataDir, { recursive: true, force: true });
    const r = await runRestore("restore", older.snapshotId);
    expect(r.code, r.out).toBe(0);
    expect(r.out).toContain("1 memory(ies) in that backup were deleted later; they stay deleted.");
    expect(r.out).toContain("1 chat message(s) in that backup were deleted later; they were left out.");

    await startHub();
    expect((await api(`/api/memory/${a}`)).status).toBe(200);
    expect((await api(`/api/memory/${b}`)).status).toBe(404);
    const list = await json<{ records: { id: string }[] }>(api("/api/memory"));
    expect(JSON.stringify(list)).not.toContain(b);
    const search = await json<unknown>(api("/api/memory/search?q=8e8e-deleted-later"));
    expect(JSON.stringify(search)).not.toContain("8e8e-deleted-later");
    expect((await messagesOf(session.id)).some((m) => m.text.includes("6f6f-deleted-later"))).toBe(false);
    expect(grep(join(dataDir, "chat"), "6f6f-deleted-later")).toEqual([]);
  });

  it("restoring over data that is still there keeps the replaced folders beside it and carries their deletions", async () => {
    await startHub();
    const b = await writeMemory("deleted after the backup 2a2a-live-deletion", "x");
    const snap = await json<{ snapshotId: string }>(postJson("/api/backup/run", {}));
    expect((await api(`/api/memory/${b}`, { method: "DELETE" })).status).toBe(200);
    await stopHub(); // no backup after the deletion: only the live folder knows it

    const r = await runRestore("restore", snap.snapshotId);
    expect(r.code, r.out).toBe(0);
    expect(r.out).toContain("1 memory(ies) in that backup were deleted later; they stay deleted.");
    expect(readdirSync(dataDir).some((n) => n.startsWith("memory.replaced-"))).toBe(true);
    await startHub();
    expect((await api(`/api/memory/${b}`)).status).toBe(404);
  });

  it("restore refuses while the hub runs, and the owner API is the owner's only", async () => {
    await startHub();
    await writeMemory("anything", "x");
    expect((await postJson("/api/backup/run", {})).status).toBe(201);
    const r = await runRestore("restore");
    expect(r.code).toBe(1);
    expect(r.out).toContain("The hub is running.");
    expect(existsSync(join(dataDir, "memory"))).toBe(true);
    const unsigned = await fetch(new URL("/api/backup", hub!.url()));
    expect(unsigned.status).toBe(401);
  });

  it("a damaged repository fails the restore-proof, and health says so in plain words", async () => {
    await startHub();
    await writeMemory("x".repeat(200_000), "big");
    expect((await postJson("/api/backup/run", {})).status).toBe(201);
    // Damage the largest object in the repository.
    const objects = join(repoDir, RESTIC ? "data" : "objects");
    const largest = readdirSync(objects, { recursive: true, encoding: "utf8" }).map((n) => join(objects, n)).filter((f) => statSync(f).isFile()).sort((x, y) => statSync(y).size - statSync(x).size)[0]!;
    const bytes = readFileSync(largest);
    const at = bytes.length >> 1;
    bytes[at] = bytes[at]! ^ 0xff;
    chmodSync(largest, 0o600);
    writeFileSync(largest, bytes);
    const proof = await json<{ outcome: string; code: string }>(postJson("/api/backup/proof", {}));
    expect(proof).toMatchObject({ outcome: "failed", code: "upstream-error" });
    const health = await json<{ components: Record<string, { status: string; message?: string }> }>(api("/health"));
    expect(health.components["backup"]).toMatchObject({ status: "degraded" });
    expect(health.components["backup"]?.message).toContain("the last restore-proof failed");
  });

  it("set up without an engine: nothing is backed up, and health and the API say so", async () => {
    hub = await buildHub(config, { devAuth: true, version: "0.1.0-test", log: () => {}, backupEngine: () => undefined });
    await hub.listen();
    const health = await json<{ components: Record<string, { status: string; message?: string }> }>(api("/health"));
    expect(health.components["backup"]).toMatchObject({ status: "degraded", message: "backups are set up but no backup engine is installed, so nothing is being backed up" });
    expect((await postJson("/api/backup/run", {})).status).toBe(503);
    const status = JSON.parse(readFileSync(join(stateDir, "backup-status.json"), "utf8")) as { engine: string; lastBackup: { outcome: string; code: string } };
    expect(status).toMatchObject({ engine: "missing", lastBackup: { outcome: "failed", code: "engine-missing" } });
  });
});

// ---- Review 1 of #26: the reviewer's experiments (E1-E4), as tests.

/** Restores a snapshot into a fresh folder under work, to look inside it. */
async function lookInside(snapshotId: string): Promise<string> {
  const t = mkdtempSync(join(work, "look-"));
  rmSync(t, { recursive: true });
  const r = await engine.restore({ snapshotId, target: t });
  expect(r.ok).toBe(true);
  return t;
}

const newestSnapshot = async () => {
  const l = await engine.snapshots();
  if (!l.ok) throw l.error;
  return l.value.at(-1)!.id;
};

group("review 1: deletions carried by a restore last (B1, B2)", () => {
  it("E2: a deletion carried into an older snapshot survives the next backup and a later restore of that snapshot", async () => {
    await startHub();
    const { session } = await json<{ session: { id: string } }>(postJson("/api/sessions", { namespace: "personal", project: "general" }));
    await chatTurn(session.id, "secret 77zz-chat-secret", "ok");
    const memGone = await writeMemory("memory secret 66yy-mem-secret", "m");
    const s1 = await json<{ snapshotId: string }>(postJson("/api/backup/run", {}));
    const msg = (await messagesOf(session.id)).find((m) => m.text.includes("77zz"))!;
    expect((await api(`/api/sessions/${session.id}/messages/${msg.id}`, { method: "DELETE" })).status).toBe(200);
    expect((await api(`/api/memory/${memGone}`, { method: "DELETE" })).status).toBe(200);
    expect((await postJson("/api/backup/run", {})).status).toBe(201); // S2 knows both deletions
    await stopHub();

    rmSync(dataDir, { recursive: true, force: true });
    const r1 = await runRestore("restore", s1.snapshotId);
    expect(r1.code, r1.out).toBe(0);
    // The carried deletions are on disk as the stores keep them: journal lines (no content) and no content file.
    const chatDeleted = grep(join(dataDir, "chat", ".journal"), `"message.deleted"`);
    expect(chatDeleted.length).toBe(1);
    expect(readFileSync(chatDeleted[0]!, "utf8")).toContain(msg.id);
    expect(readFileSync(chatDeleted[0]!, "utf8")).not.toContain("77zz");
    expect(grep(join(dataDir, "memory", ".journal"), `"memory.deleted"`).length).toBeGreaterThan(0);
    expect(grep(dataDir, "66yy-mem-secret")).toEqual([]);
    expect(grep(dataDir, "77zz-chat-secret")).toEqual([]);

    await startHub();
    expect((await messagesOf(session.id)).some((m) => m.text.includes("77zz"))).toBe(false);
    expect((await api(`/api/memory/${memGone}`)).status).toBe(404);
    const s3 = await json<{ snapshotId: string }>(postJson("/api/backup/run", {}));
    await stopHub();
    const inS3 = await lookInside(s3.snapshotId);
    expect(grep(inS3, "66yy-mem-secret")).toEqual([]);
    expect(grep(inS3, "77zz-chat-secret")).toEqual([]);
    expect(grep(join(inS3, "chat", ".journal"), `"message.deleted"`).length).toBe(1);

    // S3 is now the newest: restoring S1 again (with no live folder to learn from) must still drop M.
    rmSync(dataDir, { recursive: true, force: true });
    const r2 = await runRestore("restore", s1.snapshotId);
    expect(r2.code, r2.out).toBe(0);
    expect(grep(dataDir, "66yy-mem-secret")).toEqual([]);
    expect(grep(dataDir, "77zz-chat-secret")).toEqual([]);
    await startHub();
    expect((await messagesOf(session.id)).some((m) => m.text.includes("77zz"))).toBe(false);
    expect((await api(`/api/memory/${memGone}`)).status).toBe(404);
  });

  it("B2: a deleted memory's file that is still on disk is removed by a second DELETE, and the next backup does not hold it", async () => {
    await startHub();
    const gone = await writeMemory("planted 3p3p-planted-marker", "p");
    const s1 = await json<{ snapshotId: string }>(postJson("/api/backup/run", {}));
    expect((await api(`/api/memory/${gone}`, { method: "DELETE" })).status).toBe(200);
    await stopHub();
    // The file comes back by hand (a sync tool, an old copy): put S1's copy of it back where it was.
    const inS1 = await lookInside(s1.snapshotId);
    const [file] = grep(join(inS1, "memory"), "3p3p-planted-marker");
    const rel = file!.slice(join(inS1, "memory").length + 1);
    mkdirSync(join(dataDir, "memory", rel, ".."), { recursive: true });
    writeFileSync(join(dataDir, "memory", rel), readFileSync(file!));
    writeFileSync(join(dataDir, "memory", rel.replace(/\.md$/, ".orig.md")), readFileSync(file!));
    expect(grep(dataDir, "3p3p-planted-marker").length).toBe(2);

    await startHub();
    expect((await api(`/api/memory/${gone}`)).status).toBe(404);
    const again = await api(`/api/memory/${gone}`, { method: "DELETE" });
    expect(again.status).toBe(200);
    expect(((await again.json()) as { deletion: { state: string } }).deletion.state).toBe("deleted");
    expect(grep(dataDir, "3p3p-planted-marker")).toEqual([]);
    expect((await postJson("/api/backup/run", {})).status).toBe(201);
    await stopHub();
    expect(grep(await lookInside(await newestSnapshot()), "3p3p-planted-marker")).toEqual([]);
  });

  it("B2: a restore removes every staged file a carried deletion covers (copies and linked paths too)", async () => {
    await startHub();
    const gone = await writeMemory("covered 4c4c-covered-marker", "c");
    await stopHub();
    // A copy beside it (<id>.orig.md) is the record's too.
    const [main] = grep(join(dataDir, "memory"), "4c4c-covered-marker");
    writeFileSync(main!.replace(/\.md$/, ".orig.md"), readFileSync(main!));
    await startHub();
    const s1 = await json<{ snapshotId: string }>(postJson("/api/backup/run", {}));
    expect((await api(`/api/memory/${gone}`, { method: "DELETE" })).status).toBe(200);
    expect((await postJson("/api/backup/run", {})).status).toBe(201);
    await stopHub();
    rmSync(dataDir, { recursive: true, force: true });
    const r = await runRestore("restore", s1.snapshotId);
    expect(r.code, r.out).toBe(0);
    expect(grep(dataDir, "4c4c-covered-marker")).toEqual([]);
    expect(grep(await lookInside(s1.snapshotId), "4c4c-covered-marker").length).toBe(2); // the snapshot itself is untouched
  });

  it("an unpaired device stays unpaired after an older snapshot is restored", async () => {
    await startHub();
    const dev = newTestDevice();
    const deviceId = await pairDevice(dev);
    const s1 = await json<{ snapshotId: string }>(postJson("/api/backup/run", {}));
    expect((await api(`/api/devices/${deviceId}/unpair`, { method: "POST" })).status).toBe(200);
    expect((await postJson("/api/backup/run", {})).status).toBe(201);
    await stopHub();
    rmSync(dataDir, { recursive: true, force: true });
    const r = await runRestore("restore", s1.snapshotId);
    expect(r.code, r.out).toBe(0);
    expect(r.out).toContain("1 paired machine(s) in that backup were unpaired later; they stay unpaired.");
    await startHub();
    expect(await sendSigned(signedRequest(dev, `device:${deviceId}`, "POST", "/api/device/heartbeat", report()))).toBe(401);
  });
});

group("review 1: one lock for the hub and a restore (B3)", () => {
  it("E3: the hub does not start while a restore runs, and a restore does not start while the hub runs", async () => {
    await startHub();
    await writeMemory("lock race 55xx", "x");
    expect((await postJson("/api/backup/run", {})).status).toBe(201);
    const r0 = await runRestore("restore");
    expect(r0.code).toBe(1);
    expect(r0.out).toContain("The hub is running.");
    await stopHub();

    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const slow = new Proxy(engine, {
      get: (t, k) => (k === "restore" ? async (req: Parameters<typeof engine.restore>[0]) => (await gate, t.restore(req)) : (t as unknown as Record<string, (...a: unknown[]) => unknown>)[k as string]!.bind(t)),
    }) as typeof engine;
    const restoring = restoreCommand({ config, engine: () => slow, input: Readable.from(["restore\n"]), output: new PassThrough() });
    await new Promise((r) => setTimeout(r, 50));
    await expect(startHub()).rejects.toThrow(/a restore is running/);
    hub = undefined;
    release();
    expect(await restoring).toBe(0);
    await startHub();
    expect(readdirSync(dataDir).filter((n) => n.includes(".replaced-")).length).toBeGreaterThan(0);
  });
});

group("review 1: a snapshot holding a link is refused (non-blocking 1)", () => {
  it("E4: a snapshot whose memory/.tombstones is a symbolic link is refused before anything is written", async () => {
    const outside = join(work, "outside-target");
    mkdirSync(outside);
    const src = join(work, "crafted");
    mkdirSync(join(src, "memory"), { recursive: true });
    const { symlinkSync } = await import("node:fs");
    symlinkSync(outside, join(src, "memory", ".tombstones"));
    const meta = join(work, "crafted-meta");
    mkdirSync(meta);
    writeFileSync(join(meta, "manifest.json"), JSON.stringify({ version: 1, createdAt: new Date().toISOString(), sources: ["memory"], entries: [] }));
    await engine.init();
    const crafted = await engine.backup({ sources: [{ name: "memory", path: join(src, "memory") }, { name: "meta", path: meta }] });
    expect(crafted.ok).toBe(true);
    mkdirSync(join(dataDir, "memory", ".tombstones"), { recursive: true });
    writeFileSync(join(dataDir, "memory", ".tombstones", "abc@personal.json"), "{}");
    const r = await runRestore("restore");
    expect(r.code).toBe(1);
    expect(r.out).toContain("symbolic link");
    expect(readdirSync(outside)).toEqual([]);
    expect(readdirSync(join(dataDir, "memory", ".tombstones"))).toEqual(["abc@personal.json"]);
  });
});

group("review 1: a new machine (non-blocking 3)", () => {
  it("restores with the state folder wiped too: checked against the manifest inside the snapshot", async () => {
    await startHub();
    const p = await populate();
    expect((await postJson("/api/backup/run", {})).status).toBe(201);
    const before = dataTree();
    await stopHub();
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(stateDir, { recursive: true, force: true });
    const r = await runRestore("restore");
    expect(r.code, r.out).toBe(0);
    expect(r.out).not.toContain("differ");
    expect(dataTree()).toEqual(before);
    await startHub();
    expect((await api(`/api/memory/${p.keep}`)).status).toBe(200);
  });

  it("a snapshot that does not match its manifest is refused on a new machine unless --accept-unverified; a later snapshot carries what changed during it", async () => {
    await startHub();
    const id = await writeMemory("changes while backed up 9c9c", "x");
    const [file] = grep(join(dataDir, "memory"), "9c9c");
    await stopHub();
    // An engine that sees the file change after the manifest was taken (the hub wrote to it meanwhile), on backups 1 and 3.
    let calls = 0;
    const busy = new Proxy(engine, {
      get: (t, k) =>
        k === "backup"
          ? async (req: Parameters<typeof engine.backup>[0]) => {
              if (++calls !== 2) writeFileSync(file!, `${readFileSync(file!, "utf8")}x`);
              return t.backup(req);
            }
          : (t as unknown as Record<string, (...a: unknown[]) => unknown>)[k as string]!.bind(t),
    }) as typeof engine;
    hub = await buildHub(config, { devAuth: true, version: "0.1.0-test", log: () => {}, backupEngine: () => busy });
    await hub.listen();
    const s1 = await json<{ snapshotId: string; changedDuringBackup: number }>(postJson("/api/backup/run", {}));
    expect(s1.changedDuringBackup).toBe(1);
    expect((await json<{ changedDuringBackup: number }>(postJson("/api/backup/run", {}))).changedDuringBackup).toBe(0);
    const s3 = await json<{ snapshotId: string; changedDuringBackup: number }>(postJson("/api/backup/run", {}));
    expect(s3.changedDuringBackup).toBe(1);
    await stopHub();

    // A new machine: no data folder, no state folder. The newest snapshot's own list cannot be known.
    const wipe = () => {
      rmSync(dataDir, { recursive: true, force: true });
      rmSync(stateDir, { recursive: true, force: true });
    };
    wipe();
    const refused = await runRestore("restore", s3.snapshotId);
    expect(refused.code).toBe(1);
    expect(refused.out).toContain("--accept-unverified");
    expect(lastRestore()).toMatchObject({ outcome: "failed", code: "unverified" }); // the recovery page says what to do by it
    expect(existsSync(join(dataDir, "memory"))).toBe(false);
    const output = new PassThrough();
    let out = "";
    output.on("data", (c: Buffer) => (out += c.toString("utf8")));
    const code = await restoreCommand({ config, engine: () => engine, input: Readable.from(["restore\n"]), output, snapshotId: s3.snapshotId, acceptUnverified: true });
    expect(code, out).toBe(0);
    expect(out).toContain("1 file(s) differ");
    await startHub();
    expect((await api(`/api/memory/${id}`)).status).toBe(200);
    await stopHub();

    // A machine that knows which files changed: what still differs is damage, and no flag helps.
    mkdirSync(join(stateDir, "snapshots"), { recursive: true });
    writeFileSync(join(stateDir, "snapshots", `${s3.snapshotId}.json`), JSON.stringify({ unstable: [] }));
    const damaged = await runRestore("restore", s3.snapshotId);
    expect(damaged.code).toBe(1);
    expect(damaged.out).not.toContain("--accept-unverified");
    expect(lastRestore()).toMatchObject({ outcome: "failed", code: "mismatch" });

    // The newest snapshot carries the first one's list of what changed: restoring the first checks fully.
    wipe();
    const r = await runRestore("restore", s1.snapshotId);
    expect(r.code, r.out).toBe(0);
    expect(r.out).not.toContain("differ");
  });

  it("the SOUL file outside memory is in the snapshot and comes back beside the restored config", async () => {
    const soul = join(work, "SOUL.md");
    writeFileSync(soul, "Be brief. 2s2s-soul\n");
    config = { ...config, chat: { ...config.chat, soulFile: soul } };
    await startHub();
    expect((await postJson("/api/backup/run", {})).status).toBe(201);
    await stopHub();
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(soul);
    const r = await runRestore("restore");
    expect(r.code, r.out).toBe(0);
    const m = /The SOUL file from that backup is at (\S+); /.exec(r.out);
    expect(m).not.toBeNull();
    expect(readFileSync(m![1]!, "utf8")).toBe("Be brief. 2s2s-soul\n");
  });
});

group("review 1: an interrupted restore (non-blocking 2)", () => {
  for (const at of ["copy", "move-old", "swap", "done"] as const) {
    it(`a crash at "${at}" of the second folder: the hub refuses to start, --recover puts every folder back`, async () => {
      await startHub();
      await writeMemory("before the restore 1b1b", "x");
      expect((await postJson("/api/backup/run", {})).status).toBe(201);
      await writeMemory("after the backup 2b2b", "y");
      await stopHub();
      const before = dataTree();
      const { restoreFromBackup } = await import("@nova/core/backup/restore");
      const { hubBackupSources, hubDeletionCarriers } = await import("@nova/core/hub/composition-root/backup");
      const { validateBackupStatus } = await import("@nova/shared/backup-status-validator");
      let n = 0;
      const r = await restoreFromBackup({
        engine,
        sources: hubBackupSources(config),
        stateDir,
        carriers: hubDeletionCarriers(config),
        validateStatus: validateBackupStatus,
        schedule: { backupAt: "03:00", proofAt: "03:30", timeZone: "UTC" },
        crashAt: (step) => step === at && ++n === 2,
      });
      expect(r.ok).toBe(false);
      // The process "died": its lock names a process of another boot.
      const lockFile = join(stateDir, "data.lock");
      writeFileSync(lockFile, JSON.stringify({ ...JSON.parse(readFileSync(lockFile, "utf8")), bootId: "another-boot" }));
      await expect(startHub()).rejects.toThrow(/hub:restore -- --recover/);
      hub = undefined;
      const output = new PassThrough();
      let out = "";
      output.on("data", (c: Buffer) => (out += c.toString("utf8")));
      expect(await restoreCommand({ config, engine: () => engine, input: Readable.from([]), output, recover: true }), out).toBe(0);
      expect(out).toContain("put back as it was");
      expect(dataTree()).toEqual(before);
      expect(readdirSync(dataDir).filter((x) => x.includes(".restoring-") || x.includes(".replaced-"))).toEqual([]);
      expect(readdirSync(stateDir).filter((x) => x.startsWith("restore-"))).toEqual([]);
      await startHub();
    });
  }
});

// ---- review 2 of #26 ---------------------------------------------------------

/** Runs the restore command with these typed lines and options. */
async function runCommand(lines: string[], options: Partial<Parameters<typeof restoreCommand>[0]> = {}): Promise<{ code: number; out: string }> {
  const output = new PassThrough();
  let out = "";
  output.on("data", (c: Buffer) => (out += c.toString("utf8")));
  const code = await restoreCommand({ config, engine: () => engine, input: Readable.from(lines.map((l) => `${l}\n`)), output, ...options });
  return { code, out };
}

const snap = async () => json<{ snapshotId: string; outcome: string; hardLinks?: number; links?: number }>(postJson("/api/backup/run", {}));

/** An engine that answers like `engine`, with `restore` and `backup` wrapped. */
function wrapped(o: { restore?: (req: Parameters<typeof engine.restore>[0], real: typeof engine.restore) => ReturnType<typeof engine.restore>; backup?: (req: Parameters<typeof engine.backup>[0], real: typeof engine.backup) => ReturnType<typeof engine.backup> }): typeof engine {
  return new Proxy(engine, {
    get: (t, k) => {
      if (k === "restore" && o.restore) return (req: Parameters<typeof engine.restore>[0]) => o.restore!(req, t.restore.bind(t));
      if (k === "backup" && o.backup) return (req: Parameters<typeof engine.backup>[0]) => o.backup!(req, t.backup.bind(t));
      return (t as unknown as Record<string, (...a: unknown[]) => unknown>)[k as string]!.bind(t);
    },
  }) as typeof engine;
}

group("review 2 (B1): deletions from EVERY newer snapshot, and the live folders", () => {
  it("A: the newest snapshot comes from a fresh hub (disk lost, hub set up again): restoring an older one keeps the deletions", async () => {
    await startHub();
    const m = await writeMemory("secret body A1-resurrect", "a1");
    const { session } = await json<{ session: { id: string } }>(postJson("/api/sessions", { namespace: "personal", project: "general" }));
    await chatTurn(session.id, "chat text A2-resurrect", "ok");
    const dev = newTestDevice();
    const deviceId = await pairDevice(dev);
    const s1 = await snap();
    expect((await api(`/api/memory/${m}`, { method: "DELETE" })).status).toBe(200);
    const msg = (await messagesOf(session.id)).find((x) => x.text.includes("A2-resurrect"))!;
    expect((await api(`/api/sessions/${session.id}/messages/${msg.id}`, { method: "DELETE" })).status).toBe(200);
    expect((await api(`/api/devices/${deviceId}/unpair`, { method: "POST" })).status).toBe(200);
    expect((await snap()).outcome).toBe("ok");
    await stopHub();
    // Disk lost. The owner sets the hub up again with the same config; it backs up once.
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(stateDir, { recursive: true, force: true });
    await startHub();
    expect((await snap()).outcome).toBe("ok");
    await stopHub();
    rmSync(dataDir, { recursive: true, force: true });
    const r = await runRestore("restore", s1.snapshotId);
    expect(r.code, r.out).toBe(0);
    expect(r.out).toContain("2 newer backup(s)");
    expect(r.out).toContain("1 memory(ies) in that backup were deleted later; they stay deleted.");
    expect(r.out).toContain("1 chat message(s) in that backup were deleted later; they were left out.");
    expect(r.out).toContain("1 paired machine(s) in that backup were unpaired later; they stay unpaired.");
    await startHub();
    expect((await api(`/api/memory/${m}`)).status).toBe(404);
    expect((await messagesOf(session.id)).some((x) => x.text.includes("A2-resurrect"))).toBe(false);
    expect(await sendSigned(signedRequest(dev, `device:${deviceId}`, "POST", "/api/device/heartbeat", report()))).toBe(401);
    expect(grep(dataDir, "A1-resurrect")).toEqual([]);
    expect(grep(dataDir, "A2-resurrect")).toEqual([]);
  });

  it("a newer snapshot that cannot be read refuses the restore (it could hold deletions) unless --accept-unread-newer, and the report says so", async () => {
    await startHub();
    const m = await writeMemory("deleted later 3u3u-unread", "u");
    const s1 = await snap();
    expect((await api(`/api/memory/${m}`, { method: "DELETE" })).status).toBe(200);
    const s2 = await snap();
    await snap();
    await stopHub();
    rmSync(dataDir, { recursive: true, force: true });
    const broken = wrapped({
      restore: async (req, real) => (req.snapshotId === s2.snapshotId ? err(new NovaUnavailableError("disk gone")) : real(req)),
    });
    const refused = await runCommand(["restore"], { snapshotId: s1.snapshotId, engine: () => broken });
    expect(refused.code).toBe(1);
    expect(refused.out).toContain("1 newer backup(s) could not be read");
    expect(refused.out).toContain("--accept-unread-newer");
    expect(existsSync(join(dataDir, "memory"))).toBe(false);
    const status = JSON.parse(readFileSync(join(stateDir, "backup-status.json"), "utf8")) as { lastRestore: { outcome: string; code: string } };
    expect(status.lastRestore).toMatchObject({ outcome: "failed", code: "newer-unread" });

    const forced = await runCommand(["restore", "accept"], { snapshotId: s1.snapshotId, engine: () => broken, acceptUnreadNewer: true });
    expect(forced.code, forced.out).toBe(0);
    expect(forced.out).toContain("1 newer backup(s) could not be read");
    expect(forced.out).toContain("may have come back");
    expect(forced.out).not.toContain("Anything you deleted after that backup stays deleted");
    const after = JSON.parse(readFileSync(join(stateDir, "backup-status.json"), "utf8")) as { lastRestore: Record<string, unknown> };
    expect(after.lastRestore).toMatchObject({ outcome: "ok", newerSnapshots: 2, unreadNewerSnapshots: 1 });
  });

  it("carried memory deletions do not write a second memory.deleted line for the same memory", async () => {
    await startHub();
    const m = await writeMemory("dup line 8d8d", "d");
    const s1 = await snap();
    expect((await api(`/api/memory/${m}`, { method: "DELETE" })).status).toBe(200);
    await snap();
    await snap();
    await stopHub();
    rmSync(dataDir, { recursive: true, force: true });
    expect((await runRestore("restore", s1.snapshotId)).code).toBe(0);
    const lines = grep(join(dataDir, "memory", ".journal"), m)
      .flatMap((f) => readFileSync(f, "utf8").split("\n"))
      .filter((l) => l.includes(`"${m}"`))
      .map((l) => (JSON.parse(l) as { kind: string }).kind);
    expect(lines.filter((k) => k === "memory.deleted")).toHaveLength(1);
    expect(lines.filter((k) => k === "memory.delete-requested")).toHaveLength(1);
  });
});

group("review 2 (B2): the restore-proof runs the restore's own checks", () => {
  it("B: a snapshot holding a symbolic link fails the proof as it fails a restore, and health says to replace the link", async () => {
    await startHub();
    await writeMemory("kept B1", "b1");
    mkdirSync(join(dataDir, "memory", "notes"), { recursive: true });
    writeFileSync(join(dataDir, "memory", "notes", "real.txt"), "x");
    symlinkSync("real.txt", join(dataDir, "memory", "notes", "alias.txt"));
    const s = await snap();
    const proof = await json<{ outcome: string; code?: string }>(postJson("/api/backup/proof", {}));
    const health = await json<{ components: Record<string, { status: string; message?: string }> }>(api("/health"));
    const status = await json<{ status: { provenSnapshot?: { id: string } } }>(api("/api/backup"));
    await stopHub();
    rmSync(dataDir, { recursive: true, force: true });
    const r = await runRestore("restore", s.snapshotId);
    expect(r.code).not.toBe(0);
    expect(proof).toMatchObject({ outcome: "failed", code: "symbolic-link" });
    expect(status.status.provenSnapshot?.id).not.toBe(s.snapshotId);
    expect(health.components["backup"]).toMatchObject({ status: "degraded" });
    expect(health.components["backup"]?.message).toContain("replace");
  });

  it("hard-linked files are flagged at backup and come back as separate copies (restic restores hard links)", async () => {
    await startHub();
    await writeMemory("kept hl", "hl");
    mkdirSync(join(dataDir, "memory", "notes"), { recursive: true });
    writeFileSync(join(dataDir, "memory", "notes", "a.txt"), "same bytes 4h4h");
    linkSync(join(dataDir, "memory", "notes", "a.txt"), join(dataDir, "memory", "notes", "b.txt"));
    const s = await snap();
    expect(s.hardLinks).toBe(2);
    await stopHub();
    // An engine that restores hard links as hard links, as restic does.
    const linking = wrapped({
      restore: async (req, real) => {
        const r = await real(req);
        const a = join(req.target, "memory", "notes", "a.txt");
        const b = join(req.target, "memory", "notes", "b.txt");
        if (r.ok && existsSync(a) && existsSync(b)) {
          rmSync(b);
          linkSync(a, b);
        }
        return r;
      },
    });
    hub = await buildHub(config, { devAuth: true, version: "0.1.0-test", log: () => {}, backupEngine: () => linking });
    await hub.listen();
    expect(await json<{ outcome: string }>(postJson("/api/backup/proof", {}))).toMatchObject({ outcome: "passed" });
    const health = await json<{ components: Record<string, { status: string; message?: string }> }>(api("/health"));
    expect(health.components["backup"]?.status).toBe("healthy");
    expect(health.components["backup"]?.message).toContain("hard-linked");
    await stopHub();
    rmSync(dataDir, { recursive: true, force: true });
    const r = await runCommand(["restore"], { snapshotId: s.snapshotId, engine: () => linking });
    expect(r.code, r.out).toBe(0);
    expect(readFileSync(join(dataDir, "memory", "notes", "b.txt"), "utf8")).toBe("same bytes 4h4h");
    expect(statSync(join(dataDir, "memory", "notes", "a.txt")).nlink).toBe(1);
    expect(statSync(join(dataDir, "memory", "notes", "b.txt")).nlink).toBe(1);
  });
});

group("review 2 (B3): an interrupted restore is never made worse", () => {
  async function crashAtSwap() {
    await startHub();
    await writeMemory("live memory C1-only-copy", "c1");
    const s = await snap();
    await writeMemory("newer memory C2-live-only", "c2");
    await stopHub();
    const { restoreFromBackup } = await import("@nova/core/backup/restore");
    const { hubBackupSources, hubDeletionCarriers } = await import("@nova/core/hub/composition-root/backup");
    const { validateBackupStatus } = await import("@nova/shared/backup-status-validator");
    const r = await restoreFromBackup({
      engine,
      sources: hubBackupSources(config),
      stateDir,
      snapshotId: s.snapshotId,
      carriers: hubDeletionCarriers(config),
      validateStatus: validateBackupStatus,
      schedule: { backupAt: "03:00", proofAt: "03:30", timeZone: "UTC" },
      crashAt: (step, source) => step === "swap" && source === "memory",
    });
    expect(r.ok).toBe(false);
    const lockFile = join(stateDir, "data.lock");
    writeFileSync(lockFile, JSON.stringify({ ...JSON.parse(readFileSync(lockFile, "utf8")), bootId: "another-boot" }));
  }

  it("C: --remove-replaced refuses while a restore is interrupted, and --recover then puts the live data back", async () => {
    await crashAtSwap();
    const rr = await runCommand(["remove"], { removeReplaced: true });
    expect(rr.code).toBe(1);
    expect(rr.out).toContain("--recover");
    expect(rr.out).not.toContain("replaced-");
    expect(grep(dataDir, "C2-live-only").length).toBeGreaterThan(0);
    const cl = await runCommand(["clear"], { clearLock: true });
    expect(cl.code).toBe(1);
    expect(cl.out).toContain("--recover");
    const rec = await runCommand([], { recover: true });
    expect(rec.code, rec.out).toBe(0);
    expect(rec.out).toContain("memory: put back as it was");
    expect(grep(dataDir, "C2-live-only").length).toBeGreaterThan(0);
  });

  it("--recover never removes the restored copy when the folder it replaced is gone, and says what it did", async () => {
    await crashAtSwap();
    // The replaced folder vanished (removed by hand): the restored copy is the only data left.
    for (const n of readdirSync(dataDir)) if (n.startsWith("memory.replaced-")) rmSync(join(dataDir, n), { recursive: true, force: true });
    const rec = await runCommand([], { recover: true });
    expect(rec.code, rec.out).toBe(0);
    expect(rec.out).toContain("memory: the folder it replaced is gone; the restored copy was put in place");
    expect(grep(dataDir, "C1-only-copy").length).toBeGreaterThan(0);
  });

  it("--remove-replaced takes the data lock: refused while the hub runs", async () => {
    await startHub();
    await writeMemory("x", "x");
    const s = await snap();
    await stopHub();
    expect((await runRestore("restore", s.snapshotId)).code).toBe(0);
    await startHub();
    const rr = await runCommand(["remove"], { removeReplaced: true });
    expect(rr.code).toBe(1);
    expect(rr.out).toContain("The hub is running");
    expect(readdirSync(dataDir).some((n) => n.startsWith("memory.replaced-"))).toBe(true);
  });
});

group("review 2 (non-blocking)", () => {
  it("1: the newest snapshot restores on a wiped machine with no flag when only unstable files (devices.json, a journal) changed during the backup", async () => {
    await startHub();
    await populate();
    await stopHub();
    const volatile = wrapped({
      backup: async (req, real) => {
        const devFile = join(dataDir, "devices", "devices.json");
        const d = JSON.parse(readFileSync(devFile, "utf8")) as { lastAccepted: Record<string, number> };
        for (const k of Object.keys(d.lastAccepted)) d.lastAccepted[k] = d.lastAccepted[k]! + 1000;
        writeFileSync(devFile, `${JSON.stringify(d, null, 2)}\n`);
        return real(req);
      },
    });
    hub = await buildHub(config, { devAuth: true, version: "0.1.0-test", log: () => {}, backupEngine: () => volatile });
    await hub.listen();
    const s = await json<{ snapshotId: string; changedDuringBackup: number }>(postJson("/api/backup/run", {}));
    expect(s.changedDuringBackup).toBeGreaterThan(0);
    await stopHub();
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(stateDir, { recursive: true, force: true });
    const r = await runRestore("restore");
    expect(r.code, r.out).toBe(0);
    expect(r.out).not.toContain("differ");
  });

  it("4: no plain-text manifest, config or SOUL copy stays in the state folder after a backup", async () => {
    const soul = join(work, "SOUL.md");
    writeFileSync(soul, "Be brief. 5o5o-soul\n");
    writeFileSync(join(work, "hub.json"), '{"note":"6c6c-config"}\n');
    config = { ...config, chat: { ...config.chat, soulFile: soul } };
    await startHub();
    const id = await writeMemory("named 7n7n", "n");
    expect((await snap()).outcome).toBe("ok");
    expect(existsSync(join(stateDir, "meta"))).toBe(false);
    expect(grep(stateDir, "5o5o-soul")).toEqual([]);
    expect(grep(stateDir, "6c6c-config")).toEqual([]);
    expect(grep(stateDir, id)).toEqual([]);
  });

  it("5: after a restore the SOUL file and hub config can be put back where config says, after a typed answer", async () => {
    const soul = join(work, "SOUL.md");
    writeFileSync(soul, "Be brief. 2s2s-soul\n");
    writeFileSync(join(work, "hub.json"), '{"v":1}\n');
    config = { ...config, chat: { ...config.chat, soulFile: soul } };
    await startHub();
    expect((await snap()).outcome).toBe("ok");
    await stopHub();
    rmSync(dataDir, { recursive: true, force: true });
    writeFileSync(soul, "changed since\n");
    writeFileSync(join(work, "hub.json"), '{"v":2}\n');

    const declined = await runCommand(["restore", ""]);
    expect(declined.code, declined.out).toBe(0);
    expect(declined.out).toContain('Type "put back"');
    expect(declined.out).toContain("were not put back");
    expect(readFileSync(soul, "utf8")).toBe("changed since\n");

    rmSync(dataDir, { recursive: true, force: true });
    const r = await runCommand(["restore", "put back"]);
    expect(r.code, r.out).toBe(0);
    expect(readFileSync(soul, "utf8")).toBe("Be brief. 2s2s-soul\n");
    expect(readFileSync(join(work, "hub.json"), "utf8")).toBe('{"v":1}\n');
    expect(readdirSync(work).some((n) => n.startsWith("SOUL.md.replaced-"))).toBe(true);
    expect(readdirSync(work).some((n) => n.startsWith("hub.json.replaced-"))).toBe(true);
    const status = JSON.parse(readFileSync(join(stateDir, "backup-status.json"), "utf8")) as { lastRestore: Record<string, unknown> };
    expect(status.lastRestore).toMatchObject({ soulFile: "put-back", hubConfig: "put-back" });
  });

  it("7: --clear-lock on a lock that does not say who holds it shows what is known and asks first", async () => {
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(stateDir, "data.lock"), "garbage");
    const no = await runCommand([""], { clearLock: true });
    expect(no.code).toBe(1);
    expect(no.out).toContain("7 bytes");
    expect(existsSync(join(stateDir, "data.lock"))).toBe(true);
    const yes = await runCommand(["clear"], { clearLock: true });
    expect(yes.code, yes.out).toBe(0);
    expect(existsSync(join(stateDir, "data.lock"))).toBe(false);
  });
});

// ---- review 3 of #26 ---------------------------------------------------------

const wipe = () => {
  rmSync(dataDir, { recursive: true, force: true });
  rmSync(stateDir, { recursive: true, force: true });
};
const memoryFile = (marker: string) => grep(join(dataDir, "memory", "personal"), marker)[0]!;
const scan = async () => expect((await postJson("/api/memory/scan", {})).status).toBe(200);
const lastRestore = () => (JSON.parse(readFileSync(join(stateDir, "backup-status.json"), "utf8")) as { lastRestore: Record<string, unknown> }).lastRestore;

const CAME_BACK = /(\d+) memory file\(s\) that had been removed by hand/;
const cameBack = (out: string) => Number(CAME_BACK.exec(out)?.[1] ?? 0);

group("review 3 (B1, D6): a memory whose file was removed by hand comes back with a backup that holds it", () => {
  /** S1 holds the memory, S2 knows its file was removed by hand. The hub is stopped. */
  async function removedByHand(marker: string) {
    await startHub();
    const m = await writeMemory(`by hand ${marker}`, "x");
    const s1 = await snap();
    const file = memoryFile(marker);
    const bytes = readFileSync(file);
    rmSync(file);
    await scan();
    expect((await api(`/api/memory/${m}`)).status).toBe(404);
    const s2 = await snap();
    await stopHub();
    return { m, s1, s2, file, bytes };
  }

  it("R3a: it is served, the report says it came back and how to make it final, and nothing is said to stay deleted", async () => {
    const t = await removedByHand("3a3a");
    const r = await runRestore("restore", t.s1.snapshotId);
    expect(r.code, r.out).toBe(0);
    expect(cameBack(r.out)).toBe(1);
    expect(r.out).toContain("delete it in Nova");
    expect(r.out).not.toContain(t.m);
    expect(r.out).not.toContain("stay deleted");
    expect(lastRestore()).toMatchObject({ hiddenMemories: 0, returnedMemories: 1 });
    await startHub();
    const got = await api(`/api/memory/${t.m}`);
    expect(got.status).toBe(200);
    expect(await got.text()).toContain("3a3a");
    expect(existsSync(join(dataDir, "memory", ".tombstones", `${t.m}@personal.json`))).toBe(false);
  });

  it("it stays through hub starts, scans and later restores: older, newer, older again", async () => {
    config = { ...config, backup: { ...config.backup!, keep: { last: 50 } } };
    const { m, s1, s2 } = await removedByHand("3b3b");
    let s3: string | undefined;
    for (const [which, wiped] of [["s1", false], ["s3", false], ["s1", false], ["s2", false], ["s1", true], ["s3", true]] as const) {
      if (wiped) wipe();
      const r = await runRestore("restore", which === "s1" ? s1.snapshotId : which === "s2" ? s2.snapshotId : s3!);
      expect(r.code, r.out).toBe(0);
      expect(r.out).not.toContain("stay deleted");
      const want = which === "s2" ? 404 : 200; // S2 was taken while the file was absent
      for (let i = 0; i < 2; i++) {
        await startHub();
        await scan();
        expect((await api(`/api/memory/${m}`)).status, which).toBe(want);
        const n = await snap();
        if (which === "s1") s3 ??= n.snapshotId;
        await stopHub();
      }
    }
  });

  it("the report counts only what the restore brought back: not a memory put back before, nor one that already came back", async () => {
    const t = await removedByHand("3c3c");
    expect(cameBack((await runRestore("restore", t.s1.snapshotId)).out)).toBe(1);
    await startHub();
    await snap();
    await stopHub();
    expect(cameBack((await runRestore("restore", t.s1.snapshotId)).out)).toBe(0); // it was already back
    wipe();
    expect(cameBack((await runRestore("restore", t.s1.snapshotId)).out)).toBe(0); // the newest backup has it
    await startHub();
    rmSync(memoryFile("3c3c"));
    await scan();
    expect((await api(`/api/memory/${t.m}`)).status).toBe(404);
    writeFileSync(t.file, t.bytes);
    await scan();
    await stopHub();
    expect(cameBack((await runRestore("restore", t.s1.snapshotId)).out)).toBe(0); // put back by hand
    await startHub();
    expect((await api(`/api/memory/${t.m}`)).status).toBe(200);
  });

  for (const how of ["deleted while its file is gone", "put back, then deleted", "put back, removed again, then deleted", "brought back by a restore, then deleted"] as const) {
    it(`a delete() always wins: removed by hand, ${how}`, async () => {
      const t = await removedByHand("3d3d");
      if (how.startsWith("brought back")) expect((await runRestore("restore", t.s1.snapshotId)).code).toBe(0);
      await startHub();
      if (how.startsWith("put back")) {
        writeFileSync(t.file, t.bytes);
        await scan();
        expect((await api(`/api/memory/${t.m}`)).status).toBe(200);
        await snap();
      }
      if (how.includes("removed again")) {
        rmSync(t.file);
        await scan();
        await snap();
      }
      expect((await api(`/api/memory/${t.m}`, { method: "DELETE" })).status).toBe(200);
      const s4 = await snap();
      await stopHub();
      for (const [s, wiped] of [[t.s1, true], [t.s2, false], [t.s1, false], [s4, true], [t.s1, true]] as const) {
        if (wiped) wipe();
        const r = await runRestore("restore", s.snapshotId);
        expect(r.code, r.out).toBe(0);
        expect(cameBack(r.out)).toBe(0);
        expect(lastRestore()["hiddenMemories"]).toBe(s === t.s1 ? 1 : 0);
        expect(r.out.includes("1 memory(ies) in that backup were deleted later; they stay deleted.")).toBe(s === t.s1);
        await startHub();
        await scan();
        expect((await api(`/api/memory/${t.m}`)).status).toBe(404);
        expect(grep(join(dataDir, "memory"), "by hand 3d3d")).toEqual([]);
        await stopHub();
      }
    });
  }

  it("restoring a backup from before the memory existed records no removal of it", async () => {
    await startHub();
    await writeMemory("other", "o");
    const s0 = await snap();
    const m = await writeMemory("later 3e3e", "x");
    const s1 = await snap();
    const file = memoryFile("3e3e");
    const bytes = readFileSync(file);
    rmSync(file);
    await scan();
    await snap();
    writeFileSync(file, bytes);
    await scan();
    await stopHub();
    expect((await runRestore("restore", s0.snapshotId)).code).toBe(0);
    await startHub();
    expect(grep(join(dataDir, "memory"), m)).toEqual([]);
    await snap();
    await stopHub();
    const r = await runRestore("restore", s1.snapshotId);
    expect(r.code, r.out).toBe(0);
    await startHub();
    expect((await api(`/api/memory/${m}`)).status).toBe(200);
  });
});

group("review 3 (N1): an unpairing survives a restore of a backup that has no device list yet", () => {
  it("S0 before any pairing, S1 paired, unpaired: restoring S0 then S1 does not let the machine back in", async () => {
    await startHub();
    const s0 = await snap();
    expect(existsSync(join(dataDir, "devices", "devices.json"))).toBe(false);
    const dev = newTestDevice();
    const id = await pairDevice(dev);
    const s1 = await snap();
    expect((await api(`/api/devices/${id}/unpair`, { method: "POST" })).status).toBe(200);
    await stopHub();
    expect((await runRestore("restore", s0.snapshotId)).code).toBe(0);
    for (const n of readdirSync(dataDir)) if (n.includes(".replaced-")) rmSync(join(dataDir, n), { recursive: true });
    await startHub();
    await snap();
    await stopHub();
    const r = await runRestore("restore", s1.snapshotId);
    expect(r.code, r.out).toBe(0);
    expect(r.out).toContain("1 paired machine(s) in that backup were unpaired later");
    await startHub();
    expect(await sendSigned(signedRequest(dev, `device:${id}`, "POST", "/api/device/heartbeat", report()))).toBe(401);
  });
});

group("review 3 (N2): an interrupted restore whose lock cannot be checked has a way out", () => {
  const locks: [string, string][] = [
    ["of another container", JSON.stringify({ holder: "restore", pid: 7, token: "t", startedAt: "2026-12-06T00:00:00Z", hostname: "oldcontainer", bootId: "x" })],
    ["that does not say who holds it", "garbage"],
  ];
  const plant = (lock: string) => {
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(stateDir, "data.lock"), lock);
    writeFileSync(join(stateDir, "restore-in-progress.json"), JSON.stringify({ version: 1, steps: [], work: join(stateDir, "restore-aa"), committed: false, snapshotId: "a" }));
  };
  for (const [what, lock] of locks) {
    it(`a lock ${what}: --clear-lock names --recover, which asks and then recovers; anything else typed changes nothing`, async () => {
      plant(lock);
      const cl = await runCommand(["clear"], { clearLock: true });
      expect(cl.code).toBe(1);
      expect(cl.out).toContain("--recover");
      const no = await runCommand([""], { recover: true });
      expect(no.code).toBe(1);
      expect(no.out).not.toContain("--clear-lock");
      expect(readFileSync(join(stateDir, "data.lock"), "utf8")).toBe(lock);
      expect(existsSync(join(stateDir, "restore-in-progress.json"))).toBe(true);
      const yes = await runCommand(["clear"], { recover: true });
      expect(yes.code, yes.out).toBe(0);
      expect(existsSync(join(stateDir, "data.lock"))).toBe(false);
      expect(existsSync(join(stateDir, "restore-in-progress.json"))).toBe(false);
      await startHub();
    });
  }

  it("a takeover that died in another container does not block --recover either", async () => {
    const here = { token: "t", startedAt: "2026-12-06T00:00:00Z", ...lockIdentity() };
    plant(JSON.stringify({ holder: "restore", pid: 2 ** 22 + 12345, ...here }));
    writeFileSync(takeoverFile(stateDir, "t"), JSON.stringify({ holder: "restore", pid: 7, token: "g", hostname: "oldcontainer" }));
    expect((await runCommand([""], { recover: true })).code).toBe(1);
    const yes = await runCommand(["clear"], { recover: true });
    expect(yes.code, yes.out).toBe(0);
    expect(readdirSync(stateDir).filter((n) => n.startsWith("data.lock"))).toEqual([]);
  });

  it("a lock known to be live is never cleared by --recover, nor one that changed hands while it asked", async () => {
    await startHub();
    const lock = readFileSync(join(stateDir, "data.lock"), "utf8");
    expect((await runCommand(["clear"], { recover: true })).code).toBe(1);
    expect(readFileSync(join(stateDir, "data.lock"), "utf8")).toBe(lock);
    await stopHub();

    plant(locks[0]![1]);
    const other = JSON.stringify({ ...JSON.parse(locks[0]![1]), token: "someone-else" });
    const output = new PassThrough();
    const input = new PassThrough();
    let asked = false;
    output.on("data", (c: Buffer) => {
      if (asked || !c.toString().includes('"clear"')) return;
      asked = true;
      writeFileSync(join(stateDir, "data.lock"), other);
      input.end("clear\n");
    });
    expect(await restoreCommand({ config, engine: () => engine, input, output, recover: true })).toBe(1);
    expect(asked).toBe(true);
    expect(readFileSync(join(stateDir, "data.lock"), "utf8")).toBe(other);
  });
});

group("review 3 (N3): Ctrl-C", () => {
  /** Runs the restore command in a real process; answers its exit once `at` was printed and the signal sent. */
  async function interruptedAt(at: string | undefined, o: { mode?: string; type?: string[]; signal?: NodeJS.Signals } = {}): Promise<{ out: string; code: number | null; signal: string | null }> {
    writeFileSync(join(work, "child.json"), JSON.stringify(config));
    const child = spawn(process.execPath, [join(import.meta.dirname, "../fixtures/restore-child.ts"), join(work, "child.json"), o.mode ?? "restore"], { stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    let sent = false;
    for (const s of [child.stdout, child.stderr]) {
      s.on("data", (c: Buffer) => {
        out += c.toString();
        if (!sent && at !== undefined && out.includes(at)) {
          sent = true;
          child.kill(o.signal ?? "SIGINT");
        }
      });
    }
    for (const t of o.type ?? []) child.stdin.write(`${t}\n`);
    const [code, signal] = (await once(child, "close")) as [number | null, string | null];
    return { out, code, signal };
  }
  const left = () => readdirSync(stateDir).filter((n) => n.startsWith("data.lock") || n.startsWith("restore-"));

  async function oneBackup() {
    await startHub();
    await writeMemory("kept 3e3e-kept", "x");
    const s = await snap();
    await stopHub();
    return s;
  }

  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    it(`${signal} at the "restore" prompt: nothing left behind, the hub starts`, async () => {
      await oneBackup();
      const before = dataTree();
      const r = await interruptedAt('Type the word "restore"', { signal });
      expect(r.out).toContain("Nothing was changed");
      expect(r.code).not.toBe(0);
      expect(left()).toEqual([]);
      expect(dataTree()).toEqual(before);
      await startHub();
    });
  }

  it("at the --remove-replaced prompt: nothing left behind, nothing removed, the hub starts", async () => {
    const s = await oneBackup();
    expect((await runRestore("restore", s.snapshotId)).code).toBe(0);
    const before = readdirSync(dataDir);
    const r = await interruptedAt('Type the word "remove"', { mode: "remove-replaced" });
    expect(r.out).toContain("Nothing was changed");
    expect(left()).toEqual([]);
    expect(readdirSync(dataDir)).toEqual(before);
    await startHub();
  });

  it("while the backup is being read, after the typed word: nothing moved yet, nothing left behind", async () => {
    await oneBackup();
    const r = await interruptedAt("ENGINE-RESTORING", { mode: "slow-engine", type: ["restore"] });
    expect(r.out).toContain("Nothing was changed");
    expect(left()).toEqual([]);
    expect(JSON.parse(readFileSync(join(stateDir, "backup-status.json"), "utf8"))).not.toHaveProperty("restoreInProgress");
    await startHub();
  });

  it("once folders are moving: the hub refuses to start until --recover puts them back", async () => {
    await oneBackup();
    const before = dataTree();
    const r = await interruptedAt(undefined, { mode: "signal-in-swap", type: ["restore"] });
    expect(r.signal, r.out).toBe("SIGINT");
    expect(existsSync(join(stateDir, "restore-in-progress.json"))).toBe(true);
    await expect(startHub()).rejects.toThrow(/--recover/);
    hub = undefined;
    expect((await runCommand([], { recover: true })).code).toBe(0);
    expect(dataTree()).toEqual(before);
    await startHub();
  });

  it("at the put-back prompt the data is already in place: it says so and the hub starts", async () => {
    await oneBackup();
    writeFileSync(join(work, "hub.json"), '{"changed":1}\n');
    const r = await interruptedAt('Type "put back"', { type: ["restore"] });
    expect(r.out).toContain("The data was restored");
    expect(left()).toEqual([]);
    expect(readFileSync(join(work, "hub.json"), "utf8")).toBe('{"changed":1}\n');
    await startHub();
  });
});

group("review 3 (N6): what a restore cannot replace, and a clean close", () => {
  it("a source folder that is a link pointing nowhere refuses before anything is asked or moved", async () => {
    await startHub();
    await writeMemory("x", "x");
    await snap();
    await stopHub();
    rmSync(join(dataDir, "memory"), { recursive: true });
    symlinkSync(join(work, "unplugged"), join(dataDir, "memory"));
    const r = await runRestore("restore");
    expect(r.code).toBe(1);
    expect(r.out).toContain("the memory folder is a symbolic link that points nowhere");
    expect(r.out).not.toContain("Type the word");
    expect(readdirSync(dataDir).filter((n) => n.includes(".replaced-") || n.includes(".restoring-"))).toEqual([]);
    expect(lstatSync(join(dataDir, "memory")).isSymbolicLink()).toBe(true);
  });

  it("the hub's close waits for a running backup before it lets go of the data lock", async () => {
    await startHub();
    await stopHub();
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const inside = new Promise<void>((r) => (entered = r));
    const slow = wrapped({
      backup: async (req, real) => {
        entered();
        await gate;
        return real(req);
      },
    });
    hub = await buildHub(config, { devAuth: true, version: "0.1.0-test", log: () => {}, backupEngine: () => slow });
    const run = hub.backup!.backupNow("manual");
    await inside;
    const closing = hub.close();
    hub = undefined;
    await new Promise((r) => setTimeout(r, 200));
    expect(existsSync(join(stateDir, "data.lock"))).toBe(true);
    release();
    await closing;
    expect((await run).ok).toBe(true);
    expect(existsSync(join(stateDir, "data.lock"))).toBe(false);
    expect(existsSync(join(stateDir, "meta"))).toBe(false);
  });
});

// ---- review 4 of #26 ---------------------------------------------------------

group("review 4 (B1): read-only folders inside the data", () => {
  /** A memory moved into personal/archive, which is then made read-only. */
  async function archived(marker: string): Promise<{ id: string; archive: string }> {
    const id = await writeMemory(`archived ${marker}`, "x");
    const archive = join(dataDir, "memory", "personal", "archive");
    mkdirSync(archive);
    renameSync(memoryFile(marker), join(archive, `${id}.md`));
    await scan();
    chmodSync(archive, 0o555);
    return { id, archive };
  }
  const mode = (p: string) => statSync(p).mode & 0o777;

  it("the restore-proof cleans up after itself, and backups go on", async () => {
    await startHub();
    await archived("4a4a");
    await snap();
    const proof = await postJson("/api/backup/proof", {});
    expect(proof.status).toBe(200);
    expect(await proof.json()).toMatchObject({ outcome: "passed" });
    expect(existsSync(join(stateDir, "proof-scratch"))).toBe(false);
    expect((await snap()).outcome).toBe("ok");
    await stopHub();
    await startHub();
  });

  it("a hub that crashed in a proof starts again and removes the plain text left behind", async () => {
    const left = join(stateDir, "proof-scratch", "memory");
    mkdirSync(left, { recursive: true });
    writeFileSync(join(left, "x.md"), "plain");
    chmodSync(left, 0o555);
    await startHub();
    expect(existsSync(join(stateDir, "proof-scratch"))).toBe(false);
  });

  it("a restore puts read-only folders back with their modes, a folder that is itself a source too, and removes a deleted memory from inside one", async () => {
    await startHub();
    const a = await archived("4b4b");
    chmodSync(join(dataDir, "services"), 0o555);
    const s1 = await snap();
    chmodSync(a.archive, 0o755);
    expect((await api(`/api/memory/${a.id}`, { method: "DELETE" })).status).toBe(200);
    await stopHub();
    const r = await runRestore("restore", s1.snapshotId);
    expect(r.code, r.out).toBe(0);
    expect(r.out).toContain("1 memory(ies) in that backup were deleted later; they stay deleted.");
    expect(grep(join(dataDir, "memory"), "4b4b")).toEqual([]);
    expect(mode(a.archive)).toBe(0o555);
    expect(mode(join(dataDir, "services"))).toBe(0o555);
    expect(readdirSync(stateDir).filter((n) => n.startsWith("restore-"))).toEqual([]);
    await startHub();
    await stopHub();
    chmodSync(a.archive, 0o755);
  });

  it("hard links in a read-only folder become copies, and the folder keeps its mode", async () => {
    await startHub();
    const a = await archived("4c4c");
    await snap();
    const linking = wrapped({
      restore: async (req, real) => {
        const r = await real(req);
        const dir = join(req.target, "memory", "personal", "archive");
        if (existsSync(dir)) {
          chmodSync(dir, 0o755);
          linkSync(join(dir, `${a.id}.md`), join(work, `outside-${Math.random()}`));
          chmodSync(dir, 0o555);
        }
        return r;
      },
    });
    await stopHub();
    const r = await runCommand(["restore"], { engine: () => linking });
    expect(r.code, r.out).toBe(0);
    expect(r.out).toContain("1 hard-linked file(s)");
    expect(mode(a.archive)).toBe(0o555);
  });

  it("--recover and --remove-replaced work, and nothing behind a link is touched", async () => {
    const outside = join(work, "outside");
    mkdirSync(outside);
    writeFileSync(join(outside, "mine.txt"), "mine");
    chmodSync(outside, 0o555);
    await startHub();
    const a = await archived("4d4d");
    await snap();
    chmodSync(a.archive, 0o755);
    symlinkSync(outside, join(a.archive, "link"));
    chmodSync(a.archive, 0o555);
    await stopHub();
    const before = dataTree();
    const { restoreFromBackup } = await import("@nova/core/backup/restore");
    const { hubBackupSources, hubDeletionCarriers } = await import("@nova/core/hub/composition-root/backup");
    const { validateBackupStatus } = await import("@nova/shared/backup-status-validator");
    const crashed = await restoreFromBackup({
      engine,
      sources: hubBackupSources(config),
      stateDir,
      carriers: hubDeletionCarriers(config),
      validateStatus: validateBackupStatus,
      schedule: { backupAt: "03:00", proofAt: "03:30", timeZone: "UTC" },
      crashAt: (step, source) => step === "done" && source === "memory",
    });
    expect(!crashed.ok && crashed.error.message).toBe("simulated crash");
    const lockFile = join(stateDir, "data.lock");
    writeFileSync(lockFile, JSON.stringify({ ...JSON.parse(readFileSync(lockFile, "utf8")), bootId: "another-boot" }));
    const rec = await runCommand([], { recover: true });
    expect(rec.code, rec.out).toBe(0);
    expect(dataTree()).toEqual(before);
    expect(readdirSync(dataDir).filter((n) => /\.(restoring|replaced)-/.test(n))).toEqual([]);

    expect((await runRestore("restore")).code).toBe(0);
    const rr = await runCommand(["remove"], { removeReplaced: true });
    expect(rr.code, rr.out).toBe(0);
    expect(readdirSync(dataDir).filter((n) => n.includes(".replaced-"))).toEqual([]);
    expect(readFileSync(join(outside, "mine.txt"), "utf8")).toBe("mine");
    expect(mode(outside)).toBe(0o555);
  });
});

group("review 4 (B2): a deletion record that cannot be read", () => {
  async function badTombstone(marker: string) {
    await startHub();
    const m = await writeMemory(`deleted ${marker}`, "x");
    const s1 = await snap();
    expect((await api(`/api/memory/${m}`, { method: "DELETE" })).status).toBe(200);
    await stopHub();
    writeFileSync(join(dataDir, "memory", ".tombstones", `${m}@personal.json`), "");
    return { m, s1 };
  }

  for (const how of ["in a newer backup, the disk wiped", "in the folder there now"]) {
    it(`a memory's, ${how}: the memory stays hidden, also after the next backup, and the report says why`, async () => {
      const t = await badTombstone("5a5a");
      if (how.includes("wiped")) {
        await startHub();
        expect((await api(`/api/memory/${t.m}`)).status).toBe(404);
        await snap();
        await stopHub();
        rmSync(dataDir, { recursive: true, force: true });
      }
      const r = await runRestore("restore", t.s1.snapshotId);
      expect(r.code, r.out).toBe(0);
      expect(r.out).toContain("1 memory(ies) in that backup have a deletion record that is gone or cannot be read; they stay hidden");
      expect(r.out).not.toContain("stay deleted");
      expect(lastRestore()).toMatchObject({ unreadableDeletions: 1 });
      await startHub();
      expect((await api(`/api/memory/${t.m}`)).status).toBe(404);
      await snap();
      await stopHub();
      rmSync(dataDir, { recursive: true, force: true });
      expect((await runRestore("restore", t.s1.snapshotId)).code).toBe(0);
      await startHub();
      expect((await api(`/api/memory/${t.m}`)).status).toBe(404);
    });
  }

  /** Runs the restore: refused with the source and the flag named, nothing changed; then, accepted, it says what it could not read. */
  async function refusedThenAccepted(snapshotId: string, source: string) {
    const before = dataTree();
    const no = await runCommand(["restore"], { snapshotId });
    expect(no.code, no.out).toBe(1);
    expect(no.out).toContain(`the ${source} folder there now`);
    expect(no.out).toContain("--accept-unread-newer");
    expect(lastRestore()).toMatchObject({ outcome: "failed", code: "newer-unread" });
    expect(dataTree()).toEqual(before);
    const yes = await runCommand(["restore", "accept"], { snapshotId, acceptUnreadNewer: true });
    expect(yes.code, yes.out).toBe(0);
    expect(yes.out).toContain(`The deletion records in the ${source} folder that was there could not all be read`);
    expect(yes.out).toContain("may have come back");
    expect(yes.out).not.toContain("and from the folders that were there");
    expect(yes.out).not.toContain("Deletions were read from the folders that were there");
    expect(lastRestore()).toMatchObject({ outcome: "ok", code: "newer-unread", unreadFolders: [source] });
  }

  it("devices.json emptied after an unpairing: refused, never claimed to be carried over", async () => {
    await startHub();
    const id = await pairDevice(newTestDevice());
    const s1 = await snap();
    expect((await api(`/api/devices/${id}/unpair`, { method: "POST" })).status).toBe(200);
    await stopHub();
    writeFileSync(join(dataDir, "devices", "devices.json"), "");
    await refusedThenAccepted(s1.snapshotId, "devices");
  });

  it("devices.json that a newer backup holds damaged: that backup counts as not read", async () => {
    await startHub();
    await pairDevice(newTestDevice());
    const s1 = await snap();
    const file = join(dataDir, "devices", "devices.json");
    const good = readFileSync(file);
    writeFileSync(file, "{");
    await snap();
    writeFileSync(file, good);
    await stopHub();
    rmSync(dataDir, { recursive: true, force: true });
    const no = await runCommand(["restore"], { snapshotId: s1.snapshotId });
    expect(no.code).toBe(1);
    expect(no.out).toContain("1 newer backup(s) could not be read (devices.json)");
    expect((await runCommand(["restore", "accept"], { snapshotId: s1.snapshotId, acceptUnreadNewer: true })).code).toBe(0);
  });

  it("a chat journal line that could be a deletion, or a journal that cannot be opened: refused; a torn line of another kind is not", async () => {
    await startHub();
    const { session } = await json<{ session: { id: string } }>(postJson("/api/sessions", { namespace: "personal", project: "general" }));
    await chatTurn(session.id, "hello", "hi");
    const s1 = await snap();
    await stopHub();
    const journal = join(dataDir, "chat", ".journal");
    const shard = (readdirSync(journal, { recursive: true }) as string[]).find((n) => n.endsWith(".jsonl"))!;
    const good = readFileSync(join(journal, shard));
    appendFileSync(join(journal, shard), '{"id":"j-1","seq":9,"role":"owner","kind":"message.appended","ref":{"ki');
    expect((await runRestore("restore", s1.snapshotId)).code).toBe(0);
    writeFileSync(join(journal, shard), Buffer.concat([good, Buffer.from('{"id":"j-2","seq":9,"ro')]));
    await refusedThenAccepted(s1.snapshotId, "chat");
    chmodSync(join(dataDir, "chat", ".journal"), 0o000);
    const no = await runCommand(["restore"], { snapshotId: s1.snapshotId });
    expect(no.code).toBe(1);
    expect(no.out).toContain("the chat folder there now");
    expect((await runCommand(["restore", "accept"], { snapshotId: s1.snapshotId, acceptUnreadNewer: true })).code).toBe(0);
  });

  it("a .tombstones folder that cannot be listed: refused; one that is not there is not", async () => {
    await startHub();
    await writeMemory("x 5d5d", "x");
    const s1 = await snap();
    await stopHub();
    rmSync(join(dataDir, "memory", ".tombstones"), { recursive: true, force: true });
    expect((await runRestore("restore", s1.snapshotId)).code).toBe(0);
    mkdirSync(join(dataDir, "memory", ".tombstones"), { recursive: true });
    chmodSync(join(dataDir, "memory", ".tombstones"), 0o000);
    const no = await runCommand(["restore"], { snapshotId: s1.snapshotId });
    expect(no.code).toBe(1);
    expect(no.out).toContain("the memory folder there now");
    expect((await runCommand(["restore", "accept"], { snapshotId: s1.snapshotId, acceptUnreadNewer: true })).code).toBe(0);
  });
});

group("review 4 (N2): a journal of steps that cannot be read has a way out", () => {
  it("--recover shows the folders and lets go only when each is in place and the owner types clear", async () => {
    await startHub();
    await writeMemory("only copy 6a6a", "x");
    await stopHub();
    const marker = join(stateDir, "restore-in-progress.json");
    writeFileSync(marker, "{ torn");
    const kept = join(dataDir, "memory.replaced-2026-12-06T10-00-00-000Z");
    renameSync(join(dataDir, "memory"), kept);
    // The memory folder is not in place: the only copy is beside it, so nothing is let go of.
    const no = await runCommand(["clear"], { recover: true });
    expect(no.code).toBe(1);
    expect(no.out).toContain(kept);
    expect(existsSync(marker)).toBe(true);
    renameSync(kept, join(dataDir, "memory"));
    expect((await runCommand([""], { recover: true })).code).toBe(1);
    expect(existsSync(marker)).toBe(true);
    const yes = await runCommand(["clear"], { recover: true });
    expect(yes.code, yes.out).toBe(0);
    expect(existsSync(marker)).toBe(false);
    await startHub();
    expect(grep(join(dataDir, "memory"), "6a6a").length).toBeGreaterThan(0);
  });
});

// ---- review 5 of #26 ---------------------------------------------------------

const probe = spawnSync("unshare", ["-Urm", "sh", "-c", 'd=$(mktemp -d) && mount --bind "$d" "$d"; s=$?; umount "$d" 2>/dev/null; rmdir "$d"; exit $s'], { encoding: "utf8" });
const noMounts = probe.status === 0 ? "" : ` [skipped where user namespaces cannot mount: ${(probe.stderr || String(probe.error)).trim().split("\n")[0]}]`;
if (noMounts) console.warn(`backup-restore.test.ts: the real bind mount tests did not run${noMounts}`); // the default reporter names no skipped test

group(`review 5 (B1): real bind mounts${noMounts}`, () => {
  /** Runs the restore command with `from` bind-mounted on `on`, in a user and mount namespace of its own. */
  function withMount(from: string, on: string, mode: string, typed: string[]): { out: string; code: number | null } {
    writeFileSync(join(work, "child.json"), JSON.stringify(config));
    const child = join(import.meta.dirname, "../fixtures/restore-child.ts");
    const r = spawnSync("unshare", ["-Urm", "sh", "-c", 'mount --bind "$1" "$2" && shift 2 && exec "$@"', "sh", from, on, process.execPath, child, join(work, "child.json"), mode], { input: typed.map((t) => `${t}\n`).join(""), encoding: "utf8" });
    return { out: r.stdout + r.stderr, code: r.status };
  }
  async function backedUp() {
    await startHub();
    await writeMemory("kept 5b5b", "x");
    const s = await snap();
    await stopHub();
    const mine = join(work, "my notes");
    mkdirSync(join(mine, "sub"), { recursive: true });
    writeFileSync(join(mine, "precious.txt"), "precious");
    chmodSync(join(mine, "sub"), 0o555);
    const safe = () => {
      expect(readFileSync(join(mine, "precious.txt"), "utf8")).toBe("precious");
      expect(statSync(join(mine, "sub")).mode & 0o777).toBe(0o555);
    };
    return { s, mine, safe };
  }

  it.skipIf(noMounts !== "")("a restore refuses a data folder with a folder mounted inside it, before it asks, and moves nothing", async () => {
    const { mine, safe } = await backedUp();
    const on = join(dataDir, "memory", "personal", "notes here");
    mkdirSync(on);
    const r = withMount(mine, on, "restore", ["restore"]);
    expect(r.code, r.out).toBe(1);
    expect(r.out).toContain(`the memory folder has something mounted inside it (${on})`);
    expect(r.out).not.toContain("Type the word");
    expect(readdirSync(dataDir).filter((n) => /\.(restoring|replaced)-/.test(n))).toEqual([]);
    safe();
    rmSync(on, { recursive: true });
    expect((await runRestore("restore")).code).toBe(0);
  });

  it.skipIf(noMounts !== "")("--remove-replaced leaves a folder that has one inside it (made before this check), says so, and removes the others", async () => {
    const { mine, safe } = await backedUp();
    expect((await runRestore("restore")).code).toBe(0);
    const memory = join(dataDir, readdirSync(dataDir).find((n) => n.startsWith("memory.replaced-"))!);
    const on = join(memory, "personal", "notes here");
    mkdirSync(on);
    const r = withMount(mine, on, "remove-replaced", ["remove"]);
    safe();
    expect(r.code, r.out).toBe(1);
    expect(r.out).toContain(`mounted inside it (${on})`);
    expect(r.out).not.toContain("part of it may be gone");
    expect(readdirSync(dataDir).filter((n) => n.includes(".replaced-"))).toEqual([memory.slice(dataDir.length + 1)]);
    expect(grep(memory, "5b5b")).toHaveLength(1);
    expect((await runCommand(["remove"], { removeReplaced: true })).code).toBe(0);
    expect(existsSync(memory)).toBe(false);
  });

  it.skipIf(noMounts !== "")("the leftovers of a crash are not removed through one either", async () => {
    const { mine, safe } = await backedUp();
    for (const on of [join(dataDir, ".memory.restoring-2026-12-06T10-00-00-000Z", "notes"), join(stateDir, "restore-0011", "staging")]) {
      mkdirSync(on, { recursive: true });
      const r = withMount(mine, on, "recover", []);
      expect(r.out).toContain("could not be removed");
      safe();
    }
  });
});

group("review 5: a chat journal emptied, and what --accept-unread-newer waives", () => {
  it("1, 4: refused; the flag lists exactly what cannot be read and goes on only when the owner types accept", async () => {
    await startHub();
    const { session } = await json<{ session: { id: string } }>(postJson("/api/sessions", { namespace: "personal", project: "general" }));
    await chatTurn(session.id, "secret 1j1j", "hi");
    const s1 = await snap();
    const secret = (await messagesOf(session.id)).find((m) => m.text.includes("1j1j"))!;
    expect((await api(`/api/sessions/${session.id}/messages/${secret.id}`, { method: "DELETE" })).status).toBe(200);
    const journal = join(dataDir, "chat", ".journal");
    for (const n of readdirSync(journal, { recursive: true }) as string[]) if (n.endsWith(".jsonl")) writeFileSync(join(journal, n), "");
    const s2 = await snap();
    await stopHub();
    expect((await runRestore("restore", s1.snapshotId)).out).toContain("deletion records in the chat folder there now cannot be read (.journal)");

    const before = dataTree();
    const no = await runCommand(["restore", "yes"], { snapshotId: s1.snapshotId, acceptUnreadNewer: true });
    expect(no.code).toBe(1);
    expect(no.out).toContain(`(${s2.snapshotId}): chat/.journal`);
    expect(no.out).toContain("the chat folder there now: .journal");
    expect(no.out).not.toMatch(/(memory|devices) folder there now:/);
    expect(dataTree()).toEqual(before);
    expect(readdirSync(stateDir).filter((n) => n.startsWith("restore-"))).toEqual([]);
    const yes = await runCommand(["restore", "accept"], { snapshotId: s1.snapshotId, acceptUnreadNewer: true });
    expect(yes.code, yes.out).toBe(0);
    // With nothing to waive, nothing is asked.
    const again = await runCommand(["restore"], { acceptUnreadNewer: true });
    expect(again.code, again.out).toBe(0);
    expect(again.out).not.toContain('"accept"');
  });

  it("4: a line torn by a crash keeps its kind unless it is torn near its start", async () => {
    await startHub();
    const { session } = await json<{ session: { id: string } }>(postJson("/api/sessions", { namespace: "personal", project: "general" }));
    await chatTurn(session.id, "hello", "hi");
    const s1 = await snap();
    await stopHub();
    const journal = join(dataDir, "chat", ".journal");
    const shard = join(journal, (readdirSync(journal, { recursive: true }) as string[]).find((n) => n.endsWith(".jsonl"))!);
    const good = readFileSync(shard, "utf8");
    appendFileSync(shard, good.split("\n")[0]!.slice(0, 80));
    const r = await runRestore("restore", s1.snapshotId);
    expect(r.code, r.out).toBe(0);
  });
});

// ---- review 6 of #26 ---------------------------------------------------------

group("review 6 (B1): the backup repository is gone, on a real hub", () => {
  type Health = { status: string; components: Record<string, { status: string; message?: string }> };
  const backupHealth = async () => (await json<Health>(api("/health"))).components["backup"]!;
  type Api = { status: { snapshots: number; repository: { state: string } }; health: { status: string; message?: string }; snapshots: unknown[] };
  const fileStatus = () => (JSON.parse(readFileSync(join(stateDir, "backup-status.json"), "utf8")) as Api["status"]);

  async function history() {
    await startHub();
    await writeMemory("kept 6a6a", "x");
    await snap();
    const s = await snap();
    expect(await json(postJson("/api/backup/proof", {}))).toMatchObject({ outcome: "passed" });
    await stopHub();
    renameSync(repoDir, `${repoDir}-away`);
    return s;
  }

  it("no new one is made; /health, the API and the status file say so; it works again once the disk is back", async () => {
    await history();
    await startHub();
    const a = await json<Api>(api("/api/backup"));
    const h = await backupHealth();
    expect(h).toMatchObject({ status: "degraded", message: expect.stringContaining("is the backup disk connected?") });
    expect(a).toMatchObject({ status: { repository: { state: "missing" } }, health: { status: "degraded", message: h.message }, snapshots: [] });
    expect(fileStatus().repository.state).toBe("missing");
    const run = await postJson("/api/backup/run", {});
    expect(run.status).toBe(503);
    expect(await postJson("/api/backup/proof", {}).then((r) => r.json())).toMatchObject({ outcome: "failed", code: "repository-missing" });
    expect(`${JSON.stringify([a, h])}${await run.text()}`).not.toContain(repoDir);
    expect(existsSync(repoDir)).toBe(false);
    await stopHub();
    for (const o of [{ list: true }, {}]) {
      const r = await runCommand(["restore"], o);
      expect(r.code).toBe(1);
      expect(r.out).toContain("backup disk connected");
    }
    expect(existsSync(repoDir)).toBe(false);
    await startHub();
    renameSync(`${repoDir}-away`, repoDir);
    expect(await json<Api>(api("/api/backup"))).toMatchObject({ status: { repository: { state: "ready" }, snapshots: 2 } });
    expect((await snap()).outcome).toBe("ok");
    expect(fileStatus()).toMatchObject({ repository: { state: "ready" }, snapshots: 3 });
  });

  it("--use-repository starts over only after the typed word; then nothing looks backed up until it is", async () => {
    await history();
    await startHub();
    const running = await runCommand(["new"], { useRepository: true });
    expect(running.out).toContain("The hub is running");
    await stopHub();
    const no = await runCommand([""], { useRepository: true });
    expect(no.code).toBe(1);
    expect(no.out).toContain("is the backup disk connected?");
    expect(existsSync(repoDir)).toBe(false);
    const yes = await runCommand(["new"], { useRepository: true });
    expect(yes.code, yes.out).toBe(0);
    expect(existsSync(repoDir)).toBe(true);
    await startHub();
    expect(await backupHealth()).toMatchObject({ status: "degraded", message: expect.stringContaining("no backup has been made yet") });
    expect((await snap()).outcome).toBe("ok");
    expect((await backupHealth()).status).toBe("healthy");
    await stopHub();
    // The old disk is back: another repository than the one in use now. It can be taken up again.
    rmSync(repoDir, { recursive: true });
    renameSync(`${repoDir}-away`, repoDir);
    const back = await runCommand(["use"], { useRepository: true });
    expect(back.code, back.out).toBe(0);
    expect(back.out).toContain("holds 2 backup(s)");
    await startHub();
    expect(await json<Api>(api("/api/backup"))).toMatchObject({ status: { repository: { state: "ready" }, snapshots: 2 } });
    await stopHub();
    const same = await runCommand([], { useRepository: true });
    expect(same.code).toBe(0);
    expect(same.out).toContain("already");
  });

  it("a restore from a repository that lost its newest backups says so before it asks", async () => {
    await startHub();
    await writeMemory("kept 6b6b", "x");
    await snap();
    const s2 = await snap();
    await stopHub();
    rmSync(join(repoDir, "snapshots", RESTIC ? s2.snapshotId : `${s2.snapshotId}.snap`));
    const r = await runCommand([""], {});
    expect(r.out).toMatch(/no longer holds the newest backups[\s\S]*Type the word "restore"/);
  });

  it("a hub restored on a wiped machine remembers the repository: gone later, no new one is made", async () => {
    await startHub();
    await writeMemory("kept 6c6c", "x");
    await snap();
    await stopHub();
    wipeAll();
    expect((await runRestore("restore")).code).toBe(0);
    renameSync(repoDir, `${repoDir}-away`);
    await startHub();
    expect((await backupHealth()).status).toBe("degraded");
    expect(existsSync(repoDir)).toBe(false);
  });
  const wipeAll = () => [dataDir, stateDir].forEach((d) => rmSync(d, { recursive: true, force: true }));
});

group("review 6: what a restore says and survives", () => {
  it("N4: the runs that carry on are counted before the owner confirms", async () => {
    await startHub();
    await writeMemory("x", "x");
    await stopHub();
    const runs = join(dataDir, "agents", "runs");
    mkdirSync(runs, { recursive: true });
    const put = (id: string, status: string, pauseReason?: string) => writeFileSync(join(runs, `${id}.json`), JSON.stringify({ format: 1, run: { id, status, ...(pauseReason ? { pauseReason } : {}) } }));
    put("r1", "running");
    put("r2", "queued");
    put("r3", "paused", "preempted");
    put("r4", "paused", "paced");
    put("r5", "paused", "owner");
    put("r6", "parked");
    put("r7", "succeeded");
    expect((await engine.backup({ sources: ["memory", "chat", "agents", "devices", "services"].map((name) => ({ name, path: name === "memory" ? config.memory.root : name === "chat" ? config.chat.root : join(dataDir, name) })) })).ok).toBe(true);
    const r = await runCommand([""], {});
    expect(r.out).toMatch(/4 background run\(s\) that were not finished in that backup carry on[\s\S]*Type the word "restore"/);
    expect(readdirSync(stateDir).filter((n) => n.startsWith("restore-"))).toEqual([]);
    const broken = wrapped({ restore: async (req, real) => (req.paths ? err(new NovaUnavailableError("x")) : real(req)) });
    expect((await runCommand([""], { engine: () => broken })).out).toMatch(/could not be counted[\s\S]*Type the word "restore"/);
  });

  it("N5: a data folder that cannot be looked into is an error in plain words, not a stack trace", async () => {
    await startHub();
    await writeMemory("x", "x");
    const s = await snap();
    await stopHub();
    // Looked into fine until the deletions are carried.
    const locked = wrapped({
      restore: async (req, real) => {
        const r = await real(req);
        if (!req.paths) chmodSync(dataDir, 0o600);
        return r;
      },
    });
    try {
      const r = await runCommand(["restore", "accept"], { snapshotId: s.snapshotId, engine: () => locked, acceptUnreadNewer: true });
      expect(r.code).toBe(1);
      expect(r.out).toMatch(/Restore failed \(unavailable\).*eacces/);
    } finally {
      chmodSync(dataDir, 0o700);
    }
    expect(existsSync(join(stateDir, "restore-in-progress.json"))).toBe(false);
  });
});
