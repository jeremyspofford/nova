// The hub as the owner runs it (npm run hub, npm run hub:restore), with
// backups switched on in its config and nothing stood in for: real restic, real
// files. backup-restore-restic.test.ts runs everything else on restic.

import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { restic, RESTIC } from "../contract/backup/restic-fixture.ts";
import { readTree } from "../contract/backup/suite.ts";

vi.setConfig({ testTimeout: 180_000, hookTimeout: 60_000 });

const ROOT = join(import.meta.dirname, "../..");
const KEY = `key-${randomBytes(12).toString("hex")}`;
let work: string;
let repository: string;
let dataDir: string;
let hub: { child: ChildProcess; url: string; token: string } | undefined;
/** Everything the hub and the restore command said, and every answer of the hub. */
let said: string;

const keyFile = () => join(work, "key");
const configFile = () => join(work, "hub.json");
const stateDir = () => join(work, "state");

function configure(backup: object = {}) {
  writeFileSync(
    configFile(),
    JSON.stringify({ listen: { port: 0 }, dataDir, devAuthNamespaces: ["system", "personal"], backup: { repository, passwordFile: keyFile(), stateDir: stateDir(), afterDeleteMs: 0, timeZone: "UTC", ...backup } }),
  );
}

beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), "nova-restic-e2e-"));
  repository = join(work, "backup-disk-SECRETPLACE", "nova");
  dataDir = join(work, "data");
  mkdirSync(join(work, "backup-disk-SECRETPLACE"));
  writeFileSync(keyFile(), `${KEY}\n`, { mode: 0o600 });
  said = "";
  configure();
});

afterEach(async () => {
  await stopHub();
  // Whatever happened: neither the key nor where the backups are was ever said, or written in the state folder.
  for (const f of existsSync(stateDir()) ? readdirSync(stateDir(), { recursive: true, withFileTypes: true }) : []) if (f.isFile()) said += readFileSync(join(f.parentPath, f.name), "utf8");
  rmSync(work, { recursive: true, force: true });
  expect(said).not.toContain(KEY);
  expect(said).not.toContain("SECRETPLACE");
});

async function startHub(): Promise<void> {
  const child = spawn(process.execPath, [join(ROOT, "core/hub/composition-root/main.ts"), "--config", configFile(), "--dev-auth"], { stdio: ["ignore", "pipe", "pipe"] });
  const url = await new Promise<string>((resolve, reject) => {
    let out = "";
    const take = (c: Buffer) => {
      said += c.toString();
      out += c.toString();
      const m = /listening on (http:\S+)/.exec(out);
      if (m) resolve(m[1]!);
    };
    child.stdout!.on("data", take);
    child.stderr!.on("data", take);
    child.on("exit", () => reject(new Error(`the hub ended: ${out}`)));
  });
  hub = { child, url, token: readFileSync(join(dataDir, "dev-auth-token"), "utf8").trim() };
}

async function stopHub(signal: NodeJS.Signals = "SIGTERM"): Promise<void> {
  const h = hub;
  hub = undefined;
  if (!h || h.child.exitCode !== null) return;
  const gone = new Promise((r) => h.child.on("exit", r));
  h.child.kill(signal);
  await gone;
}

async function api<T>(path: string, body?: unknown): Promise<{ status: number; body: T }> {
  const r = await fetch(new URL(path, hub!.url), {
    headers: { authorization: `Bearer ${hub!.token}`, ...(body ? { "content-type": "application/json" } : {}) },
    ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
  });
  const text = await r.text();
  said += text;
  return { status: r.status, body: JSON.parse(text) as T };
}

const backupHealth = async () => (await api<{ components: { backup: { status: string; message?: string } } }>("/health")).body.components.backup;
const backUp = () => api<{ outcome: string; snapshotId: string }>("/api/backup/run", {});
const writeMemory = async (body: string) => {
  const r = await api<{ id: string }>("/api/memory", { namespace: "personal", title: "a memory", body });
  expect(r.status).toBe(201);
  return r.body.id;
};

/** npm run hub:restore */
function restoreCommand(input: string, ...args: string[]): { code: number | null; out: string } {
  const r = spawnSync(process.execPath, [join(ROOT, "core/hub/composition-root/restore.ts"), "--config", configFile(), ...args], { input, encoding: "utf8" });
  said += r.stdout + r.stderr;
  return { code: r.status, out: r.stdout + r.stderr };
}

const dataTree = () => new Map([...readTree(dataDir)].filter(([p]) => !/^logs(\/|$)|^dev-auth-token$|(^|\/)\.tmp(\/|$)/.test(p)));

