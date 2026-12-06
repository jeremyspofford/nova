// Deletion wins over an older backup (ADR 0001): a chat message deleted
// after the snapshot being restored must not come back, now or later.
//
// Chat keeps no tombstones; its journal records every deletion as a
// content-free "message.deleted" line (session id + message id). Before a
// restored chat tree goes live, for every such line in newer knowledge (the
// .journal/ of every newer snapshot, then the chat folder being replaced, if
// it is still there):
//   - the message's file is removed from the restored tree, and
//   - the line itself is carried into the restored journal (ids only, as it
//     was), so the deletion is in the next backup too, and a later restore
//     of this same older snapshot still knows it.
// Only ids are read; nothing is logged but the count. Files are read
// without following links (lstat, O_NOFOLLOW): the newer folder is the
// owner's and may hold anything.

import { lstat, rm } from "node:fs/promises";
import { join } from "node:path";
import type { JournalEntry } from "@nova/contracts/schemas/journal-entry";
import { carryJournalLines, readJournalEntries, type JournalValidator } from "../memory/journal.ts";

/** What under the chat root holds its deletion records, relative to it. */
export const CHAT_DELETION_PATHS = [".journal"] as const;

const ID = /^[A-Za-z0-9_-]{1,128}$/;

const deletedMessage = (e: Record<string, unknown>): { sessionId: string; messageId: string } | undefined => {
  const ref = e["ref"] as { id?: unknown } | undefined;
  if (e["kind"] !== "message.deleted" || typeof e["sessionId"] !== "string" || typeof ref?.id !== "string") return undefined;
  if (!ID.test(e["sessionId"]) || !ID.test(ref.id)) return undefined;
  return { sessionId: e["sessionId"], messageId: ref.id };
};

/**
 * Removes from `stagedRoot` every message `newerRoot`'s journal records as
 * deleted, and carries those journal lines into `stagedRoot`'s journal.
 * Answers how many messages were removed.
 */
export async function carryChatDeletions(newerRoots: readonly string[], stagedRoot: string, validateJournal: JournalValidator): Promise<number> {
  let dropped = 0;
  for (const newerRoot of newerRoots) dropped += await carryFrom(newerRoot, stagedRoot, validateJournal);
  return dropped;
}

async function carryFrom(newerRoot: string, stagedRoot: string, validateJournal: JournalValidator): Promise<number> {
  let dropped = 0;
  for (const e of await readJournalEntries(newerRoot)) {
    const d = deletedMessage(e);
    if (!d) continue;
    const dir = join(stagedRoot, "sessions", d.sessionId);
    const dirSt = await lstat(dir).catch(() => undefined);
    if (!dirSt?.isDirectory()) continue;
    const file = join(dir, `${d.messageId}.md`);
    const st = await lstat(file).catch(() => undefined);
    if (st && !st.isDirectory()) {
      await rm(file, { force: true });
      dropped++;
    }
  }
  await carryJournalLines(newerRoot, stagedRoot, (e: JournalEntry) => deletedMessage(e as unknown as Record<string, unknown>) !== undefined, validateJournal);
  return dropped;
}

/** The chat carrier a restore runs (core/backup/restore.ts), with the journal validator the composition root hands in. */
export function makeChatCarrier(o: { validateJournal: JournalValidator }) {
  return { paths: CHAT_DELETION_PATHS, carry: (newer: readonly string[], staged: string) => carryChatDeletions(newer, staged, o.validateJournal) };
}
