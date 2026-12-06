// core/backup pieces on their own: the schedule, the manifest's unstable
// files, the backup settings' checks, the status file's schema, the
// after-delete backup and one-operation-at-a-time.

import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { validateBackupStatus } from "@nova/shared/backup-status-validator";
import { buildManifest, checkTree, pathKey, unstablePaths } from "@nova/core/backup/manifest";
import { nextDailyAt } from "@nova/core/backup/schedule";
import { BackupService } from "@nova/core/backup/service";
import { mountPointsIn, unrestorable } from "@nova/core/backup/folders";
import { acquireDataLock, clearDataLock, inspectDataLock, lockIdentity } from "@nova/core/backup/lock";
import { checkStagedTree, putBackRestoredFile } from "@nova/core/backup/restore";
import { backupSettingProblems } from "@nova/core/hub/composition-root/backup";
import { parseHubConfig } from "@nova/core/hub/composition-root/config";
import { referenceFixture } from "../contract/backup/reference-repo.ts";
import { err } from "@nova/contracts/errors/result";
import { NovaUnavailableError } from "@nova/contracts/errors/errors";
import type { BackupPort } from "@nova/contracts/ports/backup.port";

let work: string;
beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), "nova-backup-core-"));
});
afterEach(() => rmSync(work, { recursive: true, force: true }));

describe("nextDailyAt", () => {
  it("is later today when the time has not passed, tomorrow when it has", () => {
    const now = new Date("2026-12-06T07:00:00Z"); // 02:00 in New York
    expect(nextDailyAt(now, "03:00", "America/New_York").toISOString()).toBe("2026-12-06T08:00:00.000Z");
    expect(nextDailyAt(now, "01:30", "America/New_York").toISOString()).toBe("2026-12-07T06:30:00.000Z");
    expect(nextDailyAt(new Date("2026-12-06T08:00:00Z"), "03:00", "America/New_York").toISOString()).toBe("2026-12-07T08:00:00.000Z");
  });

  it("follows daylight saving time", () => {
    // 2027-03-14: New York moves from UTC-5 to UTC-4 at 02:00.
    expect(nextDailyAt(new Date("2027-03-13T12:00:00Z"), "03:00", "America/New_York").toISOString()).toBe("2027-03-14T07:00:00.000Z");
    expect(nextDailyAt(new Date("2027-03-14T12:00:00Z"), "03:00", "America/New_York").toISOString()).toBe("2027-03-15T07:00:00.000Z");
    expect(nextDailyAt(new Date("2026-12-06T00:00:00Z"), "03:00", "UTC").toISOString()).toBe("2026-12-06T03:00:00.000Z");
  });

  it("refuses a time that is not HH:MM", () => {
    expect(() => nextDailyAt(new Date(), "3am", "UTC")).toThrow();
  });
});

describe("the manifest", () => {
  it("records files, folders and links, and finds what changed between two passes", async () => {
    const src = join(work, "src");
    mkdirSync(join(src, "a"), { recursive: true });
    writeFileSync(join(src, "a", "x.md"), "one");
    writeFileSync(join(src, "j.jsonl"), "line 1\n");
    mkdirSync(join(src, ".tmp"));
    writeFileSync(join(src, ".tmp", "t"), "temp");
    const sources = [{ name: "memory", path: src, exclude: [".tmp"] }];
    const one = await buildManifest(sources);
    expect(one.map((e) => e.path)).toEqual(["memory", "memory/a", "memory/a/x.md", "memory/j.jsonl"]);
    writeFileSync(join(src, "j.jsonl"), "line 1\nline 2\n");
    writeFileSync(join(src, "new.md"), "new");
    const two = await buildManifest(sources);
    expect(unstablePaths(one, two)).toEqual(["memory/j.jsonl", "memory/new.md"]);
  });

  it("a restored tree is checked byte for byte and by mode; unstable paths are skipped", async () => {
    const src = join(work, "src");
    mkdirSync(src);
    writeFileSync(join(src, "k.json"), "key", { mode: 0o600 });
    chmodSync(join(src, "k.json"), 0o600);
    writeFileSync(join(src, "m.md"), "memory");
    const entries = await buildManifest([{ name: "devices", path: src }]);
    const restored = join(work, "restored");
    mkdirSync(join(restored, "devices"), { recursive: true });
    chmodSync(join(restored, "devices"), entries[0]!.mode!);
    writeFileSync(join(restored, "devices", "k.json"), "key");
    chmodSync(join(restored, "devices", "k.json"), 0o644); // mode lost
    writeFileSync(join(restored, "devices", "m.md"), "memorY"); // a byte changed
    const c = await checkTree(restored, entries, new Set());
    expect(c).toMatchObject({ checked: 2, mismatched: 2, missing: 0 });
    const skipped = await checkTree(restored, entries, new Set([pathKey("devices/m.md"), pathKey("devices/k.json")]));
    expect(skipped).toMatchObject({ checked: 0, mismatched: 0, skipped: 2 });
  });
});