const until = async (what: string, test: () => boolean, ms = 60_000) => {
  const end = Date.now() + ms;
  while (!test()) {
    if (Date.now() > end) throw new Error(`${what}: not within ${ms} ms`);
    await new Promise((r) => setTimeout(r, 5));
  }
};

/** The running restic processes whose parent was this. */
const resticOf = (ppid: number): number[] =>
  readdirSync("/proc").filter((n) => /^\d+$/.test(n)).map(Number).filter((pid) => {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      return stat.includes("(restic)") && Number(stat.slice(stat.lastIndexOf(")") + 4).split(" ")[0]) === ppid;
    } catch {
      return false;
    }
  });
/**
 * The files in the restore's staging folders now, with their sizes. The
 * restore moves and removes folders in there while this looks (each source is
 * restored into a scratch folder and renamed into place; before it asks, it
 * stages the background runs alone to count them, then removes that folder):
 * one gone meanwhile is skipped.
 */
const stagedFiles = (): { name: string; size: number }[] => {
  const found: { name: string; size: number }[] = [];
  const gone = (e: unknown) => ["ENOENT", "ENOTDIR"].includes((e as NodeJS.ErrnoException).code ?? "");
  const walk = (dir: string) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch (e) {
      if (gone(e)) return;
      throw e;
    }
    for (const e of entries) {
      const path = join(dir, e.name);
      if (e.isDirectory()) walk(path);
      else if (e.isFile()) {
        const st = statSync(path, { throwIfNoEntry: false });
        if (st) found.push({ name: e.name, size: st.size });
      }
    }
  };
  for (const d of existsSync(stateDir()) ? readdirSync(stateDir()).filter((n) => n.startsWith("restore-")) : []) walk(join(stateDir(), d));
  return found;
};
const alive = (pid: number) => {
  try {
    return !/\) Z /.test(readFileSync(`/proc/${pid}/stat`, "utf8"));
  } catch {
    return false;
  }
};

