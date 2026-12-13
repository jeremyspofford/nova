// The restore command (npm run hub:restore), run on the hub machine with the
// hub stopped. Restore is an approval-tier action that needs the owner's
// answer plus a typed word (docs/spec/10-nova-in-plain-words.md, "Approvals"):
// the command says what it will replace and goes on only when the word
// "restore" is typed. Being signed in to the hub machine's shell is the
// owner's authority here, as for novad pair; there is no new sign-in.
//
// Every mode that changes something takes the data lock first (lock.ts) and
// holds it until it is done, so none runs beside the hub or another restore
// (--use-repository, which changes which repository is backed up to, too):
// the restore itself and --remove-replaced take it as a restore; --recover
// takes over the lock an interrupted restore left; --clear-lock removes a
// lock under the takeover guard. Each refuses while a restore is
// interrupted (restore-in-progress.json), except --recover, which is the way
// out: a folder an interrupted restore moved may be the only copy of the
// data, so nothing else touches the folders until it is put back. --list
// only reads. When the lock an interrupted restore left cannot be checked
// (another container or machine, an unreadable file), --recover says what is
// known of it and goes on only when the owner types "clear"; never when its
// holder is known to run.
//
// Ctrl-C (or a stop signal) until the first folder is touched leaves nothing
// behind: no lock, no staging. While folders are being swapped it kills the
// process as always, and --recover is the way out.

import type { Readable, Writable } from "node:stream";
import { createInterface } from "node:readline";
import { randomBytes } from "node:crypto";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { BackupPort, BackupSnapshot } from "@nova/contracts/ports/backup.port";
import { validateBackupStatus } from "@nova/shared/backup-status-validator";
import { hubKeyIn, readEmpty, runsEmpty, writeEmpty } from "../../backup/empty.ts";
import { findLeftovers, findReplacedFolders, leftoverWords, mountsUnder, prepareStagedTree, removeTree, sourcePlaces, systemMountPoints } from "../../backup/folders.ts";
import { acquireDataLock, clearDataLock, describeUnreadableLock, inspectDataLock, recordEngineStillRunning, type DataLock, type LockState } from "../../backup/lock.ts";
import { cancelRestore, cannotReplace, noteRestoredFiles, putBackRestoredFile, putBackWords, recoverInterruptedRestore, restoreFromBackup, restoreInterrupted } from "../../backup/restore.ts";
import { checkRepository, knownRepository, rememberRepository, repositoryWords } from "../../backup/repository.ts";
import { engineError, lostData } from "../../backup/service.ts";
import { readStatus, writeStatus } from "../../backup/state.ts";
import { backupSettingProblems, hubBackupSources, hubDeletionCarriers, hubSchemaCheck, chosenEngine, installedBackupEngine, stopEngine, runsThatCarryOn, soulOutsideBackup, type BackupEngineFactory } from "./backup.ts";
import type { HubConfig } from "./config.ts";

export interface RestoreCommandOptions {
  config: HubConfig;
  snapshotId?: string;
  list?: boolean;
  /** Go on when the snapshot cannot be fully checked on this machine (--accept-unverified). */
  acceptUnverified?: boolean;
  /** Go on when a newer snapshot, or deletion records in one or in the folders there now, cannot be read, so a deletion recorded only there may come back (--accept-unread-newer). */
  acceptUnreadNewer?: boolean;
  /** Put back what an interrupted restore moved (--recover). */
  recover?: boolean;
  /** Remove a data lock whose holder is not running (--clear-lock). */
  clearLock?: boolean;
  /** Remove the folders earlier restores replaced (--remove-replaced), after the typed word "remove". */
  removeReplaced?: boolean;
  /** Start over with a new backup repository, or take up the one that is there now (--use-repository), after a typed word. */
  useRepository?: boolean;
  engine?: BackupEngineFactory;
  /** Stops what the engine runs and waits until it has; answers whether it has. Default: the installed engine's. */
  stopEngine?: () => number[];
  input: Readable;
  output: Writable;
  /** Subscribes to the signals that stop the command; answers how to unsubscribe. Default: none (a signal kills the process). */
  interrupts?: Interrupts;
}

/** Calls `cleanUp` when the command is told to stop, and then ends it. Answers how to unsubscribe. */
export type Interrupts = (cleanUp: () => void) => () => void;

