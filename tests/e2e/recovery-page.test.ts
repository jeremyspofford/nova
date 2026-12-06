// The recovery page (docs/plans/phase1-backup-restore.md): novad serves it
// from the status file the hub writes, with no hub running at all. The
// status here is written by the real BackupService (a backup and a
// restore-proof on the test-only reference engine), so the Go reader is
// checked against what the TypeScript writer actually produces.

import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { validateBackupStatus } from "@nova/shared/backup-status-validator";
import { BackupService } from "@nova/core/backup/service";
import { restoreFromBackup } from "@nova/core/backup/restore";
import { referenceFixture } from "../contract/backup/reference-repo.ts";

const repo = join(import.meta.dirname, "../..");

function findGo(): string {
  for (const c of [process.env["GO"], "go", join(homedir(), ".local/go/bin/go"), "/usr/local/go/bin/go"]) {
    if (c && spawnSync(c, ["version"]).status === 0) return c;
  }
  throw new Error("the Go toolchain is needed to build novad for this test (set GO=/path/to/go)");
}

let work: string;
let novadBin: string;
const children: ChildProcess[] = [];

beforeAll(() => {
  work = mkdtempSync(join(tmpdir(), "nova-recovery-page-"));
  novadBin = join(work, "novad");
  const build = spawnSync(findGo(), ["build", "-o", novadBin, "./cmd/novad"], { cwd: join(repo, "apps/novad"), encoding: "utf8" });
  if (build.status !== 0) throw new Error(`go build failed:\n${build.stderr}`);
}, 120_000);

afterAll(() => {
  for (const c of children) c.kill("SIGKILL");
  rmSync(work, { recursive: true, force: true });
});

/** Starts `novad recovery` on a free loopback port; answers its base URL. */
async function startRecovery(statusFile: string): Promise<string> {
  const child = spawn(novadBin, ["recovery", "--listen", "127.0.0.1:0", "--backup-status", statusFile], { stdio: ["ignore", "pipe", "pipe"] });
  children.push(child);
  return new Promise((resolve, reject) => {
    let err = "";
    const t = setTimeout(() => reject(new Error(`novad recovery did not start: ${err}`)), 10_000);
    child.stderr!.on("data", (c: Buffer) => {
      err += c.toString();
      const m = /recovery page on (http:\/\/[^\s]+)\/recovery/.exec(err);
      if (m) {
        clearTimeout(t);
        resolve(m[1]!);
      }
    });
  });
}

describe("the recovery page (novad), with no hub running", () => {
  it("shows the backups the hub recorded, the restore-proof, and how to restore", async () => {
    const f = await referenceFixture();
    const src = join(work, "memory");
    mkdirSync(src, { recursive: true });
    writeFileSync(join(src, "a.md"), "---\nid: a\n---\nsomething\n");
    const stateDir = join(work, "state");
    const svc = new BackupService({
      engine: f.port,
      sources: () => [{ name: "memory", path: src }],
      stateDir,
      schedule: { backupAt: "03:00", proofAt: "03:30", timeZone: "America/New_York" },
      validateStatus: validateBackupStatus,
    });
    await svc.start();
    expect((await svc.backupNow("manual")).ok).toBe(true);
    expect((await svc.proofNow()).ok).toBe(true);
    svc.close();
    const statusFile = join(stateDir, "backup-status.json");
    expect(validateBackupStatus(JSON.parse(readFileSync(statusFile, "utf8"))).ok).toBe(true);

    const base = await startRecovery(statusFile);
    const res = await fetch(`${base}/recovery`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-security-policy")).toContain("default-src 'none'");
    const html = await res.text();
    expect(html).not.toContain("not in the format this novad knows");
    expect(html).toContain("Not checked"); // recovery mode never contacts the hub
    expect(html).toMatch(/1 file, \d+ bytes/);
    expect(html).toContain("all 1 file came back exactly as they were");
    expect(html).toContain("1 backup");
    expect(html).toContain("npm run hub:restore");
    expect(html).not.toContain(work); // no path
  });

  it("reads what a real restore writes (review 2: newer backups read, the SOUL file and config kept to compare)", async () => {
    const f = await referenceFixture();
    const src = join(work, "memory-r2");
    mkdirSync(src, { recursive: true });
    writeFileSync(join(src, "a.md"), "---\nid: a\n---\nsomething\n");
    const soul = join(work, "SOUL-r2.md");
    writeFileSync(soul, "soul\n");
    const stateDir = join(work, "state-r2");
    const schedule = { backupAt: "03:00", proofAt: "03:30", timeZone: "America/New_York" };
    const svc = new BackupService({ engine: f.port, sources: () => [{ name: "memory", path: src }], stateDir, schedule, soulFile: soul, validateStatus: validateBackupStatus });
    await svc.start();
    const first = await svc.backupNow("manual");
    expect(first.ok).toBe(true);
    expect((await svc.backupNow("manual")).ok).toBe(true);
    svc.close();
    const r = await restoreFromBackup({ engine: f.port, sources: [{ name: "memory", path: src }], stateDir, snapshotId: (first.ok && first.value.snapshotId) || "", validateStatus: validateBackupStatus, schedule });
    expect(r.ok).toBe(true);
    const statusFile = join(stateDir, "backup-status.json");
    const status = JSON.parse(readFileSync(statusFile, "utf8")) as { lastRestore: Record<string, unknown> };
    expect(status.lastRestore).toMatchObject({ outcome: "ok", newerSnapshots: 1, soulFile: "kept" });

    const base = await startRecovery(statusFile);
    const html = await (await fetch(`${base}/recovery`)).text();
    expect(html).not.toContain("not in the format this novad knows");
    expect(html).toContain("deletions read from all 1 newer backup");
    expect(html).toContain("the SOUL file from that backup was not put back");
    expect(html).not.toContain(work);
  });

  it("says plainly when there is no status yet", async () => {
    const base = await startRecovery(join(work, "nowhere", "backup-status.json"));
    const html = await (await fetch(`${base}/recovery`)).text();
    expect(html).toContain("There is no backup status here yet");
  });
});
