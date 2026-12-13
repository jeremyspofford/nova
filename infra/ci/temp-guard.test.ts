// infra/ci/temp-guard.ts, run for real: interrupted by a signal, it stops the
// command (and what it started, also outside its group) and removes its run
// folder; at start it removes run folders whose guard is gone and never one
// whose guard runs, in any PID namespace; with CI set, nova-* entries made
// outside TMPDIR fail.

import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, readlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { tempDir } from "../../tests/support/temp.ts";

const GUARD = join(import.meta.dirname, "temp-guard.ts");
const LINUX = existsSync("/proc/self/ns/pid") && existsSync("/proc/sys/kernel/random/boot_id");
const HERE = LINUX ? { boot: readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim(), pidNs: readlinkSync("/proc/self/ns/pid") } : { boot: "", pidNs: "" };
const BWRAP = ["bwrap", "--unshare-pid", "--bind", "/", "/", "--dev", "/dev", "--proc", "/proc"];
const hasBwrap = spawnSync(BWRAP[0]!, [...BWRAP.slice(1), "true"]).status === 0;

/** The guard's environment: its temp folder is `base`, CI unset unless asked. */
function envFor(base: string, ci = false): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, TMPDIR: base };
  delete env["CI"];
  if (ci) env["CI"] = "true";
  return env;
}

const runDirs = (base: string) => readdirSync(base).filter((n) => n.startsWith("nova-tmpguard-"));
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const readPid = (file: string) => Number(readFileSync(file, "utf8").trim());
async function until(what: string, ok: () => boolean, ms = 10_000) {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

const strays: number[] = [];
const guards: ChildProcess[] = [];
afterEach(() => {
  for (const pid of strays.splice(0)) if (alive(pid)) process.kill(pid, "SIGKILL");
  for (const g of guards.splice(0)) if (g.exitCode === null && g.signalCode === null) g.kill("SIGKILL");
});

/** Starts a guard running `script`; resolves once the script touched `<base>/started`. */
async function startGuard(base: string, script: string) {
  const g = spawn(process.execPath, [GUARD, "sh", "-c", `${script}`], { env: envFor(base), stdio: ["ignore", "pipe", "pipe"] });
  guards.push(g);
  let out = "";
  g.stdout!.on("data", (d) => (out += d));
  g.stderr!.on("data", (d) => (out += d));
  const exited = new Promise<number | null>((r) => g.on("exit", (code) => r(code)));
  await until("the command to start", () => existsSync(join(base, "started")));
  return { g, exited, out: () => out };
}

/** A run folder as a guard leaves it, with OWNER and no one listening on LOCK. */
function plantRunDir(base: string, owner: object, suffix = "AbC123"): string {
  const d = join(base, `nova-tmpguard-${suffix}`);
  mkdirSync(join(d, "x"), { recursive: true });
  writeFileSync(join(d, "x", "f"), "");
  writeFileSync(join(d, ".guard.json"), JSON.stringify(owner));
  return d;
}
function deadPid(): number {
  return spawnSync("true").pid!; // has exited
}
const sweep = (base: string) => spawnSync(process.execPath, [GUARD, "true"], { env: envFor(base), encoding: "utf8" });

describe("temp-guard: interrupted", () => {
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    it(`${sig}: stops the command and everything it started, removes the run folder, exits 128 + the signal`, async () => {
      const base = tempDir("nova-guard-sig-");
      // The command fills its TMPDIR, starts a grandchild that would keep writing into it, then waits.
      const { g, exited } = await startGuard(base, `mkdir -p "$TMPDIR/left/a" && touch "$TMPDIR/left/a/f" && (while true; do touch "$TMPDIR/late"; sleep 0.05; done) & touch "${base}/started"; sleep 60`);
      expect(runDirs(base)).toHaveLength(1);
      g.kill(sig);
      expect(await exited).toBe(128 + ({ SIGINT: 2, SIGTERM: 15, SIGHUP: 1 } as const)[sig]);
      await new Promise((r) => setTimeout(r, 300));
      expect(runDirs(base)).toEqual([]);
    });
  }

  it.skipIf(!LINUX)("kills a process in a session of its own given exactly this TMPDIR; spares one given another", async () => {
    const base = tempDir("nova-guard-setsid-");
    const [own, other] = [join(base, "own.pid"), join(base, "other.pid")];
    const loop = (pidFile: string) => `setsid sh -c 'echo $$ > "${pidFile}"; while :; do sleep 0.1; done' &`;
    const { g, exited } = await startGuard(base, `${loop(own)} TMPDIR="$TMPDIR"x ${loop(other)} while [ ! -s "${own}" ] || [ ! -s "${other}" ]; do sleep 0.05; done; touch "${base}/started"; sleep 60`);
    strays.push(readPid(own), readPid(other));
    g.kill("SIGTERM");
    expect(await exited).toBe(143);
    expect(alive(readPid(own))).toBe(false);
    expect(alive(readPid(other))).toBe(true);
    expect(runDirs(base)).toEqual([]);
  });

  it.skipIf(!LINUX)("kills what is left in the command's group, also when it ignores the signal and has another TMPDIR", async () => {
    const base = tempDir("nova-guard-group-");
    const pidFile = join(base, "stubborn.pid");
    const { g, exited } = await startGuard(base, `TMPDIR=/nonexistent sh -c 'trap "" INT TERM HUP; echo $$ > "${pidFile}"; while :; do sleep 0.1; done' & while [ ! -s "${pidFile}" ]; do sleep 0.05; done; touch "${base}/started"; sleep 60`);
    strays.push(readPid(pidFile));
    g.kill("SIGTERM");
    expect(await exited).toBe(143);
    await until("the stubborn process to end", () => !alive(readPid(pidFile)), 3000);
  });
});

