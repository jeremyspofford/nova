// The recovery page (docs/plans/phase1-backup-restore.md): the real novad
// beside a real hub, through the states an owner meets: up, the backup disk
// gone, down, starting, a restore running, interrupted and put back, a lock
// nobody can read, and up again. The status file, the lock and the journal of
// steps are the ones the hub and the restore command really write (on the
// test-only reference engine), so the Go reader is checked against the
// TypeScript writer; and each command the page names is run.

import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { NovaUnavailableError } from "@nova/contracts/errors/errors";
import { err } from "@nova/contracts/errors/result";
import type { BackupPort } from "@nova/contracts/ports/backup.port";
import { acquireDataLock, ENGINE_RUNNING_FILE, ENGINE_RUNS_DIR, lockIdentity } from "@nova/core/backup/lock";
import { restoreFromBackup } from "@nova/core/backup/restore";
import { hubBackupSources, hubDeletionCarriers } from "@nova/core/hub/composition-root/backup";
import { buildHub, type Hub } from "@nova/core/hub/composition-root/build";
import { parseHubConfig, type HubConfig } from "@nova/core/hub/composition-root/config";
import { restoreCommand, type RestoreCommandOptions } from "@nova/core/hub/composition-root/restore-command";
import { validateBackupStatus } from "@nova/shared/backup-status-validator";
import { referenceFixture } from "../contract/backup/reference-repo.ts";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 120_000 });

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
});

afterAll(() => {
  for (const c of children) c.kill("SIGKILL");
  rmSync(work, { recursive: true, force: true });
});

/** Starts novad and waits for what it prints on stderr; answers the match. */
function novad(args: string[], ready: RegExp): Promise<RegExpExecArray> {
  const child = spawn(novadBin, args, { stdio: ["ignore", "pipe", "pipe"] });
  children.push(child);
  return new Promise((resolve, reject) => {
    let err = "";
    const t = setTimeout(() => reject(new Error(`novad did not start: ${err}`)), 10_000);
    child.stderr.on("data", (c: Buffer) => {
      err += c.toString();
      const m = ready.exec(err);
      if (!m) return;
      clearTimeout(t);
      resolve(m);
    });
  });
}

const startRecovery = async (statusFile: string) => (await novad(["recovery", "--listen", "127.0.0.1:0", "--backup-status", statusFile], /recovery page on (http:\/\/[^\s]+\/recovery)/))[1]!;

/** The page as a reader sees it: no styles, no markup, entities decoded. */
async function read(url: string): Promise<string> {
  const res = await fetch(url);
  expect(res.status).toBe(200);
  const html = await res.text();
  expect(html).not.toContain(work); // no path, whatever the state
  return html
    .replace(/<style>[\s\S]*?<\/style>/g, "")
    .replace(/data-status="live"/g, "[fine]$&")
    .replace(/class="nova-notice"/g, ">[notice]<$&")
    .replace(/<span class="nova-dot" \[fine\][^>]*>/g, "[fine]")
    .replace(/<[^>]*>/g, " ")
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, " ");
}

async function until(url: string, words: string): Promise<string> {
  let text = "";
  for (let i = 0; i < 150; i++) {
    text = await read(url);
    if (text.includes(words)) return text;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`the page never said ${JSON.stringify(words)}:\n${text}`);
}

