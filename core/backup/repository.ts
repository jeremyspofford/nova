// Which backup repository this hub backs up to, so that one that is gone, or
// another one in its place, is said and never quietly replaced.
//
//   <stateDir>/repository.json   { version, id, newest }: the repository's own id
//                                (BackupPort.open) and the newest snapshot it held when
//                                last listed. Written once it holds a snapshot. 0600.
//
// A hub that has backed up never makes a repository by itself: what is
// missing is most likely a backup disk that is not connected, and a new one
// would be made under its mount point, on the disk the backups are meant to
// outlive. npm run hub:restore -- --use-repository is the owner's way to start
// over, or to take up another one. repository.json lost or damaged, the rest of
// the state folder (the status file, snapshots/) still says that backups
// were made. A wiped state folder knows nothing: the first start takes up
// the repository that is there, or makes one, and health says it did.
//
// Another repository has another id. An emptied one, or an older copy, has
// the same id and no longer holds the newest snapshot: retention (this hub's or
// another's on the same repository) never removes the newest one, so when the
// one last seen is gone, a newer one must be there.

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { NovaError } from "@nova/contracts/errors/errors";
import type { BackupPort, BackupSnapshot } from "@nova/contracts/ports/backup.port";
import type { BackupStatus, RepositoryState } from "@nova/contracts/schemas/backup-status";
import { ensureStateDir, writePrivate } from "./state.ts";

export const REPOSITORY_FILE = "repository.json";

export interface KnownRepository {
  /** Absent: backups were made here, but which repository they went to is not known any more. */
  id?: string;
  /** Absent with an id: the owner chose one that held no snapshot yet. */
  newest?: { id: string; time: string };
}

export type RepositoryCheck =
  | { state: "ready"; id: string; list: BackupSnapshot[] }
  | { state: "changed" | "older"; id: string; list: BackupSnapshot[]; error?: undefined }
  | { state: "missing" | "unreachable" | "wrong-key" | "damaged"; error: NovaError | undefined };

const ID = /^[A-Za-z0-9-]{1,64}$/;

/** What the state folder knows of the repository; undefined when no backup was ever made from here. */
export function knownRepository(stateDir: string, status: BackupStatus | undefined): KnownRepository | undefined {
  const fallback = status?.latestSnapshot ? { newest: { id: status.latestSnapshot.id, time: status.latestSnapshot.time } } : {};
  let text: string | undefined;
  try {
    text = readFileSync(join(stateDir, REPOSITORY_FILE), "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") return fallback;
  }
  if (text !== undefined) {
    try {
      const k = JSON.parse(text) as { version?: unknown; id?: unknown; newest?: { id?: unknown; time?: unknown } };
      const n = k.newest;
      const newest = typeof n?.id === "string" && typeof n.time === "string" && !Number.isNaN(Date.parse(n.time)) ? { id: n.id, time: n.time } : undefined;
      if (k.version === 1 && typeof k.id === "string" && ID.test(k.id) && (newest || n === undefined)) return { id: k.id, ...(newest ? { newest } : {}) };
    } catch {
      // damaged: backups were made, that is all it says
    }
    return fallback;
  }
  let lists = 0;
  try {
    lists = readdirSync(join(stateDir, "snapshots")).length;
  } catch {
    // none
  }
  const backedUp = status && (status.latestSnapshot || status.provenSnapshot || status.lastBackup?.snapshotId || status.snapshots > 0);
  return backedUp || lists > 0 ? fallback : undefined;
}

/** Remembers the repository in use and the newest snapshot it holds. */
export function rememberRepository(stateDir: string, k: { id: string; newest?: { id: string; time: string } | undefined }): void {
  ensureStateDir(stateDir);
  writePrivate(join(stateDir, REPOSITORY_FILE), `${JSON.stringify({ version: 1, id: k.id, ...(k.newest ? { newest: { id: k.newest.id, time: k.newest.time } } : {}) })}\n`);
}

const stateOf = (e: NovaError): "missing" | "unreachable" | "wrong-key" | "damaged" =>
  e.code === "not-found" ? "missing" : e.code === "permission-denied" ? "wrong-key" : e.code === "upstream-error" ? "damaged" : "unreachable";

/** Looks at the repository as it is now; never makes one. `known`: what it should be (undefined: anything). Never throws. */
export async function checkRepository(engine: BackupPort, known: KnownRepository | undefined): Promise<RepositoryCheck> {
  try {
    const open = await engine.open();
    if (!open.ok) return { state: stateOf(open.error), error: open.error };
    const id = open.value.repositoryId;
    const list = await engine.snapshots();
    if (!list.ok) return { state: stateOf(list.error), error: list.error };
    const found = { id, list: list.value };
    if (known?.id !== undefined && known.id !== id) return { state: "changed", ...found };
    const newest = known?.newest;
    const lost = newest ? !list.value.some((s) => s.id === newest.id || Date.parse(s.time) > Date.parse(newest.time)) : known !== undefined && known.id === undefined && list.value.length === 0;
    return { state: lost ? "older" : "ready", ...found };
  } catch {
    return { state: "unreachable", error: undefined };
  }
}

const START_OVER = "To start over with a new one, or to use the one that is there now: npm run hub:restore -- --use-repository (with the hub stopped)";

/** A repository that cannot be used, in plain words. Never its location. */
export const repositoryWords: Record<Exclude<RepositoryState, "ready">, string> = {
  missing: `the backup repository is not there, so nothing is being backed up: is the backup disk connected? Once it is back, backups go on by themselves; Nova never makes a new one in its place by itself. ${START_OVER}`,
  unreachable: "the backup repository cannot be reached, so nothing is being backed up: is the backup disk connected, or the machine it is on running? Once it is back, backups go on by themselves",
  "wrong-key": "the backup key does not open the backup repository, so nothing can be backed up or restored: is the key file (backup.passwordFile) still the one the backups were made with?",
  damaged: "the backup repository is damaged, so nothing is being backed up and older backups may not restore",
  changed: `another backup repository is in the place of the one Nova backs up to, so nothing is being backed up: is the right backup disk connected? ${START_OVER}`,
  older: `the backup repository no longer holds the newest backups (it was emptied, or it is an older copy), so nothing is being backed up: is the right backup disk connected? ${START_OVER}`,
};