/** This process's stop signals: clean up, then exit as a signal would (128 + its number). */
export const processInterrupts: Interrupts = (cleanUp) => {
  const codes = { SIGINT: 130, SIGTERM: 143, SIGHUP: 129 } as const;
  const on = (signal: NodeJS.Signals) => {
    try {
      cleanUp();
    } finally {
      process.exit(codes[signal as keyof typeof codes]);
    }
  };
  for (const s of Object.keys(codes)) process.on(s, on);
  return () => {
    for (const s of Object.keys(codes)) process.off(s, on);
  };
};

/** Ctrl-C while the data lock is held: on, it cancels cleanly; off, it kills the process. */
interface Cancel {
  on(words: string): void;
  off(): void;
}

const NOTHING_CHANGED = "Cancelled. Nothing was changed.";

const INTERRUPTED = "A restore was interrupted. Nothing else touches the data folders until what it moved is put back: npm run hub:restore -- --recover";

/** Runs the command; answers the process exit code. */
export async function restoreCommand(o: RestoreCommandOptions): Promise<number> {
  const say = (l: string) => o.output.write(`${l}\n`);
  const lines = lineReader(o.input);
  const ask = async (prompt: string) => {
    o.output.write(prompt);
    return (await lines.next()).trim();
  };
  try {
    return await run(o, say, ask);
  } finally {
    lines.close();
  }
}

