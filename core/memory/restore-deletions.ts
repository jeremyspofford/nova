// Deletion wins over an older backup (ADR 0001; memory.port: "a file for a
// deleted record that comes back, e.g. restored from an old backup, stays
// hidden and is reported by scan(), never resurrected").
//
// When a restore brings back a snapshot older than what Nova knows now, the
// memories deleted since are in that snapshot with no tombstone. Before the
// restored tree goes live, every tombstone from newer knowledge (the memory
// folder being replaced, if it is still there, and the newest snapshot's
// .tombstones/) is copied into the restored tree. The store then keeps those
// memories hidden when it opens, as it does for any file that comes back
// after its deletion. Nothing is read from the files but their `id:` line,
// to count what is now hidden; nothing is logged but the count.

import { copyFile, lstat, mkdir, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { parseRecordKey } from "./file-store.ts";

/** Folders under the memory root holding deletion records, relative to it. */
export const MEMORY_DELETION_PATHS = [".tombstones"] as const;

const exists = (p: string) => lstat(p).then(() => true, () => false);

/**
 * Copies tombstones from `newerRoot` (a memory root, or a partial restore of
 * one) into `stagedRoot` where the staged tree has none for that memory.
 * Answers how many memories the staged tree holds that are now hidden.
 */
export async function carryMemoryDeletions(newerRoot: string, stagedRoot: string): Promise<number> {
  const from = join(newerRoot, ".tombstones");
  let names: string[];
  try {
    names = (await readdir(from)).filter((n) => n.endsWith(".json"));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return 0;
    throw e;
  }
  const into = join(stagedRoot, ".tombstones");
  await mkdir(into, { recursive: true, mode: 0o700 });
  const carried: { id: string; namespace: string }[] = [];
  for (const n of names) {
    const key = parseRecordKey(n.slice(0, -".json".length));
    if (!key) continue;
    if (await exists(join(into, n))) continue;
    await copyFile(join(from, n), join(into, n));
    carried.push(key);
  }
  if (carried.length === 0) return 0;
  // Count the carried deletions whose memory the staged tree holds (by frontmatter id, inside its namespace's folder).
  const held = new Set<string>();
  const want = new Map(carried.map((k) => [k.id, k.namespace]));
  const walk = async (dir: string, rel: string): Promise<void> => {
    for (const n of await readdir(dir)) {
      if (n.startsWith(".")) continue;
      const abs = join(dir, n);
      const r = rel ? `${rel}/${n}` : n;
      const st = await lstat(abs);
      if (st.isDirectory()) await walk(abs, r);
      else if (st.isFile() && n.endsWith(".md")) {
        const head = (await readFile(abs, "utf8")).slice(0, 4096);
        const m = /^id:\s*"?([A-Za-z0-9_-]{1,128})"?\s*$/m.exec(head);
        const ns = m ? want.get(m[1]!) : undefined;
        if (m && ns !== undefined && r.startsWith(`${ns}/`)) held.add(`${m[1]}@${ns}`);
      }
    }
  };
  await walk(stagedRoot, "");
  return held.size;
}