describe("the hub with restic", () => {
  it("a new machine: nothing left but the backup disk, the key and the config, and everything comes back", async () => {
    await startHub();
    const id = await writeMemory("The spare key is under the blue pot. 77aa");
    expect((await backUp()).status).toBe(201);
    expect((await api<{ outcome: string }>("/api/backup/proof", {})).body.outcome).toBe("passed");
    expect((await backupHealth()).status).toBe("healthy");
    await stopHub();
    const before = dataTree();
    rmSync(dataDir, { recursive: true });
    rmSync(stateDir(), { recursive: true });
    const r = restoreCommand("restore\n");
    expect(r.code, r.out).toBe(0);
    expect(dataTree()).toEqual(before);
    await startHub();
    expect((await api<{ body: string }>(`/api/memory/${id}`)).body.body).toContain("77aa");
  });

  it("the repository is gone: said, never made anew, and used again once it is back", async () => {
    await startHub();
    await writeMemory("x");
    expect((await backUp()).status).toBe(201);
    renameSync(repository, `${repository}-away`);
    expect((await backUp()).status).toBe(503);
    expect(await backupHealth()).toMatchObject({ status: "degraded", message: expect.stringContaining("the backup repository is not there") });
    await stopHub();
    await startHub();
    expect((await backupHealth()).message).toContain("the backup repository is not there");
    expect(existsSync(repository)).toBe(false);
    renameSync(`${repository}-away`, repository);
    expect((await backUp()).status).toBe(201);
    expect((await backupHealth()).status).toBe("healthy");
  });

  it("the wrong key: said, nothing is read or written, and the right one works again", async () => {
    await startHub();
    await writeMemory("x");
    expect((await backUp()).status).toBe(201);
    await stopHub();
    const before = readTree(repository);
    writeFileSync(keyFile(), "not-the-key\n");
    await startHub();
    expect(await backupHealth()).toMatchObject({ status: "degraded", message: expect.stringContaining("the backup key does not open the backup repository") });
    expect((await backUp()).status).toBe(503);
    await stopHub();
    expect(restoreCommand("restore\n")).toMatchObject({ code: 1, out: expect.stringContaining("the backup key does not open the backup repository") });
    expect(readTree(repository)).toEqual(before);
    writeFileSync(keyFile(), `${KEY}\n`);
    await startHub();
    expect((await backUp()).status).toBe(201);
  });

  it.each(["the hub alone", "the hub and restic (a power cut)"])("killed in the middle of a backup: %s", async (who) => {
    configure({ keep: { last: 1 } });
    await startHub();
    const id = await writeMemory("kept 4d4d");
    expect((await backUp()).status).toBe(201);
    // Enough that restic is still at it when it is killed.
    for (let i = 0; i < 6; i++) writeFileSync(join(dataDir, "services", `big-${i}`), randomBytes(50 * 1024 * 1024));
    const asked = backUp().catch(() => undefined);
    const locks = () => readdirSync(join(repository, "locks")).filter((n) => /^[0-9a-f]{64}$/.test(n)); // finished ones, not restic's <id>-tmp-<n>
    await until("restic at work", () => locks().length > 0);
    const [pid] = resticOf(hub!.child.pid!);
    expect(pid).toBeDefined();
    const killed = stopHub("SIGKILL");
    if (who !== "the hub alone") {
      process.kill(pid!, "SIGKILL");
      await until("restic gone", () => !alive(pid!));
      expect(locks().length).toBe(1);
    }
    await Promise.all([killed, asked]);
    await until("restic gone", () => !alive(pid!));
    for (let i = 0; i < 6; i++) writeFileSync(join(dataDir, "services", `big-${i}`), "small now");

    // The next backup removes the one before it, which no lock left behind may stop.
    await startHub();
    const next = await backUp();
    expect(next.body).toMatchObject({ outcome: "ok" });
    expect(readdirSync(join(repository, "snapshots"))).toEqual([next.body.snapshotId]);
    expect(locks()).toEqual([]);
    expect((await api<{ outcome: string }>("/api/backup/proof", {})).body.outcome).toBe("passed");
    expect(restic(repository, keyFile(), ["check", "--read-data"])).toContain("no errors were found");
    await stopHub();
    rmSync(dataDir, { recursive: true });
    expect(restoreCommand("restore\n").code).toBe(0);
    await startHub();
    expect((await api<{ body: string }>(`/api/memory/${id}`)).body.body).toContain("4d4d");
  });

  it("Ctrl-C while restic is writing the restore: it is stopped first, nothing of it stays, and nothing was changed", async () => {
    await startHub();
    const id = await writeMemory("kept 9c9c");
    for (let i = 0; i < 8; i++) writeFileSync(join(dataDir, "services", `big-${i}`), randomBytes(50 * 1024 * 1024));
    expect((await backUp()).status).toBe(201);
    await stopHub();
    const before = dataTree();
    const child = spawn(process.execPath, [join(ROOT, "core/hub/composition-root/restore.ts"), "--config", configFile()], { stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    child.stdout!.on("data", (c: Buffer) => {
      out += c.toString();
      if (c.toString().includes('Type the word "restore"')) child.stdin!.write("restore\n");
    });
    child.stderr!.on("data", (c: Buffer) => (out += c.toString()));
    const exited = new Promise<number | null>((r) => child.on("exit", (code) => r(code)));
    // restic is writing into the staging folder: some of the big files are there, not all.
    const written = () => stagedFiles().reduce((n, f) => n + (f.name.startsWith("big-") ? f.size : 0), 0);
    await until("restic writing", () => written() > 20 * 1024 * 1024);
    const restics = resticOf(child.pid!);
    expect(restics.length).toBe(1);
    // From Ctrl-C on: while restic runs, what it writes into stays (it is removed only once restic has ended).
    const staging = readdirSync(stateDir()).filter((n) => n.startsWith("restore-"));
    let removedWhileRunning = false;
    const watch = setInterval(() => {
      if (restics.some(alive) && staging.some((n) => !existsSync(join(stateDir(), n)))) removedWhileRunning = true;
    }, 2);
    child.kill("SIGINT");
    expect(await exited).toBe(130);
    clearInterval(watch);
    expect(removedWhileRunning).toBe(false);
    said += out;
    expect(out).toContain("Cancelled. Nothing was changed.");
    expect(restics.filter(alive)).toEqual([]);
    // Nothing writes there any more, and nothing of it is left.
    await new Promise((r) => setTimeout(r, 2000));
    expect(readdirSync(stateDir()).filter((n) => n.startsWith("restore-"))).toEqual([]);
    expect(dataTree()).toEqual(before);
    await startHub();
    expect((await api<{ body: string }>(`/api/memory/${id}`)).body.body).toContain("9c9c");
  });

  it("a restore killed outright while restic writes: the hub does not start, nor remove what restic writes, until restic has ended (issue #49)", async () => {
    await startHub();
    const id = await writeMemory("kept 4b4b");
    for (let i = 0; i < 6; i++) writeFileSync(join(dataDir, "services", `big-${i}`), randomBytes(50 * 1024 * 1024));
    expect((await backUp()).status).toBe(201);
    await stopHub();
    const before = dataTree();
    const child = spawn(process.execPath, [join(ROOT, "core/hub/composition-root/restore.ts"), "--config", configFile()], { stdio: ["pipe", "pipe", "pipe"] });
    child.stdout!.on("data", (c: Buffer) => {
      said += c.toString();
      if (c.toString().includes('Type the word "restore"')) child.stdin!.write("restore\n");
    });
    const exited = new Promise((r) => child.on("exit", r));
    const staged = () => (existsSync(stateDir()) ? readdirSync(stateDir()).filter((n) => n.startsWith("restore-")) : []);
    await until("restic writing", () => stagedFiles().some((f) => f.name.startsWith("big-")));
    const [restic] = resticOf(child.pid!);
    expect(restic).toBeDefined();
    // restic is held where it is (it is still running), and the restore is killed: no Ctrl-C, no note.
    process.kill(restic!, "SIGSTOP");
    child.kill("SIGKILL");
    await exited;
    const staging = staged();
    try {
      const refused = spawnSync(process.execPath, [join(ROOT, "core/hub/composition-root/main.ts"), "--config", configFile(), "--dev-auth"], { encoding: "utf8", timeout: 60_000 });
      said += refused.stdout + refused.stderr;
      expect(refused.status).not.toBe(0);
      expect(refused.stdout + refused.stderr).toMatch(new RegExp(`the restore that held the data lock is gone, but a backup program it started \\(restic, process ${restic}\\) still runs`));
      expect(staged()).toEqual(staging);
    } finally {
      process.kill(restic!, "SIGKILL");
      process.kill(restic!, "SIGCONT");
    }
    await until("restic gone", () => !alive(restic!));
    await startHub();
    expect(staged()).toEqual([]);
    expect(dataTree()).toEqual(before);
    expect((await api<{ body: string }>(`/api/memory/${id}`)).body.body).toContain("4b4b");
  });

  it.skipIf(process.getuid!() === 0)("a backup folder the hub may not write to: the backup fails at once, and health and the reply say why (issue #49)", async () => {
    await startHub();
    expect((await backUp()).status).toBe(201);
    chmodSync(join(repository, "locks"), 0o555);
    try {
      const started = Date.now();
      const r = await backUp();
      expect(Date.now() - started).toBeLessThan(10_000);
      expect(r.status).toBe(503);
      expect(JSON.stringify(r.body)).toContain("the hub may not write to the backup folder");
      expect(await backupHealth()).toMatchObject({ status: "degraded", message: expect.stringContaining("the hub may not write to the backup folder") });
    } finally {
      chmodSync(join(repository, "locks"), 0o755);
    }
    expect((await backUp()).status).toBe(201);
  });

  it("restic is missing or too old: the hub starts and says what to do", async () => {
    configure({ restic: join(work, "no-restic") });
    await startHub();
    expect(await backupHealth()).toMatchObject({ status: "degraded", message: expect.stringMatching(/nothing is being backed up: restic, the backup program, is not where backup\.restic says.*npm run restic:install/) });
    expect((await backUp()).status).toBe(503);
    await stopHub();
    const old = join(work, "old-restic");
    writeFileSync(old, "#!/bin/sh\necho restic 0.16.4 compiled with go1.21.3 on linux/amd64\n", { mode: 0o755 });
    configure({ restic: old });
    await startHub();
    expect((await backupHealth()).message).toContain("too old (0.16.4; Nova needs 0.20.0 or newer)");
  });

  it("a backup disk that hangs: the hub starts all the same", async () => {
    const hung = join(work, "hung-restic");
    writeFileSync(hung, `#!/bin/sh\n[ "$1" = version ] && exec '${RESTIC}' "$@"\ntrap '' TERM\nexec /bin/sleep 600\n`, { mode: 0o755 });
    configure({ restic: hung });
    const started = Date.now();
    await startHub();
    expect(Date.now() - started).toBeLessThan(40_000);
    expect(await backupHealth()).toMatchObject({ status: "degraded", message: expect.stringContaining("the backup repository cannot be reached") });
  });

  it("a key or a repository where it must not be: the hub does not start", async () => {
    for (const [backup, why] of [
      [{ repository: join(dataDir, "memory", "SECRETPLACE") }, "must not be inside each other"],
      [{ repository: work }, "must not be inside each other"],
      [{ repository: "sftp:me:pass@host:/SECRETPLACE" }, "backup.repository must be a folder on this machine"],
    ] as const) {
      configure(backup);
      await expect(startHub()).rejects.toThrow(why);
    }
  });
});