describe("backup settings", () => {
  const configWith = (backup: Record<string, unknown>) => parseHubConfig({ dataDir: join(work, "hub"), backup }, work);

  it("defaults: nightly at 03:00, proof at 03:30, keep last 5 + 7 daily + 4 weekly + 12 monthly, back up a minute after a deletion, state next to the data", () => {
    const c = configWith({ repository: "/srv/backup", passwordFile: "key", timeZone: "UTC" });
    expect(c.backup).toEqual({
      repository: "/srv/backup",
      passwordFile: join(work, "key"),
      stateDir: join(work, "hub-backup"),
      backupAt: "03:00",
      proofAt: "03:30",
      timeZone: "UTC",
      keep: { last: 5, daily: 7, weekly: 4, monthly: 12 },
      afterDeleteMs: 60_000,
    });
  });

  it("refuses what is missing or wrong, without echoing the repository", () => {
    expect(() => configWith({})).toThrow(/backup.repository is required[\s\S]*backup.passwordFile is required/);
    expect(() => configWith({ repository: "rest:https://user:s3cr3t@host/", passwordFile: "k", backupAt: "3am", keep: { yearly: 1 }, extra: 1 })).toThrow(/backup.extra[\s\S]*backupAt must be a time of day[\s\S]*backup.keep.yearly/);
    try {
      configWith({ repository: "rest:https://user:s3cr3t@host/", passwordFile: "k", backupAt: "3am" });
    } catch (e) {
      expect(String(e)).not.toContain("s3cr3t");
    }
  });

  it("the key file must be private and outside everything backed up", () => {
    const key = join(work, "key");
    writeFileSync(key, "k\n", { mode: 0o644 });
    chmodSync(key, 0o644);
    expect(backupSettingProblems(configWith({ repository: "r", passwordFile: key }))).toEqual(["backup.passwordFile can be read by group or others: chmod 600 it"]);
    chmodSync(key, 0o600);
    expect(backupSettingProblems(configWith({ repository: "r", passwordFile: key }))).toEqual([]);
    mkdirSync(join(work, "hub", "memory"), { recursive: true });
    const inside = join(work, "hub", "memory", "key");
    writeFileSync(inside, "k\n", { mode: 0o600 });
    expect(backupSettingProblems(configWith({ repository: "r", passwordFile: inside }))).toEqual(['backup.passwordFile is inside the backed-up "memory" folder']);
    expect(backupSettingProblems(configWith({ repository: "r", passwordFile: join(work, "nope") }))).toEqual(["backup.passwordFile does not exist or cannot be checked"]);
    expect(backupSettingProblems(configWith({ repository: "r", passwordFile: key, stateDir: join(work, "hub", "chat", "state") }))).toEqual(['backup.stateDir is inside the backed-up "chat" folder']);
  });
});

