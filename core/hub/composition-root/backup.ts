// Backups as the composition root wires them (docs/plans/phase1-backup-restore.md):
// what is backed up, the engine, the key file's checks, and the deletion
// carriers a restore uses. Shared by buildHub and the restore command.
//
// Backed up (one snapshot, one source each; restored as <source>/...):
//   memory    config.memory.root   memory files, .journal, .tombstones, .deleting, .links (not .tmp)
//   chat      config.chat.root     sessions, message files, .journal (not .tmp)
//   agents    <dataDir>/agents     run records, checkpoints, pacing ledger
//   devices   <dataDir>/devices    paired devices (public keys, lastAccepted) and the hub's own
//                                  key pair (hub-identity.json, 0600): devices keep their keys
//   services  <dataDir>/services   installed services' records
//   meta      (made per backup)    the manifest, the hub config file, the SOUL file (chat.soulFile)
//                                  when it lives outside the backed-up folders, and the earlier
//                                  snapshots' lists of files that changed while they were taken
// Not backed up: <dataDir>/logs, <dataDir>/dev-auth-token (made fresh at each start), temp files,
// the backup state folder, the repository key. The hub config and SOUL file come back in
// <stateDir>/restored/; the restore command puts them where this config says they go only after the
// owner types "put back" (the file there kept beside it).
// A source folder that is a symbolic link (memory moved to another disk) is backed up and restored as
// the folder it points at (resolved each time the sources are asked for).
// Files the hub rewrites in place (devices.json, journals, run records, tombstones, service records)
// are checked by their schema when they changed while a backup ran, or when that is not known (the
// newest snapshot on a new machine): hubSchemaCheck. Every other file is checked byte for byte.
// Secrets: Nova keeps no passwords (the vault does, spec 13 #4). The hub key
// and any service env values in records are in the snapshot, which the engine
// encrypts; the repository key is in passwordFile, read only by the engine.

import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { access, constants, statfs } from "node:fs/promises";
import { ok } from "@nova/contracts/errors/result";
import { ResticBackup } from "@nova/adapter-backup-restic/backup";
import { findRestic } from "@nova/adapter-backup-restic/release";
import { stopRestic } from "@nova/adapter-backup-restic/run";
import type { EventBusPort } from "@nova/contracts/ports/event-bus.port";
import { memoryValidators, validateJournalEntry } from "@nova/shared/memory-validator";
import { validateDeviceRecord } from "@nova/shared/device-validator";
import { validateRun } from "@nova/shared/run-validator";
import { validateServiceRecord } from "@nova/shared/service-record-validator";
import type { SchemaCheck } from "../../backup/manifest.ts";
import { resolveSourceRoot } from "../../backup/folders.ts";
import { ENGINE_RUNS_DIR } from "../../backup/lock.ts";
import { join, relative, isAbsolute } from "node:path";
import type { BackupPort, BackupSource } from "@nova/contracts/ports/backup.port";
import type { DeletionCarrier } from "../../backup/restore.ts";
import { makeChatCarrier } from "../../chat/restore-deletions.ts";
import { deviceCarrier } from "../../devices/restore-deletions.ts";
import { makeMemoryCarrier } from "../../memory/restore-deletions.ts";
import type { BackupConfig, HubConfig } from "./config.ts";

/** Why there is no engine, in plain words for the owner. */
export interface NoEngine {
  problem: string;
}

/** Builds the backup engine for a config, or says why there is none. */
export type BackupEngineFactory = (config: BackupConfig) => BackupPort | NoEngine | undefined;


/** Engines whose program was not checked against its release (said by health). */
const unverifiedEngines = new WeakMap<BackupPort, string>();

/** The installed engine: restic. */
export const installedBackupEngine: BackupEngineFactory = (config) => {
  const found = findRestic(config.restic);
  if ("problem" in found) return found;
  const engine = new ResticBackup({ restic: found.path, repository: config.repository, passwordFile: config.passwordFile, runDir: join(config.stateDir, ENGINE_RUNS_DIR) });
  if (found.unverified) unverifiedEngines.set(engine, found.unverified);
  return engine;
};

/**
 * Stops whatever the installed engine is running for this process, and waits
 * until it has (blocking, a few seconds at most). Answers the processes that
 * did not end: a cancelled restore removes what the engine wrote only after
 * they have.
 */
export const stopEngine = (): number[] => stopRestic();

/** Below this much free room the backup disk counts as full: restic writes in pieces of about 16 MiB. */
export const FULL_BELOW_BYTES = 256 * 1024 * 1024;

