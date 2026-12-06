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
//   meta      (made per backup)    the manifest and the hub config file
// Not backed up: <dataDir>/logs, <dataDir>/dev-auth-token (made fresh at each start), temp files.
// Secrets: Nova keeps no passwords (the vault does, spec 13 #4). The hub key
// and any service env values in records are in the snapshot, which the engine
// encrypts; the repository key is in passwordFile, read only by the engine.

import { lstatSync, realpathSync } from "node:fs";
import { join, relative, isAbsolute } from "node:path";
import type { BackupPort, BackupSource } from "@nova/contracts/ports/backup.port";
import type { DeletionCarrier } from "../../backup/restore.ts";
import { CHAT_DELETION_PATHS, carryChatDeletions } from "../../chat/restore-deletions.ts";
import { MEMORY_DELETION_PATHS, carryMemoryDeletions } from "../../memory/restore-deletions.ts";
import type { BackupConfig, HubConfig } from "./config.ts";

/** Builds the backup engine for a config, or undefined when none is installed. */
export type BackupEngineFactory = (config: BackupConfig) => BackupPort | undefined;

/**
 * The installed engine. None yet: adapters/backup-restic/ (Track B) is wired
 * here when it lands (cross-tool issue #25). Until then backups are "set up, no engine", and health
 * and the recovery page say so.
 */
export const installedBackupEngine: BackupEngineFactory = () => undefined;

export function hubBackupSources(config: HubConfig): BackupSource[] {
  return [
    { name: "memory", path: config.memory.root, exclude: [".tmp"] },
    { name: "chat", path: config.chat.root, exclude: [".tmp"] },
    { name: "agents", path: join(config.dataDir, "agents") },
    { name: "devices", path: join(config.dataDir, "devices") },
    { name: "services", path: join(config.dataDir, "services") },
  ];
}

export const hubDeletionCarriers: Record<string, DeletionCarrier> = {
  memory: { paths: MEMORY_DELETION_PATHS, carry: carryMemoryDeletions },
  chat: { paths: CHAT_DELETION_PATHS, carry: carryChatDeletions },
};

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
 * a backed-up folder; backed-up folders must not hold each other. The key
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
    for (const t of sources) if (s !== t && inside(s.path, t.path)) problems.push(`the "${s.name}" folder is inside the "${t.name}" folder; each is backed up on its own`);
  }
  if (inside(b.passwordFile, b.stateDir)) problems.push("backup.passwordFile is inside backup.stateDir");
  return problems;
}