async function run(o: RestoreCommandOptions, say: (l: string) => void, ask: (prompt: string) => Promise<string>): Promise<number> {
  const b = o.config.backup;
  if (!b) {
    say("Backups are not set up in this hub config (no \"backup\" setting), so there is nothing to restore from.");
    return 2;
  }
  const schedule = { backupAt: b.backupAt, proofAt: b.proofAt, timeZone: b.timeZone };
  const sources = hubBackupSources(o.config);

  const sayLeftovers = () => {
    const left = findLeftovers(b.stateDir, sources);
    if (left.length > 0) say(`Note: ${leftoverWords(left)}.`);
  };

  if (o.recover) {
    const recover = (setAside = false) => recoverInterruptedRestore({ stateDir: b.stateDir, sources, validateStatus: validateBackupStatus, schedule, setAside });
    let r = recover();
    if (!r.ok && r.error.code === "conflict") {
      // The lock is in the way. Known to be live: refused below. Otherwise the owner decides here (--clear-lock refuses while a restore is interrupted).
      const state = inspectDataLock(b.stateDir);
      if (state.kind === "unreadable" || (state.kind === "held" && state.alive !== "yes")) {
        const code = await clearLockAsking(b.stateDir, say, ask);
        if (code !== 0) return code;
        r = recover();
      }
    }
    if (r.ok && (r.value.outcome === "unreadable" || r.value.outcome === "misplaced")) {
      // Nothing says what the restore moved: the owner looks, and decides.
      say("A restore was interrupted, and its journal of steps cannot be read, so what it moved is not known. The folders now:");
      for (const p of sourcePlaces(sources)) {
        say(`  ${p.source}: ${p.there ? `in place at ${p.path}` : `not there (${p.path})`}`);
        for (const c of p.copies) say(`    a copy is at ${c} ${c.includes(".replaced-") ? "(the folder as it was before a restore)" : "(a restored copy, may be incomplete)"}`);
      }
      say("To put a folder back as it was, rename its .replaced- copy to the place named.");
      if (r.value.outcome === "misplaced") {
        say("A folder that is not there has a copy that may be your only one. Rename it into place, then run --recover again. Nothing was changed.");
        return 1;
      }
      if ((await ask('When each folder is the one you want, type the word "clear" to set the journal aside (an incomplete restored copy beside a folder is removed when the hub starts): ')) !== "clear") {
        say("Nothing was changed.");
        return 1;
      }
      r = recover(true);
    }
    if (!r.ok) {
      say(`Recovery failed (${r.error.code}): ${r.error.message}`);
      return 1;
    }
    if (r.value.outcome === "set-aside") {
      say(`The journal was set aside in the backup state folder. ${sourcePlaces(sources).some((p) => !p.there) ? "The hub's data is not all here: run the restore again before you start the hub, which would start without it." : "Start the hub, or run the restore again."}`);
      return 0;
    }
    if (r.value.outcome === "misplaced" || r.value.outcome === "unreadable") {
      say("The folders changed while you were asked; run --recover again. Nothing was changed.");
      return 1;
    }
    for (const s of r.value.sources) say(`${s.source}: ${putBackWords[s.outcome]}.`);
    const odd = r.value.sources.filter((s) => s.outcome === "restored-kept" || s.outcome === "missing");
    const gone = sourcePlaces(sources).some((p) => !p.there);
    if (r.value.outcome === "rolled-back" && gone) say("The interrupted restore was undone. The hub's data is not all here: run the restore again before you start the hub, which would start without it.");
    else if (r.value.outcome === "rolled-back" && odd.length === 0) say("The interrupted restore was undone: every folder it had moved was put back as it was. Start the hub, or run the restore again.");
    else if (r.value.outcome === "rolled-back") say("The interrupted restore was undone where it could be; look at the folders named above before you start the hub.");
    else if (r.value.outcome === "finished") say("The interrupted restore had already put every folder in place; what it left behind was removed. Start the hub.");
    else say("No restore was interrupted.");
    sayLeftovers();
    return 0;
  }

  if (o.clearLock) return clearLock(b.stateDir, say, ask);

  if (o.removeReplaced) {
    return withLock(o, b.stateDir, schedule, say, async (_lock, cancel) => {
      const kept = findReplacedFolders(sources);
      if (kept.length === 0) {
        say("No folder replaced by a restore is kept.");
        return 0;
      }
      const mounts = systemMountPoints();
      if (!mounts) {
        say("What is mounted on this machine cannot be read, so Nova cannot tell whether one of these folders has a disk or folder of yours mounted inside it, whose files would be removed too. Nothing was removed. Check, then remove them by hand:");
        for (const f of kept) say(`  ${f.path}`);
        return 1;
      }
      const left = (path: string) => {
        const at = mountsUnder(path, systemMountPoints() ?? mounts);
        say(`${path} is left as it is: something is mounted inside it${at.length > 0 ? ` (${at.join(", ")})` : ""}, and removing it would remove what is mounted there. Unmount it, then run this again.`);
      };
      const found = kept.filter((f) => mountsUnder(f.path, mounts).length === 0);
      for (const f of kept) if (!found.includes(f)) left(f.path);
      if (found.length === 0) return 1;
      say("These folders were replaced by a restore and are kept. Deleting a memory or a message does not reach them:");
      for (const f of found) say(`  ${f.path}  (the ${f.source} folder before the restore of ${f.since})`);
      if ((await ask('Type the word "remove" to remove them for good: ')) !== "remove") {
        say("Nothing was removed.");
        return 1;
      }
      cancel.off();
      let removed = 0;
      for (const f of found) {
        const code = removeTree(f.path);
        if (code === undefined) removed++;
        else if (code === "mount-point") left(f.path);
        else if (code === "mounts-unknown") say(`${f.path} is left as it is: what is mounted on this machine cannot be read.`);
        else say(`${f.path} could not be removed (${code}); part of it may be gone. Remove it by hand, once you have checked that nothing of yours is mounted inside it (findmnt).`);
      }
      say(`Removed ${removed} folder(s).`);
      return removed === kept.length ? 0 : 1;
    });
  }

  const problems = backupSettingProblems(o.config);
  if (problems.length > 0) {
    say(`The backup settings have problems:\n  - ${problems.join("\n  - ")}`);
    return 2;
  }
  const { engine, noEngine } = chosenEngine((o.engine ?? installedBackupEngine)(b));
  if (!engine) {
    say(`Nothing was restored: ${noEngine ?? "no backup engine is installed"}.`);
    return 2;
  }
  const readList = async () => {
    const list = await engine.snapshots();
    if (!list.ok) {
      const e = engineError(list.error);
      say(`The backup repository cannot be read (${e.code}): ${e.message}.${e.code === "unavailable" || e.code === "not-found" ? " Is the backup disk connected?" : ""}`);
    }
    return list;
  };
  const known = () => knownRepository(b.stateDir, readStatus(b.stateDir, validateBackupStatus));

  if (o.useRepository) return withLock(o, b.stateDir, schedule, say, (_lock, cancel) => useRepository(engine, b.stateDir, hubKeyIn(sources.find((s) => s.name === "devices")?.path), known(), say, ask, cancel));

  if (o.list) {
    const list = await readList();
    if (!list.ok) return 1;
    if (list.value.length === 0) say("The repository holds no snapshot yet.");
    for (const s of [...list.value].reverse()) say(`${s.id}  ${s.time}  ${s.tags.join(",") || "-"}  ${s.files ?? "?"} files`);
    return 0;
  }

  return withLock(o, b.stateDir, schedule, say, async (lock, cancel) => {
    const list = await readList();
    if (!list.ok) return 1;
    const snap = o.snapshotId ? list.value.find((s) => s.id === o.snapshotId) : list.value.at(-1);
    if (!snap) {
      say(o.snapshotId ? "No snapshot with that id (see --list)." : "The repository holds no snapshot yet.");
      return 1;
    }
    const blocked = cannotReplace(sources, snap);
    if (blocked) {
      say(`Nothing was restored: ${blocked}.`);
      return 1;
    }
    const there = await checkRepository(engine, known());
    const notTheOne = there.state === "changed" || there.state === "older" ? there.state : undefined;
    const runs = await countRuns(engine, snap, b.stateDir);
    const newer = list.value.length - 1 - list.value.indexOf(snap);
    say(`This puts back the hub's data from the backup taken ${snap.time} (snapshot ${snap.id}):`);
    say("memory, chat, background runs, paired devices and the hub's key, installed services.");
    say("Each folder that is there now is kept beside it, renamed \"<folder>.replaced-<time>\".");
    say(
      `Deletions and unpairings made after that backup are carried over: the deletion records ${newer > 0 ? `of the ${newer} newer backup(s) and ` : ""}of the folders there now are read first, and the restore ${o.acceptUnreadNewer ? "lists what cannot be read and asks again before it goes on (--accept-unread-newer)" : "stops if one cannot be read"}. Memory files removed by hand since then come back.`,
    );
    if (notTheOne) {
      say(
        `Note: ${notTheOne === "changed" ? "this is another backup repository than the one Nova backs up to" : "the backup repository no longer holds the newest backups (it was emptied, or it is an older copy)"}. Is the right backup disk connected? Deletions recorded only in backups that are not here are not known, unless the folders there now hold them.`,
      );
    }
    const status = readStatus(b.stateDir, validateBackupStatus);
    const lost = lostData(status) ?? (status?.startedEmpty?.newest ? { newest: status.startedEmpty.newest } : undefined);
    if (lost && list.value.indexOf(snap) > list.value.findIndex((s) => s.id === lost.newest.id)) {
      say(`Note: the hub started without its data, and this backup was made after that: it holds only what the hub had without it. The newest of its data is of ${lost.newest.time}: answer no, and add --snapshot ${lost.newest.id}`);
    }
    if (runs === undefined) say("Background runs that were not finished in that backup carry on when the hub starts, also those you stopped since; they could not be counted. Stop them again in Activity.");
    else if (runs > 0) say(`${runs} background run(s) that were not finished in that backup carry on when the hub starts, also those you stopped since. Stop them again in Activity.`);
    if ((await ask('Type the word "restore" to go on: ')) !== "restore") {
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
      schemaCheck: hubSchemaCheck,
      lock,
      beforeChanges: cancel.off,
      ...(o.acceptUnverified ? { acceptUnverified: true } : {}),
      ...(o.acceptUnreadNewer ? { acceptUnreadNewer: true } : {}),
      confirmUnread: async (unread) => {
        say("These deletion records cannot be read. Anything whose deletion (or unpairing) only they recorded comes back:");
        for (const u of unread) say(`  ${"folder" in u.where ? `the ${u.where.folder} folder there now` : `the backup taken ${u.where.time} (${u.where.snapshotId})`}: ${u.what.join(", ")}`);
        return (await ask('Type the word "accept" to restore without them: ')) === "accept";
      },
    });
    cancel.on(r.ok ? "Stopped. The data was restored and is in place; start the hub again." : NOTHING_CHANGED);
    if (!r.ok) {
      say(`Restore failed (${r.error.code}): ${r.error.message}`);
      sayLeftovers();
      return 1;
    }
    const v = r.value;
    say(`Restored ${v.restored.join(", ")} from ${v.snapshotTime}. ${v.checkedFiles} files checked against the backup's own list.`);
    if (v.unverified < 0) say("That backup carries no list of what it holds, so nothing was checked; restored anyway (--accept-unverified).");
    else if (v.unverified > 0) say(`${v.unverified} file(s) differ from that backup's list of what it holds; restored anyway (--accept-unverified).`);
    if (v.materialized > 0) say(`${v.materialized} hard-linked file(s) came back as separate copies.`);
    const read = v.newerSnapshots - v.unreadNewerSnapshots;
    const folders = v.unreadFolders.length === 0 ? "the folders that were there" : "what could be read of the folders that were there";
    say(v.newerSnapshots > 0 ? `Deletions were read from ${read} of the ${v.newerSnapshots} newer backup(s) still kept and from ${folders}. Backups already removed to save space are not read.` : `Deletions were read from ${folders} (no backup is newer than this one).`);
    for (const f of v.unreadFolders) {
      say(
        `The deletion records in the ${f} folder that was there could not all be read (restored anyway: --accept-unread-newer). ${f === "devices" ? "A machine whose unpairing only they recorded may have come back: check, and unpair it again." : "Anything whose deletion only they recorded may have come back: check, and delete it again."}`,
      );
    }
    if (v.unreadNewerSnapshots > 0) {
      say(
        `${v.unreadNewerSnapshots} newer backup(s) could not be read, or not fully (restored anyway: --accept-unread-newer). Anything deleted, or any machine unpaired, that only those backups recorded may have come back: check, and delete or unpair it again.`,
      );
    }
    if (v.hiddenMemories > 0) say(`${v.hiddenMemories} memory(ies) in that backup were deleted later; they stay deleted.`);
    if (v.unreadableDeletions > 0) say(`${v.unreadableDeletions} memory(ies) in that backup have a deletion record that is gone or cannot be read; they stay hidden. To see one again, remove its file from .tombstones in the memory folder while the hub is stopped.`);
    if (v.returnedMemories > 0) say(`${v.returnedMemories} memory file(s) that had been removed by hand (or by a sync tool) after that backup came back (files removed while the hub was stopped are not counted). To remove one for good, delete it in Nova.`);
    if (v.droppedMessages > 0) say(`${v.droppedMessages} chat message(s) in that backup were deleted later; they were left out.`);
    if (v.removedDevices > 0) say(`${v.removedDevices} paired machine(s) in that backup were unpaired later; they stay unpaired.`);
    for (const [name, kept] of v.replaced) say(`The ${name} folder that was there is kept at ${kept}.`);
    if (v.replaced.length > 0) say("Deleting a memory or a message does not reach those kept folders. Once you are sure, remove them: npm run hub:restore -- --remove-replaced");
    await offerPutBack(o.config, v, say, ask, { stateDir: b.stateDir, validateStatus: validateBackupStatus, schedule });
    say("Not in any backup: the hub's logs, the dev sign-in token, the backup state folder and the backup key (keep a copy of the key somewhere safe).");
    for (const w of v.warnings) say(`Note: ${w}.`);
    sayLeftovers();
    say("Start the hub again. Paired machines keep their keys and reconnect on their own.");
    return 0;
  });
}