describe("the data lock (one holder: the hub or a restore)", () => {
  const dir = () => join(work, "state");

  it("is taken with exclusive create: a second taker is refused while the first holds it; released by its holder only", () => {
    const a = acquireDataLock(dir(), "hub");
    expect(a.ok).toBe(true);
    const b = acquireDataLock(dir(), "restore");
    expect(b).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(!b.ok && b.error.message).toMatch(/the hub is running/);
    if (a.ok) a.value.release();
    if (a.ok) a.value.release(); // twice is fine
    const c = acquireDataLock(dir(), "restore");
    expect(c.ok).toBe(true);
    // Another holder's lock is not released by an old handle.
    if (a.ok) a.value.release();
    expect(acquireDataLock(dir(), "hub")).toMatchObject({ ok: false, error: { message: expect.stringMatching(/a restore is running/) } });
    if (c.ok) c.value.release();
  });

  it("a lock whose hub is provably dead (another boot, or no such process) is taken over and said so", () => {
    const logs: string[] = [];
    mkdirSync(dir(), { recursive: true });
    writeFileSync(join(dir(), "data.lock"), JSON.stringify({ holder: "hub", pid: process.pid, token: "t1", startedAt: new Date().toISOString(), ...lockIdentity(), bootId: "another-boot" }));
    const a = acquireDataLock(dir(), "hub", (l) => logs.push(l));
    expect(a.ok).toBe(true);
    expect(logs.join("\n")).toMatch(/left by a hub .* not running .*machine restarted/);
    if (a.ok) a.value.release();
    writeFileSync(join(dir(), "data.lock"), JSON.stringify({ holder: "hub", pid: 2 ** 22 + 12345, token: "t2", startedAt: new Date().toISOString(), ...lockIdentity() }));
    const b = acquireDataLock(dir(), "restore", (l) => logs.push(l));
    expect(b.ok).toBe(true);
    if (b.ok) b.value.release();
  });

  it("a lock left by a dead restore stops the hub and names the way out; a live holder is never taken over", () => {
    mkdirSync(dir(), { recursive: true });
    writeFileSync(join(dir(), "data.lock"), JSON.stringify({ holder: "restore", pid: 2 ** 22 + 12345, token: "t3", startedAt: new Date().toISOString(), ...lockIdentity() }));
    writeFileSync(join(dir(), "restore-in-progress.json"), "{}"); // it had begun to move folders
    expect(acquireDataLock(dir(), "hub")).toMatchObject({ ok: false, error: { message: expect.stringMatching(/npm run hub:restore -- --recover/) } });
    // One that died before it moved anything (no journal of steps) has nothing to put back: taken over like a dead hub's.
    rmSync(join(dir(), "restore-in-progress.json"));
    const t = acquireDataLock(dir(), "hub");
    expect(t.ok).toBe(true);
    if (t.ok) t.value.release();
    writeFileSync(join(dir(), "data.lock"), JSON.stringify({ holder: "hub", pid: process.pid, token: "t4", startedAt: new Date().toISOString(), ...lockIdentity() }));
    const r = acquireDataLock(dir(), "restore");
    expect(r).toMatchObject({ ok: false, error: { message: expect.stringMatching(/--clear-lock/) } });
    expect(inspectDataLock(dir())).toMatchObject({ kind: "held", alive: "yes" });
  });

  it("clearDataLock removes a lock whose holder is dead, never a live one", () => {
    mkdirSync(dir(), { recursive: true });
    writeFileSync(join(dir(), "data.lock"), JSON.stringify({ holder: "hub", pid: process.pid, token: "t5", startedAt: new Date().toISOString(), ...lockIdentity() }));
    expect(clearDataLock(dir())).toMatchObject({ ok: false });
    writeFileSync(join(dir(), "data.lock"), JSON.stringify({ holder: "hub", pid: 2 ** 22 + 12345, token: "t6", startedAt: new Date().toISOString(), ...lockIdentity() }));
    expect(clearDataLock(dir())).toMatchObject({ ok: true });
    expect(inspectDataLock(dir())).toEqual({ kind: "free" });
  });
});

describe("the staged tree check", () => {
  it("refuses a symbolic link, a hard link and a special file; a plain tree passes", async () => {
    const t = join(work, "staged");
    mkdirSync(join(t, "memory", "a"), { recursive: true });
    writeFileSync(join(t, "memory", "a", "x.md"), "x");
    expect(await checkStagedTree(t)).toEqual({ ok: true });
    symlinkSync("/etc", join(t, "memory", "a", "l"));
    expect(await checkStagedTree(t)).toMatchObject({ ok: false, problem: "symbolic link" });
    rmSync(join(t, "memory", "a", "l"));
    linkSync(join(t, "memory", "a", "x.md"), join(t, "memory", "a", "y.md"));
    expect(await checkStagedTree(t)).toMatchObject({ ok: false, problem: "hard link" });
    rmSync(join(t, "memory", "a", "y.md"));
    execFileSync("mkfifo", [join(t, "memory", "fifo")]);
    expect(await checkStagedTree(t)).toMatchObject({ ok: false, problem: "special file" });
  });
});