/** A hub machine under `dir`: a hub (in this process, on the reference engine) and its paired novad. */
async function machine(dir: string) {
  mkdirSync(dir, { recursive: true });
  const f = await referenceFixture();
  const stateDir = join(dir, "backup-state");
  const dataDir = join(dir, "hub");
  const m = {
    engine: f.port as BackupPort,
    repoDir: f.repoDir,
    stateDir,
    dataDir,
    url: "",
    hub: undefined as Hub | undefined,
    novad: undefined as ChildProcess | undefined,
    pair: async () => {},
    config: parseHubConfig(
      { listen: { host: "127.0.0.1", port: 0 }, dataDir, devAuthNamespaces: ["system", "personal"], devices: { heartbeatMs: 200 }, backup: { repository: f.repoDir, passwordFile: f.keyFile, stateDir, afterDeleteMs: 0, timeZone: "America/New_York", keep: { last: 3 } } },
      dir,
    ) as HubConfig,
    startHub: async () => {
      m.hub = await buildHub(m.config, { devAuth: true, version: "0.1.0-test", log: () => {}, backupEngine: () => m.engine });
      await m.hub.listen();
    },
    stopHub: async () => {
      await m.hub?.close();
      m.hub = undefined;
    },
    api: async (path: string, method = "POST", body?: unknown) => {
      const auth = { authorization: `Bearer ${m.hub!.devToken}`, connection: "close" }; // never a connection to the hub before
      const res = await fetch(new URL(path, m.hub!.url()), { method, ...(body === undefined ? { headers: auth } : { headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify(body) }) });
      return (await res.json()) as Record<string, unknown>;
    },
    owner: (path: string, body?: unknown) => m.api(path, "POST", body),
    run: async (options: Partial<RestoreCommandOptions>, typed: string[] = []) => {
      const output = new PassThrough();
      let out = "";
      output.on("data", (c: Buffer) => (out += c.toString("utf8")));
      const code = await restoreCommand({ config: m.config, engine: () => m.engine, input: Readable.from(typed.map((l) => `${l}\n`)), output, ...options });
      return { code, out };
    },
  };
  await m.startHub();
  m.config = { ...m.config, listen: { ...m.config.listen, port: Number(new URL(m.hub!.url()).port) } }; // the same address every time it starts

  m.pair = async () => {
    // Pair this machine's novad, as the owner would.
    const started = await m.owner("/api/pairings");
    const [, ...args] = (started["command"] as string).split(" ");
    const pair = spawn(novadBin, [...args, "--name", "beelink", "--state-dir", join(dir, "novad-state"), "--poll", "100ms"], { stdio: ["pipe", "pipe", "pipe"] });
    children.push(pair);
    const ended = new Promise((r) => pair.on("exit", r));
    pair.stdin.write(`${started["code"] as string}\n`);
    const fingerprint = await new Promise<string>((resolve, reject) => {
      let out = "";
      pair.on("exit", (code) => reject(new Error(`novad pair ended (${code}): ${out}`)));
      pair.stderr.on("data", (c: Buffer) => (out += c.toString()));
      pair.stdout.on("data", (c: Buffer) => {
        const m = /fingerprint reads:\s+([0-9a-f]{4}(?:-[0-9a-f]{4}){7})/.exec((out += c.toString()));
        if (m) resolve(m[1]!);
      });
    });
    await m.owner(`/api/pairings/${(started["pairing"] as { pairingId: string }).pairingId}/confirm`, { fingerprint });
    expect(await ended).toBe(0);
    const on = await novad(["run", "--state-dir", join(dir, "novad-state"), "--mesh", "loopback-dev", "--listen", "127.0.0.1:0", "--backup-status", join(stateDir, "backup-status.json")], /local status on (http:\/\/[^\s]+)\/health/);
    m.url = `${on[1]!}/recovery`;
    m.novad = children.at(-1)!;
  };
  await m.pair();
  return m;
}
type Machine = Awaited<ReturnType<typeof machine>>;