/** How many background runs in a snapshot carry on once it is restored; undefined when that cannot be read. */
async function countRuns(engine: BackupPort, snap: BackupSnapshot, stateDir: string): Promise<number | undefined> {
  if (!snap.sources.includes("agents")) return 0;
  const work = join(stateDir, `restore-${randomBytes(6).toString("hex")}`); // a name cleaned up like any staging
  try {
    const target = join(work, "runs");
    const r = await engine.restore({ snapshotId: snap.id, target, paths: ["agents/runs"] });
    if (!r.ok || !(await prepareStagedTree(target)).ok) return undefined;
    return runsThatCarryOn(join(target, "agents", "runs"));
  } catch {
    return undefined;
  } finally {
    removeTree(work, { novaOnly: true });
  }
}

/** --use-repository: the owner starts over with a new repository, or takes up the one there now. */
async function useRepository(engine: BackupPort, stateDir: string, hubKey: string | undefined, known: ReturnType<typeof knownRepository>, say: (l: string) => void, ask: (prompt: string) => Promise<string>, cancel: Cancel): Promise<number> {
  let c = await checkRepository(engine, known);
  const lost = lostData(readStatus(stateDir, validateBackupStatus));
  if (c.state === "ready" && lost) {
    say(`The hub started without its data, and this repository holds ${lost.earlier} backup(s) from before that, the newest of ${lost.newest.time} (snapshot ${lost.newest.id}).`);
    say(`If the disk with its data is not connected, connect it and start the hub again instead. If the data is gone, restore that backup instead: npm run hub:restore -- --snapshot ${lost.newest.id}`);
    say("To keep the hub as it is now: it backs up here as before, and old backups, those too, are removed as your backup settings say (backup.keep).");
    if ((await ask('Type the word "use" to keep the hub as it is now: ')) !== "use") {
      say("Nothing was changed.");
      return 1;
    }
    cancel.off();
    const s = readStatus(stateDir, validateBackupStatus)!;
    writeEmpty(stateDir, undefined);
    delete s.startedEmpty;
    writeStatus(stateDir, { ...s, updatedAt: new Date().toISOString() }, validateBackupStatus);
    say("Done. Start the hub. It has a new key, so pair each machine with it again: on the machine, stop novad and run novad unpair --forget; then start a pairing on the hub, run the command it shows, and start novad.");
    return 0;
  }
  if (c.state === "ready") {
    say("The backup repository there is already the one Nova uses. Nothing was changed.");
    return 0;
  }
  if (c.state === "missing") {
    if (!known) {
      say("No backup repository is there, and no backup was made from here yet: the hub makes one when it starts. Nothing was changed.");
      return 0;
    }
    say("No backup repository is there. Most likely the disk it is on is not connected: is the backup disk connected? Once it is, backups go on by themselves.");
    say("To start over, Nova makes a new, empty one there. The backups made so far are then only where they were: keep that disk to be able to restore them.");
    if ((await ask('Type the word "new" to make a new backup repository: ')) !== "new") {
      say("Nothing was changed.");
      return 1;
    }
    cancel.off();
    const init = await engine.init();
    if (!init.ok) {
      say(`No backup repository could be made (${init.error.code}).`);
      return 1;
    }
    c = await checkRepository(engine, undefined);
  } else if (c.state === "changed" || c.state === "older") {
    say(c.state === "changed" ? "Another backup repository is there than the one Nova backed up to." : "The backup repository no longer holds the newest backups (it was emptied, or it is an older copy).");
    const newest = c.list.at(-1);
    say(`It holds ${c.list.length} backup(s)${newest ? `, the newest of ${newest.time}` : ""}. If that is not what you expect, check that the right backup disk is connected.`);
    if (newest) say("If these are the backups of this hub, and it lost its data since, restore them first: npm run hub:restore. Then run this.");
    say("Once Nova uses it, new backups go there, and old ones there are removed as your backup settings say (backup.keep).");
    if ((await ask('Type the word "use" to back up to it from now on: ')) !== "use") {
      say("Nothing was changed.");
      return 1;
    }
    cancel.off();
    const seen = c;
    c = await checkRepository(engine, undefined);
    if (c.state === "ready" && (c.id !== seen.id || c.list.length !== seen.list.length)) {
      say("The repository changed while you were asked; run this again. Nothing was changed.");
      return 1;
    }
  }
  if (c.state !== "ready") {
    say(`The repository cannot be used: ${c.state === "changed" || c.state === "older" ? c.state : repositoryWords[c.state]}.`);
    return 1;
  }
  rememberRepository(stateDir, { id: c.id, newest: c.list.at(-1) });
  // What the status says of backups is of the other repository: nothing looks backed up until it is.
  const status = readStatus(stateDir, validateBackupStatus);
  if (status) {
    for (const k of ["repository", "lastBackup", "lastProof", "provenSnapshot", "latestSnapshot", "unprovenSnapshots", "proofStaleAt"] as const) delete status[k];
    const newest = c.list.at(-1);
    // The hub started without its data and was not restored since: the backups here from before that may be of what it lost.
    const empty = readEmpty(stateDir);
    delete status.startedEmpty;
    if (empty) {
      const stillEmpty = runsEmpty(empty, hubKey);
      const before = stillEmpty ? c.list.filter((s) => Date.parse(s.time) < Date.parse(empty.at)) : [];
      const lastBefore = before.at(-1);
      delete empty.newest;
      delete empty.earlier; // the hub looks, if none is known
      if (lastBefore) Object.assign(empty, { earlier: before.length, newest: { id: lastBefore.id, time: lastBefore.time } });
      else if (stillEmpty) empty.earlier = 0;
      writeEmpty(stateDir, empty);
      if (lastBefore) status.startedEmpty = { at: empty.at, earlier: before.length, newest: empty.newest! };
    }
    writeStatus(stateDir, { ...status, snapshots: c.list.length, ...(newest ? { latestSnapshot: { id: newest.id, time: newest.time } } : {}), updatedAt: new Date().toISOString() }, validateBackupStatus);
  }
  say("Done. Nova backs up there from now on. Start the hub, and back up now rather than wait for tonight.");
  return 0;
}

