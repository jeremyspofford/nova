// A hub that started without its data: a first start, data that was lost, or
// a disk that was not connected. Every hub makes its own key with its data, so
// the key in place says which data is in place. The state folder keeps the
// keys (a fingerprint of the public part) of hubs that began empty:
//
// - the key in place is one of them: the hub still runs without its data;
// - it is another one: the data is in place (its disk is connected again, or
//   it was restored). The file stays, so the same empty hub is known again if
//   that disk goes away once more.
//
// Decided at each start and after a restore, never remembered as an event.

import { createHash } from "node:crypto";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { BackupStatus, SnapshotRef } from "@nova/contracts/schemas/backup-status";
import { writePrivate } from "./state.ts";

export const EMPTY_FILE = "empty-hub.json";

export interface EmptyHub {
  version: 1;
  /** When the hub last began to run without its data. */
  at: string;
  /** Key fingerprints of the hubs that began empty. */
  hubs: string[];
  /** How many snapshots the repository holds up to and with `newest`; absent until it could be listed. */
  earlier?: number;
  /** The newest snapshot of the hub's data. */
  newest?: SnapshotRef;
  /** When the hub first ran with its data again. */
  backAt?: string;
  /** It was backed up since. */
  saved?: boolean;
}

export function readEmpty(stateDir: string): EmptyHub | undefined {
  try {
    const e = JSON.parse(readFileSync(join(stateDir, EMPTY_FILE), "utf8")) as EmptyHub;
    return e.version === 1 && Array.isArray(e.hubs) && typeof e.at === "string" ? e : undefined;
  } catch {
    return undefined;
  }
}

export function writeEmpty(stateDir: string, e: EmptyHub | undefined): void {
  if (e) writePrivate(join(stateDir, EMPTY_FILE), `${JSON.stringify(e)}\n`);
  else rmSync(join(stateDir, EMPTY_FILE), { force: true });
}

/** The fingerprint of the hub key in a devices folder; undefined when there is none. */
export function hubKeyIn(devicesDir: string | undefined): string | undefined {
  try {
    const { publicKey } = JSON.parse(readFileSync(join(devicesDir!, "hub-identity.json"), "utf8")) as { publicKey?: unknown };
    return typeof publicKey === "string" ? createHash("sha256").update(publicKey).digest("hex").slice(0, 32) : undefined;
  } catch {
    return undefined;
  }
}

/** Whether the data in place, by its hub key, is that of a hub that began empty. */
export const runsEmpty = (e: EmptyHub | undefined, hub: string | undefined): boolean => e !== undefined && hub !== undefined && e.hubs.includes(hub);

/** Puts in the status what the data in place means for the backups there. */
export function publishEmpty(status: BackupStatus, e: EmptyHub | undefined, hub: string | undefined): void {
  delete status.startedEmpty;
  if (!e?.newest || !e.earlier) return;
  const found = { at: e.at, earlier: e.earlier, newest: e.newest };
  if (runsEmpty(e, hub)) status.startedEmpty = found;
  // The data is back, but the newest snapshots are the empty hub's.
  else if (!e.saved && status.latestSnapshot && status.latestSnapshot.id !== e.newest.id) status.startedEmpty = { ...found, over: true };
}
