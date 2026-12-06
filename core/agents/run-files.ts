// Background-agent state as plain JSON files (files are truth):
//
//   <dir>/runs/<runId>.json         the run record: the Run contract object plus
//                                   what the runtime needs to resume it
//   <dir>/checkpoints/<runId>.json  the worker's last checkpoint
//   <dir>/pacing.json               today's background spend
//
// Every write is atomic (temp file + rename), so a crash mid-write leaves the
// previous version intact. A runtime opened over the same directory rebuilds
// everything from these files.

import { randomBytes } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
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
      } catch (e) {
        unreadable.set(id, `not valid JSON (${e instanceof Error ? e.message.slice(0, 200) : "parse error"})`);
        continue;
      }
      if (parsed?.format !== 1 || typeof parsed.worker !== "string" || !Array.isArray(parsed.answers) || typeof parsed.run !== "object") {
        unreadable.set(id, "not a run record (format 1)");
        continue;
      }
      if (validateRun) {
        const v = validateRun(parsed.run);
        if (!v.ok) {
          unreadable.set(id, v.error.message);
          continue;
        }
      }
      if (parsed.run.id !== id) {
        unreadable.set(id, `file name does not match run id "${parsed.run.id}"`);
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

  loadCheckpoint(runId: string): CheckpointFile | undefined {
    try {
      return readJson(join(this.#checkpoints, `${this.#check(runId)}.json`)) as CheckpointFile;
    } catch {
      return undefined;
    }
  }
}