/**
 * The hub config and SOUL file the snapshot held: the same as the files in
 * place (nothing to do), or offered to be put where the hub config says they
 * go, after the owner types "put back"; otherwise left in the state folder
 * for the owner to compare, and said so.
 */
async function offerPutBack(
  config: HubConfig,
  v: { restoredConfig?: string; restoredSoul?: string },
  say: (l: string) => void,
  ask: (prompt: string) => Promise<string>,
  status: Parameters<typeof noteRestoredFiles>[0],
): Promise<void> {
  const files: { key: "hubConfig" | "soulFile"; what: string; restored: string; place: string | undefined }[] = [];
  if (v.restoredConfig) files.push({ key: "hubConfig", what: "hub config", restored: v.restoredConfig, place: config.configFile });
  if (v.restoredSoul) files.push({ key: "soulFile", what: "SOUL file", restored: v.restoredSoul, place: soulOutsideBackup(config) });
  if (files.length === 0) return;
  const outcome: { hubConfig?: "put-back" | "kept" | "same"; soulFile?: "put-back" | "kept" | "same" } = {};
  const differ: typeof files = [];
  for (const f of files) {
    if (f.place !== undefined && sameBytes(f.restored, f.place)) {
      rmSync(f.restored, { force: true });
      outcome[f.key] = "same";
      say(`The ${f.what} in that backup is the same as yours (${f.place}).`);
      continue;
    }
    say(`The ${f.what} from that backup is at ${f.restored}; compare it with yours${f.place ? ` (${f.place})` : ""}.`);
    if (f.place !== undefined) differ.push(f);
    else outcome[f.key] = "kept";
  }
  if (differ.length > 0) {
    const answer = await ask(
      `Type "put back" to put the ${differ.map((f) => f.what).join(" and ")} from that backup where your hub config says ${differ.length > 1 ? "they go" : "it goes"} (yours kept beside ${differ.length > 1 ? "them" : "it"}, renamed "<file>.replaced-<time>"), or press Enter to leave ${differ.length > 1 ? "them" : "it"}: `,
    );
    if (answer === "put back") {
      for (const f of differ) {
        try {
          const r = putBackRestoredFile(f.restored, f.place!);
          outcome[f.key] = r.outcome;
          say(r.kept ? `Put back the ${f.what} at ${f.place}; yours is kept at ${r.kept}.` : `Put back the ${f.what} at ${f.place}.`);
        } catch (e) {
          outcome[f.key] = "kept";
          const moved = (e as { kept?: string }).kept;
          say(`The ${f.what} could not be put back (${(e as NodeJS.ErrnoException).code ?? "error"}); it is still at ${f.restored}.${moved ? ` Yours was already moved and could not be moved back: it is at ${moved}; rename it to ${f.place}.` : ""}`);
        }
      }
    } else {
      for (const f of differ) outcome[f.key] = "kept";
      say(`They were not put back: the ${differ.map((f) => f.what).join(" and ")} from that backup stay${differ.length > 1 ? "" : "s"} in the backup state folder; copy ${differ.length > 1 ? "them" : "it"} in place by hand if you want ${differ.length > 1 ? "them" : "it"}.`);
    }
  }
  noteRestoredFiles(status, outcome);
}

