// The journal (#18): append-only JSON Lines, one file per
// device/agent/project/UTC date:
//
//   <root>/.journal/<device>/<agent>/<project>/<yyyy-mm-dd>.jsonl
//
// Every line is a JournalEntry (contracts/schemas/journal-entry.schema.json),
// checked by the validator the composition root injects before it is
// written. Lines are only ever appended: no journal file is rewritten,
// truncated or deleted here. seq starts at 0 per shard and has no gaps.
//
// The journal holds no content, ever (docs/adr/0001-journal-holds-no-content.md).
// A line says *that* something happened (an event kind) and points through
// `ref` at the file where the content lives; deleting that file deletes the
// content, and the journal keeps only ids. There is no text field to fill:
// the schema refuses one, and the validator runs before every append.

import { randomBytes } from "node:crypto";
import { appendFile, mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { err, ok, type Result } from "@nova/contracts/errors/result";
import type { NovaError } from "@nova/contracts/errors/errors";
import type { JournalEntry, JournalShard } from "@nova/contracts/schemas/journal-entry";

export type JournalValidator = (entry: unknown) => Result<JournalEntry, NovaError>;

export interface JournalOptions {
  /** The memory root; the journal lives in <root>/.journal. */
  root: string;
  device: string;
  agent: string;
  project: string;
  sessionId: string;
  validate: JournalValidator;
  now?: () => Date;
}

export type JournalAppend = Pick<JournalEntry, "namespace" | "role" | "kind"> &
  Partial<Pick<JournalEntry, "ref" | "runId" | "corrects">> & {
    /** The session this line belongs to; default the journal's own sessionId. One journal (one shard writer) serves many chat sessions. */
    sessionId?: string;
  };

export class Journal {
  readonly #o: JournalOptions;
  readonly #next = new Map<string, number>();
  #chain: Promise<unknown> = Promise.resolve();

  constructor(options: JournalOptions) {
    this.#o = options;
  }

  shardFile(shard: JournalShard): string {
    return join(this.#o.root, ".journal", shard.device, shard.agent, shard.project, `${shard.date}.jsonl`);
  }

  /** Appends one entry. Appends are serialised so seq never repeats or skips. */
  append(input: JournalAppend): Promise<Result<JournalEntry>> {
    const run = this.#chain.then(() => this.#append(input));
    this.#chain = run.catch(() => {});
    return run;
  }

  async #append(input: JournalAppend): Promise<Result<JournalEntry>> {
    const now = (this.#o.now ?? (() => new Date()))();
    const shard: JournalShard = { device: this.#o.device, agent: this.#o.agent, project: this.#o.project, date: now.toISOString().slice(0, 10) };
    const file = this.shardFile(shard);
    let seq = this.#next.get(file);
    let prefix = "";
    if (seq === undefined) {
      const existing = await readFile(file, "utf8").catch((e: NodeJS.ErrnoException) => (e.code === "ENOENT" ? "" : Promise.reject(e)));
      seq = existing.split("\n").filter((l) => l.trim() !== "").length;
      // A torn last line (crash mid-append) is left as it is; the next entry starts on its own line.
      if (existing !== "" && !existing.endsWith("\n")) prefix = "\n";
    }
    const entry: JournalEntry = {
      id: `j-${now.getTime().toString(36)}-${randomBytes(4).toString("hex")}`,
      shard,
      seq,
      time: now.toISOString(),
      namespace: input.namespace,
      sessionId: input.sessionId ?? this.#o.sessionId,
      role: input.role,
      kind: input.kind,
      ...(input.ref !== undefined ? { ref: input.ref } : {}),
      ...(input.runId !== undefined ? { runId: input.runId } : {}),
      ...(input.corrects !== undefined ? { corrects: input.corrects } : {}),
    };
    const valid = this.#o.validate(entry);
    if (!valid.ok) return err(valid.error);
    await mkdir(join(file, ".."), { recursive: true });
    await appendFile(file, `${prefix}${JSON.stringify(entry)}\n`, { encoding: "utf8", flag: "a" });
    this.#next.set(file, seq + 1);
    return ok(entry);
  }
}
