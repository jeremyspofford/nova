// What is the restic adapter's own, beyond the suite (restic.test.ts): how
// restic is started, what a hang, a lock, damage or a hostile repository
// does, and which restic is accepted.

import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createServer } from "node:net";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { repositoryProblem, ResticBackup } from "@nova/adapter-backup-restic/backup";
import { findRestic, RESTIC_VERSION } from "@nova/adapter-backup-restic/release";
import { bootTime } from "@nova/adapter-backup-restic/locks";
import { startTicks, thisBoot, thisPidNamespace, type RunRecord } from "@nova/adapter-backup-restic/run";
import { fastResticFixture, restic, RESTIC } from "./restic-fixture.ts";
import { readTree } from "./suite.ts";
import { checkStagedTree } from "../../../core/backup/folders.ts";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

let work: string;
let n = 0;
beforeAll(() => {
  work = mkdtempSync(join(tmpdir(), "nova-restic-own-"));
});
afterAll(() => rmSync(work, { recursive: true, force: true }));
const fresh = (name: string) => join(work, `${name}-${++n}`);

/** A folder with a file in it. */
function folder(name = "src"): string {
  const d = fresh(name);
  mkdirSync(d);
  writeFileSync(join(d, "a.txt"), "hello\n");
  return d;
}