describe("BackupService", () => {
  async function service(afterDeleteMs = 0) {
    const f = await referenceFixture();
    const src = join(work, "memory");
    mkdirSync(src, { recursive: true });
    writeFileSync(join(src, "a.md"), "a");
    const s = new BackupService({
      engine: f.port,
      sources: () => [{ name: "memory", path: src }],
      stateDir: join(work, "state"),
      schedule: { backupAt: "03:00", proofAt: "03:30", timeZone: "UTC" },
      afterDeleteMs,
      validateStatus: validateBackupStatus,
    });
    await s.start();
    return { s, f };
  }

  it("one operation at a time: a second backup while one runs is a conflict", async () => {
    const { s } = await service();
    const [a, b] = await Promise.all([s.backupNow("manual"), s.backupNow("manual")]);
    expect([a.ok, b.ok].sort()).toEqual([false, true]);
    expect((a.ok ? b : a).ok === false && (a.ok ? b : a)).toMatchObject({ error: { code: "conflict" } });
    s.close();
  });

  it("a deletion is followed by a backup, one for a burst", async () => {
    const { s } = await service(30);
    s.noteDeletion();
    s.noteDeletion();
    s.noteDeletion();
    await new Promise((r) => setTimeout(r, 300));
    const list = await s.snapshots();
    expect(list.ok && list.value.map((x) => x.tags)).toEqual([["after-delete"]]);
    expect(s.status().lastBackup).toMatchObject({ outcome: "ok", trigger: "after-delete" });
    s.close();
  });

  it("the status file fits its schema, names no path, and says when the next runs are", async () => {
    const { s } = await service();
    expect((await s.backupNow("manual")).ok).toBe(true);
    expect((await s.proofNow()).ok).toBe(true);
    const text = readFileSync(join(work, "state", "backup-status.json"), "utf8");
    const parsed = validateBackupStatus(JSON.parse(text));
    expect(parsed.ok).toBe(true);
    expect(text).not.toContain(work);
    expect(parsed.ok && parsed.value).toMatchObject({ engine: "ready", snapshots: 1, lastProof: { outcome: "passed", checkedFiles: 1 } });
    expect(parsed.ok && Date.parse(parsed.value.nextBackupAt!)).toBeGreaterThan(Date.now());
    s.close();
  });

  it("health flags a stale restore-proof and the snapshots made since the last proof passed", async () => {
    let now = new Date("2026-12-06T12:00:00Z");
    const f = await referenceFixture();
    const src = join(work, "memory");
    mkdirSync(src, { recursive: true });
    writeFileSync(join(src, "a.md"), "a");
    const s = new BackupService({
      engine: f.port,
      sources: () => [{ name: "memory", path: src }],
      stateDir: join(work, "state"),
      schedule: { backupAt: "03:00", proofAt: "03:30", timeZone: "UTC" },
      validateStatus: validateBackupStatus,
      now: () => now,
    });
    await s.start();
    expect((await s.backupNow("manual")).ok).toBe(true);
    expect(await s.proofNow()).toMatchObject({ ok: true, value: { outcome: "passed" } });
    expect(await s.health()).toMatchObject({ status: "healthy" });
    now = new Date("2026-12-07T01:00:00Z");
    expect((await s.backupNow("manual")).ok).toBe(true);
    expect((await s.backupNow("after-delete")).ok).toBe(true);
    expect(s.status()).toMatchObject({ unprovenSnapshots: 2, provenSnapshot: { provenAt: "2026-12-06T12:00:00.000Z" } });
    expect(await s.health()).toMatchObject({ status: "healthy", message: expect.stringContaining("2 newer snapshot(s) not proven yet") });
    now = new Date("2026-12-08T13:00:00Z"); // 49 hours after the last passed proof
    expect((await s.backupNow("scheduled")).ok).toBe(true);
    expect(await s.health()).toMatchObject({ status: "degraded", message: expect.stringContaining("no restore-proof has passed for 49 hours") });
    expect(Date.parse(s.status().proofStaleAt!)).toBe(Date.parse("2026-12-08T12:00:00Z"));
    s.close();
  });

  it("health and the status file report replaced folders, with their age, and say deletion does not reach them", async () => {
    const { s } = await service();
    expect((await s.backupNow("manual")).ok).toBe(true);
    expect((await s.proofNow()).ok).toBe(true);
    mkdirSync(join(work, "memory.replaced-2026-12-01T10-00-00-000Z"));
    const h = await s.health();
    expect(h.message).toMatch(/1 folder\(s\) replaced by a restore are kept \(the oldest since 2026-12-01\); deleting a memory or a message does not reach them: npm run hub:restore -- --remove-replaced/);
    expect(s.status().replacedFolders).toEqual([{ source: "memory", since: "2026-12-01T10:00:00.000Z" }]);
    s.close();
  });

  it("a symbolic link in a backed-up folder is counted and makes health degraded (a restore refuses it)", async () => {
    const { s } = await service();
    symlinkSync("/etc", join(work, "memory", "l"));
    expect(await s.backupNow("manual")).toMatchObject({ ok: true, value: { links: 1 } });
    expect(await s.health()).toMatchObject({ status: "degraded", message: expect.stringContaining("1 symbolic link(s)") });
    s.close();
  });

  it("an engine's error reaches the API as a fixed message and its code, never the engine's words", async () => {
    const f = await referenceFixture();
    const src = join(work, "memory");
    mkdirSync(src, { recursive: true });
    const leaky = { ...f.port, init: () => f.port.init(), snapshots: () => f.port.snapshots(), backup: async () => err(new NovaUnavailableError(`cannot reach sftp://user:pw@host${f.repoDir}`)) } as unknown as BackupPort;
    const s = new BackupService({ engine: leaky, sources: () => [{ name: "memory", path: src }], stateDir: join(work, "state"), schedule: { backupAt: "03:00", proofAt: "03:30", timeZone: "UTC" }, validateStatus: validateBackupStatus });
    await s.start();
    const r = await s.backupNow("manual");
    expect(r).toMatchObject({ ok: false, error: { code: "unavailable", message: "the backup repository cannot be reached (unavailable)" } });
    expect(JSON.stringify(!r.ok && r.error.toWire())).not.toContain("pw@");
    s.close();
  });

  it("a proof with no snapshot fails with no-snapshot", async () => {
    const { s } = await service();
    expect(await s.proofNow()).toMatchObject({ ok: true, value: { outcome: "failed", code: "no-snapshot" } });
    expect((await s.health()).status).toBe("degraded");
    s.close();
  });
});

