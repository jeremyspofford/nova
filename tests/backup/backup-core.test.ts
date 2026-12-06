// core/backup pieces on their own: the schedule, the manifest's unstable
// files, the backup settings' checks, the status file's schema, the
// after-delete backup and one-operation-at-a-time.

import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { validateBackupStatus } from "@nova/shared/backup-status-validator";
import { buildManifest, checkTree, pathKey, unstablePaths } from "@nova/core/backup/manifest";
import { nextDailyAt } from "@nova/core/backup/schedule";
import { BackupService } from "@nova/core/backup/service";
import { hubRunning, releaseHubLock, takeHubLock } from "@nova/core/backup/state";
import { backupSettingProblems } from "@nova/core/hub/composition-root/backup";
import { parseHubConfig } from "@nova/core/hub/composition-root/config";
import { referenceFixture } from "../contract/backup/reference-repo.ts";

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
    expect(c).toMatchObject({ checked: 3, mismatched: 2, missing: 0 });
    const skipped = await checkTree(restored, entries, new Set([pathKey("devices/m.md"), pathKey("devices/k.json")]));
    expect(skipped).toMatchObject({ checked: 1, mismatched: 0, skipped: 2 });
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

describe("the hub lock", () => {
  it("names a live process while held; released by its holder only", () => {
    const dir = join(work, "state");
    expect(hubRunning(dir)).toBe(false);
    takeHubLock(dir);
    expect(hubRunning(dir)).toBe(true);
    releaseHubLock(dir);
    expect(hubRunning(dir)).toBe(false);
    writeFileSync(join(dir, "hub.lock"), JSON.stringify({ pid: 2 ** 22 + 12345 })); // no such process
    expect(hubRunning(dir)).toBe(false);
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
    expect(parsed.ok && parsed.value).toMatchObject({ engine: "ready", snapshots: 1, lastProof: { outcome: "passed", checkedFiles: 2 } });
    expect(parsed.ok && Date.parse(parsed.value.nextBackupAt!)).toBeGreaterThan(Date.now());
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
