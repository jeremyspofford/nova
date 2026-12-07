// The backup contract suite catches bad engines: each variant here wraps the
// reference repository and breaks one obligation on purpose, and the
// matching check must say so.

import { chmodSync, cpSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { ok } from "@nova/contracts/errors/result";
import type { BackupPort } from "@nova/contracts/ports/backup.port";
import { err } from "@nova/contracts/errors/result";
import { NovaUnavailableError } from "@nova/contracts/errors/errors";
import { referenceFixture } from "./reference-repo.ts";
import {
  checkAbsentPaths,
  checkEncryptedAtRest,
  checkExclude,
  checkForget,
  checkIntegrity,
  checkKeyNeverLeaks,
  checkLinksNotFollowed,
  checkLocationNeverLeaks,
  checkMaliciousSnapshotRefused,
  checkOnlyInitCreates,
  checkRoundTrip,
  checkSnapshots,
  checkSubset,
  checkTargetMustBeEmpty,
  type BackupFixture,
  type MakeBackup,
} from "./suite.ts";

const work = mkdtempSync(join(tmpdir(), "nova-backup-broken-"));
afterAll(() => rmSync(work, { recursive: true, force: true }));

/** The reference fixture with some of its port's methods replaced (given the real port and the fixture). */
function broken(over: (real: BackupPort, f: BackupFixture) => Partial<BackupPort>): MakeBackup {
  return async () => {
    const f = await referenceFixture();
    const real = f.port;
    const wrap = (p: BackupPort): BackupPort => {
      const o = over(p, f);
      return {
        init: o.init ?? (() => p.init()),
        open: o.open ?? (() => p.open()),
        backup: o.backup ?? ((r) => p.backup(r)),
        snapshots: o.snapshots ?? (() => p.snapshots()),
        restore: o.restore ?? ((r) => p.restore(r)),
        verify: o.verify ?? (() => p.verify()),
        forget: o.forget ?? ((x) => p.forget(x)),
        health: o.health ?? (() => p.health()),
      };
    };
    return { port: wrap(real), repoDir: f.repoDir, key: f.key, withKey: (k) => wrap(f.withKey(k)), plantSnapshot: (e) => f.plantSnapshot(e) };
  };
}

function walkFiles(dir: string, fn: (p: string) => void): void {
  for (const n of readdirSync(dir)) {
    const p = join(dir, n);
    const st = lstatSync(p);
    if (st.isDirectory()) walkFiles(p, fn);
    else if (st.isFile()) fn(p);
  }
}

describe("the backup contract suite fails bad engines", () => {
  it("an engine that makes a missing repository when asked to open it, or to back up to it", async () => {
    const opens = broken((p) => ({ open: async () => (await p.init(), p.open()) }));
    expect((await checkOnlyInitCreates(opens)).join()).toContain("open() created a repository");
    const backsUp = broken((p) => ({ backup: async (r) => (await p.init(), p.backup(r)) }));
    expect((await checkOnlyInitCreates(backsUp)).join()).toContain("backup() created a repository");
  });

  it("an engine whose every repository has the same id, or that calls a missing one unavailable", async () => {
    const same = broken((p) => ({ open: async () => { const o = await p.open(); return o.ok ? ok({ repositoryId: "repository" }) : o; } }));
    expect((await checkOnlyInitCreates(same)).join()).toContain("has the same id");
    const vague = broken((p) => ({ open: async () => { const o = await p.open(); return o.ok ? o : err(new NovaUnavailableError("gone")); } }));
    expect((await checkOnlyInitCreates(vague)).join()).toContain("not not-found");
  });

  it("an engine that loses file modes", async () => {
    const make = broken((p) => ({
      restore: async (r) => {
        const x = await p.restore(r);
        if (x.ok) walkFiles(r.target, (f) => chmodSync(f, 0o644));
        return x;
      },
    }));
    expect((await checkRoundTrip(make)).some((v) => v.includes("came back with mode"))).toBe(true);
  });

  it("an engine that follows links", async () => {
    const make = broken((p) => ({
      backup: async (r) => {
        const copies = r.sources.map((s) => {
          const d = mkdtempSync(join(work, "deref-"));
          cpSync(s.path, join(d, "c"), { recursive: true, dereference: true });
          return { ...s, path: join(d, "c") };
        });
        return p.backup({ ...r, sources: copies });
      },
    }));
    expect(await checkLinksNotFollowed(make)).toContain("a link was followed: it came back as a folder or file");
  });

  it("an engine that ignores excludes", async () => {
    const make = broken((p) => ({ backup: (r) => p.backup({ ...r, sources: r.sources.map(({ exclude: _e, ...s }) => s) }) }));
    expect(await checkExclude(make)).toContain("excluded dev-auth-token was backed up");
  });

  it("an engine that restores over what is in the target", async () => {
    const make = broken((p) => ({
      restore: async (r) => {
        const staging = mkdtempSync(join(work, "stage-"));
        rmSync(staging, { recursive: true });
        const x = await p.restore({ ...r, target: staging });
        if (x.ok) cpSync(staging, r.target, { recursive: true, force: true });
        return x;
      },
    }));
    expect(await checkTargetMustBeEmpty(make)).toContain("restore into a folder that is not empty was not refused");
  });

  it("an engine that restores every source whatever was asked", async () => {
    const make = broken((p) => ({ restore: (r) => p.restore({ snapshotId: r.snapshotId, target: r.target }) }));
    expect(await checkSubset(make)).toContain("restoring one source restored others");
  });

  it("an engine that keeps a plain copy next to the encrypted one", async () => {
    const make = broken((p, f) => ({
      backup: async (r) => {
        for (const s of r.sources) cpSync(s.path, join(f.repoDir, "plain", s.name), { recursive: true });
        return p.backup(r);
      },
    }));
    expect(await checkEncryptedAtRest(make)).toContain("the repository holds backed-up content or a file name in plain text");
  });

  it("an engine that puts its key in its health message", async () => {
    // (A NovaError's message is pattern-redacted on construction, so the leak shown here is in health(), which is not.)
    const make = broken((p, f) => ({
      health: async () => ({ ...(await p.health()), message: `opened repo with ${f.key}` }),
    }));
    expect(await checkKeyNeverLeaks(make)).toContain("the key appears in an answer, an error or health");
  });

  it("an engine that does not notice damage", async () => {
    const make = broken(() => ({ verify: async () => ok({ ok: true }) }));
    expect(await checkIntegrity(make)).toContain("verify() passed a damaged repository");
  });

  it("an engine that lists snapshots newest first", async () => {
    const make = broken((p) => ({
      snapshots: async () => {
        const x = await p.snapshots();
        return x.ok ? ok([...x.value].reverse()) : x;
      },
    }));
    expect(await checkSnapshots(make)).toContain("snapshots() is not oldest first");
  });

  it("an engine whose forget removes everything", async () => {
    const make = broken((p, f) => ({
      forget: async () => {
        const x = await p.snapshots();
        if (x.ok) for (const n of readdirSync(join(f.repoDir, "snapshots"))) rmSync(join(f.repoDir, "snapshots", n));
        return ok({ removed: x.ok ? x.value.map((s) => s.id) : [] });
      },
    }));
    expect(await checkForget(make)).toContain("forget removed the newest snapshot");
  });

  it("an engine whose restore ignores the paths filter", async () => {
    const make = broken((p) => ({ restore: (r) => p.restore({ snapshotId: r.snapshotId, target: r.target, ...(r.sources ? { sources: r.sources } : {}) }) }));
    expect(await checkSubset(make)).toContain("restoring a path restored what it does not name");
  });

  it("an engine that fails a restore when a path it is asked for is not in the snapshot", async () => {
    const make = broken((p) => ({
      restore: async (r) => (r.paths?.some((x) => x.includes(".tombstones")) || r.sources?.includes("other") ? err(new NovaUnavailableError("no such path")) : p.restore(r)),
    }));
    expect((await checkAbsentPaths(make)).some((v) => v.includes("failed"))).toBe(true);
  });

  it("a plain-text marker in the repository is found by name too", async () => {
    // Guard for the guard: a file NAME holding the owner's words is caught, not only content.
    const make = broken((p, f) => ({
      backup: async (r) => {
        mkdirSync(join(f.repoDir, "index"), { recursive: true });
        for (const s of r.sources) for (const n of readdirSync(s.path)) writeFileSync(join(f.repoDir, "index", `${n}.idx`), "");
        return p.backup(r);
      },
    }));
    expect(await checkEncryptedAtRest(make)).toContain("the repository holds backed-up content or a file name in plain text");
  });

  it("an engine whose errors name its repository", async () => {
    const make = broken((p, f) => ({
      snapshots: async () => {
        const x = await p.snapshots();
        return x.ok ? x : err(new NovaUnavailableError(`cannot open the repository at ${f.repoDir}`));
      },
    }));
    expect(await checkLocationNeverLeaks(make)).toContain("the repository's location appears in an answer, an error or health");
  });

  it("an engine that restores a link and then writes through it, and takes .. at its word", async () => {
    const make: MakeBackup = async () => {
      const f = await referenceFixture({ unsafeRestore: true });
      return f;
    };
    const v = await checkMaliciousSnapshotRefused(make);
    expect(v).toContain("a snapshot holding a file under a link wrote outside the target");
    expect(v).toContain("a snapshot holding a path with .. was restored, not refused");
  });
});