describe("after the data is lost, doing exactly what the page says", () => {
  let m: Machine;
  let memory: string;
  let n = 0;

  /** A machine with a memory and three backups of it, the last tested; the hub stopped. */
  beforeEach(async () => {
    m = await machine(join(work, `lost-${n++}`));
    const made = await m.owner("/api/memory", { namespace: "personal", body: "The mini PC is the hub.", title: "Hub" });
    memory = made["id"] as string;
    expect(memory, JSON.stringify(made)).toBeTruthy();
    for (let i = 0; i < 3; i++) {
      expect(await m.hub!.backup!.backupNow("manual")).toMatchObject({ ok: true });
    }
    expect(await m.owner("/api/backup/proof")).toMatchObject({ outcome: "passed" });
    await m.stopHub();
    await until(m.url, "Not running");
  });
  afterEach(async () => {
    await m.stopHub();
    for (const c of children.splice(0)) c.kill("SIGKILL");
  });

  const loseData = () => renameSync(m.dataDir, `${m.dataDir}.lost`);
  const loseState = () => renameSync(m.stateDir, `${m.stateDir}.lost`);

  /** Nothing on the page may send the owner to an empty hub, or call the backups none. */
  const saysRestoreFirst = (text: string) => {
    expect(text).toContain("before you start the hub");
    expect(text).not.toMatch(/Start it|npm run hub -- /);
    expect(text).not.toContain("No backup has been made yet");
    expect(text).not.toMatch(/\b0 backups/);
  };

  const instead = (engine: BackupPort, over: Partial<BackupPort>): BackupPort =>
    new Proxy(engine, {
      get: (t, k) => {
        const v = over[k as keyof BackupPort] ?? t[k as keyof BackupPort];
        return typeof v === "function" ? v.bind(t) : v;
      },
    });
  const failedRestore = async () => {
    const engine = m.engine;
    m.engine = instead(engine, { restore: async () => err(new NovaUnavailableError("test")) });
    const r = await m.run({}, ["restore"]);
    m.engine = engine;
    expect(r.code, r.out).toBe(1);
  };
  /** Ctrl-C while the backup is being fetched (after the typed word). */
  const cancelledRestore = async () => {
    const engine = m.engine;
    let interrupt = () => {};
    let cancelled = () => {};
    const done = new Promise<void>((r) => (cancelled = r));
    m.engine = instead(engine, {
      restore: async (o: Parameters<BackupPort["restore"]>[0]) => {
        if (o.paths) return engine.restore(o); // counting the runs, before the word
        interrupt();
        cancelled();
        return new Promise(() => {}); // the process is gone
      },
    });
    void m.run({ interrupts: (cleanUp) => ((interrupt = cleanUp), () => {}) }, ["restore"]);
    await done;
    m.engine = engine;
  };

  const hasItsData = async () => {
    expect(await m.api(`/api/memory/${memory}`, "GET")).toMatchObject({ body: expect.stringContaining("The mini PC is the hub.") });
  };

  it("everything gone: a cancelled and a failed restore change nothing the page says, and the restore brings the data back", async () => {
    loseData();
    loseState();
    saysRestoreFirst(await read(m.url));
    await cancelledRestore();
    saysRestoreFirst(await read(m.url));
    await failedRestore();
    const text = await read(m.url);
    saysRestoreFirst(text);
    expect(text).toContain("the backups could not be reached");
    const r = await m.run({}, ["restore", ""]);
    expect(r.code, r.out).toBe(0);
    const after = await read(m.url);
    expect(after).toContain("Your data was restored. Start the hub");
    expect(after).not.toContain("No backup has been made yet");
    expect(after).not.toMatch(/\b0 backups/);
    await m.startHub();
    const up = await until(m.url, "Answering");
    expect(up).toContain("No backup has been made since the restore");
    expect(up).not.toContain("No backup has been made yet");
    expect(up).not.toContain("started without its data");
    await hasItsData();
  });

  it("only the data gone: the page says to look for it and restore, not that a hub without it does not start", async () => {
    loseData();
    const text = await read(m.url);
    expect(text).toContain("check that the disk with its data is connected");
    expect(text).toContain("it would start empty");
    expect(text).not.toContain("If it does not start");
    await cancelledRestore();
    await failedRestore();
    expect(await read(m.url)).toContain("it would start empty");
    const r = await m.run({}, ["restore", ""]);
    expect(r.code, r.out).toBe(0);
    await m.startHub();
    const up = await until(m.url, "Answering");
    expect(up).not.toContain("started without its data");
    await hasItsData();
  });

  for (const all of [true, false]) {
    it(`${all ? "everything" : "only the data"} gone, and the hub was started all the same: said until the data is restored, whatever the empty hub backs up`, async () => {
      loseData();
      if (all) loseState();
      const real = await m.engine.snapshots();
      const newest = real.ok ? real.value.at(-1)! : undefined;
      await m.startHub();
      expect((await m.hub!.backup!.health()).message).toMatch(/started without its data.*stop the hub and restore/);
      for (let i = 0; i < 4; i++) expect(await m.owner("/api/backup/run")).toMatchObject({ outcome: "ok" });
      expect(await m.owner("/api/backup/proof")).toMatchObject({ outcome: "passed" });
      await m.stopHub();
      await m.startHub(); // and a restart does not make it forget
      const text = await until(m.url, "The hub started without its data");
      expect(text).toContain(`npm run hub:restore -- --config HUB_CONFIG --snapshot ${newest!.id}`);
      expect(text).not.toContain("Restore the newest, and");
      expect(text).not.toContain("Stop it (Ctrl-C in its terminal, or stop its service) and start it again");
      expect(text).not.toContain("Do not restore a backup");
      const kept = await m.engine.snapshots();
      expect(kept.ok && kept.value.map((s) => s.id)).toContain(newest!.id); // retention (the last 3) waits
      await m.stopHub();
      await cancelledRestore();
      await failedRestore();
      // Restoring the empty hub's own backup is not getting the data back: it is still said.
      const wrong = await m.run({}, ["restore", ""]);
      expect(wrong.out).toContain(`--snapshot ${newest!.id}`);
      expect(await read(m.url)).toContain("The hub started without its data");
      const r = await m.run({ snapshotId: newest!.id }, ["restore", ""]);
      expect(r.code, r.out).toBe(0);
      await m.startHub();
      const up = await until(m.url, "Answering");
      expect(up).not.toContain("The hub started without its data");
      await hasItsData();
      expect(await m.owner("/api/backup/run")).toMatchObject({ outcome: "ok" });
      expect((await m.hub!.backup!.health()).message ?? "").not.toContain("started without its data");
    });
  }

  // The disk with the data, away and back: the mount point is what the hub finds meanwhile.
  const unplug = () => {
    renameSync(m.dataDir, `${m.dataDir}.disk`);
    if (existsSync(`${m.dataDir}.under`)) renameSync(`${m.dataDir}.under`, m.dataDir);
  };
  const plugIn = () => {
    if (existsSync(m.dataDir)) renameSync(m.dataDir, `${m.dataDir}.under`);
    renameSync(`${m.dataDir}.disk`, m.dataDir);
  };
  const ids = async () => {
    const l = await m.engine.snapshots();
    return l.ok ? l.value.map((s) => s.id) : [];
  };
  const health = async () => (await m.hub!.backup!.health()).message ?? "";
  const backUp = async (n = 1) => {
    for (let i = 0; i < n; i++) expect(await m.owner("/api/backup/run")).toMatchObject({ outcome: "ok" });
    return (await ids()).at(-1)!;
  };

  it("review 2: the disk was not connected and could not be written: the hub never ran, and nothing is said of it", async () => {
    unplug();
    mkdirSync(m.dataDir, { mode: 0o500 });
    await expect(m.startHub()).rejects.toThrow(/EACCES/);
    plugIn();
    await m.startHub();
    expect(await until(m.url, "Answering")).not.toContain("without its data");
    expect(await health()).not.toContain("without its data");
    await backUp(2);
    expect(await ids()).toHaveLength(3); // retention works
  });

  it("review 2: the disk was not connected, the hub ran empty, and the disk is back: the warning ends, and the newest backup is truly named meanwhile", async () => {
    const real = (await ids()).at(-1)!;
    unplug();
    await m.startHub();
    expect(await health()).toMatch(/without its data.*connect/);
    await m.stopHub();
    const told = await read(m.url);
    expect(told).toContain("Is the disk with its data connected?");
    expect(told.indexOf("start the hub again")).toBeLessThan(told.indexOf("--snapshot"));
    await m.startHub();
    await backUp(4); // of the empty hub
    expect(await ids()).toContain(real);
    await m.stopHub();
    plugIn();
    await m.startHub();
    await hasItsData();
    const back = await until(m.url, "The hub's data is back");
    expect(back).not.toContain("Is the disk with its data connected?");
    expect(back).toContain(`--snapshot ${real}`); // the newest of that data, until the next backup
    expect(await health()).toContain("no backup has been made since the hub's data came back");
    expect((await m.run({}, [""])).code).toBe(1); // it runs
    const own = await backUp();
    expect(await ids()).toEqual(expect.arrayContaining([real, own])); // retention waits a week
    expect(await health()).not.toContain("data");
    const calm = await read(m.url);
    expect(calm).toContain("Restore the newest, and");
    expect(calm).not.toMatch(/without its data on|data is back/);

    // The disk goes away again: the same empty hub, and the newest real backup is the one made since.
    await m.stopHub();
    unplug();
    await m.startHub();
    expect(await until(m.url, "The hub started without its data")).toContain(`--snapshot ${own}`);
    await m.stopHub();
    plugIn();
    await m.startHub();
    expect(await health()).not.toContain("without its data");
    await hasItsData();
  });

  it("review 2: the disk came back while the backups cannot be reached: the old warning does not stay", async () => {
    unplug();
    await m.startHub();
    await backUp();
    await m.stopHub();
    plugIn();
    renameSync(m.repoDir, `${m.repoDir}.away`);
    await m.startHub();
    expect(await until(m.url, "Answering")).not.toContain("The hub started without its data");
    expect(await health()).not.toContain("started without its data");
  });

  it("review 2: retention goes on a week after the data came back", async () => {
    unplug();
    await m.startHub();
    await backUp();
    await m.stopHub();
    plugIn();
    await m.startHub();
    await backUp();
    expect((await ids()).length).toBe(5);
    await m.stopHub();
    const file = join(m.stateDir, "empty-hub.json");
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), backAt: new Date(Date.now() - 8 * 86_400_000).toISOString() }));
    await m.startHub();
    await backUp();
    expect((await ids()).length).toBe(3);
  });

  it("review 2: restoring an empty hub's backup does not end it; restoring one of the data does, also an older one", async () => {
    loseData();
    await m.startHub();
    const emptys = await backUp();
    const second = await backUp();
    await m.stopHub();
    const real = (await ids())[0]!;
    expect((await m.run({ snapshotId: emptys }, ["restore", ""])).code).toBe(0);
    expect(await read(m.url)).toContain("The hub started without its data");
    await m.startHub();
    expect(await health()).toContain("started without its data");
    await m.stopHub();
    expect((await m.run({ snapshotId: real }, ["restore", ""])).code).toBe(0);
    expect(await read(m.url)).not.toContain("The hub started without its data");
    await m.startHub();
    expect(await until(m.url, "The hub's data is back")).not.toContain("The hub started without its data");
    // Until it is backed up, the command's newest is the empty hub's, and it says so.
    await m.stopHub();
    expect((await m.run({}, ["no"])).out).toMatch(/made after that: it holds only what the hub had without it/);
    await m.startHub();
    await backUp();
    expect(await ids()).toEqual(expect.arrayContaining([real, emptys, second]));
    expect(await health()).not.toContain("without its data");
  });

  it("review 2: only the hub's key and paired machines gone is not its data gone", async () => {
    renameSync(join(m.dataDir, "devices"), join(m.dataDir, "devices.lost"));
    await m.startHub();
    expect(await health()).not.toContain("without its data");
    await hasItsData();
  });

  it("review 2: wiped, restored, then a restore that failed: the data is there", async () => {
    loseData();
    loseState();
    expect((await m.run({}, ["restore", ""])).code).toBe(0);
    await failedRestore();
    const text = await read(m.url);
    expect(text).toContain("Your data was restored. Start the hub");
    expect(text).not.toContain("did not finish, and no hub");
  });

  it("review 2: a restore cut off once every folder was in place, and --recover: restored", async () => {
    loseData();
    await m.startHub();
    await m.stopHub();
    const last = "services"; // the last source: every folder is in place, only the commit is not written
    const r = await restoreFromBackup({ engine: m.engine, sources: hubBackupSources(m.config), stateDir: m.stateDir, carriers: hubDeletionCarriers(m.config), schedule: { backupAt: "03:00", proofAt: "03:30", timeZone: "America/New_York" }, validateStatus: validateBackupStatus, crashAt: (step, source) => step === "done" && source === last });
    expect(r.ok).toBe(false);
    const marker = join(m.stateDir, "restore-in-progress.json");
    writeFileSync(marker, JSON.stringify({ ...JSON.parse(readFileSync(marker, "utf8")), committed: true }));
    const lockFile = join(m.stateDir, "data.lock");
    writeFileSync(lockFile, JSON.stringify({ ...JSON.parse(readFileSync(lockFile, "utf8")), bootId: "another-boot" }));
    const back = await m.run({ recover: true });
    expect(back.out).toContain("had already put every folder in place");
    const text = await read(m.url);
    expect(text).toMatch(/Last restore (\[fine\] )?Done/);
    expect(text).not.toContain("The hub started without its data");
  });

  it("the owner can say the empty hub is meant: --use-repository", async () => {
    loseData();
    loseState();
    await m.startHub();
    await m.stopHub();
    expect((await m.run({ useRepository: true }, ["no"])).code).toBe(1);
    expect(await read(m.url)).toContain("The hub started without its data");
    const r = await m.run({ useRepository: true }, ["use"]);
    expect(r.code, r.out).toBe(0);
    expect(await read(m.url)).not.toContain("started without its data");
    await m.startHub();
    expect((await m.hub!.backup!.health()).message).not.toContain("started without its data");
    expect(r.out).toContain("novad unpair --forget");

    // Review 3: it has another key than the one this machine was paired with; the way out works.
    const told = await until(m.url, "another key answers");
    expect(told).toContain("If you mean to keep this hub");
    expect(told).toContain("novad unpair --forget");
    expect(told).toContain("or another program answers");
    expect(await m.owner("/api/backup/run")).toMatchObject({ outcome: "ok" });
    expect(await m.owner("/api/backup/proof")).toMatchObject({ outcome: "passed" });
    const ended = new Promise((done) => m.novad!.on("exit", done));
    m.novad!.kill();
    await ended;
    const un = spawnSync(novadBin, ["unpair", "--forget", "--state-dir", join(m.dataDir, "..", "novad-state")], { encoding: "utf8" });
    expect(un.status, un.stderr).toBe(0);
    await m.pair();
    const fine = await until(m.url, "Answering");
    expect(fine).not.toContain("[notice]");
    expect(fine).toContain("[fine] Passed");
  });

  it("review 3: a wiped hub that started without its backup disk, then restored and --use-repository: it has its data", async () => {
    loseData();
    loseState();
    renameSync(m.repoDir, `${m.repoDir}.away`);
    await m.startHub();
    expect(await m.owner("/api/backup/run")).toMatchObject({ outcome: "ok" });
    await m.stopHub();
    rmSync(m.repoDir, { recursive: true });
    renameSync(`${m.repoDir}.away`, m.repoDir);
    await m.startHub();
    await m.stopHub();
    expect((await m.run({}, ["restore", ""])).code).toBe(0);
    expect((await m.run({ useRepository: true }, ["use"])).code).toBe(0);
    expect(await read(m.url)).not.toContain("hub started without its data");
    await m.startHub();
    expect(await until(m.url, "Answering")).not.toContain("hub started without its data");
    await hasItsData();
  });

  it("review 3: a cancelled or failed restore over a damaged status file is not a wiped machine", async () => {
    const file = join(m.stateDir, "backup-status.json");
    writeFileSync(file, "{");
    await cancelledRestore();
    await failedRestore();
    const text = await read(m.url);
    expect(text).toContain("The backup status file is damaged");
    expect(text).not.toContain("A restore was begun here");
  });

  it("review 3: another hub's backups in the same repository are not taken for the empty hub's", async () => {
    unplug();
    await m.startHub();
    await backUp();
    await m.stopHub();
    plugIn();
    await m.startHub();
    expect(await health()).toContain("data came back");
    await backUp();
    const other = join(m.dataDir, "..", "other-hub");
    mkdirSync(other);
    writeFileSync(join(other, "x"), "x");
    expect(await m.engine.backup({ sources: [{ name: "memory", path: other }], tags: [] })).toMatchObject({ ok: true });
    await m.hub!.backup!.snapshots();
    expect(await health()).not.toContain("data came back");
    expect(await read(m.url)).not.toContain("The hub's data is back");
  });

  it("review 3: a clock that was wrong when the data came back does not pause retention for years", async () => {
    unplug();
    await m.startHub();
    await backUp();
    await m.stopHub();
    plugIn();
    await m.startHub();
    await m.stopHub();
    const file = join(m.stateDir, "empty-hub.json");
    const backAt = () => (JSON.parse(readFileSync(file, "utf8")) as { backAt: string }).backAt;
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), backAt: "2099-01-01T00:00:00.000Z" }));
    await m.startHub();
    await backUp();
    expect(Date.parse(backAt())).toBeLessThanOrEqual(Date.now());
  });

  it("a wiped hub that started without its backup disk: once the disk is back, its backups are named", async () => {
    loseData();
    loseState();
    renameSync(m.repoDir, `${m.repoDir}.away`);
    await m.startHub(); // it makes a new, empty one
    expect(await m.owner("/api/backup/run")).toMatchObject({ outcome: "ok" });
    await m.stopHub();
    rmSync(m.repoDir, { recursive: true });
    renameSync(`${m.repoDir}.away`, m.repoDir);
    await m.startHub();
    const text = await read(m.url);
    expect(text).toContain("restore them first");
    expect(text).toContain("--use-repository");
    await m.stopHub();
    expect((await m.run({ useRepository: true }, ["use"])).code).toBe(0); // not restored first: still said
    await m.startHub();
    await until(m.url, "The hub started without its data");
    expect((await m.hub!.backup!.health()).message).toContain("started without its data");
  });

  it("everything gone, and the restore was interrupted: after --recover, still the restore first", async () => {
    loseData();
    loseState();
    const r = await restoreFromBackup({ engine: m.engine, sources: hubBackupSources(m.config), stateDir: m.stateDir, carriers: hubDeletionCarriers(m.config), schedule: { backupAt: "03:00", proofAt: "03:30", timeZone: "America/New_York" }, validateStatus: validateBackupStatus, crashAt: (step, source) => step === "swap" && source === "chat" });
    expect(r.ok).toBe(false);
    const lockFile = join(m.stateDir, "data.lock");
    writeFileSync(lockFile, JSON.stringify({ ...JSON.parse(readFileSync(lockFile, "utf8")), bootId: "another-boot" }));
    expect(await read(m.url)).toContain("--recover");
    const back = await m.run({ recover: true });
    expect(back.out).toContain("run the restore again before you start the hub");
    saysRestoreFirst(await read(m.url));
  });

  it("an empty hub that dies while it starts is still known to have started empty", async () => {
    loseData();
    loseState();
    const engine = m.engine;
    let asked = () => {};
    const starting = new Promise<void>((r) => (asked = r));
    m.engine = instead(engine, { init: () => (asked(), new Promise(() => {})) });
    void m.startHub();
    await starting; // its stores have made their folders, the backups were not looked at yet
    m.engine = engine;
    const lockFile = join(m.stateDir, "data.lock");
    writeFileSync(lockFile, JSON.stringify({ ...JSON.parse(readFileSync(lockFile, "utf8")), bootId: "another-boot" }));
    await m.startHub();
    expect((await m.hub!.backup!.health()).message).toContain("started without its data");
  });

  it("a hub whose config has no backups any more does not read as stopped for ever", async () => {
    const { backup: _, ...without } = m.config;
    const config = m.config;
    m.config = without as HubConfig;
    await m.startHub();
    m.config = config;
    const text = await until(m.url, "Answering, without backups");
    expect(text).toContain("Nothing is being backed up.");
  });

  it("a first hub on a new repository is not a lost one", async () => {
    expect(readFileSync(join(m.stateDir, "backup-status.json"), "utf8")).not.toContain('"newest"');
    await m.startHub();
    expect((await m.hub!.backup!.health()).message ?? "").not.toContain("started without its data");
  });
});