describe("temp-guard: run folders left by a guard that is gone", () => {
  it.skipIf(!LINUX)("removes one from this boot and PID namespace whose guard is gone, and kills what still writes there", async () => {
    const base = tempDir("nova-guard-orphan-");
    const d = plantRunDir(base, { ...HERE, pid: deadPid() });
    const pidFile = join(base, "writer.pid");
    const w = spawn("setsid", ["sh", "-c", `echo $$ > "${pidFile}"; while :; do sleep 0.1; done`], { env: { ...process.env, TMPDIR: d }, stdio: "ignore" });
    const ended = new Promise<NodeJS.Signals | null>((r) => w.on("exit", (_code, signal) => r(signal)));
    await until("the writer to start", () => existsSync(pidFile) && readFileSync(pidFile, "utf8").trim() !== "");
    strays.push(readPid(pidFile));
    const r = sweep(base);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain(`removed ${d}`);
    expect(existsSync(d)).toBe(false);
    // The writer is this test's child: its end is seen once it is reaped.
    expect(await Promise.race([ended, new Promise((r) => setTimeout(() => r("still running"), 3000))])).toBe("SIGKILL");
  });

  it.skipIf(!LINUX)("keeps one from another boot, or another PID namespace: its pid means nothing here", () => {
    const base = tempDir("nova-guard-elsewhere-");
    const otherBoot = plantRunDir(base, { ...HERE, boot: "00000000-0000-0000-0000-000000000000", pid: deadPid() }, "boot01");
    const otherNs = plantRunDir(base, { ...HERE, pidNs: "pid:[1]", pid: deadPid() }, "pidns1");
    expect(sweep(base).status).toBe(0);
    expect(existsSync(otherBoot)).toBe(true);
    expect(existsSync(otherNs)).toBe(true);
  });

  it.skipIf(!LINUX || process.getuid?.() === 0)("keeps one whose pid is a process it may not signal (pid 1)", () => {
    const base = tempDir("nova-guard-eperm-");
    const d = plantRunDir(base, { ...HERE, pid: 1 });
    expect(sweep(base).status).toBe(0);
    expect(existsSync(d)).toBe(true);
  });

  it.skipIf(!LINUX)("keeps one whose pid is a live temp-guard, even with nobody on the lock", async () => {
    const base = tempDir("nova-guard-liveguard-");
    const other = tempDir("nova-guard-other-");
    const { g, exited } = await startGuard(other, `touch "${other}/started"; sleep 60`);
    const d = plantRunDir(base, { ...HERE, pid: g.pid! });
    expect(sweep(base).status).toBe(0);
    expect(existsSync(d)).toBe(true);
    g.kill("SIGTERM");
    await exited;
  });

  it.skipIf(!LINUX)("keeps a running guard's folder by its lock, even if its recorded pid were wrong", async () => {
    const base = tempDir("nova-guard-lock-");
    const { g, exited } = await startGuard(base, `touch "${base}/started"; sleep 60`);
    const [name] = runDirs(base);
    const owner = join(base, name!, ".guard.json");
    writeFileSync(owner, JSON.stringify({ ...JSON.parse(readFileSync(owner, "utf8")), pid: deadPid() }));
    expect(sweep(base).status).toBe(0);
    expect(runDirs(base)).toEqual([name]);
    g.kill("SIGTERM");
    expect(await exited).toBe(143);
    expect(runDirs(base)).toEqual([]);
  });

  it.skipIf(!hasBwrap)("a guard in another PID namespace (bwrap) leaves a running guard's folder alone", async () => {
    const base = tempDir("nova-guard-bwrap-");
    const { exited, out } = await startGuard(base, `touch "${base}/started"; sleep 2; ls -a "$TMPDIR" > /dev/null`);
    const inner = spawnSync(BWRAP[0]!, [...BWRAP.slice(1), process.execPath, GUARD, "true"], { env: envFor(base), encoding: "utf8" });
    expect(inner.status).toBe(0);
    expect(runDirs(base)).toHaveLength(1);
    expect(await exited).toBe(0);
    expect(out()).toContain("left nothing");
  });

  it("a folder without OWNER is kept while it may still be set up; after that, removed", () => {
    const base = tempDir("nova-guard-setup-");
    const fresh = join(base, "nova-tmpguard-fresh1");
    const stale = join(base, "nova-tmpguard-stale1");
    mkdirSync(fresh);
    mkdirSync(stale);
    const hourAgo = new Date(Date.now() - 3_600_000);
    utimesSync(stale, hourAgo, hourAgo);
    expect(sweep(base).status).toBe(0);
    expect(existsSync(fresh)).toBe(true);
    expect(existsSync(stale)).toBe(false);
  });
});