describe("the restore command without what it needs", () => {
  const run = async (config: ReturnType<typeof parseHubConfig>) => {
    const { PassThrough, Readable } = await import("node:stream");
    const { restoreCommand } = await import("@nova/core/hub/composition-root/restore-command");
    const output = new PassThrough();
    let out = "";
    output.on("data", (c: Buffer) => (out += c.toString()));
    const code = await restoreCommand({ config, input: Readable.from(["restore\n"]), output });
    return { code, out };
  };

  it("no backup setting: says so, restores nothing", async () => {
    expect(await run(parseHubConfig({ dataDir: join(work, "hub") }, work))).toMatchObject({ code: 2, out: expect.stringContaining("Backups are not set up") });
  });

  it("no engine installed in this build: says so, restores nothing", async () => {
    const key = join(work, "key");
    writeFileSync(key, "k\n", { mode: 0o600 });
    const r = await run(parseHubConfig({ dataDir: join(work, "hub"), backup: { repository: "/srv/x", passwordFile: key, timeZone: "UTC" } }, work));
    expect(r).toMatchObject({ code: 2, out: expect.stringContaining("No backup engine is installed in this build yet") });
  });
});

// ---- review 2 of #26 ---------------------------------------------------------

const schedule = { backupAt: "03:00", proofAt: "03:30", timeZone: "UTC" };