/** Whether the disk a folder is on has less room than that; false when it cannot be told within a few seconds (a disk that hangs). */
export async function diskFull(folder: string, below = FULL_BELOW_BYTES): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const look = statfs(folder).then((s) => s.bavail * s.bsize < below, () => false);
  const late = new Promise<boolean>((r) => (timer = setTimeout(() => r(false), 5000)));
  try {
    return await Promise.race([look, late]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Whether the backup folder cannot be written: "read-only" (the disk is
 * mounted read-only), "no-permission", or undefined (it can, it is not there,
 * or it does not answer within a few seconds). restic writes only in the
 * folders inside it, its locks first, so `locks` is what is asked when it is
 * there (the folder itself may well be read-only to the hub); the folder when
 * it is not. Everything here is asynchronous: a disk that hangs must not stop
 * the hub.
 */
export async function cannotWrite(folder: string): Promise<"read-only" | "no-permission" | undefined> {
  const why = (e: NodeJS.ErrnoException) => (e.code === "EROFS" ? ("read-only" as const) : e.code === "EACCES" || e.code === "EPERM" ? ("no-permission" as const) : undefined);
  const look = async (): Promise<"read-only" | "no-permission" | undefined> => {
    const locks = join(folder, "locks");
    const there = await access(locks, constants.F_OK).then(
      () => true,
      () => false,
    );
    return access(there ? locks : folder, constants.W_OK).then(() => undefined, why);
  };
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([look(), new Promise<undefined>((r) => (timer = setTimeout(() => r(undefined), 5000)))]);
  } finally {
    clearTimeout(timer);
  }
}

/** What a factory answered, sorted. */
export function chosenEngine(made: ReturnType<BackupEngineFactory>): { engine?: BackupPort; noEngine?: string; engineNote?: string } {
  if (made === undefined) return {};
  if ("problem" in made) return { noEngine: made.problem };
  const note = unverifiedEngines.get(made);
  return note ? { engine: made, engineNote: note } : { engine: made };
}

export function hubBackupSources(config: HubConfig): BackupSource[] {
  const sources: BackupSource[] = [
    { name: "memory", path: config.memory.root, exclude: [".tmp"] },
    { name: "chat", path: config.chat.root, exclude: [".tmp"] },
    { name: "agents", path: join(config.dataDir, "agents") },
    { name: "devices", path: join(config.dataDir, "devices") },
    { name: "services", path: join(config.dataDir, "services") },
  ];
  return sources.map(resolveSourceRoot);
}

/**
 * Whether the hub is about to start without its data: its own key and the
 * memory or chat folder are not there. A first start, or data that was lost or
 * whose disk is not connected. Asked before any store opens: each makes its
 * folder.
 */
export function startsEmpty(config: HubConfig): boolean {
  return !existsSync(join(config.dataDir, "devices", "hub-identity.json")) && [config.memory.root, config.chat.root].some((p) => !existsSync(p));
}

const parseJson = (bytes: Buffer): unknown => {
  try {
    return JSON.parse(bytes.toString("utf8")) as unknown;
  } catch {
    return undefined;
  }
};
const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

/** A journal file: every whole line a valid journal entry (a last line still being written when the backup read it is not held against it). */
function validJournal(bytes: Buffer): boolean {
  const text = bytes.toString("utf8");
  // The text after the last newline is "" or the torn line: either way not a whole line.
  const whole = text.split("\n").slice(0, -1);
  return whole.every((l) => {
    if (l.trim() === "") return true;
    const v = parseJson(Buffer.from(l));
    return v !== undefined && validateJournalEntry(v).ok;
  });
}

/**
 * The hub's schema rules for files it rewrites in place (manifest.ts
 * SchemaCheck), by manifest path. Anything else answers undefined: checked
 * byte for byte.
 */
export const hubSchemaCheck: SchemaCheck = (path, bytes) => {
  const [source, ...rest] = path.split("/");
  const rel = rest.join("/");
  if ((source === "memory" || source === "chat") && rel.startsWith(".journal/") && rel.endsWith(".jsonl")) return validJournal(bytes);
  if (source === "memory" && /^\.tombstones\/[^/]+\.json$/.test(rel)) return memoryValidators.tombstone(parseJson(bytes)).ok;
  if (source === "memory" && /^\.(links|deleting)\/[^/]+\.json$/.test(rel)) return isObject(parseJson(bytes));
  if (source === "devices" && rel === "devices.json") {
    const v = parseJson(bytes);
    if (!isObject(v) || !Array.isArray(v["devices"])) return false;
    if (v["lastAccepted"] !== undefined && (!isObject(v["lastAccepted"]) || !Object.values(v["lastAccepted"]).every((x) => typeof x === "number"))) return false;
    return v["devices"].every((d) => validateDeviceRecord(d).ok);
  }
  if (source === "agents" && /^runs\/[^/]+\.json$/.test(rel)) {
    const v = parseJson(bytes);
    return isObject(v) && v["format"] === 1 && validateRun(v["run"]).ok;
  }
  if (source === "agents" && rel.endsWith(".json")) return isObject(parseJson(bytes));
  if (source === "services" && /^[^/]+\.json$/.test(rel)) return validateServiceRecord(parseJson(bytes)).ok;
  if (source === "services" && rel.endsWith(".json")) return isObject(parseJson(bytes));
  return undefined;
};

/** Nothing listens while a restore runs; the memory store it opens on the staged tree needs somewhere to announce. */
const quietBus: EventBusPort = {
  publish: async () => ok(undefined),
  subscribe: () => ok({ unsubscribe() {} }),
  health: async () => ({ status: "healthy", checkedAt: new Date().toISOString() }),
};

/**
 * The deletion carriers a restore runs, by source. Agents keep no deletions
 * of their own: a finished run is removed only by retention, which removes
 * a restored run again at the runtime's next housekeeping once it is past
 * the retention window. Services: an uninstalled service's record coming
 * back is the installed state of that snapshot, not personal data.
 */
export function hubDeletionCarriers(config: HubConfig): Record<string, DeletionCarrier> {
  return {
    memory: makeMemoryCarrier({ validate: memoryValidators, device: config.memory.device, bus: quietBus }),
    chat: makeChatCarrier({ validateJournal: validateJournalEntry }),
    devices: deviceCarrier,
  };
}

/** chat.soulFile when it lives outside every backed-up folder (it then rides in each snapshot's meta). */
export function soulOutsideBackup(config: HubConfig): string | undefined {
  const soul = config.chat.soulFile;
  if (!soul) return undefined;
  return hubBackupSources(config).some((s) => inside(real(soul), real(s.path)) || inside(soul, s.path)) ? undefined : soul;
}

const inside = (child: string, parent: string) => {
  const r = relative(parent, child);
  return r === "" || (!r.startsWith("..") && !isAbsolute(r));
};

const real = (p: string) => {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
};

/**
 * Problems with the backup settings that stop the hub from starting: the key
 * file must be a file owned by this user that group and others cannot read,
 * outside every backed-up folder (a key inside the backup it opens protects
 * nothing) and outside the state folder; the state folder must not be inside
 * a backed-up folder; backed-up folders must not hold each other, nor the
 * repository. The key
 * file is never read here, and no message names the repository.
 */
export function backupSettingProblems(config: HubConfig): string[] {
  const b = config.backup;
  if (!b) return [];
  const problems: string[] = [];
  const sources = hubBackupSources(config);
  try {
    const st = lstatSync(b.passwordFile);
    const target = st.isSymbolicLink() ? lstatSync(realpathSync(b.passwordFile)) : st;
    if (!target.isFile()) problems.push("backup.passwordFile is not a file");
    else {
      if ((target.mode & 0o077) !== 0) problems.push("backup.passwordFile can be read by group or others: chmod 600 it");
      if (typeof process.getuid === "function" && target.uid !== process.getuid()) problems.push("backup.passwordFile is not owned by the user running the hub");
    }
  } catch {
    problems.push("backup.passwordFile does not exist or cannot be checked");
  }
  const key = real(b.passwordFile);
  for (const s of sources) {
    if (inside(key, real(s.path)) || inside(b.passwordFile, s.path)) problems.push(`backup.passwordFile is inside the backed-up "${s.name}" folder`);
    if (inside(b.stateDir, s.path)) problems.push(`backup.stateDir is inside the backed-up "${s.name}" folder`);
    // By the paths alone: looking at a disk that hangs would hang the hub.
    if (inside(b.repository, s.path) || inside(s.path, b.repository)) problems.push(`backup.repository and the backed-up "${s.name}" folder must not be inside each other`);
    for (const t of sources) if (s !== t && inside(s.path, t.path)) problems.push(`the "${s.name}" folder is inside the "${t.name}" folder; each is backed up on its own`);
  }
  if (inside(b.repository, b.stateDir) || inside(b.stateDir, b.repository)) problems.push("backup.repository and backup.stateDir must not be inside each other");
  if (inside(b.passwordFile, b.repository)) problems.push("backup.passwordFile is inside the backup repository: the key must not lie beside what it opens");
  if (inside(b.passwordFile, b.stateDir)) problems.push("backup.passwordFile is inside backup.stateDir");
  return problems;
}

/** How many of the run records in `dir` (<dataDir>/agents/runs) are of runs that carry on by themselves when the hub starts (core/agents runtime). */
export function runsThatCarryOn(dir: string): number {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return 0;
    throw e;
  }
  return names.filter((n) => {
    if (!n.endsWith(".json")) return false;
    const r = parseJson(readFileSync(join(dir, n)));
    const run = isObject(r) && isObject(r["run"]) ? r["run"] : {};
    return run["status"] === "queued" || run["status"] === "running" || (run["status"] === "paused" && run["pauseReason"] !== "owner");
  }).length;
}
