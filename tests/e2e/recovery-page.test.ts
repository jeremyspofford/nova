// The recovery page (docs/plans/phase1-backup-restore.md): the real novad
// beside a real hub, through the states an owner meets: up, the backup disk
// gone, down, starting, a restore running, interrupted and put back, a lock
// nobody can read, and up again. The status file, the lock and the journal of
// steps are the ones the hub and the restore command really write (on the
// test-only reference engine), so the Go reader is checked against the
// TypeScript writer; and each command the page names is run.

import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { acquireDataLock } from "@nova/core/backup/lock";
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

describe("the recovery page beside a real hub", () => {
  let config: HubConfig;
  let stateDir: string;
  let repoDir: string;
  let engine: Awaited<ReturnType<typeof referenceFixture>>["port"];
  let hub: Hub | undefined;
  let url: string;

  const startHub = async () => {
    hub = await buildHub(config, { devAuth: true, version: "0.1.0-test", log: () => {}, backupEngine: () => engine });
    await hub.listen();
  };
  const stopHub = async () => {
    await hub?.close();
    hub = undefined;
  };
  const owner = async (path: string, body?: unknown) => {
    const auth = { authorization: `Bearer ${hub!.devToken}` };
    const res = await fetch(new URL(path, hub!.url()), { method: "POST", ...(body === undefined ? { headers: auth } : { headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify(body) }) });
    return (await res.json()) as Record<string, unknown>;
  };
  const run = async (options: Partial<RestoreCommandOptions>, typed: string[] = []) => {
    const output = new PassThrough();
    let out = "";
    output.on("data", (c: Buffer) => (out += c.toString("utf8")));
    const code = await restoreCommand({ config, engine: () => engine, input: Readable.from(typed.map((l) => `${l}\n`)), output, ...options });
    return { code, out };
  };
  const restoring = { schedule: { backupAt: "03:00", proofAt: "03:30", timeZone: "America/New_York" }, validateStatus: validateBackupStatus };

  beforeAll(async () => {
    const f = await referenceFixture();
    engine = f.port;
    repoDir = f.repoDir;
    stateDir = join(work, "backup-state");
    config = parseHubConfig(
      { listen: { host: "127.0.0.1", port: 0 }, dataDir: join(work, "hub"), devices: { heartbeatMs: 200 }, backup: { repository: f.repoDir, passwordFile: f.keyFile, stateDir, afterDeleteMs: 0, timeZone: "America/New_York" } },
      work,
    );
    await startHub();
    config = { ...config, listen: { ...config.listen, port: Number(new URL(hub!.url()).port) } }; // the same address every time it starts

    // Pair this machine's novad, as the owner would.
    const started = await owner("/api/pairings");
    const [, ...args] = (started["command"] as string).split(" ");
    const pair = spawn(novadBin, [...args, "--name", "beelink", "--state-dir", join(work, "novad-state"), "--poll", "100ms"], { stdio: ["pipe", "pipe", "pipe"] });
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
    await owner(`/api/pairings/${(started["pairing"] as { pairingId: string }).pairingId}/confirm`, { fingerprint });
    expect(await ended).toBe(0);

    const m = await novad(["run", "--state-dir", join(work, "novad-state"), "--mesh", "loopback-dev", "--listen", "127.0.0.1:0", "--backup-status", join(stateDir, "backup-status.json")], /local status on (http:\/\/[^\s]+)\/health/);
    url = `${m[1]!}/recovery`;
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
    expect(text).toContain("npm run hub -- --config HUB_CONFIG");
    expect(text).toContain("None until the hub runs again");
    expect(text).not.toContain("[fine]");
  });

  it("the hub is starting", async () => {
    const lock = acquireDataLock(stateDir, "hub");
    expect(await read(url)).toContain("The hub is starting.");
    if (lock.ok) lock.value.release();
  });

  it("a restore runs, is interrupted, and --recover puts it back", async () => {
    const r = await restoreFromBackup({ ...restoring, engine, sources: hubBackupSources(config), stateDir, carriers: hubDeletionCarriers(config), crashAt: (step, source) => step === "swap" && source === "memory" });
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
    expect(text).not.toContain("npm run hub -- --config");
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
