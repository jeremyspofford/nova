// The restore command (npm run hub:restore), run on the hub machine with the
// hub stopped. Restore is an approval-tier action that needs the owner's
// answer plus a typed word (docs/spec/10-nova-in-plain-words.md, "Approvals"):
// the command says what it will replace and goes on only when the word
// "restore" is typed. Being signed in to the hub machine's shell is the
// owner's authority here, as for novad pair; there is no new sign-in.

import type { Readable, Writable } from "node:stream";
import { createInterface } from "node:readline";
import { validateBackupStatus } from "@nova/shared/backup-status-validator";
import { restoreFromBackup } from "../../backup/restore.ts";
import { hubRunning } from "../../backup/state.ts";
import { backupSettingProblems, hubBackupSources, hubDeletionCarriers, installedBackupEngine, type BackupEngineFactory } from "./backup.ts";
import type { HubConfig } from "./config.ts";

export interface RestoreCommandOptions {
  config: HubConfig;
  snapshotId?: string;
  list?: boolean;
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
    say(`The backup repository cannot be read (${list.error.code}): ${list.error.message}`);
    return 1;
  }
  if (o.list) {
    if (list.value.length === 0) say("The repository holds no snapshot yet.");
    for (const s of [...list.value].reverse()) say(`${s.id}  ${s.time}  ${s.tags.join(",") || "-"}  ${s.files ?? "?"} files`);
    return 0;
  }
  if (hubRunning(b.stateDir)) {
    say("The hub is running. Stop it first (Ctrl-C in its terminal, or stop its service), then run this again.");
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
  say("Anything you deleted after that backup stays deleted.");
  o.output.write('Type the word "restore" to go on: ');
  const word = await firstLine(o.input);
  if (word.trim() !== "restore") {
    say("Nothing was restored.");
    return 1;
  }
  const r = await restoreFromBackup({
    engine,
    sources: hubBackupSources(o.config),
    stateDir: b.stateDir,
    snapshotId: snap.id,
    carriers: hubDeletionCarriers,
    validateStatus: validateBackupStatus,
    schedule: { backupAt: b.backupAt, proofAt: b.proofAt, timeZone: b.timeZone },
  });
  if (!r.ok) {
    say(`Restore failed (${r.error.code}): ${r.error.message}`);
    return 1;
  }
  const v = r.value;
  say(`Restored ${v.restored.join(", ")} from ${v.snapshotTime}. ${v.checkedFiles} files checked against the backup's own list.`);
  if (v.unverified > 0) say(`${v.unverified} file(s) differ from that list; this machine does not know which files changed while that backup ran, so they were kept.`);
  if (v.hiddenMemories > 0) say(`${v.hiddenMemories} memory(ies) in that backup were deleted later; they stay hidden.`);
  if (v.droppedMessages > 0) say(`${v.droppedMessages} chat message(s) in that backup were deleted later; they were left out.`);
  for (const [name, kept] of v.replaced) say(`The ${name} folder that was there is kept at ${kept}.`);
  if (v.restoredConfig) say(`The hub config from that backup is at ${v.restoredConfig}; compare it with yours.`);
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