describe("review 2: what a backup reads, and the proof's checks", () => {
  it("E: a symlinked source root is backed up as the folder it points at; a hard-linked pair is flagged and proven", async () => {
    const realMem = join(work, "real-mem");
    mkdirSync(join(realMem, "personal"), { recursive: true });
    writeFileSync(join(realMem, "personal", "note.md"), "E-body");
    symlinkSync(realMem, join(work, "mem"));
    const hl = join(work, "hl");
    mkdirSync(hl);
    writeFileSync(join(hl, "a.md"), "hard");
    linkSync(join(hl, "a.md"), join(hl, "b.md"));
    const f = await referenceFixture();
    const s = new BackupService({ engine: f.port, sources: () => [{ name: "memory", path: join(work, "mem") }, { name: "chat", path: hl }], stateDir: join(work, "state"), schedule, validateStatus: validateBackupStatus });
    await s.start();
    const b = await s.backupNow("manual");
    expect(b).toMatchObject({ ok: true, value: { files: 3, hardLinks: 2 } });
    expect(b.ok && b.value.links).toBeUndefined();
    expect(await s.proofNow()).toMatchObject({ ok: true, value: { outcome: "passed", checkedFiles: 3 } });
    const h = await s.health();
    expect(h.status).toBe("healthy");
    expect(h.message).toContain("2 hard-linked file(s)");
    const t = join(work, "probe");
    expect((await f.port.restore({ snapshotId: (b.ok && b.value.snapshotId) || "", target: t })).ok).toBe(true);
    expect(lstatSync(join(t, "memory")).isDirectory()).toBe(true);
    expect(lstatSync(join(t, "memory", "personal", "note.md")).isFile()).toBe(true);
    expect(readFileSync(join(t, "memory", "personal", "note.md"), "utf8")).toBe("E-body");
    s.close();
  });

  it("the proof refuses what a restore refuses: a snapshot holding a symbolic link fails it with its own code", async () => {
    const f = await referenceFixture();
    const src = join(work, "memory");
    mkdirSync(src);
    writeFileSync(join(src, "a.md"), "a");
    symlinkSync("a.md", join(src, "alias.md"));
    const s = new BackupService({ engine: f.port, sources: () => [{ name: "memory", path: src }], stateDir: join(work, "state"), schedule, validateStatus: validateBackupStatus });
    await s.start();
    expect((await s.backupNow("manual")).ok).toBe(true);
    expect(await s.proofNow()).toMatchObject({ ok: true, value: { outcome: "failed", code: "symbolic-link" } });
    expect(s.status().provenSnapshot).toBeUndefined();
    s.close();
  });

  it("4: the meta staging (manifest, config and SOUL copies) is gone from the state folder after a backup", async () => {
    const f = await referenceFixture();
    const src = join(work, "memory");
    mkdirSync(src);
    writeFileSync(join(src, "named-9q9q.md"), "a");
    const soul = join(work, "SOUL.md");
    writeFileSync(soul, "soul 9s9s");
    const s = new BackupService({ engine: f.port, sources: () => [{ name: "memory", path: src }], stateDir: join(work, "state"), schedule, soulFile: soul, validateStatus: validateBackupStatus });
    await s.start();
    expect((await s.backupNow("manual")).ok).toBe(true);
    expect(existsSync(join(work, "state", "meta"))).toBe(false);
    const all = readdirSync(join(work, "state"), { recursive: true }).map(String);
    for (const n of all) {
      const p = join(work, "state", n);
      if (statSync(p).isFile()) {
        const text = readFileSync(p, "utf8");
        expect(text).not.toContain("9q9q");
        expect(text).not.toContain("9s9s");
      }
    }
    s.close();
  });
});

describe("review 2: unstable files are checked by schema, stable files by checksum", () => {
  const schema = (path: string, bytes: Buffer): boolean | undefined => {
    if (!path.endsWith(".json")) return undefined;
    try {
      return typeof (JSON.parse(bytes.toString("utf8")) as { devices?: unknown }).devices === "object";
    } catch {
      return false;
    }
  };

  it("a changed volatile file passes when valid, fails when not; a changed stable file always fails", async () => {
    const src = join(work, "src");
    mkdirSync(src);
    writeFileSync(join(src, "devices.json"), '{"devices":[]}');
    writeFileSync(join(src, "m.md"), "memory");
    const entries = await buildManifest([{ name: "devices", path: src }]);
    const restored = join(work, "restored");
    mkdirSync(join(restored, "devices"), { recursive: true });
    chmodSync(join(restored, "devices"), entries[0]!.mode!);
    writeFileSync(join(restored, "devices", "devices.json"), '{"devices":[], "x": 1}');
    chmodSync(join(restored, "devices", "devices.json"), entries[1]!.mode!);
    writeFileSync(join(restored, "devices", "m.md"), "memory");
    chmodSync(join(restored, "devices", "m.md"), entries[2]!.mode!);
    // Not knowing what changed during the backup (a new machine): a valid volatile file is accepted.
    expect(await checkTree(restored, entries, undefined, schema)).toMatchObject({ checked: 2, mismatched: 0, schemaChecked: 1 });
    // Known unstable: checked by schema instead of skipped.
    expect(await checkTree(restored, entries, new Set([pathKey("devices/devices.json")]), schema)).toMatchObject({ mismatched: 0, schemaChecked: 1, skipped: 0 });
    // Knowing it did NOT change during the backup: a difference is damage.
    expect(await checkTree(restored, entries, new Set(), schema)).toMatchObject({ mismatched: 1 });
    writeFileSync(join(restored, "devices", "devices.json"), "not json");
    expect(await checkTree(restored, entries, undefined, schema)).toMatchObject({ mismatched: 1, schemaChecked: 0 });
    writeFileSync(join(restored, "devices", "devices.json"), '{"devices":[]}');
    writeFileSync(join(restored, "devices", "m.md"), "memorY");
    expect(await checkTree(restored, entries, undefined, schema)).toMatchObject({ mismatched: 1 });
  });
});