function sameBytes(a: string, b: string): boolean {
  try {
    return readFileSync(a).equals(readFileSync(b));
  } catch {
    return false;
  }
}

/**
 * Runs `body` holding the data lock as a restore, after checking no restore
 * was interrupted; says why when it cannot. Until `body` calls cancel.off(),
 * an interruption cleans up and lets go of the lock.
 */
async function withLock(
  o: RestoreCommandOptions,
  stateDir: string,
  schedule: Parameters<typeof cancelRestore>[0]["schedule"],
  say: (l: string) => void,
  body: (lock: DataLock, cancel: Cancel) => Promise<number>,
): Promise<number> {
  const lock = acquireDataLock(stateDir, "restore");
  if (!lock.ok) {
    const state = inspectDataLock(stateDir);
    if (state.kind === "held" && state.alive === "yes" && state.info.holder === "hub") say("The hub is running. Stop it first (Ctrl-C in its terminal, or stop its service), then run this again.");
    else if (state.kind === "held" && state.alive === "yes") say("Another restore is running. Wait for it to finish.");
    else if (state.kind === "held" && state.alive === "dead" && restoreInterrupted(stateDir)) say(INTERRUPTED);
    else say(`${lock.error.message.charAt(0).toUpperCase()}${lock.error.message.slice(1)}.`);
    return 1;
  }
  let unsubscribe: (() => void) | undefined;
  const cancel: Cancel = {
    on: (words) => {
      cancel.off();
      unsubscribe = o.interrupts?.(() => {
        // restic writes in its own process group, so Ctrl-C does not reach it: it is stopped, and
        // waited for, before anything it wrote is removed and before the lock is let go.
        const running = (o.stopEngine ?? stopEngine)();
        if (running.length > 0) {
          // The lock stays, and nothing takes it over (nor --clear-lock) while these run (core/backup/lock.ts).
          // Fail safe: without the note, the engine's own run records still keep the lock from being taken over.
          try {
            recordEngineStillRunning(stateDir, running);
          } catch {
            // said below either way
          }
          say(`\nStopped, but the backup program (restic, process ${running.join(", ")}) did not end: is a disk not answering? Nothing of your data was replaced. What it was writing stays in the backup state folder (restore-*), a plain-text copy of part of your data. The hub does not start until restic has ended; then it starts as usual and removes that copy.`);
          return;
        }
        say(`\n${words}`);
        try {
          cancelRestore({ stateDir, validateStatus: validateBackupStatus, schedule });
          const left = findLeftovers(stateDir, []);
          if (left.length > 0) say(`Note: ${leftoverWords(left)}.`);
        } finally {
          lock.value.release();
        }
      });
    },
    off: () => {
      unsubscribe?.();
      unsubscribe = undefined;
    },
  };
  try {
    if (restoreInterrupted(stateDir)) {
      say(INTERRUPTED);
      return 1;
    }
    cancel.on(NOTHING_CHANGED);
    return await body(lock.value, cancel);
  } finally {
    cancel.off();
    lock.value.release();
  }
}