describe("the recovery page beside a real hub", () => {
  let m: Machine;
  let stateDir: string;
  let repoDir: string;
  let url: string;
  const startHub = () => m.startHub();
  const stopHub = () => m.stopHub();
  const owner = (path: string, body?: unknown) => m.owner(path, body);
  const run = (options: Partial<RestoreCommandOptions>, typed: string[] = []) => m.run(options, typed);
  const restoring = { schedule: { backupAt: "03:00", proofAt: "03:30", timeZone: "America/New_York" }, validateStatus: validateBackupStatus };

  beforeAll(async () => {
    m = await machine(work);
    ({ stateDir, repoDir, url } = m);
  });
  afterAll(stopHub);

  it("the hub is up: no backup yet, then backed up and tested", async () => {
    expect(await until(url, "Answering")).toContain("No backup has been made yet.");
    expect(await owner("/api/backup/run")).toMatchObject({ outcome: "ok" });
    expect(await owner("/api/backup/proof")).toMatchObject({ outcome: "passed" });
    const text = await read(url);
    expect(text).not.toContain("[notice]");
    expect(text).toContain("[fine]");
    expect(text).toMatch(/Kept 1 backup|Kept \[fine\]\s*1 backup/);
    expect(text).toMatch(/\d+ files? came back as they were/);
    expect(text).toContain("npm run hub:restore -- --config HUB_CONFIG --list");
  });

  it("the backup disk is gone, and comes back", async () => {
    renameSync(repoDir, `${repoDir}.away`);
    await owner("/api/backup/run");
    const text = await read(url);
    expect(text).toContain("[notice]");
    expect(text).toContain("Is the backup disk connected?");
    expect(text).toContain("--use-repository");
    renameSync(`${repoDir}.away`, repoDir);
    expect(await owner("/api/backup/run")).toMatchObject({ outcome: "ok" });
    expect(await owner("/api/backup/proof")).toMatchObject({ outcome: "passed" });
    expect(await read(url)).not.toContain("[notice]");
  });

  it("the hub is down: nothing it wrote reads as fine", async () => {
    await stopHub();
    const text = await until(url, "Not running");
    expect(text).toContain("start it the way you usually do");
    expect(text).toContain("None until the hub runs again");
    expect(text).not.toContain("[fine]");
  });

  it("the hub is starting", async () => {
    const lock = acquireDataLock(stateDir, "hub");
    expect(await read(url)).toContain("The hub is starting.");
    if (lock.ok) lock.value.release();
  });

  it("a restore runs, is interrupted, and --recover puts it back", async () => {
    const r = await restoreFromBackup({ ...restoring, engine: m.engine, sources: hubBackupSources(m.config), stateDir, carriers: hubDeletionCarriers(m.config), crashAt: (step, source) => step === "swap" && source === "memory" });
    expect(r.ok).toBe(false);
    // Its process (this one) still runs.
    const running = await read(url);
    expect(running).toContain("A restore is running.");
    expect(running).not.toContain("--recover");
    // The machine restarts.
    const lockFile = join(stateDir, "data.lock");
    writeFileSync(lockFile, JSON.stringify({ ...JSON.parse(readFileSync(lockFile, "utf8")), bootId: "another-boot" }));
    const text = await read(url);
    expect(text).toContain("A restore was interrupted, so the hub does not start.");
    expect(text).toContain("npm run hub:restore -- --config HUB_CONFIG --recover");
    expect(text).not.toContain("--clear-lock");
    await expect(startHub()).rejects.toThrow(/--recover/); // as the page says
    const back = await run({ recover: true });
    expect(back.code, back.out).toBe(0);
    const after = await read(url);
    expect(after).toContain("Not running");
    expect(after).toContain("Interrupted, then put back");
  });

  it("a lock nobody can read: --clear-lock", async () => {
    writeFileSync(join(stateDir, "data.lock"), "");
    expect(await read(url)).toContain("npm run hub:restore -- --config HUB_CONFIG --clear-lock");
    await expect(startHub()).rejects.toThrow(/--clear-lock/);
    const cleared = await run({ clearLock: true }, ["clear"]);
    expect(cleared.code, cleared.out).toBe(0);
    expect(await read(url)).toContain("Not running");
  });

  it("a restore, the folders it set aside, and --remove-replaced", async () => {
    const r = await run({}, ["restore", ""]);
    expect(r.code, r.out).toBe(0);
    expect(await read(url)).toMatch(/Last restore (\[fine\] )?Done/);
    await startHub();
    const text = await until(url, "Answering");
    expect(text).toContain("folders a restore replaced are still kept");
    expect(text).toContain("npm run hub:restore -- --config HUB_CONFIG --remove-replaced");
    await stopHub();
    const gone = await run({ removeReplaced: true }, ["remove"]);
    expect(gone.code, gone.out).toBe(0);
    await startHub();
    await until(url, "Answering");
    expect(await read(url)).not.toContain("still kept");
  });

  it("the backups were started over: --use-repository", async () => {
    await stopHub();
    cpSync(repoDir, `${repoDir}.old`, { recursive: true });
    rmSync(repoDir, { recursive: true });
    const o = await run({ useRepository: true }, ["new"]);
    expect(o.code, o.out).toBe(0);
    const text = await until(url, "Not running");
    expect(text).toContain("No backup has been made yet.");
    rmSync(repoDir, { recursive: true });
    renameSync(`${repoDir}.old`, repoDir);
  });

  it("the whole machine is wiped: the page says how to get the data back, not that there is none", async () => {
    rmSync(stateDir, { recursive: true });
    rmSync(join(work, "hub"), { recursive: true });
    const text = await read(url);
    expect(text).toContain("There is no backup status here.");
    expect(text).toContain("before you start the hub");
    expect(text).not.toContain("start it the way");
    const r = await run({}, ["restore", ""]);
    expect(r.code, r.out).toBe(0);
    await startHub();
    expect(await until(url, "Answering")).toMatch(/Last restore (\[fine\] )?Done/);
  });

  it("the status file is torn", async () => {
    await stopHub();
    const file = join(stateDir, "backup-status.json");
    writeFileSync(file, readFileSync(file, "utf8").slice(0, 100));
    const text = await until(url, "Not answering");
    expect(text).toContain("The backup status file is damaged");
    expect(text).not.toContain("[fine]");
    // As the page says: the hub writes a new one when it starts.
    await startHub();
    await until(url, "Answering");
    expect(await read(url)).not.toContain("is damaged");
  });
});