describe("review 2: scheduled runs and the after-delete backup", () => {
  it("2: a scheduled proof that finds a backup running retries with back-off the same day", async () => {
    const f = await referenceFixture();
    const src = join(work, "memory");
    mkdirSync(src);
    writeFileSync(join(src, "a.md"), "a");
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let first = true;
    const slow = new Proxy(f.port, {
      get: (t, k) =>
        k === "backup"
          ? async (req: Parameters<typeof f.port.backup>[0]) => {
              if (first) {
                first = false;
                await gate;
              }
              return t.backup(req);
            }
          : (t as unknown as Record<string, (...a: unknown[]) => unknown>)[k as string]!.bind(t),
    }) as typeof f.port;
    const s = new BackupService({ engine: slow, sources: () => [{ name: "memory", path: src }], stateDir: join(work, "state"), schedule, validateStatus: validateBackupStatus, retryDelaysMs: [20, 20, 20, 20, 20] });
    await s.start();
    const running = s.backupNow("manual");
    const proof = s.runScheduled("proof");
    await new Promise((r) => setTimeout(r, 30));
    release();
    await running;
    expect(await proof).toMatchObject({ ok: true, value: { outcome: "passed" } });
    s.close();
  });

  it("3: an after-delete backup still pending at close runs first at the next start", async () => {
    const f = await referenceFixture();
    const src = join(work, "memory");
    mkdirSync(src);
    writeFileSync(join(src, "a.md"), "a");
    const make = () => new BackupService({ engine: f.port, sources: () => [{ name: "memory", path: src }], stateDir: join(work, "state"), schedule, afterDeleteMs: 60_000, validateStatus: validateBackupStatus });
    const a = make();
    await a.start();
    a.noteDeletion();
    a.close();
    const b = make();
    await b.start();
    for (let i = 0; i < 100 && b.status().lastBackup === undefined; i++) await new Promise((r) => setTimeout(r, 10));
    expect(b.status().lastBackup).toMatchObject({ outcome: "ok", trigger: "after-delete" });
    b.close();
    const c = make();
    await c.start();
    await new Promise((r) => setTimeout(r, 50));
    const list = await c.snapshots();
    expect(list.ok && list.value.length).toBe(1); // done once, not again
    c.close();
  });
});

describe("review 2: the data lock proves death or does not take over", () => {
  const dir = () => join(work, "state");

  it("6: the lock records where its holder runs (pid namespace, container, host); a holder in another pid namespace is never taken over", () => {
    const a = acquireDataLock(dir(), "hub");
    expect(a.ok).toBe(true);
    const info = JSON.parse(readFileSync(join(dir(), "data.lock"), "utf8")) as Record<string, unknown>;
    expect(typeof info["hostname"]).toBe("string");
    expect(typeof info["pidNs"]).toBe("string");
    if (a.ok) a.value.release();
    writeFileSync(join(dir(), "data.lock"), JSON.stringify({ ...info, token: "x1", pid: 2 ** 22 + 12345, pidNs: "pid:[1]" }));
    const b = acquireDataLock(dir(), "hub");
    expect(b).toMatchObject({ ok: false, error: { code: "conflict", message: expect.stringMatching(/cannot tell/) } });
    expect(inspectDataLock(dir())).toMatchObject({ kind: "held", alive: "unknown" });
    // Another boot of THIS machine: dead, whatever the pid space.
    writeFileSync(join(dir(), "data.lock"), JSON.stringify({ ...info, token: "x2", pid: 2 ** 22 + 12345, pidNs: "pid:[1]", bootId: "another-boot" }));
    const c = acquireDataLock(dir(), "hub");
    expect(c.ok).toBe(true);
    if (c.ok) c.value.release();
  });
});

// ---- review 3 of #26 ---------------------------------------------------------

describe("review 3: a confirmed clear never removes what is known to be live", () => {
  it("a takeover in progress by a live process is not cleared, confirmed or not", () => {
    const dir = join(work, "state");
    mkdirSync(dir, { recursive: true });
    const guard = JSON.stringify({ holder: "restore", pid: process.pid, token: "g", startedAt: new Date().toISOString(), ...lockIdentity() });
    writeFileSync(join(dir, "data.lock"), "garbage");
    writeFileSync(join(dir, "data.lock.takeover"), guard);
    expect(clearDataLock(dir, { confirmed: true })).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(readFileSync(join(dir, "data.lock"), "utf8")).toBe("garbage");
    expect(readFileSync(join(dir, "data.lock.takeover"), "utf8")).toBe(guard);
  });
});