/** --clear-lock: removes a lock whose holder is not running; asks first when that cannot be told, showing what is known. */
async function clearLock(stateDir: string, say: (l: string) => void, ask: (prompt: string) => Promise<string>): Promise<number> {
  if (restoreInterrupted(stateDir)) {
    say(`${INTERRUPTED} (it takes over the lock the interrupted restore left).`);
    return 1;
  }
  return clearLockAsking(stateDir, say, ask);
}

/** Removes a lock that is not known to be live, asking first unless its holder is provably dead. Answers 0 when nothing holds it any more. */
async function clearLockAsking(stateDir: string, say: (l: string) => void, ask: (prompt: string) => Promise<string>): Promise<number> {
  const first = clearDataLock(stateDir);
  if (!first.ok) {
    say(`The lock was not removed: ${first.error.message}.`);
    return 1;
  }
  if (first.value.needsConfirmation) {
    say(describeState(first.value.state, stateDir));
    if (first.value.takeover) say("Another process began to take the lock over and did not finish; whether it still runs cannot be told from here.");
    if ((await ask('If no hub or restore is running on this data anywhere, type the word "clear" to remove the lock: ')) !== "clear") {
      say("The lock was left as it is.");
      return 1;
    }
    const again = clearDataLock(stateDir, { confirmed: true, seen: first.value.state });
    if (!again.ok || again.value.needsConfirmation) {
      say(`The lock was not removed${again.ok ? "" : `: ${again.error.message}`}.`);
      return 1;
    }
    say("The data lock was removed.");
    return 0;
  }
  const cleared = first.value.cleared;
  say(cleared ? `The data lock left by a ${cleared.holder} (process ${cleared.pid}, not running) was removed.` : "Nothing holds the data lock.");
  return 0;
}

