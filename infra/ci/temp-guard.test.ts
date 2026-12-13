// infra/ci/temp-guard.ts, run for real: interrupted by a signal, it stops the
// command and removes its run folder; at start it removes run folders whose
// guard is gone; with CI set, nova-* entries made outside TMPDIR fail.

import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { tempDir } from "../../tests/support/temp.ts";

const GUARD = join(import.meta.dirname, "temp-guard.ts");

/** The guard's environment: its temp folder is `base`, CI unset unless asked. */
function envFor(base: string, ci = false): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, TMPDIR: base };
  delete env["CI"];
  if (ci) env["CI"] = "true";
  return env;
}

const runDirs = (base: string) => readdirSync(base).filter((n) => n.startsWith("nova-test-tmp-"));

function bootPrefix(): string {
  try {
    return readFileSync("/proc/sys/kernel/random/boot_id", "utf8").replace(/-/g, "").slice(0, 8);
  } catch {
    return "noboot";
  }
}

describe("temp-guard", () => {
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    it(`${sig}: stops the command and everything it started, removes the run folder, exits 128 + the signal`, async () => {
      const base = tempDir("nova-guard-sig-");
      const marker = join(base, "started");
      // The command fills its TMPDIR, starts a grandchild that would keep writing into it, then waits.
      const script = `mkdir -p "$TMPDIR/left/a" && touch "$TMPDIR/left/a/f" && (while true; do touch "$TMPDIR/late"; sleep 0.05; done) & touch "${marker}"; sleep 60`;
      const guard = spawn(process.execPath, [GUARD, "sh", "-c", script], { env: envFor(base), stdio: ["ignore", "pipe", "pipe"] });
      const exited = new Promise<number | null>((r) => guard.on("exit", (code) => r(code)));
      const until = Date.now() + 10_000;
      while (!existsSync(marker) && Date.now() < until) await new Promise((r) => setTimeout(r, 20));
      expect(existsSync(marker)).toBe(true);
      expect(runDirs(base)).toHaveLength(1);
      guard.kill(sig);
      const code = await exited;
      expect(code).toBe(128 + ({ SIGINT: 2, SIGTERM: 15, SIGHUP: 1 } as const)[sig]);
      // Nothing comes back: the grandchild was stopped too.
      await new Promise((r) => setTimeout(r, 300));
      expect(runDirs(base)).toEqual([]);
    });
  }

  it("removes run folders whose guard is gone, keeps a running guard's and other folders", () => {
    const base = tempDir("nova-guard-orphans-");
    const gone = spawnSync("true").pid!; // has exited
    const boot = bootPrefix();
    const orphan = join(base, `nova-test-tmp-${boot}-${gone}-AbC123`);
    const otherBoot = join(base, `nova-test-tmp-00000000-${process.pid}-AbC123`);
    const notAGuard = join(base, `nova-test-tmp-${boot}-${process.pid}-AbC123`); // this vitest worker: alive, not a guard
    const oldStyle = join(base, "nova-test-tmp-AbC123"); // no pid: whose it is cannot be told
    for (const d of [orphan, otherBoot, notAGuard, oldStyle]) {
      mkdirSync(join(d, "x"), { recursive: true });
      writeFileSync(join(d, "x", "f"), "");
    }
    const r = spawnSync(process.execPath, [GUARD, "true"], { env: envFor(base), encoding: "utf8" });
    expect(r.status).toBe(0);
    expect(existsSync(orphan)).toBe(false);
    expect(existsSync(otherBoot)).toBe(boot === "noboot");
    expect(existsSync(notAGuard)).toBe(existsSync(`/proc/${process.pid}/cmdline`) ? false : true);
    expect(existsSync(oldStyle)).toBe(true);
  });

  it("a running guard's folder is kept by another guard starting", async () => {
    const base = tempDir("nova-guard-live-");
    const marker = join(base, "started");
    const first = spawn(process.execPath, [GUARD, "sh", "-c", `touch "${marker}"; sleep 60`], { env: envFor(base), stdio: "ignore" });
    const exited = new Promise((r) => first.on("exit", r));
    const until = Date.now() + 10_000;
    while (!existsSync(marker) && Date.now() < until) await new Promise((r) => setTimeout(r, 20));
    const r = spawnSync(process.execPath, [GUARD, "true"], { env: envFor(base), encoding: "utf8" });
    expect(r.status).toBe(0);
    expect(runDirs(base)).toHaveLength(1);
    first.kill("SIGTERM");
    await exited;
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

  it("a leftover in TMPDIR fails; the command's own failure is passed on", () => {
    const base = tempDir("nova-guard-left-");
    const left = spawnSync(process.execPath, [GUARD, "sh", "-c", 'mkdir "$TMPDIR/nova-x-abcdef"'], { env: envFor(base), encoding: "utf8" });
    expect(left.status).toBe(1);
    expect(left.stderr).toContain("nova-x-*");
    expect(spawnSync(process.execPath, [GUARD, "sh", "-c", "exit 3"], { env: envFor(base), encoding: "utf8" }).status).toBe(3);
    expect(runDirs(base)).toEqual([]);
  });
});