describe("novad recovery: only the page, no pairing", () => {
  it("is read-only, and answers only to this machine's names", async () => {
    mkdirSync(join(work, "empty"), { recursive: true });
    const url = await startRecovery(join(work, "empty", "backup-status.json"));
    expect(await read(url)).toContain("There is no backup status here.");
    expect((await fetch(url, { method: "POST" })).status).toBe(405);
    const as = (host: string) =>
      new Promise<number>((resolve, reject) => {
        request(url, { headers: { host } }, (res) => {
          res.resume();
          resolve(res.statusCode!);
        })
          .on("error", reject)
          .end();
      });
    expect(await as("localhost:7310")).toBe(200);
    expect(await as("rebound.example:7310")).toBe(421);
  });

  it("does not listen where the LAN could reach it", () => {
    const r = spawnSync(novadBin, ["recovery", "--listen", "0.0.0.0:0", "--backup-status", join(work, "none")], { encoding: "utf8", timeout: 5000 });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("the page has no sign-in");
  });
});

describe("a cancelled restore whose backup program did not end (issue #49)", () => {
  for (const noteFails of [false, true]) {
    it(`it says so and keeps the lock; the hub does not take it over until the program has ended${noteFails ? ", also when its note cannot be written" : ""}`, async () => {
      const m = await machine(join(work, noteFails ? "stuck-nonote" : "stuck"));
      try {
        expect(await m.owner("/api/backup/run")).toMatchObject({ outcome: "ok" });
        await m.stopHub();
        const stuck = spawn("sleep", ["60"]);
        await new Promise((r) => stuck.on("spawn", r));
        const started = Number(readFileSync(`/proc/${stuck.pid}/stat`, "utf8").split(") ")[1]!.split(" ")[19]);
        let interrupt = () => {};
        let cancelled = () => {};
        const done = new Promise<void>((r) => (cancelled = r));
        const engine = m.engine;
        m.engine = new Proxy(engine, {
          get: (t, k) => {
            const v =
              k === "restore"
                ? async (o: Parameters<BackupPort["restore"]>[0]) => {
                    if (o.paths) return engine.restore(o);
                    // The engine records the program it runs (as restic does), then is interrupted while it writes.
                    mkdirSync(join(m.stateDir, ENGINE_RUNS_DIR), { recursive: true });
                    writeFileSync(join(m.stateDir, ENGINE_RUNS_DIR, `${stuck.pid}.json`), JSON.stringify({ boot: lockIdentity().bootId, pidNamespace: lockIdentity().pidNs, pid: stuck.pid, started }));
                    mkdirSync(join(m.stateDir, "restore-5e7c"));
                    interrupt();
                    cancelled();
                    return new Promise(() => {});
                  }
                : t[k as keyof BackupPort];
            return typeof v === "function" ? v.bind(t) : v;
          },
        });
        const output = new PassThrough();
        let out = "";
        output.on("data", (c: Buffer) => (out += c.toString("utf8")));
        const stopEngine = () => {
          if (noteFails) writeFileSync(join(m.stateDir, ENGINE_RUNNING_FILE), ""), chmodSync(join(m.stateDir, ENGINE_RUNNING_FILE), 0o400);
          return [stuck.pid!];
        };
        void restoreCommand({ config: m.config, engine: () => m.engine, input: Readable.from(["restore\n"]), output, stopEngine, interrupts: (cleanUp) => ((interrupt = cleanUp), () => {}) });
        await done;
        m.engine = engine;
        expect(out).toContain(`Stopped, but the backup program (restic, process ${stuck.pid}) did not end`);
        expect(out).not.toContain("Nothing was changed");
        expect(existsSync(join(m.stateDir, "restore-5e7c"))).toBe(true);
        if (!noteFails) expect(JSON.parse(readFileSync(join(m.stateDir, ENGINE_RUNNING_FILE), "utf8"))).toMatchObject({ processes: [{ pid: stuck.pid }] });
        // This process is the restore that holds the lock: make it the lock of one that is gone.
        const lockFile = join(m.stateDir, "data.lock");
        const held = JSON.parse(readFileSync(lockFile, "utf8")) as Record<string, unknown>;
        expect(held).toMatchObject({ holder: "restore" });
        writeFileSync(lockFile, JSON.stringify({ ...held, pid: 2 ** 22 + 12345, procStart: undefined }));
        if (noteFails) rmSync(join(m.stateDir, ENGINE_RUNNING_FILE), { force: true }); // it was never written
        await expect(m.startHub()).rejects.toThrow(new RegExp(`restic, process ${stuck.pid}\\).*nothing starts on the data until it has ended`));
        expect(existsSync(join(m.stateDir, "restore-5e7c"))).toBe(true);
        stuck.kill("SIGKILL");
        await new Promise((r) => stuck.on("exit", r));
        await m.startHub();
        expect(existsSync(join(m.stateDir, "restore-5e7c"))).toBe(false);
      } finally {
        await m.stopHub();
      }
    });
  }
});
