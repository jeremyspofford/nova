// The restore command (npm run hub:restore), run on the hub machine with the
// hub stopped. Restore is an approval-tier action that needs the owner's
// answer plus a typed word (docs/spec/10-nova-in-plain-words.md, "Approvals"):
// the command says what it will replace and goes on only when the word
// "restore" is typed. Being signed in to the hub machine's shell is the
// owner's authority here, as for novad pair; there is no new sign-in.

import type { Readable, Writable } from "node:stream";
import { createInterface } from "node:readline";
import { rmSync } from "node:fs";
import { validateBackupStatus } from "@nova/shared/backup-status-validator";
import { findReplacedFolders } from "../../backup/folders.ts";
import { clearDataLock, inspectDataLock } from "../../backup/lock.ts";
import { recoverInterruptedRestore, restoreFromBackup, restoreInterrupted } from "../../backup/restore.ts";
import { engineError } from "../../backup/service.ts";
import { backupSettingProblems, hubBackupSources, hubDeletionCarriers, installedBackupEngine, soulOutsideBackup, type BackupEngineFactory } from "./backup.ts";
import type { HubConfig } from "./config.ts";

export interface RestoreCommandOptions {
  config: HubConfig;
  snapshotId?: string;
  list?: boolean;
  /** Go on when the snapshot cannot be fully checked on this machine (--accept-unverified). */
  acceptUnverified?: boolean;
  /** Put back what an interrupted restore moved (--recover). */
  recover?: boolean;
  /** Remove a data lock whose holder is not running (--clear-lock). */
  clearLock?: boolean;
  /** Remove the folders earlier restores replaced (--remove-replaced), after the typed word "remove". */
  removeReplaced?: boolean;
  engine?: BackupEngineFactory;
  input: Readable;
  output: Writable;
}

