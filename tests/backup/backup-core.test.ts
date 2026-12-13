// core/backup pieces on their own: the schedule, the manifest's unstable
// files, the backup settings' checks, the status file's schema, the
// after-delete backup and one-operation-at-a-time.

import { execFile, execFileSync, spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { validateBackupStatus } from "@nova/shared/backup-status-validator";
import { buildManifest, checkTree, pathKey, unstablePaths } from "@nova/core/backup/manifest";
import { nextDailyAt } from "@nova/core/backup/schedule";
import { BackupService } from "@nova/core/backup/service";
import { mountPointsIn, mountsUnder, openFolders, placeTree, removeTree, unrestorable } from "@nova/core/backup/folders";
import { acquireDataLock, clearDataLock, ENGINE_RUNNING_FILE, ENGINE_RUNS_DIR, inspectDataLock, readEngineRun, lockIdentity, recordEngineStillRunning, takeoverFile } from "@nova/core/backup/lock";
import { cannotReplace, checkStagedTree, putBackRestoredFile, recoverInterruptedRestore } from "@nova/core/backup/restore";
import { backupSettingProblems } from "@nova/core/hub/composition-root/backup";
import { parseHubConfig } from "@nova/core/hub/composition-root/config";
import { referenceFixture } from "../contract/backup/reference-repo.ts";
import { writeRunRecord } from "@nova/adapter-backup-restic/run";
import { err } from "@nova/contracts/errors/result";
import { NovaUnavailableError } from "@nova/contracts/errors/errors";
import type { BackupPort } from "@nova/contracts/ports/backup.port";

let work: string;
beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), "nova-backup-core-"));
});
afterEach(() => {
  execFileSync("chmod", ["-R", "u+rwX", work]); // tests make read-only folders
  rmSync(work, { recursive: true, force: true });
});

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
    expect(backupSettingProblems(configWith({ repository: "/srv/backup", passwordFile: key }))).toEqual(["backup.passwordFile can be read by group or others: chmod 600 it"]);
    chmodSync(key, 0o600);
    expect(backupSettingProblems(configWith({ repository: "/srv/backup", passwordFile: key }))).toEqual([]);
    mkdirSync(join(work, "hub", "memory"), { recursive: true });
    const inside = join(work, "hub", "memory", "key");
    writeFileSync(inside, "k\n", { mode: 0o600 });
    expect(backupSettingProblems(configWith({ repository: "/srv/backup", passwordFile: inside }))).toEqual(['backup.passwordFile is inside the backed-up "memory" folder']);
    expect(backupSettingProblems(configWith({ repository: "/srv/backup", passwordFile: join(work, "nope") }))).toEqual(["backup.passwordFile does not exist or cannot be checked"]);
    expect(backupSettingProblems(configWith({ repository: "/srv/backup", passwordFile: key, stateDir: join(work, "hub", "chat", "state") }))).toEqual(['backup.stateDir is inside the backed-up "chat" folder']);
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

  it("a dead restore whose restic did not end: its lock is neither taken over nor cleared until restic has ended (issue #46)", async () => {
    mkdirSync(dir(), { recursive: true });
    writeFileSync(join(dir(), "data.lock"), JSON.stringify({ holder: "restore", pid: 2 ** 22 + 12345, token: "t7", startedAt: new Date().toISOString(), ...lockIdentity() }));
    const stuck = spawn("sleep", ["60"]);
    await new Promise((r) => stuck.on("spawn", r));
    recordEngineStillRunning(dir(), [stuck.pid!]);
    const words = new RegExp(`restic, process ${stuck.pid}\\).*nothing starts on the data until it has ended`);
    expect(acquireDataLock(dir(), "hub")).toMatchObject({ ok: false, error: { message: expect.stringMatching(words) } });
    expect(clearDataLock(dir(), { confirmed: true })).toMatchObject({ ok: false, error: { message: expect.stringMatching(words) } });
    expect(existsSync(join(dir(), "data.lock"))).toBe(true);
    stuck.kill("SIGKILL");
    await new Promise((r) => stuck.on("exit", r));
    const t = acquireDataLock(dir(), "hub");
    expect(t.ok).toBe(true);
    if (t.ok) t.value.release();
    expect(existsSync(join(dir(), ENGINE_RUNNING_FILE))).toBe(false);
    // A note that cannot be read holds too, and says where it is.
    writeFileSync(join(dir(), "data.lock"), JSON.stringify({ holder: "restore", pid: 2 ** 22 + 12345, token: "t8", startedAt: new Date().toISOString(), ...lockIdentity() }));
    writeFileSync(join(dir(), ENGINE_RUNNING_FILE), "not json");
    expect(acquireDataLock(dir(), "hub")).toMatchObject({ ok: false, error: { message: expect.stringContaining(ENGINE_RUNNING_FILE) } });
  });

  it("the restore's note: a process of that number that started at another time, or of another boot, has ended; one in another pid namespace counts as running", () => {
    mkdirSync(dir(), { recursive: true });
    const deadRestore = (token: string) => writeFileSync(join(dir(), "data.lock"), JSON.stringify({ holder: "restore", pid: 2 ** 22 + 12345, token, startedAt: new Date().toISOString(), ...lockIdentity() }));
    const note = (n: object) => writeFileSync(join(dir(), ENGINE_RUNNING_FILE), JSON.stringify({ bootId: lockIdentity().bootId, pidNs: lockIdentity().pidNs, ...n }));
    const takes = () => {
      const t = acquireDataLock(dir(), "hub");
      if (t.ok) t.value.release();
      return t.ok;
    };
    deadRestore("n1");
    note({ processes: [{ pid: process.pid, procStart: "1" }] }); // this number is another program now
    expect(takes()).toBe(true);
    expect(existsSync(join(dir(), ENGINE_RUNNING_FILE))).toBe(false);
    deadRestore("n2");
    note({ bootId: "00000000-0000-0000-0000-000000000000", processes: [{ pid: process.pid, procStart: null }] });
    expect(takes()).toBe(true);
    deadRestore("n3");
    note({ pidNs: "pid:[1]", processes: [{ pid: 2 ** 22 + 1, procStart: "1" }] });
    expect(acquireDataLock(dir(), "hub")).toMatchObject({ ok: false, error: { message: expect.stringContaining("in another pid namespace") } });
  });

  it("a dead hub's or restore's lock is not taken over, nor cleared, while a backup program it started still runs, with or without the restore's note (issue #49)", async () => {
    mkdirSync(join(dir(), ENGINE_RUNS_DIR), { recursive: true });
    const stuck = spawn("sleep", ["60"]);
    await new Promise((r) => stuck.on("spawn", r));
    const started = Number(readFileSync(`/proc/${stuck.pid}/stat`, "utf8").split(") ")[1]!.split(" ")[19]);
    const run = (r: object) => writeFileSync(join(dir(), ENGINE_RUNS_DIR, `${stuck.pid}.json`), JSON.stringify({ boot: lockIdentity().bootId, pidNamespace: lockIdentity().pidNs, pid: stuck.pid, started, ...r }));
    run({});
    for (const holder of ["restore", "hub"]) {
      writeFileSync(join(dir(), "data.lock"), JSON.stringify({ holder, pid: 2 ** 22 + 12345, token: `e-${holder}`, startedAt: new Date().toISOString(), ...lockIdentity() }));
      const words = new RegExp(`the ${holder} that held the data lock is gone, but a backup program it started \\(restic, process ${stuck.pid}\\) still runs`);
      expect(acquireDataLock(dir(), "hub")).toMatchObject({ ok: false, error: { message: expect.stringMatching(words) } });
      expect(acquireDataLock(dir(), "restore")).toMatchObject({ ok: false, error: { message: expect.stringMatching(words) } });
      expect(clearDataLock(dir(), { confirmed: true })).toMatchObject({ ok: false, error: { message: expect.stringMatching(words) } });
    }
    // Another pid namespace of this boot: cannot be told, so it holds.
    run({ pidNamespace: "pid:[1]" });
    expect(acquireDataLock(dir(), "hub")).toMatchObject({ ok: false, error: { message: expect.stringContaining("in another pid namespace") } });
    // Another boot: gone.
    run({ boot: "00000000-0000-0000-0000-000000000000" });
    let t = acquireDataLock(dir(), "hub");
    expect(t.ok).toBe(true);
    if (t.ok) t.value.release();
    run({});
    writeFileSync(join(dir(), "data.lock"), JSON.stringify({ holder: "restore", pid: 2 ** 22 + 12345, token: "e-last", startedAt: new Date().toISOString(), ...lockIdentity() }));
    stuck.kill("SIGKILL");
    await new Promise((r) => stuck.on("exit", r));
    t = acquireDataLock(dir(), "hub");
    expect(t.ok).toBe(true);
    if (t.ok) t.value.release();
  });

  it("after a power cut: an empty run record neither stops the hub nor --clear-lock, unless it is of this boot, and then it says may (issue #51)", () => {
    mkdirSync(join(dir(), ENGINE_RUNS_DIR), { recursive: true });
    const record = join(dir(), ENGINE_RUNS_DIR, "4242.json");
    const dead = (token: string, boot = lockIdentity().bootId) =>
      writeFileSync(join(dir(), "data.lock"), JSON.stringify({ holder: "restore", pid: 2 ** 22 + 12345, token, startedAt: new Date().toISOString(), ...lockIdentity(), bootId: boot }));
    const takes = () => {
      const t = acquireDataLock(dir(), "hub");
      if (t.ok) t.value.release();
      return t;
    };
    // The lock is of an earlier boot: every process of it is gone, whatever its notes say.
    writeFileSync(record, "");
    dead("p1", "00000000-0000-0000-0000-000000000000");
    expect(takes().ok).toBe(true);
    // The lock is of this boot, the empty record older than it.
    dead("p2");
    utimesSync(record, new Date(2000, 0, 1), new Date(2000, 0, 1));
    expect(takes().ok).toBe(true);
    // An empty record of this boot: it may still run, and that is what is said.
    dead("p3");
    utimesSync(record, new Date(), new Date());
    const words = /a backup program it started may still run \(restic: engine-runs\/4242\.json cannot be read\)/;
    expect(takes()).toMatchObject({ ok: false, error: { message: expect.stringMatching(words) } });
    expect(clearDataLock(dir(), { confirmed: true })).toMatchObject({ ok: false, error: { message: expect.stringMatching(words) } });
  });

  it("the run record the restic adapter writes is the one core reads (issue #51)", async () => {
    const stuck = spawn("sleep", ["60"]);
    await new Promise((r) => stuck.on("spawn", r));
    try {
      const file = writeRunRecord(join(dir(), ENGINE_RUNS_DIR), stuck.pid!);
      expect(file).toBe(join(dir(), ENGINE_RUNS_DIR, `${stuck.pid}.json`));
      const read = readEngineRun(readFileSync(file!, "utf8"));
      expect(read).toEqual({ boot: lockIdentity().bootId, pidNamespace: lockIdentity().pidNs, pid: stuck.pid, started: Number(readFileSync(`/proc/${stuck.pid}/stat`, "utf8").split(") ")[1]!.split(" ")[19]) });
      writeFileSync(join(dir(), "data.lock"), JSON.stringify({ holder: "hub", pid: 2 ** 22 + 12345, token: "rt", startedAt: new Date().toISOString(), ...lockIdentity() }));
      expect(acquireDataLock(dir(), "hub")).toMatchObject({ ok: false, error: { message: expect.stringContaining(`(restic, process ${stuck.pid}) still runs`) } });
    } finally {
      stuck.kill("SIGKILL");
      await new Promise((r) => stuck.on("exit", r));
    }
    const t = acquireDataLock(dir(), "hub");
    expect(t.ok).toBe(true);
    if (t.ok) t.value.release();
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
    const leaky = { ...f.port, init: () => f.port.init(), open: () => f.port.open(), snapshots: () => f.port.snapshots(), backup: async () => err(new NovaUnavailableError(`cannot reach sftp://user:pw@host${f.repoDir}`)) } as unknown as BackupPort;
    const s = new BackupService({ engine: leaky, sources: () => [{ name: "memory", path: src }], stateDir: join(work, "state"), schedule: { backupAt: "03:00", proofAt: "03:30", timeZone: "UTC" }, validateStatus: validateBackupStatus });
    await s.start();
    const r = await s.backupNow("manual");
    expect(r).toMatchObject({ ok: false, error: { code: "unavailable", message: "the backup repository cannot be reached (unavailable)" } });
    expect(JSON.stringify(!r.ok && r.error.toWire())).not.toContain("pw@");
    s.close();
  });

  it("a full backup disk is said plainly, with the way out, in the reply and in health", async () => {
    const f = await referenceFixture();
    const src = join(work, "memory");
    mkdirSync(src, { recursive: true });
    const failing = { ...f.port, init: () => f.port.init(), open: () => f.port.open(), snapshots: () => f.port.snapshots(), backup: async () => err(new NovaUnavailableError("restic failed (exit 1)")) } as unknown as BackupPort;
    let full = true;
    const s = new BackupService({ engine: failing, diskFull: async () => full, sources: () => [{ name: "memory", path: src }], stateDir: join(work, "state"), schedule: { backupAt: "03:00", proofAt: "03:30", timeZone: "UTC" }, validateStatus: validateBackupStatus });
    await s.start();
    const r = await s.backupNow("manual");
    expect(r).toMatchObject({ ok: false, error: { code: "unavailable", message: expect.stringMatching(/^the backup disk is full, so nothing is being backed up: make room on it/) } });
    expect(await s.health()).toMatchObject({ status: "degraded", message: expect.stringContaining("the backup disk is full") });
    full = false;
    expect(await s.backupNow("manual")).toMatchObject({ ok: false, error: { message: "the backup repository cannot be reached (unavailable)" } });
    s.close();
  });

  it("a backup disk that cannot be written is said as such, before whether it is full (issue #49)", async () => {
    const f = await referenceFixture();
    const src = join(work, "memory");
    mkdirSync(src, { recursive: true });
    const failing = { ...f.port, init: () => f.port.init(), open: () => f.port.open(), snapshots: () => f.port.snapshots(), backup: async () => err(new NovaUnavailableError("restic failed (exit 1)")) } as unknown as BackupPort;
    let shut: "read-only" | "no-permission" | undefined = "read-only";
    const s = new BackupService({ engine: failing, diskFull: async () => true, cannotWrite: async () => shut, sources: () => [{ name: "memory", path: src }], stateDir: join(work, "state"), schedule: { backupAt: "03:00", proofAt: "03:30", timeZone: "UTC" }, validateStatus: validateBackupStatus });
    await s.start();
    expect(await s.backupNow("manual")).toMatchObject({ ok: false, error: { message: expect.stringMatching(/^the backup disk can only be read, so nothing is being backed up: mount it writable again/) } });
    expect(await s.health()).toMatchObject({ status: "degraded", message: expect.stringContaining("the backup disk can only be read") });
    shut = "no-permission";
    expect(await s.backupNow("manual")).toMatchObject({ ok: false, error: { message: expect.stringMatching(/^the hub may not write to the backup folder/) } });
    shut = undefined;
    expect(await s.backupNow("manual")).toMatchObject({ ok: false, error: { message: expect.stringMatching(/^the backup disk is full/) } });
    s.close();
  });

  it("a note about the engine (restic not checked against its release) is said by health beside the rest", async () => {
    const f = await referenceFixture();
    const src = join(work, "memory");
    mkdirSync(src, { recursive: true });
    const s = new BackupService({ engine: f.port, engineNote: "the restic in use was found on the PATH", sources: () => [{ name: "memory", path: src }], stateDir: join(work, "state"), schedule: { backupAt: "03:00", proofAt: "03:30", timeZone: "UTC" }, validateStatus: validateBackupStatus });
    await s.start();
    expect(await s.health()).toMatchObject({ message: expect.stringContaining("the restic in use was found on the PATH") });
    expect((await s.backupNow("manual")).ok).toBe(true);
    expect(await s.health()).toMatchObject({ status: "healthy", message: expect.stringContaining("the restic in use was found on the PATH") });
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

  it("restic not where the config says: says so, restores nothing", async () => {
    const key = join(work, "key");
    writeFileSync(key, "k\n", { mode: 0o600 });
    const r = await run(parseHubConfig({ dataDir: join(work, "hub"), backup: { repository: "/srv/x", passwordFile: key, restic: join(work, "no-restic"), timeZone: "UTC" } }, work));
    expect(r).toMatchObject({ code: 2, out: expect.stringContaining("Nothing was restored: restic, the backup program, is not where backup.restic says") });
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
    writeFileSync(takeoverFile(dir), guard);
    expect(clearDataLock(dir, { confirmed: true })).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(readFileSync(join(dir, "data.lock"), "utf8")).toBe("garbage");
    expect(readFileSync(takeoverFile(dir), "utf8")).toBe(guard);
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

// ---- review 4 of #26 ---------------------------------------------------------

describe("review 4 (B1): cleaning up never stops the service", () => {
  async function proofService(now: () => Date, onLog: (line: string) => void = () => {}) {
    const f = await referenceFixture();
    const archive = join(work, "memory", "archive");
    mkdirSync(archive, { recursive: true });
    writeFileSync(join(archive, "a.md"), "a");
    chmodSync(archive, 0o555);
    const s = new BackupService({ engine: f.port, sources: () => [{ name: "memory", path: join(work, "memory") }], stateDir: join(work, "state"), schedule: { backupAt: "03:00", proofAt: "03:30", timeZone: "UTC" }, validateStatus: validateBackupStatus, now, log: onLog, retryDelaysMs: [50, 50, 50, 50, 50] });
    await s.start();
    return s;
  }

  it("the scheduled proof of a snapshot with a read-only folder passes, leaves nothing and frees the service", async () => {
    // The clock starts a second before the proof is due when the service first looks at it (at start), however long the setup took.
    let base: number | undefined;
    const s = await proofService(() => new Date(Date.now() + (base ??= Date.parse("2026-12-06T03:29:59.000Z") - Date.now())));
    expect((await s.backupNow("manual")).ok).toBe(true);
    // A proof that finds the backup still running (a slow machine) tries again shortly.
    await vi.waitFor(() => expect(s.status().lastProof).toMatchObject({ outcome: "passed" }), { timeout: 10_000 });
    await s.idle();
    expect(existsSync(join(work, "state", "proof-scratch"))).toBe(false);
    expect((await s.backupNow("manual")).ok).toBe(true);
    await s.close();
  }, 15_000);

  it("plain text that cannot be removed is said in health and the status, frees the service, and clears once it is gone", async () => {
    const state = join(work, "state");
    let lock = true;
    const logs: string[] = [];
    const s = await proofService(() => new Date(), (l) => {
      logs.push(l);
      // The state folder cannot be changed from the end of the proof until the status is saved again.
      if (lock && l.includes("restore-proof passed")) chmodSync(state, 0o500);
    });
    expect((await s.backupNow("manual")).ok).toBe(true);
    expect(await s.proofNow()).toMatchObject({ ok: true, value: { outcome: "passed" } });
    expect(await s.health()).toMatchObject({ status: "degraded", message: expect.stringMatching(/could not be removed.*proof-scratch/) });
    expect(s.status().leftovers).toEqual(["proof-scratch"]);
    expect(logs.join("\n")).toMatch(/could not be removed \(eacces\)/);
    expect(logs.join("\n")).not.toContain(work);
    lock = false;
    chmodSync(state, 0o700);
    expect(await s.proofNow()).toMatchObject({ ok: true, value: { outcome: "passed" } });
    expect(await s.health()).toMatchObject({ status: "healthy" });
    expect(s.status().leftovers).toBeUndefined();
    await s.close();
  });
});

describe("review 4 (B1): removing and placing trees with read-only folders", () => {
  function readOnlyTree(root: string): void {
    mkdirSync(join(root, "a", "b"), { recursive: true });
    writeFileSync(join(root, "a", "b", "x.md"), "x", { mode: 0o400 });
    chmodSync(join(root, "a", "b"), 0o555);
    chmodSync(join(root, "a"), 0o550);
    chmodSync(root, 0o500);
  }
  const modes = (root: string) => ["", "a", "a/b"].map((p) => (statSync(join(root, p)).mode & 0o777).toString(8));

  it("removeTree removes one, folders nobody can open too, and answers a code instead of throwing", () => {
    const t = join(work, "t");
    readOnlyTree(t);
    chmodSync(join(t, "a"), 0o000);
    expect(removeTree(t)).toBeUndefined();
    expect(existsSync(t)).toBe(false);
    expect(removeTree(t)).toBeUndefined();
    const parent = join(work, "p");
    mkdirSync(join(parent, "t"), { recursive: true });
    chmodSync(parent, 0o555);
    expect(removeTree(join(parent, "t"))).toBe("eacces");
    expect(statSync(parent).mode & 0o777).toBe(0o555); // only the tree's own folders are changed
  });

  it("a link at the top or inside is removed, never followed", () => {
    const outside = join(work, "outside");
    readOnlyTree(outside);
    mkdirSync(join(work, "t"));
    symlinkSync(outside, join(work, "t", "l"));
    symlinkSync(outside, join(work, "l"));
    expect(removeTree(join(work, "t"))).toBeUndefined();
    expect(removeTree(join(work, "l"))).toBeUndefined();
    expect(existsSync(join(work, "l"))).toBe(false);
    expect(modes(outside)).toEqual(["500", "550", "555"]);
  });

  for (const how of ["moved", "copied to another file system"]) {
    it(`a read-only tree ${how} keeps every folder's mode`, () => {
      const from = join(work, "staging", "memory");
      mkdirSync(join(work, "staging"));
      readOnlyTree(from);
      const was = modes(from);
      const opened = openFolders(from);
      writeFileSync(join(from, "a", "b", "new"), "");
      const exdev = () => {
        throw Object.assign(new Error("no"), { code: "EXDEV" });
      };
      placeTree(from, join(work, "memory"), opened, how === "moved" ? undefined : exdev);
      expect(modes(join(work, "memory"))).toEqual(was);
      expect(statSync(join(work, "memory", "a", "b", "x.md")).mode & 0o777).toBe(0o400);
    });
  }
});

describe("review 4 (N1): a dead takeover left behind", () => {
  const dead = { holder: "hub", pid: 2 ** 22 + 12345, startedAt: "2026-12-06T00:00:00Z", ...lockIdentity() };
  /** A dead hub's lock, and a process that died while it was taking that lock over. */
  function plant(round: number): string {
    const state = join(work, `state-${round}`);
    mkdirSync(state, { recursive: true });
    writeFileSync(join(state, "data.lock"), JSON.stringify({ ...dead, token: "t" }));
    writeFileSync(takeoverFile(state, "t"), JSON.stringify({ ...dead, token: "g" }));
    return state;
  }
  /** Another process that takes the lock, slowed (`slow`: JS run with nap() and the real fs) so that takers interleave; it stays up until `until`. */
  function taker(state: string, at: number, slow: string): Promise<string> {
    const script = `import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const nap = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
let n = 0;
for (const k of ["rmSync", "unlinkSync", "linkSync", "renameSync", "readFileSync"]) {
  const real = fs[k];
  fs[k] = (...a) => { ${slow}; return real(...a); };
}
syncBuiltinESMExports();
const { acquireDataLock } = await import(${JSON.stringify(join(import.meta.dirname, "../../core/backup/lock.ts"))});
nap(Math.max(0, ${at} - Date.now()));
const r = acquireDataLock(${JSON.stringify(state)}, "hub");
process.stdout.write(r.ok ? "held" : "refused");
nap(Math.max(0, ${at} + 2000 - Date.now()));`;
    return new Promise((resolve, reject) => execFile(process.execPath, ["--input-type=module", "-e", script], (e, stdout) => (e ? reject(e) : resolve(stdout))));
  }

  it("a taker that is slow to clear it, and one that is slow to replace the lock: one takes the lock", async () => {
    const state = plant(0);
    const at = Date.now() + 1000;
    const out = await Promise.all([
      taker(state, at, 'if ((k === "rmSync" || k === "linkSync") && /takeover[^.]*$/.test(String(a.at(k === "linkSync" ? 1 : 0))) && n++ === 1) nap(600)'),
      taker(state, at + 200, 'if ((k === "unlinkSync" || k === "renameSync") && a.some((x) => String(x).endsWith("data.lock")) && n++ === 0) nap(1000)'),
    ]);
    expect(out.filter((x) => x === "held").length, out.join()).toBe(1);
    expect(readdirSync(state)).toEqual(["data.lock"]);
  }, 30_000);

  it("many takers at once, each slowed at random: at most one takes the lock", async () => {
    for (let round = 1; round <= 2; round++) {
      const state = plant(round);
      const at = Date.now() + 1000;
      const out = await Promise.all(Array.from({ length: 4 }, () => taker(state, at, 'if (a.some((x) => String(x).includes("data.lock"))) nap(Math.random() * 40)')));
      expect(out.filter((x) => x === "held").length, out.join()).toBe(1);
    }
  }, 60_000);
});

describe("review 4 (N3): putting a file back that fails half way", () => {
  it("puts the owner's file back where it was", () => {
    const place = join(work, "hub.json");
    const restored = join(work, "restored.json");
    writeFileSync(place, "mine");
    writeFileSync(restored, "from the backup");
    const failing = (from: string, to: string) => {
      if (from.endsWith(".restoring")) throw Object.assign(new Error("no"), { code: "EIO" });
      renameSync(from, to);
    };
    expect(() => putBackRestoredFile(restored, place, new Date(), failing)).toThrow();
    expect(readFileSync(place, "utf8")).toBe("mine");
    expect(readFileSync(restored, "utf8")).toBe("from the backup");
    expect(readdirSync(work).sort()).toEqual(["hub.json", "restored.json"]);
  });

  it("when even that fails, the error says where the owner's file is", () => {
    const place = join(work, "hub.json");
    const restored = join(work, "restored.json");
    writeFileSync(place, "mine");
    writeFileSync(restored, "from the backup");
    let n = 0;
    const failing = (from: string, to: string) => {
      if (n++ > 0) throw Object.assign(new Error("no"), { code: "EIO" });
      renameSync(from, to);
    };
    let kept: string | undefined;
    try {
      putBackRestoredFile(restored, place, new Date(), failing);
    } catch (e) {
      kept = (e as { kept?: string }).kept;
    }
    expect(readFileSync(kept!, "utf8")).toBe("mine");
  });
});

// ---- review 5 of #26 ---------------------------------------------------------

describe("review 5 (B1): nothing is removed or moved through a mount (an injected mount list)", () => {
  /** A tree with a read-only folder and one named "my notes" holding a file; answers its path. */
  function tree(name: string): string {
    const t = join(work, name);
    mkdirSync(join(t, "my notes"), { recursive: true });
    writeFileSync(join(t, "my notes", "precious.txt"), "precious");
    mkdirSync(join(t, "a"));
    chmodSync(join(t, "a"), 0o555);
    return t;
  }
  const listing = (...at: string[]) => () => mountPointsIn(at.map((p) => `36 35 98:0 / ${p.replaceAll(" ", "\\040")} rw - ext4 /dev/root rw\n`).join(""));
  function untouched(t: string): void {
    expect(readFileSync(join(t, "my notes", "precious.txt"), "utf8")).toBe("precious");
    expect(statSync(join(t, "a")).mode & 0o777).toBe(0o555);
  }

  for (const [where, at] of [["inside it", (t: string) => join(t, "my notes")], ["deep inside it", (t: string) => join(t, "my notes", "x", "y")], ["at it", (t: string) => t]] as const) {
    it(`removeTree refuses a tree with a mount ${where}, before it changes anything`, () => {
      const t = tree("my tree");
      expect(removeTree(t, { mounts: listing("/", "/proc", at(t)) })).toBe("mount-point");
      untouched(t);
    });
  }

  it("also when the tree is reached through a linked parent; a mount beside it, or above it, does not matter", () => {
    mkdirSync(join(work, "disk"));
    symlinkSync(join(work, "disk"), join(work, "linked"));
    const t = tree("disk/memory");
    expect(removeTree(join(work, "linked", "memory"), { mounts: listing(join(t, "my notes")) })).toBe("mount-point");
    untouched(t);
    expect(removeTree(join(work, "linked", "memory"), { mounts: listing("/", work, `${t}-2`, join(work, "disk", "other")) })).toBeUndefined();
    expect(existsSync(t)).toBe(false);
  });

  it("a mount that appears while the tree is opened still stops the removal", () => {
    const t = tree("t");
    let calls = 0;
    expect(removeTree(t, { mounts: () => (calls++ === 0 ? new Set<string>() : new Set([join(t, "my notes")])) })).toBe("mount-point");
    expect(readFileSync(join(t, "my notes", "precious.txt"), "utf8")).toBe("precious");
  });

  it("with no mount list, only a tree Nova alone made is removed", () => {
    const t = tree("t");
    expect(removeTree(t, { mounts: () => undefined })).toBe("mounts-unknown");
    untouched(t);
    expect(removeTree(t, { mounts: () => undefined, novaOnly: true })).toBeUndefined();
    expect(existsSync(t)).toBe(false);
    expect(removeTree(t, { mounts: () => undefined })).toBeUndefined(); // nothing there
  });

  it("a restore refuses a folder with something mounted inside it, and says where", () => {
    const t = tree("memory");
    const at = join(t, "my notes");
    expect(mountsUnder(t, listing(at, "/")())).toEqual([at]);
    expect(unrestorable(t, listing(at)())).toBe("holds-mount");
    symlinkSync(t, join(work, "memory-link"));
    for (const path of [t, join(work, "memory-link")]) expect(cannotReplace([{ name: "memory", path }], { sources: ["memory"] }, listing(at)())).toContain(`the memory folder has something mounted inside it (${at})`);
    expect(cannotReplace([{ name: "memory", path: t }], { sources: ["memory"] }, listing("/", `${t}-2`)())).toBeUndefined();
  });

  it("--recover moves and removes nothing while something is mounted in a folder it would remove, and works once it is not", () => {
    const state = join(work, "state");
    mkdirSync(state);
    const path = join(work, "memory");
    const at = "2026-12-06T10-00-00-000Z";
    const t = tree("memory"); // the restored copy, live
    mkdirSync(`${path}.replaced-${at}`);
    writeFileSync(join(`${path}.replaced-${at}`, "old.md"), "old");
    writeFileSync(join(state, "restore-in-progress.json"), JSON.stringify({ version: 1, snapshotId: "s1", startedAt: at, pid: 1, work: join(state, "restore-00"), committed: false, steps: [{ source: "memory", path, sibling: join(work, `.memory.restoring-${at}`), kept: `${path}.replaced-${at}`, step: "done" }] }));
    const o = { stateDir: state, sources: [{ name: "memory", path }], validateStatus: validateBackupStatus, schedule: { backupAt: "03:00", proofAt: "03:30", timeZone: "UTC" } };
    const no = recoverInterruptedRestore({ ...o, mounts: listing(join(t, "my notes")) });
    expect(no).toMatchObject({ ok: false, error: { message: expect.stringContaining(join(t, "my notes")) } });
    untouched(t);
    expect(existsSync(join(state, "restore-in-progress.json"))).toBe(true);
    expect(recoverInterruptedRestore({ ...o, mounts: listing("/") })).toMatchObject({ ok: true, value: { sources: [{ outcome: "put-back" }] } });
    expect(readdirSync(path)).toEqual(["old.md"]);
  });
});

describe("review 5 (3): --recover again after it stopped half way", () => {
  it("a folder already put back is said to be put back", () => {
    const state = join(work, "state");
    mkdirSync(state);
    const at = "2026-12-06T10-00-00-000Z";
    const locked = join(work, "locked");
    const step = (parent: string, source: string) => {
      const path = join(parent, source);
      for (const [p, f] of [[path, "restored.md"], [`${path}.replaced-${at}`, "old.md"]] as const) {
        mkdirSync(p, { recursive: true });
        writeFileSync(join(p, f), f);
      }
      return { source, path, sibling: join(parent, `.${source}.restoring-${at}`), kept: `${path}.replaced-${at}`, step: "done" };
    };
    const steps = [step(locked, "chat"), step(work, "memory")]; // the last is put back first
    writeFileSync(join(state, "restore-in-progress.json"), JSON.stringify({ version: 1, snapshotId: "s1", startedAt: at, pid: 1, work: join(state, "restore-00"), committed: false, steps }));
    const o = { stateDir: state, sources: steps.map((s) => ({ name: s.source, path: s.path })), validateStatus: validateBackupStatus, schedule: { backupAt: "03:00", proofAt: "03:30", timeZone: "UTC" } };
    chmodSync(locked, 0o555);
    for (let i = 0; i < 2; i++) expect(recoverInterruptedRestore(o)).toMatchObject({ ok: false });
    expect(readdirSync(join(work, "memory"))).toEqual(["old.md"]);
    chmodSync(locked, 0o755);
    expect(recoverInterruptedRestore(o)).toMatchObject({ ok: true, value: { sources: [{ source: "chat", outcome: "put-back" }, { source: "memory", outcome: "put-back" }] } });
    for (const s of steps) expect(readdirSync(s.path)).toEqual(["old.md"]);
  });
});

describe("review 5 (7): temp files a crash left in the state folder", () => {
  it("go when the lock is next taken; a lock's temp file only once it is old; nothing else goes", () => {
    const state = join(work, "state");
    mkdirSync(join(state, "backup-status.json.aaaaaaaaaaaa.tmp.d"), { recursive: true });
    const hex = "0123456789ab";
    const names = [`restore-in-progress.json.${hex}.tmp`, `backup-status.json.${hex}.tmp`, `data.lock.${hex}.tmp`, "data.lock.ffffffffffff.tmp", "notes.tmp", `mine.${hex}.tmp`];
    for (const n of names) writeFileSync(join(state, n), "x");
    const old = new Date(Date.now() - 3600_000);
    utimesSync(join(state, `data.lock.${hex}.tmp`), old, old);
    const l = acquireDataLock(state, "hub");
    expect(readdirSync(state).sort()).toEqual(["backup-status.json.aaaaaaaaaaaa.tmp.d", "data.lock", "data.lock.ffffffffffff.tmp", `mine.${hex}.tmp`, "notes.tmp"]);
    if (l.ok) l.value.release();
  });

  it.skipIf(spawnSync("sh", ["-c", "command -v prlimit"]).status !== 0)("a lock that cannot be written (file size limit 0; needs prlimit) leaves no temp file", () => {
    const state = join(work, "state");
    const r = spawnSync("prlimit", ["--fsize=0", process.execPath, "-e", `process.on("SIGXFSZ",()=>{});import(${JSON.stringify(join(import.meta.dirname, "../../core/backup/lock.ts"))}).then(m=>{const l=m.acquireDataLock(${JSON.stringify(state)},"hub");process.exitCode=l.ok?3:4})`], { stdio: "ignore" });
    expect(r.status).toBe(4);
    expect(readdirSync(state)).toEqual([]);
  });
});

describe("review 5 (6): a source folder that is not there", () => {
  it("fails the backup with its own code, whatever the engine would do: it is never left out quietly", async () => {
    const f = await referenceFixture();
    let asked = 0;
    const engine = new Proxy(f.port, { get: (t, k) => (k === "backup" ? () => (asked++, Promise.resolve(err(new NovaUnavailableError("x")))) : (t as unknown as Record<string, (...a: unknown[]) => unknown>)[k as string]!.bind(t)) });
    mkdirSync(join(work, "chat"));
    const s = new BackupService({ engine, sources: () => ["memory", "chat"].map((name) => ({ name, path: join(work, name) })), stateDir: join(work, "state"), schedule: { backupAt: "03:00", proofAt: "03:30", timeZone: "UTC" }, validateStatus: validateBackupStatus, log: () => {} });
    await s.start();
    const r = await s.backupNow("manual");
    expect(r).toMatchObject({ ok: false, error: { message: expect.stringContaining("the memory folder is not there") } });
    expect(s.status().lastBackup).toMatchObject({ outcome: "failed", code: "source-missing" });
    expect(asked).toBe(0);
    await s.close();
  });
});

// ---- review 6 of #26 ---------------------------------------------------------

describe("review 6 (B1): a backup repository that is gone, is another one, or lost its newest backups", () => {
  const schedule = { backupAt: "03:00", proofAt: "03:30", timeZone: "UTC" };
  async function set(o: { now?: () => Date; log?: (l: string) => void; checkMs?: { ready: number; bad: number }; engine?: (p: BackupPort) => BackupPort } = {}) {
    const f = await referenceFixture();
    mkdirSync(join(work, "memory"), { recursive: true });
    writeFileSync(join(work, "memory", "a.md"), "a");
    const logs: string[] = [];
    const make = (stateDir = join(work, "state")) =>
      new BackupService({ engine: o.engine ? o.engine(f.port) : f.port, sources: () => [{ name: "memory", path: join(work, "memory") }], stateDir, schedule, validateStatus: validateBackupStatus, log: (l) => logs.push(l), ...(o.now ? { now: o.now } : {}), ...(o.checkMs ? { checkMs: o.checkMs } : {}) });
    const away = `${f.repoDir}-away`;
    return { f, make, logs, away };
  }
  const onDisk = () => JSON.parse(readFileSync(join(work, "state", "backup-status.json"), "utf8")) as { repository?: { state: string }; snapshots: number };
  /** Backed up twice, proven, and stopped. */
  async function history(x: Awaited<ReturnType<typeof set>>) {
    const s = x.make();
    await s.start();
    for (let i = 0; i < 2; i++) expect((await s.backupNow("manual")).ok).toBe(true);
    expect(await s.proofNow()).toMatchObject({ value: { outcome: "passed" } });
    expect(await s.health()).toMatchObject({ status: "healthy" });
    await s.close();
  }

  it("a long backup: the status is still saved meanwhile, so the recovery page does not take it for a full disk", async () => {
    let finish = () => {};
    const slow = new Promise<void>((r) => (finish = r));
    const x = await set({ checkMs: { ready: 20, bad: 20 }, engine: (p) => ({ init: () => p.init(), open: () => p.open(), snapshots: () => p.snapshots(), backup: async (o: Parameters<BackupPort["backup"]>[0]) => (await slow, p.backup(o)) }) as BackupPort });
    const s = x.make();
    await s.start();
    const running = s.backupNow("manual");
    const at = () => (onDisk() as unknown as { updatedAt: string }).updatedAt;
    const first = at();
    await vi.waitFor(() => expect(at() > first).toBe(true));
    finish();
    expect((await running).ok).toBe(true);
    await s.close();
  });

  it("review 2: a long catch-up backup: the status is still saved meanwhile", async () => {
    let finish = () => {};
    const slow = new Promise<void>((r) => (finish = r));
    let wait = false;
    const x = await set({ checkMs: { ready: 20, bad: 20 }, engine: (p) => ({ init: () => p.init(), open: () => p.open(), snapshots: () => p.snapshots(), restore: (o: Parameters<BackupPort["restore"]>[0]) => p.restore(o), backup: async (o: Parameters<BackupPort["backup"]>[0]) => (wait && (await slow), p.backup(o)) }) as BackupPort });
    const s = x.make();
    await s.start();
    expect((await s.backupNow("manual")).ok).toBe(true);
    renameSync(x.f.repoDir, x.away);
    expect((await s.backupNow("manual")).ok).toBe(false);
    wait = true;
    renameSync(x.away, x.f.repoDir);
    await vi.waitFor(() => expect(onDisk().repository?.state).toBe("ready"));
    const at = () => (onDisk() as unknown as { updatedAt: string }).updatedAt;
    await new Promise((r) => setTimeout(r, 200)); // the catch-up backup is running
    const first = at();
    await vi.waitFor(() => expect(at() > first).toBe(true));
    finish();
    await s.idle();
    await s.close();
  });

  it("gone while the hub runs: said by itself; back: used again by itself, and the backup it missed is made", async () => {
    const x = await set({ checkMs: { ready: 20, bad: 20 } });
    await history(x);
    const s = x.make();
    await s.start();
    renameSync(x.f.repoDir, x.away);
    await vi.waitFor(async () => expect(await s.health()).toMatchObject({ status: "degraded", message: expect.stringMatching(/backup repository is not there.*backup disk connected/) }));
    await vi.waitFor(() => expect(onDisk().repository?.state).toBe("missing"));
    expect(onDisk().snapshots).toBe(2); // as last listed
    expect(await s.backupNow("scheduled")).toMatchObject({ ok: false });
    expect(s.status().lastBackup).toMatchObject({ outcome: "failed", code: "repository-missing" });
    expect(await s.proofNow()).toMatchObject({ value: { outcome: "failed", code: "repository-missing" } });
    expect(existsSync(x.f.repoDir)).toBe(false);
    renameSync(x.away, x.f.repoDir);
    await vi.waitFor(async () => expect(await s.health()).toMatchObject({ status: "healthy" }), { timeout: 3000 });
    expect(s.status()).toMatchObject({ snapshots: 3, repository: { state: "ready" }, lastBackup: { outcome: "ok" }, lastProof: { outcome: "passed" } });
    expect(x.logs.join("\n")).not.toContain(x.f.repoDir);
    await s.close();
  });

  const lost: Record<string, [(x: Awaited<ReturnType<typeof set>>) => Promise<void>, string]> = {
    "the status file lost": [async () => rmSync(join(work, "state", "backup-status.json")), "missing"],
    "repository.json lost": [async () => rmSync(join(work, "state", "repository.json")), "missing"],
    "both damaged": [async () => ["backup-status.json", "repository.json"].forEach((n) => writeFileSync(join(work, "state", n), "{")), "missing"],
  };
  for (const [what, [change, state]] of Object.entries(lost)) {
    it(`gone at start, ${what}: no new one is made`, async () => {
      const x = await set();
      await history(x);
      await change(x);
      renameSync(x.f.repoDir, x.away);
      const s = x.make();
      await s.start();
      expect(s.status().repository?.state).toBe(state);
      expect((await s.health()).status).toBe("degraded");
      expect((await s.backupNow("manual")).ok).toBe(false);
      expect(existsSync(x.f.repoDir)).toBe(false);
      await s.close();
      renameSync(x.away, x.f.repoDir);
      const again = x.make();
      await again.start();
      expect(again.status()).toMatchObject({ repository: { state: "ready" }, snapshots: 2 });
      expect((await again.backupNow("manual")).ok).toBe(true);
      await again.close();
    });
  }

  const other: Record<string, [string, (x: Awaited<ReturnType<typeof set>>) => Promise<void>]> = {
    "another repository": ["changed", async (x) => {
      renameSync(x.f.repoDir, x.away);
      expect((await x.f.port.init()).ok).toBe(true);
      expect((await x.f.port.backup({ sources: [{ name: "memory", path: join(work, "memory") }] })).ok).toBe(true);
    }],
    "an emptied one": ["older", async (x) => readdirSync(join(x.f.repoDir, "snapshots")).forEach((n) => rmSync(join(x.f.repoDir, "snapshots", n)))],
    "an older copy": ["older", async (x) => {
      const list = await x.f.port.snapshots();
      rmSync(join(x.f.repoDir, "snapshots", `${list.ok && list.value.at(-1)!.id}.snap`));
    }],
  };
  for (const [what, [state, change]] of Object.entries(other)) {
    it(`${what} in its place: said, and nothing is backed up to it`, async () => {
      const x = await set();
      await history(x);
      await change(x);
      const count = async () => ((await x.f.port.snapshots()) as { value: unknown[] }).value.length;
      const before = await count();
      const s = x.make();
      await s.start();
      expect(s.status()).toMatchObject({ repository: { state }, snapshots: 2 });
      const h = await s.health();
      expect(h).toMatchObject({ status: "degraded", message: expect.stringContaining("--use-repository") });
      expect(h.message).not.toContain(x.f.repoDir);
      expect((await s.backupNow("manual")).ok).toBe(false);
      expect(s.status().lastBackup).toMatchObject({ code: `repository-${state}` });
      expect(await count()).toBe(before);
      await s.close();
    });
  }

  it("retention, also another hub's that removes every backup this one made, is no alarm", async () => {
    const x = await set();
    await history(x);
    // The other hub: one backup of its own, keeping only the newest.
    await x.f.port.backup({ sources: [{ name: "memory", path: join(work, "memory") }] });
    await x.f.port.forget({ last: 1 });
    const s = x.make();
    await s.start();
    expect(s.status()).toMatchObject({ repository: { state: "ready" }, snapshots: 1 });
    expect((await s.health()).status).toBe("healthy");
    expect((await s.backupNow("manual")).ok).toBe(true);
    await s.close();
  });

  it("a wrong key is degraded from the start, and fine again once it is right", async () => {
    const x = await set();
    await history(x);
    writeFileSync(x.f.keyFile, "wrong\n");
    const s = x.make();
    await s.start();
    expect(await s.health()).toMatchObject({ status: "degraded", message: expect.stringContaining("the backup key does not open the backup repository") });
    expect(s.status().repository?.state).toBe("wrong-key");
    expect(await s.backupNow("manual")).toMatchObject({ error: { code: "permission-denied" } });
    writeFileSync(x.f.keyFile, `${x.f.key}\n`);
    expect((await s.snapshots()).ok).toBe(true);
    expect(s.status().repository?.state).toBe("ready");
    expect((await s.backupNow("manual")).ok).toBe(true);
    expect((await s.health()).status).toBe("healthy");
    await s.close();
  });

  it("a listing that fails, or an engine that throws, is degraded", async () => {
    let how = "ok";
    const x = await set({ engine: (p) => new Proxy(p, { get: (t, k) => (k === "snapshots" && how !== "ok" ? async () => { if (how === "throw") throw new Error("boom /secret/place"); return err(new NovaUnavailableError("x")); } : (t as unknown as Record<string, (...a: unknown[]) => unknown>)[k as string]!.bind(t)) }) });
    await history(x);
    for (how of ["fail", "throw"]) {
      const s = x.make();
      await s.start();
      expect(await s.health()).toMatchObject({ status: "degraded", message: expect.stringContaining("cannot be reached") });
      await s.close();
    }
    expect(x.logs.join()).not.toContain("/secret");
  });

  it("a wiped state folder: the repository there is taken up again; with none there a new one is made and said", async () => {
    const x = await set();
    await history(x);
    const s = x.make(join(work, "state-2"));
    await s.start();
    expect(s.status()).toMatchObject({ snapshots: 2, repository: { state: "ready" } });
    expect(s.status().repository?.createdAt).toBeUndefined();
    await s.close();
    renameSync(x.f.repoDir, x.away);
    const fresh = x.make(join(work, "state-3"));
    await fresh.start();
    expect(await fresh.health()).toMatchObject({ status: "degraded", message: expect.stringMatching(/no backup has been made yet.*a new backup repository was made on .*backup disk/) });
    expect((await fresh.backupNow("manual")).ok).toBe(true);
    expect(await fresh.health()).toMatchObject({ status: "healthy", message: expect.stringContaining("a new backup repository was made on") });
    // The disk is back: its history is not the repository this state folder knows.
    rmSync(x.f.repoDir, { recursive: true });
    renameSync(x.away, x.f.repoDir);
    await fresh.snapshots();
    expect(fresh.status().repository?.state).toBe("changed");
    await fresh.close();
  });

  it("a clock moved back, and a status file that cannot be saved, are said", async () => {
    let now = new Date("2026-12-06T12:00:00Z");
    const x = await set({ now: () => now });
    await history(x);
    const s = x.make();
    await s.start();
    now = new Date("2026-11-01T12:00:00Z");
    expect(await s.health()).toMatchObject({ status: "degraded", message: expect.stringContaining("the clock was moved back") });
    now = new Date("2026-12-06T12:30:00Z");
    expect((await s.health()).status).toBe("healthy");
    mkdirSync(join(work, "x"));
    renameSync(join(work, "state", "backup-status.json"), join(work, "x", "s"));
    mkdirSync(join(work, "state", "backup-status.json", "in-the-way"), { recursive: true });
    expect((await s.backupNow("manual")).ok).toBe(true);
    expect(await s.health()).toMatchObject({ status: "degraded", message: expect.stringContaining("status file cannot be saved") });
    await s.close();
  });
});
