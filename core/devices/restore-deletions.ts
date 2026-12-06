// An unpairing wins over an older backup: a machine the owner unpaired
// after the snapshot being restored (a lost laptop) must not get its key
// back. The registry records every unpairing in devices.json ("unpaired":
// device id, key fingerprint, time; registry.ts). Before a restored devices
// folder goes live, every unpairing record in newer knowledge (the devices
// folder of every newer snapshot, then the one being replaced, if it is
// still there) is carried into the restored registry, and every device it
// covers (the same device id or key fingerprint, paired before the
// unpairing) is dropped with its replay floor.
//
// The records are read from newer registries whatever their hub key: a
// newer snapshot can be of a hub set up again after the disk was lost (its
// own key), and a restore onto a fresh hub brings back the snapshot's hub
// key with it, so "the same hub" is not something a record can rely on. A
// record matches by device id or key fingerprint, never by hub key: an
// unpaired key stays unpaired on any hub restored from these backups. Files
// are read without following links.

import { constants } from "node:fs";
import { lstat, open, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { unpairedBy, unpairingRecords, type UnpairingRecord } from "./registry.ts";

/** What under the devices folder a restore reads from newer knowledge, relative to it. */
export const DEVICE_DELETION_PATHS = ["devices.json"] as const;

/** The JSON in a file; undefined when it is missing or cannot be read (unreadUnpairings tells which). */
async function readJson(file: string): Promise<unknown> {
  let fh;
  try {
    fh = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    return undefined;
  }
  try {
    if (!(await fh.stat()).isFile()) return undefined;
    return JSON.parse(await fh.readFile("utf8")) as unknown;
  } catch {
    return undefined;
  } finally {
    await fh.close();
  }
}

const recordsOf = (v: unknown) => unpairingRecords(v !== null && typeof v === "object" ? (v as { unpaired?: unknown }).unpaired : undefined);
const keyOf = (u: UnpairingRecord) => `${u.deviceId} ${u.fingerprint} ${u.unpairedAt}`;

/**
 * Carries every unpairing record of `newerRoots` into `stagedRoot`'s registry
 * and drops the devices they cover. Answers how many devices were dropped.
 */
export async function carryDeviceUnpairings(newerRoots: readonly string[], stagedRoot: string): Promise<number> {
  const file = join(stagedRoot, "devices.json");
  // A snapshot from before any pairing has no devices.json: the records still go in, or the next
  // backup would not know them and a later restore of a newer snapshot would let the machine back in.
  const none = await lstat(file).then(
    () => false,
    (e: NodeJS.ErrnoException) => e.code === "ENOENT",
  );
  const raw = (none ? { devices: [] } : await readJson(file)) as { devices?: unknown[]; lastAccepted?: Record<string, unknown>; unpaired?: unknown } | undefined;
  if (raw === undefined || raw === null || typeof raw !== "object") return 0;
  const records = recordsOf(raw);
  const have = new Set(records.map(keyOf));
  let added = 0;
  for (const root of newerRoots) {
    for (const u of recordsOf(await readJson(join(root, "devices.json")))) {
      if (have.has(keyOf(u))) continue;
      have.add(keyOf(u));
      records.push(u);
      added++;
    }
  }
  const before = Array.isArray(raw.devices) ? raw.devices : [];
  const devices = before.filter((d) => !(d !== null && typeof d === "object" && unpairedBy(d as Record<string, unknown>, records)));
  const gone = new Set(before.filter((d) => !devices.includes(d)).map((d) => (d as { deviceId?: unknown }).deviceId).filter((x): x is string => typeof x === "string"));
  if (gone.size === 0 && added === 0) return 0;
  const lastAccepted = Object.fromEntries(Object.entries(raw.lastAccepted ?? {}).filter(([k]) => !gone.has(k.slice("device:".length))));
  const tmp = `${file}.${randomBytes(6).toString("hex")}.tmp`;
  await writeFile(tmp, `${JSON.stringify({ ...raw, devices, lastAccepted, unpaired: records }, null, 2)}\n`, { mode: 0o600, flag: "wx" });
  await rename(tmp, file);
  return gone.size;
}

/**
 * What of a devices folder's unpairing records cannot be read ([] when all of
 * it can, or there is none): a devices.json that is there and cannot be read
 * or parsed, or a record in it that is not one.
 */
export async function unreadUnpairings(root: string): Promise<string[]> {
  const file = join(root, "devices.json");
  const there = await lstat(file).then(
    () => true,
    (e: NodeJS.ErrnoException) => e.code !== "ENOENT",
  );
  if (!there) return [];
  const v = await readJson(file);
  const list = v !== null && typeof v === "object" && !Array.isArray(v) ? ((v as { unpaired?: unknown }).unpaired ?? []) : undefined;
  return Array.isArray(list) && unpairingRecords(list).length === list.length ? [] : ["devices.json"];
}

/** The devices carrier a restore runs (core/backup/restore.ts). */
export const deviceCarrier = { paths: DEVICE_DELETION_PATHS, unread: unreadUnpairings, carry: carryDeviceUnpairings };