/** Runs the command; answers the process exit code. */
export async function restoreCommand(o: RestoreCommandOptions): Promise<number> {
  const say = (l: string) => o.output.write(`${l}\n`);
  const b = o.config.backup;
  if (!b) {
    say("Backups are not set up in this hub config (no \"backup\" setting), so there is nothing to restore from.");
    return 2;
  }
  const schedule = { backupAt: b.backupAt, proofAt: b.proofAt, timeZone: b.timeZone };
  const sources = hubBackupSources(o.config);

  if (o.recover) {
    const r = recoverInterruptedRestore({ stateDir: b.stateDir, sources, validateStatus: validateBackupStatus, schedule });
    if (!r.ok) {
      say(`Recovery failed (${r.error.code}): ${r.error.message}`);
      return 1;
    }
    if (r.value.outcome === "rolled-back") say("The interrupted restore was undone: every folder it had moved was put back as it was. Start the hub, or run the restore again.");
    else if (r.value.outcome === "finished") say("The interrupted restore had already put every folder in place; what it left behind was removed. Start the hub.");
    else say("No restore was interrupted. Leftovers of earlier restores, if any, were removed.");
    return 0;
  }

  if (o.clearLock) {
    const before = inspectDataLock(b.stateDir);
    const r = clearDataLock(b.stateDir);
    if (!r.ok) {
      say(`The lock was not removed: ${r.error.message}.`);
      return 1;
    }
    if (before.kind === "free") say("Nothing holds the data lock.");
    else say(r.value.cleared ? `The data lock left by a ${r.value.cleared.holder} (process ${r.value.cleared.pid}, not running) was removed.` : "The data lock, which did not say who held it, was removed.");
    if (restoreInterrupted(b.stateDir)) say("A restore was interrupted: run npm run hub:restore -- --recover before starting the hub.");
    return 0;
  }

  if (o.removeReplaced) {
    const found = findReplacedFolders(sources);
    if (found.length === 0) {
      say("No folder replaced by a restore is kept.");
      return 0;
    }
    say("These folders were replaced by a restore and are kept. Deleting a memory or a message does not reach them:");
    for (const f of found) say(`  ${f.path}  (the ${f.source} folder before the restore of ${f.since})`);
    o.output.write('Type the word "remove" to remove them for good: ');
    if ((await firstLine(o.input)).trim() !== "remove") {
      say("Nothing was removed.");
      return 1;
    }
    for (const f of found) rmSync(f.path, { recursive: true, force: true });
    say(`Removed ${found.length} folder(s).`);
    return 0;
  }

  const problems = backupSettingProblems(o.config);
  if (problems.length > 0) {
    say(`The backup settings have problems:\n  - ${problems.join("\n  - ")}`);
    return 2;
  }
  const engine = (o.engine ?? installedBackupEngine)(b);
  if (!engine) {
    say("No backup engine is installed in this build yet (the restic adapter, adapters/backup-restic/, is coming: issue #25). Nothing was restored.");
    return 2;
  }
  const list = await engine.snapshots();
  if (!list.ok) {
    const e = engineError(list.error);
    say(`The backup repository cannot be read (${e.code}): ${e.message}`);
    return 1;
  }
  if (o.list) {
    if (list.value.length === 0) say("The repository holds no snapshot yet.");
    for (const s of [...list.value].reverse()) say(`${s.id}  ${s.time}  ${s.tags.join(",") || "-"}  ${s.files ?? "?"} files`);
    return 0;
  }
  const lock = inspectDataLock(b.stateDir);
  if (lock.kind === "held" && lock.alive === "yes") {
    say(lock.info.holder === "hub" ? "The hub is running. Stop it first (Ctrl-C in its terminal, or stop its service), then run this again." : "Another restore is running. Wait for it to finish.");
    return 1;
  }
  if (restoreInterrupted(b.stateDir)) {
    say("A restore was interrupted. Put back what it moved first: npm run hub:restore -- --recover");
    return 1;
  }
  const snap = o.snapshotId ? list.value.find((s) => s.id === o.snapshotId) : list.value.at(-1);
  if (!snap) {
    say(o.snapshotId ? "No snapshot with that id (see --list)." : "The repository holds no snapshot yet.");
    return 1;
  }
  say(`This puts back the hub's data from the backup taken ${snap.time} (snapshot ${snap.id}):`);
  say("memory, chat, background runs, paired devices and the hub's key, installed services.");
  say("Each folder that is there now is kept beside it, renamed \"<folder>.replaced-<time>\".");
  say("Anything you deleted after that backup stays deleted, and machines you unpaired stay unpaired.");
  o.output.write('Type the word "restore" to go on: ');
  const word = await firstLine(o.input);
  if (word.trim() !== "restore") {
    say("Nothing was restored.");
    return 1;
  }
  const r = await restoreFromBackup({
    engine,
    sources,
    stateDir: b.stateDir,
    snapshotId: snap.id,
    carriers: hubDeletionCarriers(o.config),
    validateStatus: validateBackupStatus,
    schedule,
    ...(o.acceptUnverified ? { acceptUnverified: true } : {}),
  });
  if (!r.ok) {
    say(`Restore failed (${r.error.code}): ${r.error.message}`);
    return 1;
  }
  const v = r.value;
  say(`Restored ${v.restored.join(", ")} from ${v.snapshotTime}. ${v.checkedFiles} files checked against the backup's own list.`);
  if (v.unverified < 0) say("That backup carries no list of what it holds, so nothing was checked; restored anyway (--accept-unverified).");
  else if (v.unverified > 0) say(`${v.unverified} file(s) differ from that backup's list of what it holds; restored anyway (--accept-unverified).`);
  if (v.hiddenMemories > 0) say(`${v.hiddenMemories} memory(ies) in that backup were deleted later; they stay deleted.`);
  if (v.droppedMessages > 0) say(`${v.droppedMessages} chat message(s) in that backup were deleted later; they were left out.`);
  if (v.removedDevices > 0) say(`${v.removedDevices} paired machine(s) in that backup were unpaired later; they stay unpaired.`);
  for (const [name, kept] of v.replaced) say(`The ${name} folder that was there is kept at ${kept}.`);
  if (v.replaced.length > 0) say("Deleting a memory or a message does not reach those kept folders. Once you are sure, remove them: npm run hub:restore -- --remove-replaced");
  if (v.restoredConfig) say(`The hub config from that backup is at ${v.restoredConfig}; compare it with yours.`);
  if (v.restoredSoul) say(`The SOUL file from that backup is at ${v.restoredSoul}; compare it with yours${soulOutsideBackup(o.config) ? ` (${soulOutsideBackup(o.config)})` : ""}.`);
  say("Not in any backup: the hub's logs, the dev sign-in token, the backup state folder and the backup key (keep a copy of the key somewhere safe).");
  for (const w of v.warnings) say(`Note: ${w}.`);
  say("Start the hub again. Paired machines keep their keys and reconnect on their own.");
  return 0;
}

function firstLine(input: Readable): Promise<string> {
  return new Promise((resolve) => {
    const rl = createInterface({ input, terminal: false });
    let done = false;
    rl.once("line", (l) => {
      done = true;
      rl.close();
      resolve(l);
    });
    rl.once("close", () => {
      if (!done) resolve("");
    });
  });
}
