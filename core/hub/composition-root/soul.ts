// Reading the SOUL/rules file for a reply, and finding which memory namespace
// it is kept in (a SOUL kept in a local-only namespace never goes to a cloud
// seat, #12).
//
// The text and the namespace must describe the same file. The file is opened
// once; the namespace comes from where that open file really is
// (/proc/self/fd/N), and the text is read from the same open file. A path
// repointed after the open (a symlink swapped) changes neither. Where
// /proc/self/fd is not available, the path is resolved first, the resolved
// path is opened with O_NOFOLLOW, and its device and inode must match the
// file already open; otherwise the SOUL is left out.
//
// A file with more than one hard link may also live, under another name, in
// a local-only namespace: its namespace cannot be known from any one path.
// It is marked localOnly (withheld from cloud seats) and logged by code
// ("soul-hardlinked").
//
// Every log line carries an error code only, never the path.

import { constants } from "node:fs";
import { open, readlink, realpath, type FileHandle } from "node:fs/promises";
import { relative, sep } from "node:path";

export interface SoulRead {
  text: string;
  /** The memory namespace the file is kept in, when it is inside the memory root. */
  namespace?: string;
  /** Withhold from cloud seats whatever the namespace (the file has other hard links). */
  localOnly?: boolean;
}

export interface SoulHooks {
  /** Test-only: runs after the file is opened, before anything is resolved or read. */
  afterOpen?: () => Promise<void>;
}

export async function readSoulFile(file: string, memoryRootReal: string, log: (line: string) => void, hooks: SoulHooks = {}): Promise<SoulRead | undefined> {
  let fh: FileHandle;
  try {
    fh = await open(file, constants.O_RDONLY);
  } catch (e) {
    log(`hub: the SOUL file could not be read (${errorCode(e)}); replies go without it`);
    return undefined;
  }
  try {
    await hooks.afterOpen?.();
    const st = await fh.stat();
    if (!st.isFile()) {
      log("hub: the SOUL file is not a regular file (soul-not-a-file); replies go without it");
      return undefined;
    }
    const real = await whereOpen(fh, file, st.dev, st.ino);
    if (real === undefined) {
      log("hub: the SOUL file could not be resolved to the file that was opened (soul-unresolved); replies go without it");
      return undefined;
    }
    const text = await fh.readFile({ encoding: "utf8" });
    const namespace = namespaceOfFile(memoryRootReal, real);
    const hardlinked = st.nlink > 1;
    if (hardlinked) log(`hub: the SOUL file has ${st.nlink} hard links (soul-hardlinked); it is withheld from cloud seats`);
    return { text, ...(namespace ? { namespace } : {}), ...(hardlinked ? { localOnly: true } : {}) };
  } catch (e) {
    log(`hub: the SOUL file could not be read (${errorCode(e)}); replies go without it`);
    return undefined;
  } finally {
    await fh.close().catch(() => {});
  }
}

/** Where the open file really is: /proc/self/fd/N, or a realpath whose O_NOFOLLOW open is the same inode. */
async function whereOpen(fh: FileHandle, file: string, dev: number, ino: number): Promise<string | undefined> {
  const viaProc = await readlink(`/proc/self/fd/${fh.fd}`).catch(() => undefined);
  if (viaProc !== undefined && viaProc.startsWith("/") && !viaProc.endsWith(" (deleted)")) return viaProc;
  const real = await realpath(file).catch(() => undefined);
  if (real === undefined) return undefined;
  let check: FileHandle | undefined;
  try {
    check = await open(real, constants.O_RDONLY | constants.O_NOFOLLOW);
    const st = await check.stat();
    return st.dev === dev && st.ino === ino ? real : undefined;
  } catch {
    return undefined;
  } finally {
    await check?.close().catch(() => {});
  }
}

/** The memory namespace a file is kept in, from its real path; undefined outside the memory root. */
export function namespaceOfFile(memoryRoot: string, file: string): string | undefined {
  const rel = relative(memoryRoot, file);
  if (rel === "" || rel.startsWith("..") || rel.startsWith(sep)) return undefined;
  const dirs = rel.split(sep).slice(0, -1);
  return dirs.length > 0 ? dirs.join("/").toLowerCase() : undefined;
}

/** A thrown error's code (ENOENT, EACCES, ...), or "error": never its message, which can hold a path. */
function errorCode(e: unknown): string {
  const code = e !== null && typeof e === "object" ? (e as { code?: unknown }).code : undefined;
  return typeof code === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(code) ? code : "error";
}
