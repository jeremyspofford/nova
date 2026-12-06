// Background-agent state as plain JSON files (files are truth):
//
//   <dir>/runs/<runId>.json         the run record: the Run contract object plus
//                                   what the runtime needs to resume it
//   <dir>/checkpoints/<runId>.json  the worker's last checkpoint
//
// A run's spend lives only in its run record (with what it spent today, for
// the daily pacing count, and what each finished subagent added to a
// coordinator), so one atomic write records it; everything else about spend
// is rebuilt from the records.
//
// Every write is atomic (temp file + rename), so a crash mid-write leaves the
// previous version intact. A runtime opened over the same directory rebuilds
// everything from these files.

import { randomBytes } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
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
  /** Why the run is parked: the worker asked, or every eligible seat is at its usage limit. */
  parkKind?: "worker" | "seat-limit";
  workspace?: WorkspaceLease;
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
}

export interface CheckpointFile {
  seq: number;
  savedAt: string;
  state: JsonValue;
}

const ID = /^[A-Za-z0-9_-]+$/;

export function writeJsonAtomic(path: string, value: unknown): void {
  const tmp = `${path}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", flush: true });
  renameSync(tmp, path);
}

export function readJson(path: string): unknown {
  return JSON.parse(readFileSync(path, "utf8"));
}

export class RunFiles {
  readonly dir: string;
  readonly #runs: string;
  readonly #checkpoints: string;

  constructor(dir: string) {
    this.dir = dir;
    this.#runs = join(dir, "runs");
    this.#checkpoints = join(dir, "checkpoints");
    mkdirSync(this.#runs, { recursive: true });
    mkdirSync(this.#checkpoints, { recursive: true });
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

  save(record: RunRecordFile): void {
    writeJsonAtomic(join(this.#runs, `${this.#check(record.run.id)}.json`), record);
  }

  /** Writes the checkpoint and returns its ref (relative to the data dir). */
  saveCheckpoint(runId: string, checkpoint: CheckpointFile): string {
    writeJsonAtomic(join(this.#checkpoints, `${this.#check(runId)}.json`), checkpoint);
    return `checkpoints/${runId}.json#${checkpoint.seq}`;
  }

  /** Deletes a run's record and checkpoint (retention). Missing files are fine. */
  remove(runId: string): void {
    rmSync(join(this.#checkpoints, `${this.#check(runId)}.json`), { force: true });
    rmSync(join(this.#runs, `${this.#check(runId)}.json`), { force: true });
  }

  loadCheckpoint(runId: string): CheckpointFile | undefined {
    try {
      return readJson(join(this.#checkpoints, `${this.#check(runId)}.json`)) as CheckpointFile;
    } catch {
      return undefined;
    }
  }
}
