// Fourth PR #6 review: an atomic write is durable only once the directory
// that holds the renamed file is synced too. writeJsonAtomic flushes the
// temporary file, renames it over the target, then fsyncs the directory.

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const calls: string[] = [];
let failDirSync: string | undefined;

vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  const dirFds = new Map<number, string>();
  return {
    ...fs,
    renameSync: (from: string, to: string) => {
      calls.push(`rename ${to}`);
      return fs.renameSync(from, to);
    },
    openSync: (path: string, ...rest: unknown[]) => {
      const fd = (fs.openSync as (...a: unknown[]) => number)(path, ...rest);
      if (fs.statSync(path).isDirectory()) dirFds.set(fd, path);
      return fd;
    },
    fsyncSync: (fd: number) => {
      const dir = dirFds.get(fd);
      if (dir !== undefined) {
        calls.push(`fsync dir ${dir}`);
        if (failDirSync) throw Object.assign(new Error(failDirSync), { code: failDirSync });
        return;
      }
      return fs.fsyncSync(fd);
    },
    closeSync: (fd: number) => {
      const dir = dirFds.get(fd);
      if (dir !== undefined) {
        calls.push(`close dir ${dir}`);
        dirFds.delete(fd);
      }
      return fs.closeSync(fd);
    },
  };
});

const { writeJsonAtomic } = await import("@nova/core/agents/run-files");

let dir: string;
afterEach(() => {
  calls.length = 0;
  failDirSync = undefined;
  rmSync(dir, { recursive: true, force: true });
});

describe("writeJsonAtomic syncs the directory after the rename", () => {
  it("rename, then fsync of the directory, then close", () => {
    dir = mkdtempSync(join(tmpdir(), "nova-runfiles-"));
    const path = join(dir, "r.json");
    writeJsonAtomic(path, { a: 1 });
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ a: 1 });
    expect(calls).toEqual([`rename ${path}`, `fsync dir ${dir}`, `close dir ${dir}`]);
  });

  for (const code of ["EINVAL", "EISDIR"]) {
    it(`a platform that cannot fsync a directory (${code}) is not a failed write`, () => {
      dir = mkdtempSync(join(tmpdir(), "nova-runfiles-"));
      failDirSync = code;
      const path = join(dir, "r.json");
      expect(() => writeJsonAtomic(path, { a: 2 })).not.toThrow();
      expect(calls).toContain(`close dir ${dir}`);
    });
  }

  it("any other directory fsync error fails the write (the directory is still closed)", () => {
    dir = mkdtempSync(join(tmpdir(), "nova-runfiles-"));
    failDirSync = "EIO";
    expect(() => writeJsonAtomic(join(dir, "r.json"), { a: 3 })).toThrow(/EIO/);
    expect(calls).toContain(`close dir ${dir}`);
  });
});