/** A program that stands in for restic. */
function fake(script: string): string {
  const f = fresh("fake-restic");
  writeFileSync(f, `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  return f;
}

const key = () => {
  const f = fresh("key");
  writeFileSync(f, "THE-PASSWORD\n", { mode: 0o600 });
  return f;
};

const code = (r: { ok: boolean; error?: { code: string } }) => (r.ok ? "ok" : r.error!.code);

async function repo() {
  const f = await fastResticFixture();
  expect(await f.port.init()).toMatchObject({ ok: true, value: { created: true } });
  return f;
}

describe("the restic program", () => {
  it("is this release or newer; a missing, broken or old one is a sentence, not a crash", () => {
    expect(findRestic()).toEqual({ path: RESTIC });
    expect(findRestic(join(work, "nothing"))).toMatchObject({ problem: expect.stringContaining("not where backup.restic says") });
    expect(findRestic(work)).toMatchObject({ problem: expect.stringContaining("not where backup.restic says") });
    expect(findRestic(fake("exit 1"))).toMatchObject({ problem: expect.stringContaining("does not run") });
    expect(findRestic(fake(`echo '{"version":"0.19.1"}'`))).toMatchObject({ problem: expect.stringMatching(/too old \(0\.19\.1; Nova needs 0\.20\.0 or newer\).*npm run restic:install/) });
    expect(findRestic(fake("echo restic 0.16.4 compiled with go1.21"))).toMatchObject({ problem: expect.stringContaining("too old (0.16.4") });
    for (const v of ["0.20.0", "0.20.3", "0.21.0", "1.0.0"]) expect(findRestic(fake(`echo '{"version":"${v}"}'`))).toHaveProperty("path");
    // Only the installed copy was checked against its release; any other says so.
    expect(findRestic(fake(`echo '{"version":"0.20.3"}'`))).toMatchObject({ unverified: "the restic in use is the one backup.restic names, not the one npm run restic:install checks against its release, so only its version (0.20.3) was checked" });
    expect(findRestic(RESTIC)).toEqual({ path: RESTIC });
    expect(RESTIC_VERSION).toBe("0.20.0");
  });

  it("keeps the repository in a folder only", () => {
    expect(repositoryProblem("/mnt/backup/nova")).toBeUndefined();
    for (const r of ["sftp:me@host:/x", "rest:https://me:SECRET@host/", "backup", "~/backup", ""]) {
      expect(repositoryProblem(r)).toContain("must be a folder");
      expect(repositoryProblem(r)).not.toContain("SECRET");
    }
  });

  it("gets neither the password nor the location on its command line, and nothing else of the hub's environment", async () => {
    const seen = fresh("seen");
    vi.stubEnv("NOVA_OTHER_SECRET", "leaked");
    vi.stubEnv("RESTIC_PASSWORD", "leaked");
    const port = new ResticBackup({ restic: fake(`{ echo "ARGS $*"; /usr/bin/env; } >> '${seen}'; exit 1`), repository: "/the/location", passwordFile: key() });
    await port.init();
    await port.open();
    await port.snapshots();
    await port.backup({ sources: [{ name: "data", path: folder() }], tags: ["manual"] });
    await port.verify();
    await port.forget({ last: 2 });
    vi.unstubAllEnvs();
    const text = readFileSync(seen, "utf8");
    expect(text).not.toMatch(/leaked|THE-PASSWORD/);
    const args = text.split("\n").filter((l) => l.startsWith("ARGS "));
    expect(args.length).toBeGreaterThanOrEqual(6);
    expect(args.join("\n")).not.toContain("/the/location");
    const names = new Set(text.split("\n").filter((l) => !l.startsWith("ARGS ")).map((l) => l.split("=")[0]!));
    for (const v of ["RESTIC_REPOSITORY", "RESTIC_PASSWORD_FILE", "RESTIC_PROGRESS_FPS", "TZ", "TMPDIR", "PWD", "OLDPWD", "SHLVL", "_", ""]) names.delete(v);
    expect([...names]).toEqual([]);
  });

  it("that disappears later is an error, not a crash", async () => {
    const port = new ResticBackup({ restic: join(work, "gone"), repository: "/the/location", passwordFile: key() });
    expect(code(await port.open())).toBe("unavailable");
    expect(code(await port.snapshots())).toBe("unavailable");
    expect((await port.health()).status).toBe("unhealthy");
  });

  it("that hangs is given up on, also when it ignores being asked to end; while it hangs, nothing waits again", async () => {
    const port = new ResticBackup({ restic: fake("trap '' TERM; while :; do /bin/sleep 0.1; done"), repository: "/the/location", passwordFile: key(), lookMs: 400, workMs: 400, killAfterMs: 300 });
    const started = Date.now();
    expect(code(await port.init())).toBe("timeout");
    expect(code(await port.open())).toBe("timeout");
    expect(code(await port.snapshots())).toBe("timeout");
    expect((await port.health()).status).toBe("unhealthy");
    expect(Date.now() - started).toBeLessThan(5000);
    expect(code(await port.backup({ sources: [{ name: "data", path: folder() }] }))).toBe("timeout");
  });
});

describe("the key file", () => {
  it("missing or empty is a wrong key, and restic is not run", async () => {
    const f = await repo();
    const empty = fresh("empty");
    writeFileSync(empty, "");
    for (const passwordFile of [empty, join(work, "no-key")]) {
      const port = f.make({ passwordFile });
      expect(code(await port.open())).toBe("permission-denied");
      expect(code(await port.snapshots())).toBe("permission-denied");
      expect(code(await port.init())).toBe("permission-denied");
    }
  });
});

describe("what is backed up", () => {
  it("odd names, in paths, excludes and what is asked back, mean themselves", async () => {
    const f = await repo();
    const dir = join(fresh("od[d] *na?me"), "s{r}c $HOME !x");
    for (const d of ["ke*p", "keep", "dr[o]p", "dro", "-x"]) mkdirSync(join(dir, d), { recursive: true });
    for (const d of ["ke*p", "keep", "dr[o]p", "dro", "-x"]) writeFileSync(join(dir, d, "f"), d);
    const s = await f.port.backup({ sources: [{ name: "data", path: dir, exclude: ["dr[o]p", "k*p"] }] });
    if (!s.ok) throw s.error;
    const all = fresh("t");
    expect(await f.port.restore({ snapshotId: s.value.id, target: all })).toMatchObject({ ok: true, value: { files: 4 } });
    expect(readdirSync(join(all, "data")).sort()).toEqual(["-x", "dro", "ke*p", "keep"]);
    const one = fresh("t");
    expect(await f.port.restore({ snapshotId: s.value.id, target: one, paths: ["data/ke*p", "data/-x/f", "data/../x", "data/absent"] })).toMatchObject({ ok: true, value: { files: 2 } });
    expect([...readTree(one).keys()].sort()).toEqual(["data", "data/-x", "data/-x/f", "data/ke*p", "data/ke*p/f"]);
  });

  it("folders nobody may write in, on the way and as the source itself, come back as they were", async () => {
    const f = await repo();
    const up = fresh("up");
    const dir = join(up, "src");
    mkdirSync(join(dir, "empty"), { recursive: true });
    writeFileSync(join(dir, "a"), "a");
    for (const d of [join(dir, "empty"), dir, up]) chmodSync(d, 0o555);
    const other = folder("other");
    const s = await f.port.backup({ sources: [{ name: "data", path: dir }, { name: "other", path: other }] });
    chmodSync(up, 0o755);
    chmodSync(dir, 0o755);
    if (!s.ok) throw s.error;
    const t = fresh("t");
    expect(await f.port.restore({ snapshotId: s.value.id, target: t })).toMatchObject({ ok: true });
    expect(readdirSync(t).sort()).toEqual(["data", "other"]);
    expect(statSync(join(t, "data")).mode & 0o777).toBe(0o555);
    expect(statSync(join(t, "data", "empty")).mode & 0o777).toBe(0o555);
    chmodSync(join(t, "data"), 0o755);
  });

  it("a source reached through a link is the folder it leads to; one inside another, or not there, is refused", async () => {
    const f = await repo();
    const dir = folder();
    const link = fresh("link");
    symlinkSync(work, link);
    const s = await f.port.backup({ sources: [{ name: "data", path: join(link, dir.slice(work.length + 1)) }] });
    if (!s.ok) throw s.error;
    const t = fresh("t");
    expect(await f.port.restore({ snapshotId: s.value.id, target: t })).toMatchObject({ ok: true, value: { files: 1 } });
    expect(code(await f.port.backup({ sources: [{ name: "a", path: dir }, { name: "b", path: link }, { name: "c", path: work }] }))).not.toBe("ok");
    expect(code(await f.port.backup({ sources: [{ name: "a", path: dir }, { name: "c", path: work }] }))).toBe("invalid-input");
    expect(code(await f.port.backup({ sources: [{ name: "a", path: dir }, { name: "c", path: join(work, "nope") }] }))).toBe("unavailable");
    const list = await f.port.snapshots();
    expect(list.ok && list.value.length).toBe(1);
  });

  it.skipIf(process.getuid!() === 0)("a file that cannot be read fails the backup, and the incomplete snapshot is not kept", async () => {
    const f = await repo();
    const dir = folder();
    writeFileSync(join(dir, "shut"), "x");
    chmodSync(join(dir, "shut"), 0);
    expect(code(await f.port.backup({ sources: [{ name: "data", path: dir }] }))).toBe("unavailable");
    expect(readdirSync(join(f.repoDir, "snapshots"))).toEqual([]);
    expect(await f.port.verify()).toEqual({ ok: true, value: { ok: true } });
  });

  it.skipIf(process.getuid!() === 0)("when the incomplete snapshot cannot be removed either, it says so", async () => {
    const f = await repo();
    const dir = folder();
    writeFileSync(join(dir, "shut"), "x");
    chmodSync(join(dir, "shut"), 0);
    const port = new ResticBackup({ restic: fake(`for a; do [ "$a" = forget ] && exit 1; done\nexec '${RESTIC}' "$@"`), repository: f.repoDir, passwordFile: f.keyFile });
    const r = await port.backup({ sources: [{ name: "data", path: dir }] });
    expect(r.ok).toBe(false);
    const [kept] = readdirSync(join(f.repoDir, "snapshots"));
    expect(!r.ok && r.error.message).toBe(`some files could not be read; the incomplete backup ${kept} could not be removed and is still listed (restic forget ${kept} removes it)`);
  });

  it.skipIf(process.getuid!() === 0)("a backup folder restic cannot write to fails at once, in plain words, and health says so; a restore still reads it", async () => {
    const f = await repo();
    const s = await f.port.backup({ sources: [{ name: "data", path: folder() }] });
    if (!s.ok) throw s.error;
    chmodSync(join(f.repoDir, "locks"), 0o555);
    try {
      const started = Date.now();
      for (const r of [await f.port.backup({ sources: [{ name: "data", path: folder() }] }), await f.port.forget({ last: 1 }), await f.port.verify()]) {
        expect(r).toMatchObject({ ok: false, error: { code: "unavailable", message: "the hub may not write to the backup folder; check its permissions" } });
      }
      expect(Date.now() - started).toBeLessThan(5000);
      expect(await f.port.health()).toMatchObject({ status: "unhealthy", message: "the hub may not write to the backup folder; check its permissions" });
      const t = fresh("t");
      mkdirSync(t);
      expect(code(await f.port.restore({ snapshotId: s.value.id, target: t }))).toBe("ok");
    } finally {
      chmodSync(join(f.repoDir, "locks"), 0o755);
    }
  });

  it("restic's own words for a read-only disk are said plainly", async () => {
    const port = new ResticBackup({ restic: fake(`echo '{"message_type":"exit_error","code":1,"message":"Fatal: unable to create lock in backend: open /the/location/locks/x: read-only file system"}' >&2; exit 1`), repository: "/the/location", passwordFile: key() });
    expect(await port.backup({ sources: [{ name: "data", path: folder() }] })).toMatchObject({ ok: false, error: { message: "the backup disk can only be read" } });
  });

  it("a full disk is said plainly", async () => {
    const port = new ResticBackup({ restic: fake(`echo '{"message_type":"exit_error","code":1,"message":"Fatal: unable to save snapshot: write /the/location/data/ab/x: no space left on device"}' >&2; exit 1`), repository: "/the/location", passwordFile: key() });
    const r = await port.backup({ sources: [{ name: "data", path: folder() }] });
    expect(r).toMatchObject({ ok: false, error: { code: "unavailable", message: "the disk is full" } });
  });

  it("a socket is left out (restic skips it); a pipe comes back as one, for core to refuse as a special file, not as damage", async () => {
    const f = await repo();
    const dir = folder();
    execFileSync("mkfifo", [join(dir, "pipe")]);
    const server = createServer().listen(join(dir, "sock"));
    await new Promise((r) => server.on("listening", r));
    try {
      const s = await f.port.backup({ sources: [{ name: "data", path: dir }] });
      if (!s.ok) throw s.error;
      const t = fresh("t");
      mkdirSync(t);
      expect(code(await f.port.restore({ snapshotId: s.value.id, target: t }))).toBe("ok");
      expect(readdirSync(join(t, "data")).sort()).toEqual(["a.txt", "pipe"]);
      expect(await checkStagedTree(t)).toMatchObject({ ok: false, problem: "special file" });
      expect(await f.port.verify()).toEqual({ ok: true, value: { ok: true } });
    } finally {
      server.close();
    }
  });

  it("leaves snapshots alone that Nova did not make", async () => {
    const f = await repo();
    const dir = folder();
    restic(f.repoDir, f.keyFile, ["backup", "-q", dir]);
    const theirs = readdirSync(join(f.repoDir, "snapshots"));
    for (let i = 0; i < 2; i++) expect(code(await f.port.backup({ sources: [{ name: "data", path: dir }] }))).toBe("ok");
    const list = await f.port.snapshots();
    expect(list.ok && list.value.length).toBe(2);
    expect(code(await f.port.restore({ snapshotId: theirs[0]!, target: fresh("t") }))).toBe("not-found");
    const gone = await f.port.forget({});
    expect(gone.ok && gone.value.removed).toEqual(list.ok && [list.value[0]!.id]);
    expect(readdirSync(join(f.repoDir, "snapshots"))).toContain(theirs[0]);
  });

  it("only a whole id names a snapshot", async () => {
    const f = await repo();
    const s = await f.port.backup({ sources: [{ name: "data", path: folder() }] });
    if (!s.ok) throw s.error;
    for (const id of ["latest", s.value.id.slice(0, 8), "", "--help", `${s.value.id}:/`]) expect(code(await f.port.restore({ snapshotId: id, target: fresh("t") }))).toBe("not-found");
  });
});

describe("locks", () => {
  const backup = (f: Awaited<ReturnType<typeof repo>>) => f.port.backup({ sources: [{ name: "data", path: folder() }] });
  // Finished locks only: restic writes one as <id>-tmp-<n>, syncs it and then renames it, and a
  // test that took (or removed) that name would race restic itself.
  const locks = (f: { repoDir: string }) => readdirSync(join(f.repoDir, "locks")).filter((n) => /^[0-9a-f]{64}$/.test(n));
  // What run.ts records for each restic Nova starts.
  const recordRun = (f: { runDir: string }, r: Partial<RunRecord> & { pid: number }) => {
    mkdirSync(f.runDir, { recursive: true });
    writeFileSync(join(f.runDir, `${r.pid}.json`), JSON.stringify({ boot: thisBoot(), pidNamespace: thisPidNamespace(), started: startTicks(r.pid) ?? 1, ...r }));
  };
  const deadPid = async () => {
    const dead = spawn("true");
    await new Promise((r) => dead.on("exit", r));
    return dead.pid!;
  };

  it("one a restic of Nova left when it was killed is removed, and the backup is made", async () => {
    const f = await repo();
    const pid = await deadPid();
    recordRun(f, { pid, started: 12345 });
    f.raw().lock({ time: new Date(), hostname: hostname(), pid, exclusive: true });
    expect(code(await backup(f))).toBe("ok");
    expect(locks(f)).toEqual([]);
    // The record went with it, and those of restic that ended normally too.
    expect(readdirSync(f.runDir)).toEqual([]);
  });

  it("a restic of Nova killed by a signal leaves its lock, and its record: the next call removes the lock (issue #49)", async () => {
    const f = await repo();
    const big = folder();
    for (let i = 0; i < 4; i++) writeFileSync(join(big, `big-${i}`), randomBytes(50 * 1024 * 1024));
    const running = f.port.backup({ sources: [{ name: "data", path: big }] });
    const resticNow = () =>
      readdirSync("/proc").filter((n) => /^\d+$/.test(n)).map(Number).filter((pid) => {
        try {
          const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
          return stat.includes("(restic)") && Number(stat.slice(stat.lastIndexOf(")") + 4).split(" ")[0]) === process.pid;
        } catch {
          return false;
        }
      });
    await vi.waitFor(() => expect(resticNow().length === 1 && locks(f).length === 1).toBe(true), { timeout: 20_000, interval: 20 });
    const [pid] = resticNow();
    process.kill(pid!, "SIGKILL");
    expect(await running).toMatchObject({ ok: false, error: { message: "restic was stopped before it finished (SIGKILL)" } });
    expect(locks(f)).toHaveLength(1);
    expect(readdirSync(f.runDir)).toEqual([`${pid}.json`]);
    expect(code(await f.port.forget({ last: 1 }))).toBe("ok");
    expect(locks(f)).toEqual([]);
    expect(readdirSync(f.runDir)).toEqual([]);
  });

  it("a restic that crashed (an exit code of none of its own) keeps its record too; a record stays while locks could not be listed (issue #51)", async () => {
    const f = await repo();
    const crashing = new ResticBackup({ restic: fake(`for a; do [ "$a" = backup ] && exit 2; done\nexec '${RESTIC}' "$@"`), repository: f.repoDir, passwordFile: f.keyFile, runDir: f.runDir });
    expect(code(await crashing.backup({ sources: [{ name: "data", path: folder() }] }))).toBe("unavailable");
    expect(readdirSync(f.runDir)).toHaveLength(1);
    // Its process is gone, but the locks cannot be listed: its record is kept, it may be the one a lock needs.
    const [crashed] = readdirSync(f.runDir);
    const pid = Number(crashed!.slice(0, -5));
    f.raw().lock({ time: new Date(), hostname: hostname(), pid, exclusive: true });
    const blind = new ResticBackup({ restic: fake(`for a; do [ "$a" = list ] && exit 1; done\nexec '${RESTIC}' "$@"`), repository: f.repoDir, passwordFile: f.keyFile, runDir: f.runDir });
    expect(code(await blind.backup({ sources: [{ name: "data", path: folder() }] }))).toBe("conflict");
    expect(readdirSync(f.runDir)).toContain(crashed);
    // Once they can be listed, the lock goes, and the record with it.
    expect(code(await f.port.backup({ sources: [{ name: "data", path: folder() }] }))).toBe("ok");
    expect(locks(f)).toEqual([]);
    expect(readdirSync(f.runDir)).toEqual([]);
  });

  it("a restic under another name (a renamed copy) still counts as a restic: its lock stays (issue #51)", async () => {
    const f = await repo();
    const copy = join(f.base, "restic_0.20.0");
    copyFileSync(RESTIC, copy);
    chmodSync(copy, 0o755);
    // A file just written can be "busy" to exec while another thread forks (ETXTBSY): try again.
    let byHand!: ChildProcess;
    let said = "";
    for (let i = 0; ; i++) {
      byHand = spawn(copy, ["--no-cache", "backup", "--stdin", "--stdin-filename", "x"], { env: { RESTIC_REPOSITORY: f.repoDir, RESTIC_PASSWORD_FILE: f.keyFile }, stdio: ["pipe", "ignore", "pipe"] });
      byHand.stderr!.on("data", (c: Buffer) => (said += c.toString()));
      const started = await new Promise<boolean>((res) => {
        byHand.once("spawn", () => res(true));
        byHand.once("error", (e: NodeJS.ErrnoException) => (e.code === "ETXTBSY" && i < 20 ? res(false) : res(true)));
      });
      if (started) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    let ended = "";
    const exited = new Promise((res) => byHand.once("close", (c, sig) => res((ended = `it ended (${sig ?? c}), saying: ${said}`))));
    try {
      await vi.waitFor(() => expect(locks(f).length, `the copy made no lock; it said: ${said}`).toBe(1), { timeout: 20_000, interval: 50 });
      rmSync(join(f.repoDir, "locks", locks(f)[0]!));
      // Dated before the copy started, as if the clock had stepped: only its name keeps it.
      const held = f.raw().lock({ time: new Date(Date.now() - 3_600_000), hostname: hostname(), pid: byHand.pid!, exclusive: false });
      recordRun(f, { pid: byHand.pid!, started: 1 });
      expect(code(await f.port.forget({ last: 1 })), ended).toBe("conflict");
      expect(locks(f), ended).toContain(held);
      expect(ended).toBe("");
    } finally {
      byHand.stdin!.end("data\n");
      await exited;
    }
  });

  it("one whose number another program has by now, started after the lock, or of an earlier boot and dated before this one, is removed", async () => {
    const before = (bootTime() ?? Date.now()) - 3_600_000;
    for (const [r, time] of [
      [{ pid: process.pid, started: 1 }, new Date(Date.now() - 3_600_000)], // this test started later
      [{ pid: process.pid, boot: "00000000-0000-0000-0000-000000000000" }, new Date(before)],
    ] as const) {
      const f = await repo();
      recordRun(f, r);
      f.raw().lock({ time, hostname: hostname(), pid: process.pid, exclusive: true });
      expect(code(await backup(f))).toBe("ok");
      expect(locks(f)).toEqual([]);
    }
  });

  it("a record of an earlier boot does not remove a lock made since this boot, even when no process has its number (issue #49)", async () => {
    const f = await repo();
    const pid = await deadPid();
    recordRun(f, { pid, boot: "00000000-0000-0000-0000-000000000000", started: 1 });
    const since = f.raw().lock({ time: new Date((bootTime() ?? 0) + 60_000), hostname: hostname(), pid, exclusive: true });
    expect(code(await backup(f))).toBe("conflict");
    expect(locks(f)).toEqual([since]);
  });

  it("a restic run by hand that has the number of a restic Nova ran before keeps its lock: the call is a conflict", async () => {
    // Reproduces issue #46 item 1: forget() removed this live lock.
    for (const r of [{ started: 1 }, { boot: "00000000-0000-0000-0000-000000000000" }, { started: 1, lockAge: 3_600_000 }]) {
      const f = await repo();
      const byHand = spawn(RESTIC, ["--no-cache", "backup", "--stdin", "--stdin-filename", "x"], { env: { RESTIC_REPOSITORY: f.repoDir, RESTIC_PASSWORD_FILE: f.keyFile }, stdio: ["pipe", "ignore", "pipe"] });
      let said = "";
      let ended = "";
      byHand.stderr!.on("data", (c: Buffer) => (said += c.toString()));
      byHand.once("exit", (c, sig) => (ended = `it ended (${sig ?? c}), saying: ${said}`));
      const why = () => `${JSON.stringify(r)}: ${ended}`;
      try {
        await vi.waitFor(() => expect(locks(f).length).toBe(1), { timeout: 20_000, interval: 50 });
        let [held] = locks(f);
        const { lockAge, ...record } = { lockAge: 0, ...r };
        if (lockAge > 0) {
          // As if the clock had stepped forward since: its lock looks older than the process (issue #49).
          rmSync(join(f.repoDir, "locks", held!));
          held = f.raw().lock({ time: new Date(Date.now() - lockAge), hostname: hostname(), pid: byHand.pid!, exclusive: false });
        }
        recordRun(f, { pid: byHand.pid!, ...record });
        expect(code(await f.port.forget({ last: 1 })), why()).toBe("conflict");
        expect(code(await backup(f)), why()).toBe("ok"); // a backup shares the lock
        expect(locks(f), why()).toContain(held);
        expect(ended, why()).toBe("");
      } finally {
        byHand.stdin!.end("data\n");
        if (byHand.exitCode === null && byHand.signalCode === null) await new Promise((res) => byHand.once("exit", res));
      }
    }
  });

  it("one of a process that runs, of another machine or container, or not started by Nova, stays: the call is a conflict", async () => {
    const f = await repo();
    const gone = await deadPid();
    const otherNs = await deadPid();
    recordRun(f, { pid: process.pid });
    recordRun(f, { pid: otherNs, pidNamespace: "pid:[1]", started: 1 });
    const kept = [
      f.raw().lock({ time: new Date(), hostname: hostname(), pid: process.pid, exclusive: true }), // runs
      f.raw().lock({ time: new Date(Date.now() - 86_400_000), hostname: "another-machine", pid: 2 ** 30, exclusive: true }),
      f.raw().lock({ time: new Date(Date.now() - 86_400_000), hostname: hostname(), pid: gone, exclusive: true }), // no record: restic run by hand, or another machine of the same name
      f.raw().lock({ time: new Date(Date.now() - 86_400_000), hostname: hostname(), pid: otherNs, exclusive: true }), // another container
    ];
    expect(code(await backup(f))).toBe("conflict");
    expect(code(await f.port.verify())).toBe("conflict");
    expect(code(await f.port.forget({ last: 1 }))).toBe("conflict");
    expect(locks(f).sort()).toEqual(kept.sort());
    // Looking takes no lock.
    expect(code(await f.port.open())).toBe("ok");
    expect(code(await f.port.snapshots())).toBe("ok");
  });

  it("without a run folder no lock is ever removed", async () => {
    const f = await repo();
    const port = new ResticBackup({ restic: RESTIC, repository: f.repoDir, passwordFile: f.keyFile });
    const pid = await deadPid();
    recordRun(f, { pid, started: 12345 });
    f.raw().lock({ time: new Date(), hostname: hostname(), pid, exclusive: true });
    expect(code(await port.backup({ sources: [{ name: "data", path: folder() }] }))).toBe("conflict");
  });
});

describe("a damaged repository", () => {
  const flip = (file: string) => {
    const b = readFileSync(file);
    b[b.length >> 1]! ^= 0xff;
    chmodSync(file, 0o600);
    writeFileSync(file, b);
  };
  const files = (dir: string) => readdirSync(dir, { recursive: true, encoding: "utf8" }).map((x) => join(dir, x)).filter((x) => statSync(x).isFile());

  it.each(["config", "keys", "snapshots", "index", "data", "data away"])("%s: an integrity error where it is read, and verify says so", async (what) => {
    const f = await repo();
    const s = await f.port.backup({ sources: [{ name: "data", path: folder() }] });
    if (!s.ok) throw s.error;
    const dir = join(f.repoDir, what.split(" ")[0]!);
    for (const file of statSync(dir).isFile() ? [dir] : files(dir)) {
      if (what === "data away") renameSync(file, join(f.base, `away-${++n}`));
      else flip(file);
    }
    const r = await f.port.restore({ snapshotId: s.value.id, target: fresh("t") });
    expect(r).toMatchObject({ ok: false, error: { code: "upstream-error", details: { cause: { summary: "integrity" } } } });
    expect(await f.port.verify()).toEqual({ ok: true, value: { ok: false } });
    expect(code(await f.port.open())).toBe(what === "config" || what === "keys" ? "upstream-error" : "ok");
    expect(code(await f.port.snapshots())).toBe(["config", "keys", "snapshots"].includes(what) ? "upstream-error" : "ok");
  });
});

describe("not damage", () => {
  it("a repository whose making was cut off before it had a key says so, not that the key is wrong", async () => {
    const f = await repo();
    for (const k of readdirSync(join(f.repoDir, "keys"))) renameSync(join(f.repoDir, "keys", k), join(f.base, `key-away-${k}`));
    expect(await f.port.open()).toMatchObject({ ok: false, error: { code: "unavailable", message: expect.stringContaining("never finished (it has no key)") } });
    rmSync(join(f.repoDir, "keys"), { recursive: true });
    expect(await f.port.open()).toMatchObject({ ok: false, error: { message: expect.stringContaining("never finished") } });
  });

  it("one that holds backups but lost its keys is not called unfinished (issue #49)", async () => {
    const f = await repo();
    expect(code(await f.port.backup({ sources: [{ name: "data", path: folder() }] }))).toBe("ok");
    for (const k of readdirSync(join(f.repoDir, "keys"))) renameSync(join(f.repoDir, "keys", k), join(f.base, `key-away-${k}`));
    const r = await f.port.open();
    expect(r).toMatchObject({ ok: false, error: { code: "upstream-error", details: { cause: { summary: "integrity" } } } });
    expect(!r.ok && r.error.message).not.toContain("never finished");
  });

  it("a repository unplugged during a restore is not there, not damaged", async () => {
    const f = await repo();
    const s = await f.port.backup({ sources: [{ name: "data", path: folder() }] });
    if (!s.ok) throw s.error;
    const away = join(f.base, "unplugged");
    const unplug = fake(`for a; do if [ "$a" = restore ]; then mv '${f.repoDir}' '${away}'; echo '{"message_type":"exit_error","code":1,"message":"Fatal: LoadRaw(<data/ab>): ciphertext verification failed"}' >&2; exit 1; fi; done\nexec '${RESTIC}' "$@"`);
    const port = new ResticBackup({ restic: unplug, repository: f.repoDir, passwordFile: f.keyFile });
    const t = fresh("t");
    mkdirSync(t);
    expect(await port.restore({ snapshotId: s.value.id, target: t })).toMatchObject({ ok: false, error: { code: "unavailable", message: "there is no backup repository there" } });
  });
});

describe("a hostile repository", () => {
  it("the planted snapshots are ones restic takes: a harmless one restores", async () => {
    const f = await repo();
    const id = await f.plantSnapshot([
      { path: "data", type: "dir" },
      { path: "data/sub", type: "dir" },
      { path: "data/sub/a.txt", type: "file", data: "harmless" },
      { path: "data/link", type: "link", target: "sub" },
    ]);
    const t = fresh("t");
    expect(await f.port.restore({ snapshotId: id, target: t })).toMatchObject({ ok: true, value: { files: 1 } });
    expect(readFileSync(join(t, "data", "sub", "a.txt"), "utf8")).toBe("harmless");
  });

  it("every way out of the folder is refused before anything is written", async () => {
    const f = await repo();
    const raw = f.raw();
    const outside = fresh("outside");
    mkdirSync(outside);
    const evil = [raw.file("planted", "x")];
    const data = (...nodes: object[]) => [raw.dir("data", nodes)];
    const source = (path: string, name = "data") => `nova-src:${name}:${Buffer.from(path).toString("base64url")}`;
    const cases: Record<string, string> = {
      "a link, then a folder of its name": raw.snapshot(data(raw.link("x", outside), raw.dir("x", evil))),
      "a folder, then a link of its name": raw.snapshot(data(raw.dir("x", evil), raw.link("x", outside))),
      "a link, then a file of its name": raw.snapshot(data(raw.link("x", join(outside, "planted")), raw.file("x", "x"))),
      "a folder twice, not in a row": raw.snapshot(data(raw.dir("x", evil), raw.file("y", "y"), raw.dir("x", evil))),
      "a folder called ..": raw.snapshot(data(raw.dir("..", [raw.dir("..", evil)]))),
      "a file called ..": raw.snapshot(data(raw.file("..", "x"))),
      "a folder called .": raw.snapshot(data(raw.dir(".", evil))),
      "a name with slashes": raw.snapshot(data(raw.file("../../planted", "x"))),
      "no name": raw.snapshot(data(raw.file("", "x"))),
      "a source that is a link": raw.snapshot([raw.link("data", outside)]),
      "a file outside the sources": raw.snapshot([raw.dir("data", []), raw.dir("etc", evil)]),
      "a source that is not a plain path": raw.snapshot(data(...evil), ["nova-backup", source("/data/../../x")]),
      "a source whose name is a path": raw.snapshot(data(...evil), ["nova-backup", source("/data", "../x")]),
      "a source twice": raw.snapshot(data(...evil), ["nova-backup", source("/data"), source("/data", "other")]),
    };
    for (const [what, id] of Object.entries(cases)) {
      const t = fresh("t");
      const r = await f.port.restore({ snapshotId: id, target: t });
      expect([what, code(r)]).toEqual([what, "upstream-error"]);
      expect([what, readdirSync(outside), existsSync(t)]).toEqual([what, [], false]);
    }
    const list = await f.port.snapshots();
    expect(list.ok && list.value.length).toBe(Object.keys(cases).length);
  });
});
