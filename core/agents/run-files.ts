// Background-agent state as plain JSON files (files are truth):
//
//   <dir>/runs/<runId>.json                the run record: the Run contract
//                                          object plus what the runtime needs
//                                          to resume it
//   <dir>/checkpoints/<runId>.<seq>.json   the worker's checkpoint number seq
//
// A run's spend lives only in its run record (with what it spent today, for
// the daily pacing count, and what each finished subagent added to a
// coordinator), so one atomic write records it; everything else about spend
// is rebuilt from the records.
//
// The run record is the commit point for a checkpoint too. A checkpoint step
// writes checkpoints/<id>.<seq>.json first (a new file, nothing refers to it
// yet), then the run record naming seq with the step's spend, then deletes
// the older checkpoint file. A crash before the record write leaves the
// record on the previous checkpoint with the previous spend (the step is
// redone and charged once); a crash after it leaves both moved together.
// Checkpoint files the records do not name are deleted at open.
//
// Every write is atomic (temp file + rename), so a crash mid-write leaves the
// previous version intact. A runtime opened over the same directory rebuilds
// everything from these files.

import { randomBytes } from "node:crypto";
import { closeSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { JsonValue } from "@nova/contracts/errors/errors";
import type { Result } from "@nova/contracts/errors/result";
import type { OwnerAnswer } from "@nova/contracts/ports/agent-worker.port";
import type { WorkspaceLease } from "@nova/contracts/ports/workspace-provider.port";
import type { Run } from "@nova/contracts/schemas/run";

export interface RunRecordFile {
  format: 1;
  run: Run;
  /** Registered worker id. */
  worker: string;
  input?: JsonValue;
  answers: OwnerAnswer[];
  /**
   * Why the run is parked: the worker asked, every eligible seat is at its
   * usage limit, or its checkpoint could not be read.
   */
  parkKind?: "worker" | "seat-limit" | "checkpoint-unreadable";
  /** The committed checkpoint (checkpoints/<id>.<seq>.json); absent or 0: none. */
  checkpointSeq?: number;
  /** A subagent's idempotency key (SubagentRequest.key), unique per coordinator. */
  spawnKey?: string;
  workspace?: WorkspaceLease;
  /**
   * The workspace was given back (WorkspaceProviderPort.release went
   * through). A finished run with a workspace and no such mark still holds
   * it: the runtime releases it, also after a crash, before retention
   * deletes the run.
   */
  workspaceReleased?: true;
  /** The worker's structured output, for a run that succeeded with one. Its summary and any error live on the run itself. */
  output?: JsonValue;
  /** What this run itself spent on the pacing day `day` (not its subagents' share). */
  spendDay?: { day: string; cents: number };
  /**
   * A coordinator's share of each finished subagent's spend, already included
   * in run.budget.spentCents. Replayed from the subagents' records at open,
   * so a crash between the two writes neither loses nor doubles it.
   */
  childSpend?: Record<string, number>;
  /**
   * The latest handoff (a "parked" or "finished" agent.handoff) and whether
   * an onHandoff handler has taken it. One not taken is handed over again.
   */
  handoff?: { seq: number; kind: "parked" | "finished"; taken: boolean };
  /**
   * Time spent in status "running", in ms, up to the last write (for
   * budget.maxDurationSeconds). Time queued, paused or parked never counts;
   * nor does time the hub was down.
   */
  runningMs?: number;
}

export interface CheckpointFile {
  seq: number;
  savedAt: string;
  state: JsonValue;
}

const ID = /^[A-Za-z0-9_-]+$/;
const CHECKPOINT_NAME = /^([A-Za-z0-9_-]+)\.(\d+)\.json$/;

/** What reading a checkpoint found. */
export type CheckpointRead = { ok: true; checkpoint: CheckpointFile } | { ok: false; why: "missing" | "not valid JSON" | "not a checkpoint" };

/**
 * Writes a JSON file so that a crash leaves either the old file or the new
 * one: the content goes to a temporary file, flushed, which is renamed over
 * the target; then the directory is synced, so the rename itself survives a
 * power loss. A platform that cannot sync a directory (EINVAL, EISDIR) skips
 * that step. Any other failure throws (the caller treats the write as
 * failed and writes again), also when it comes after the rename.
 */
export function writeJsonAtomic(path: string, value: unknown): void {
  const tmp = `${path}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", flush: true });
  renameSync(tmp, path);
  syncDir(dirname(path));
}

function syncDir(dir: string): void {
  const fd = openSync(dir, "r");
  try {
    fsyncSync(fd);
  } catch (e) {
    const code = (e as { code?: unknown }).code;
    if (code !== "EINVAL" && code !== "EISDIR") throw e;
  } finally {
    closeSync(fd);
  }
}

export function readJson(path: string): unknown {
  return JSON.parse(readFileSync(path, "utf8"));
}

/**
 * A run record the runtime built does not fit the run schema. That is a bug
 * in the runtime, never a storage fault: the record is not written (it
 * would be unreadable at the next open). Carries the validator's code only.
 */
export class RunRecordInvalidError extends Error {
  readonly code: string;
  constructor(code: string) {
    super(`a run record does not fit the run schema (${code})`);
    this.code = code;
  }
}

/** A write asked of RunFiles after seal(): the runtime that owned the files has shut down. */
export class RunFilesSealedError extends Error {
  readonly code = "sealed";
  constructor() {
    super("the run files are sealed: the agent runtime that wrote them has shut down");
  }
}

export class RunFiles {
  readonly dir: string;
  #sealed = false;
  readonly #runs: string;
  readonly #checkpoints: string;
  readonly #validateRun: ((input: unknown) => Result<Run>) | undefined;

  /** With validateRun, every run record is checked before it is written (save throws RunRecordInvalidError). */
  constructor(dir: string, validateRun?: (input: unknown) => Result<Run>) {
    this.dir = dir;
    this.#validateRun = validateRun;
    this.#runs = join(dir, "runs");
    this.#checkpoints = join(dir, "checkpoints");
    mkdirSync(this.#runs, { recursive: true });
    mkdirSync(this.#checkpoints, { recursive: true });
  }

  /**
   * After this, every write (record, checkpoint, delete, probe) throws
   * RunFilesSealedError and touches nothing: the files are the next
   * runtime's. The one guard every write path goes through.
   */
  seal(): void {
    this.#sealed = true;
  }

  #writable(): void {
    if (this.#sealed) throw new RunFilesSealedError();
  }

  #check(id: string): string {
    if (!ID.test(id)) throw new Error(`not a run id: ${JSON.stringify(id)}`);
    return id;
  }

  /** Reads every run file. Unreadable ones are reported, never overwritten. */
  load(validateRun?: (input: unknown) => Result<Run>): { records: RunRecordFile[]; unreadable: Map<string, string> } {
    const records: RunRecordFile[] = [];
    const unreadable = new Map<string, string>();
    for (const name of readdirSync(this.#runs).sort()) {
      if (!name.endsWith(".json")) continue;
      const id = name.slice(0, -".json".length);
      let parsed: RunRecordFile;
      try {
        parsed = readJson(join(this.#runs, name)) as RunRecordFile;
      } catch {
        // Not the parser's message: it quotes the file, which may hold owner text.
        unreadable.set(id, "not valid JSON");
        continue;
      }
      if (parsed?.format !== 1 || typeof parsed.worker !== "string" || !Array.isArray(parsed.answers) || typeof parsed.run !== "object") {
        unreadable.set(id, "not a run record (format 1)");
        continue;
      }
      if (validateRun) {
        const v = validateRun(parsed.run);
        if (!v.ok) {
          unreadable.set(id, `not a valid run (${v.error.code})`);
          continue;
        }
      }
      if (parsed.run.id !== id) {
        unreadable.set(id, "file name does not match the run id inside");
        continue;
      }
      records.push(parsed);
    }
    return { records, unreadable };
  }

  /** Writes a run record. Throws RunRecordInvalidError (writing nothing) when its run fails the validator. */
  save(record: RunRecordFile): void {
    this.#writable();
    if (this.#validateRun) {
      const v = this.#validateRun(record.run);
      if (!v.ok) throw new RunRecordInvalidError(v.error.code);
    }
    writeJsonAtomic(join(this.#runs, `${this.#check(record.run.id)}.json`), record);
  }

  /** Throws when a run record could not be written now (the directory is read-only, full or gone). */
  probe(): void {
    this.#writable();
    const path = join(this.#runs, ".probe");
    writeJsonAtomic(path, { probe: true });
    rmSync(path, { force: true });
  }

  #checkpointPath(runId: string, seq: number): string {
    if (!Number.isInteger(seq) || seq < 1) throw new Error(`not a checkpoint number: ${seq}`);
    return join(this.#checkpoints, `${this.#check(runId)}.${seq}.json`);
  }

  /**
   * Writes checkpoint number checkpoint.seq as a new file and returns its ref
   * (relative to the data dir). It counts only once a run record names it.
   */
  saveCheckpoint(runId: string, checkpoint: CheckpointFile): string {
    this.#writable();
    writeJsonAtomic(this.#checkpointPath(runId, checkpoint.seq), checkpoint);
    return `checkpoints/${runId}.${checkpoint.seq}.json`;
  }

  /** Deletes one checkpoint file (the one a newer commit replaced). Missing is fine. */
  removeCheckpoint(runId: string, seq: number): void {
    this.#writable();
    rmSync(this.#checkpointPath(runId, seq), { force: true });
  }

  /** Deletes a run's checkpoint files other than number keep (0: all of them). */
  pruneCheckpoints(runId: string, keep: number): void {
    this.#writable();
    this.#check(runId);
    for (const name of readdirSync(this.#checkpoints)) {
      const m = CHECKPOINT_NAME.exec(name);
      if (m && m[1] === runId && Number(m[2]) !== keep) rmSync(join(this.#checkpoints, name), { force: true });
    }
  }

  /**
   * Deletes checkpoint files no record names: written but never committed
   * (a crash before the record write), or left behind by a crash mid-delete.
   * Runs in `keepAll` (unreadable records) keep every file.
   */
  pruneUncommitted(committed: ReadonlyMap<string, number>, keepAll: ReadonlySet<string>): void {
    this.#writable();
    for (const name of readdirSync(this.#checkpoints)) {
      const m = CHECKPOINT_NAME.exec(name);
      if (!m) {
        // A temp file from a write a crash cut short.
        if (name.includes(".json.tmp-")) rmSync(join(this.#checkpoints, name), { force: true });
        continue;
      }
      const [, id, seq] = m;
      if (keepAll.has(id!)) continue;
      if (committed.get(id!) !== Number(seq)) rmSync(join(this.#checkpoints, name), { force: true });
    }
  }

  /** Deletes a run's record and checkpoints (retention). Missing files are fine. */
  remove(runId: string): void {
    this.#writable();
    this.pruneCheckpoints(runId, 0);
    rmSync(join(this.#runs, `${this.#check(runId)}.json`), { force: true });
  }

  loadCheckpoint(runId: string, seq: number): CheckpointRead {
    let parsed: unknown;
    try {
      parsed = readJson(this.#checkpointPath(runId, seq));
    } catch (e) {
      // Never the parser's message: it quotes the file, which holds the worker's state.
      return { ok: false, why: (e as { code?: string }).code === "ENOENT" ? "missing" : "not valid JSON" };
    }
    const cp = parsed as Partial<CheckpointFile> | null;
    if (cp === null || typeof cp !== "object" || cp.seq !== seq || !("state" in cp)) return { ok: false, why: "not a checkpoint" };
    return { ok: true, checkpoint: cp as CheckpointFile };
  }
}