describe("review 3: the backup service", () => {
  /** A service whose engine's backup waits at a gate. */
  async function gated(afterDeleteMs = 60_000) {
    const f = await referenceFixture();
    const src = join(work, "memory");
    mkdirSync(src, { recursive: true });
    writeFileSync(join(src, "a.md"), "a");
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let entered!: () => void;
    const inside = new Promise<void>((r) => (entered = r));
    const engine = new Proxy(f.port, {
      get: (t, k) =>
        k === "backup"
          ? async (req: Parameters<typeof f.port.backup>[0]) => {
              entered();
              await gate;
              return t.backup(req);
            }
          : (t as unknown as Record<string, (...a: unknown[]) => unknown>)[k as string]!.bind(t),
    }) as typeof f.port;
    const s = new BackupService({ engine, sources: () => [{ name: "memory", path: src }], stateDir: join(work, "state"), schedule, afterDeleteMs, validateStatus: validateBackupStatus });
    await s.start();
    return { s, release, inside };
  }
  const pending = () => existsSync(join(work, "state", "after-delete-pending"));

  it("N4: a second deletion while a backup runs stays pending after it; one made before it does not", async () => {
    const { s, release, inside } = await gated();
    s.noteDeletion();
    const run = s.backupNow("manual");
    await inside;
    s.noteDeletion();
    release();
    expect((await run).ok).toBe(true);
    expect(pending()).toBe(true);
    expect((await s.backupNow("manual")).ok).toBe(true);
    expect(pending()).toBe(false);
    await s.close();
  });

  it("N6: close waits for a running backup, but not for ever", async () => {
    const { s, release, inside } = await gated(0);
    const run = s.backupNow("manual");
    await inside;
    expect(await s.close(30)).toBe(false);
    release();
    await run;
    expect(await s.close(30)).toBe(true);
  });

  it("N6: plain-text staging and a stale restore note left by a crash are gone when the hub starts", async () => {
    const meta = join(work, "state", "meta");
    mkdirSync(meta, { recursive: true });
    writeFileSync(join(meta, "manifest.json"), "{}");
    const at = new Date().toISOString();
    writeFileSync(join(work, "state", "backup-status.json"), JSON.stringify({ updatedAt: at, engine: "ready", schedule, snapshots: 0, restoreInProgress: { startedAt: at, snapshotId: "a", pid: 7 } }));
    const { s } = await gated(0);
    expect(existsSync(meta)).toBe(false);
    expect(s.status().restoreInProgress).toBeUndefined();
    await s.close();
  });
});

describe("review 3: putting back, and folders a restore cannot replace", () => {
  it("N6: a file that cannot be read is kept beside its place, never replaced for good", () => {
    const place = join(work, "SOUL.md");
    const restored = join(work, "restored.md");
    writeFileSync(place, "mine");
    writeFileSync(restored, "from the backup");
    chmodSync(place, 0o000);
    const r = putBackRestoredFile(restored, place);
    expect(readFileSync(place, "utf8")).toBe("from the backup");
    expect(r).toMatchObject({ outcome: "put-back", kept: expect.any(String) });
    chmodSync(r.kept!, 0o600);
    expect(readFileSync(r.kept!, "utf8")).toBe("mine");
  });

  it("N6: a mount point and a link that points nowhere are found; a plain, missing or linked folder is fine", () => {
    const mounts = mountPointsIn(`36 35 98:0 / ${work}/my\\040disk rw,noatime master:1 - ext3 /dev/root rw\n`);
    mkdirSync(join(work, "my disk"));
    mkdirSync(join(work, "plain"));
    symlinkSync(join(work, "plain"), join(work, "link"));
    symlinkSync(join(work, "nowhere"), join(work, "dangling"));
    expect(unrestorable(join(work, "my disk"), mounts)).toBe("mount-point");
    expect(unrestorable(join(work, "dangling"), mounts)).toBe("dangling-link");
    for (const n of ["plain", "missing", "link"]) expect(unrestorable(join(work, n), mounts)).toBeUndefined();
    if (process.platform === "linux") expect(unrestorable("/proc")).toBe("mount-point");
  });
});
