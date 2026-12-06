// An unpairing wins over an older backup: a machine the owner unpaired
// after the snapshot being restored (a lost laptop) must not get its key
// back. The registry (devices.json) keeps no tombstones, but within one hub
// (the same hub-identity.json key pair) devices are only ever removed by an
// unpairing. So a device the restored registry holds that the newer
// registry (the devices folder being replaced, if it is still there, and
// the newest snapshot's) does not hold was unpaired since: it is dropped
// from the restored registry, with its replay floor. A newer registry of
// another hub (a fresh one started on a new machine before the restore)
// teaches nothing and is ignored. Files are read without following links.

import { constants } from "node:fs";
import { open, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { randomBytes } from "node:crypto";

/** What under the devices folder a restore reads from newer knowledge, relative to it. */
export const DEVICE_DELETION_PATHS = ["devices.json", "hub-identity.json"] as const;

async function readJson(file: string): Promise<unknown> {
  let fh;
  try {
    fh = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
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

const publicKeyOf = (v: unknown) => (v !== null && typeof v === "object" && typeof (v as { publicKey?: unknown }).publicKey === "string" ? (v as { publicKey: string }).publicKey : undefined);
const idsOf = (v: unknown): Set<string> | undefined => {
  const list = v !== null && typeof v === "object" ? (v as { devices?: unknown }).devices : undefined;
  if (!Array.isArray(list)) return undefined;
  return new Set(list.map((d) => (d !== null && typeof d === "object" ? (d as { deviceId?: unknown }).deviceId : undefined)).filter((x): x is string => typeof x === "string"));
};

/** Drops from `stagedRoot`'s registry every device `newerRoot`'s registry of the same hub no longer holds. Answers how many. */
export async function carryDeviceUnpairings(newerRoot: string, stagedRoot: string): Promise<number> {
  const [newerKey, stagedKey] = [publicKeyOf(await readJson(join(newerRoot, "hub-identity.json"))), publicKeyOf(await readJson(join(stagedRoot, "hub-identity.json")))];
  if (newerKey === undefined || newerKey !== stagedKey) return 0;
  const newer = idsOf(await readJson(join(newerRoot, "devices.json")));
  const raw = (await readJson(join(stagedRoot, "devices.json"))) as { devices?: unknown[]; lastAccepted?: Record<string, unknown> } | undefined;
  const staged = idsOf(raw);
  if (!newer || !staged || !raw) return 0;
  const gone = [...staged].filter((id) => !newer.has(id));
  if (gone.length === 0) return 0;
  const devices = (raw.devices ?? []).filter((d) => !gone.includes((d as { deviceId?: string }).deviceId ?? ""));
  const lastAccepted = Object.fromEntries(Object.entries(raw.lastAccepted ?? {}).filter(([k]) => !gone.some((id) => k === `device:${id}`)));
  const file = join(stagedRoot, "devices.json");
  const tmp = `${file}.${randomBytes(6).toString("hex")}.tmp`;
  await writeFile(tmp, `${JSON.stringify({ ...raw, devices, lastAccepted }, null, 2)}\n`, { mode: 0o600, flag: "wx" });
  await rename(tmp, file);
  return gone.length;
}

/** The devices carrier a restore runs (core/backup/restore.ts). */
export const deviceCarrier = { paths: DEVICE_DELETION_PATHS, carry: carryDeviceUnpairings };
