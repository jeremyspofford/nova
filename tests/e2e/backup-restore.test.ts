// The wipe-and-restore proof (Phase 1 item 5; MVP exit test: "a full
// wipe-and-restore has been demonstrated"). A real hub is filled (memory with
// a deleted memory, chat with a deleted message, a finished background run,
// a paired device), backed up through the owner API, its data folder is
// removed completely, the restore command puts it back, and the hub starts
// again on it: every file is back byte for byte, the deleted memory and
// message stay deleted, the journals are intact, and the device's key still
// works. Then the same with an OLDER snapshot: deletions made after it win.
//
// The engine is the test-only reference repository
// (tests/contract/backup/reference-repo.ts), which passes the backup contract
// suite; the real engine (restic, adapters/backup-restic/) is Track B's and
// must pass the same suite.

import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { DeviceRequest } from "@nova/contracts/ports/device-registry.port";
import type { LlmProviderPort } from "@nova/contracts/ports/llm-provider.port";
import { buildHub, type Hub } from "@nova/core/hub/composition-root/build";
import { parseHubConfig, type HubConfig } from "@nova/core/hub/composition-root/config";
import { restoreCommand } from "@nova/core/hub/composition-root/restore-command";
import { countFilesWorker } from "@nova/core/hub/composition-root/count-files-worker.dev";
import { referenceFixture, type ReferenceBackupRepo } from "../contract/backup/reference-repo.ts";
import { readTree } from "../contract/backup/suite.ts";
import { newTestDevice, report, signedRequest, type TestDevice } from "../contract/device-registry/suite.ts";
import { ReferenceOpenAiClient } from "../contract/llm-provider/reference-client.ts";
import { ScriptedUpstream, UPSTREAM_KEY } from "../contract/llm-provider/scripted-upstream.ts";

let work: string;
let dataDir: string;
let stateDir: string;
let config: HubConfig;
let engine: ReferenceBackupRepo;
let repoDir: string;
let hub: Hub | undefined;
let upstream: ScriptedUpstream;

const devConfig = JSON.parse(readFileSync(join(import.meta.dirname, "../../core/hub/composition-root/hub.dev.json"), "utf8")) as Record<string, unknown>;

beforeEach(async () => {
  work = mkdtempSync(join(tmpdir(), "nova-wipe-restore-"));
  dataDir = join(work, "hub");
  stateDir = join(work, "backup-state");
  const f = await referenceFixture();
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
  upstream = await ScriptedUpstream.start([{ id: "qwen3-14b", owned_by: "ollama" }]);
});

afterEach(async () => {
  await hub?.close();
  hub = undefined;
  await upstream.close();
  rmSync(work, { recursive: true, force: true });
});

async function startHub(): Promise<Hub> {
  const client = new ReferenceOpenAiClient({ baseUrl: upstream.url, apiKey: UPSTREAM_KEY, localModels: ["qwen3-14b"] });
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

describe("wipe and restore (the MVP exit test, proven by test)", () => {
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
    const objects = join(repoDir, "objects");
    const largest = readdirSync(objects).map((n) => join(objects, n)).sort((x, y) => statSync(y).size - statSync(x).size)[0]!;
    const bytes = readFileSync(largest);
    const at = bytes.length >> 1;
    bytes[at] = bytes[at]! ^ 0xff;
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

describe("review 1: deletions carried by a restore last (B1, B2)", () => {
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

describe("review 1: one lock for the hub and a restore (B3)", () => {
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

describe("review 1: a snapshot holding a link is refused (non-blocking 1)", () => {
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

describe("review 1: a new machine (non-blocking 3)", () => {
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

describe("review 1: an interrupted restore (non-blocking 2)", () => {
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
