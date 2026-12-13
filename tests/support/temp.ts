// Temp folders for tests that are always removed.
//
// tempDir() makes a folder under the OS temp folder and remembers it; every
// folder made this way is removed after the test file ends, passed or failed
// (tests/support/temp-setup.ts, a vitest setup file, registers the hook).
// A test may still remove its folder earlier itself.
//
// npm run ci runs the tests with TMPDIR set to a folder of their own and
// fails if anything is left in it (infra/ci/temp-guard.ts).

import { chmodSync, lstatSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const made = new Set<string>();

/** A fresh folder `<tmpdir>/<prefix>XXXXXX`, removed after this test file. */
export function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  made.add(dir);
  return dir;
}

/** Removes every folder tempDir() made in this test file. */
export function removeTempDirs(): void {
  for (const dir of made) {
    removeTree(dir);
    made.delete(dir);
  }
}

/** rm -rf that also gets through folders a test left without write or search permission. */
export function removeTree(path: string): void {
  try {
    rmSync(path, { recursive: true, force: true });
  } catch {
    allowAccess(path);
    rmSync(path, { recursive: true, force: true });
  }
}

function allowAccess(path: string): void {
  let st;
  try {
    st = lstatSync(path);
  } catch {
    return;
  }
  if (!st.isDirectory()) return;
  chmodSync(path, 0o700);
  for (const name of readdirSync(path)) allowAccess(join(path, name));
}