function describeState(state: LockState, stateDir: string): string {
  if (state.kind === "held") {
    const i = state.info;
    return `The data lock is held by a ${i.holder} (process ${i.pid}, since ${i.startedAt || "an unknown time"}${i.hostname ? `, host ${i.hostname}` : ""}${i.containerId ? `, container ${i.containerId.slice(0, 12)}` : ""}). ${state.why ?? "Whether it still runs cannot be told from here"}.`;
  }
  const f = describeUnreadableLock(stateDir);
  return f
    ? `The data lock is there but does not say who holds it: ${f.bytes} bytes, last written ${f.modifiedAt}, owned by user id ${f.uid}.`
    : "The data lock is there but cannot be read.";
}

/** Reads typed lines one at a time from the same input (each answer is the next line; "" once the input ends). */
function lineReader(input: Readable): { next(): Promise<string>; close(): void } {
  const rl = createInterface({ input, terminal: false });
  const queued: string[] = [];
  const waiting: ((l: string) => void)[] = [];
  let ended = false;
  rl.on("line", (l) => {
    const w = waiting.shift();
    if (w) w(l);
    else queued.push(l);
  });
  rl.on("close", () => {
    ended = true;
    for (const w of waiting.splice(0)) w("");
  });
  return {
    next: () => {
      if (queued.length > 0) return Promise.resolve(queued.shift()!);
      if (ended) return Promise.resolve("");
      return new Promise((resolve) => waiting.push(resolve));
    },
    close: () => rl.close(),
  };
}
