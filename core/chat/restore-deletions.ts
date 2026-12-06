// Deletion wins over an older backup (ADR 0001): a chat message deleted
// after the snapshot being restored must not come back. Chat keeps no
// tombstones; its journal records every deletion as a content-free
// "message.deleted" line (session id + message id). Before a restored chat
// tree goes live, every message the newer journal (the chat folder being
// replaced, if it is still there, and the newest snapshot's .journal/) says
// was deleted is removed from the restored tree. Only ids are read; nothing
// is logged but the count.

import { lstat, readdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";

/** Folders under the chat root holding deletion records, relative to it. */
export const CHAT_DELETION_PATHS = [".journal"] as const;

const ID = /^[A-Za-z0-9_-]{1,128}$/;

async function jsonlFiles(dir: string): Promise<string[]> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw e;
  }
  const out: string[] = [];
  for (const n of names) {
    const p = join(dir, n);
    const st = await lstat(p);
    if (st.isDirectory()) out.push(...(await jsonlFiles(p)));
    else if (st.isFile() && n.endsWith(".jsonl")) out.push(p);
  }
  return out;
}

/** Removes from `stagedRoot` every message `newerRoot`'s journal records as deleted. Answers how many were removed. */
export async function carryChatDeletions(newerRoot: string, stagedRoot: string): Promise<number> {
  let dropped = 0;
  for (const f of await jsonlFiles(join(newerRoot, ".journal"))) {
    for (const line of (await readFile(f, "utf8")).split("\n")) {
      if (!line.includes('"message.deleted"')) continue;
      let e: { kind?: unknown; sessionId?: unknown; ref?: { id?: unknown } };
      try {
        e = JSON.parse(line) as typeof e;
      } catch {
        continue; // a torn line
      }
      if (e.kind !== "message.deleted" || typeof e.sessionId !== "string" || typeof e.ref?.id !== "string") continue;
      if (!ID.test(e.sessionId) || !ID.test(e.ref.id)) continue;
      const file = join(stagedRoot, "sessions", e.sessionId, `${e.ref.id}.md`);
      const there = await lstat(file).then(() => true, () => false);
      if (there) {
        await rm(file, { force: true });
        dropped++;
      }
    }
  }
  return dropped;
}