describe("temp-guard: what it reports", () => {
  it("works with a temp folder whose path is too long for a socket's", () => {
    const base = join(tempDir("nova-guard-long-"), "x".repeat(120));
    mkdirSync(base);
    const r = spawnSync(process.execPath, [GUARD, "true"], { env: envFor(base), encoding: "utf8" });
    expect(r.stderr).toBe("");
    expect(r.status).toBe(0);
    expect(runDirs(base)).toEqual([]);
  });

  it("a nova-* entry made outside TMPDIR: a note, but a failure with CI set", () => {
    const base = tempDir("nova-guard-ci-");
    const outside = (name: string) => ["sh", "-c", `mkdir "${join(base, name)}"`];
    const local = spawnSync(process.execPath, [GUARD, ...outside("nova-stray-1")], { env: envFor(base), encoding: "utf8" });
    expect(local.status).toBe(0);
    expect(local.stdout).toContain("nova-stray-");
    const ci = spawnSync(process.execPath, [GUARD, ...outside("nova-stray-2")], { env: envFor(base, true), encoding: "utf8" });
    expect(ci.status).toBe(1);
    expect(ci.stderr).toContain("nova-stray-");
    const clean = spawnSync(process.execPath, [GUARD, "true"], { env: envFor(base, true), encoding: "utf8" });
    expect(clean.status).toBe(0);
  });

  it("a leftover in TMPDIR fails; the command's own failure is passed on; a removed run folder is reported", () => {
    const base = tempDir("nova-guard-left-");
    const left = spawnSync(process.execPath, [GUARD, "sh", "-c", 'mkdir "$TMPDIR/nova-x-abcdef"'], { env: envFor(base), encoding: "utf8" });
    expect(left.status).toBe(1);
    expect(left.stderr).toContain("nova-x-*");
    expect(spawnSync(process.execPath, [GUARD, "sh", "-c", "exit 3"], { env: envFor(base), encoding: "utf8" }).status).toBe(3);
    const gone = spawnSync(process.execPath, [GUARD, "sh", "-c", 'rm -rf "$TMPDIR"'], { env: envFor(base), encoding: "utf8" });
    expect(gone.status).toBe(1);
    expect(gone.stderr).toContain("something removed it");
    expect(runDirs(base)).toEqual([]);
  });
});
