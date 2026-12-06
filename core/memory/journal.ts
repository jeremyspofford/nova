// The journal (#18): append-only JSON Lines, one file per
// device/agent/project/UTC date:
//
//   <root>/.journal/<device>/<agent>/<project>/<yyyy-mm-dd>.jsonl
//
// Every line is a JournalEntry (contracts/schemas/journal-entry.schema.json),
// checked by the validator the composition root injects before it is
// written. Lines are only ever appended: no journal file is rewritten,
// truncated or deleted here. seq starts at 0 per shard, has no gaps and never
// repeats: it is the number of whole entries already in the shard file.
//
// The journal holds no content, ever (docs/adr/0001-journal-holds-no-content.md).
// A line says *that* something happened (an event kind) and points through
// `ref` at the file where the content lives; deleting that file deletes the
// content, and the journal keeps only ids. There is no text field to fill:
// the schema refuses one, and the validator runs before every append.

import { randomBytes } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { appendFile, lstat, mkdir, open, readdir, readFile } from "node:fs/promises";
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
  Partial<Pick<JournalEntry, "ref" | "actor" | "runId" | "corrects">> & {
    /** The session this line belongs to; default the journal's own sessionId. One journal (one shard writer) serves many chat sessions. */
    sessionId?: string;
    /** When it happened, if earlier than now (a line retried after the journal was unavailable). */
    at?: Date;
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
    const now = input.at ?? (this.#o.now ?? (() => new Date()))();
    const shard: JournalShard = { device: this.#o.device, agent: this.#o.agent, project: this.#o.project, date: now.toISOString().slice(0, 10) };
    const file = this.shardFile(shard);
    // A last line without its newline (a crash, a full disk, a failed append
    // in this process or another writer) is left as it is, and the next
    // entry starts on its own line (the newline written first ends it).
    // Checked before every append, not only the first. Whenever it is found,
    // seq is counted again from the file: that line may be a whole entry
    // that landed although its append failed, and its seq is then taken.
    const midLine = await endsMidLine(file);
    let seq = midLine ? undefined : this.#next.get(file);
    if (seq === undefined) {
      const existing = await readFile(file, "utf8").catch((e: NodeJS.ErrnoException) => (e.code === "ENOENT" ? "" : Promise.reject(e)));
      // Only whole entries count: a torn fragment is not an entry, so seq is the same here as in the process that tore it.
      seq = existing.split("\n").filter(isEntryLine).length;
    }
    const prefix = midLine ? "\n" : "";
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
      ...(input.actor !== undefined ? { actor: input.actor } : {}),
      ...(input.runId !== undefined ? { runId: input.runId } : {}),
      ...(input.corrects !== undefined ? { corrects: input.corrects } : {}),
    };
    const valid = this.#o.validate(entry);
    if (!valid.ok) return err(valid.error);
    await mkdir(join(file, ".."), { recursive: true });
    try {
      await appendFile(file, `${prefix}${JSON.stringify(entry)}\n`, { encoding: "utf8", flag: "a" });
    } catch (e) {
      // Some of it may have landed: the next append counts from the file.
      this.#next.delete(file);
      throw e;
    }
    this.#next.set(file, seq + 1);
    return ok(entry);
  }
}

function isEntryLine(line: string): boolean {
  if (line.trim() === "") return false;
  try {
    const v: unknown = JSON.parse(line);
    return v !== null && typeof v === "object";
  } catch {
    return false;
  }
}

/** True when the file exists, is not empty and its last byte is not a newline. */
async function endsMidLine(file: string): Promise<boolean> {
  let fh;
  try {
    fh = await open(file, "r");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw e;
  }
  try {
    const { size } = await fh.stat();
    if (size === 0) return false;
    const b = Buffer.alloc(1);
    await fh.read(b, 0, 1, size - 1);
    return b[0] !== 0x0a;
  } finally {
    await fh.close();
  }
}

// ---- carrying lines into an older journal (a restore) -------------------

/** A file's bytes, never through a symbolic link; undefined when it is not a regular file. */
async function readNoFollow(file: string): Promise<string | undefined> {
  let fh;
  try {
    fh = await open(file, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ELOOP") return undefined;
    throw e;
  }
  try {
    if (!(await fh.stat()).isFile()) return undefined;
    return await fh.readFile("utf8");
  } finally {
    await fh.close();
  }
}

/** Every .jsonl file under <root>/.journal: lstat only, links skipped. */
async function journalFiles(root: string): Promise<string[]> {
  const out: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    let names: string[];
    try {
      const st = await lstat(dir);
      if (!st.isDirectory()) return;
      names = await readdir(dir);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return;
      throw e;
    }
    for (const n of names.sort()) {
      const p = join(dir, n);
      const st = await lstat(p);
      if (st.isDirectory()) await walk(p);
      else if (st.isFile() && n.endsWith(".jsonl")) out.push(p);
    }
  };
  await walk(join(root, ".journal"));
  return out;
}

/** Every whole, parsable entry of a root's journal (lines are objects; nothing else is assumed). */
export async function readJournalEntries(root: string): Promise<Record<string, unknown>[]> {
  const out: Record<string, unknown>[] = [];
  for (const f of await journalFiles(root)) {
    const text = await readNoFollow(f);
    if (text === undefined) continue;
    for (const line of text.split("\n")) {
      if (line.trim() === "") continue;
      try {
        const v: unknown = JSON.parse(line);
        if (v !== null && typeof v === "object" && !Array.isArray(v)) out.push(v as Record<string, unknown>);
      } catch {
        // a torn line
      }
    }
  }
  return out;
}

const SEGMENT = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Carries journal lines from a newer journal into an older one (a restore
 * of an older snapshot): each entry `want` accepts whose id the older
 * journal does not hold is appended to its own shard's file there, as it
 * was (same id, time, shard, kind, ref: still no content, ADR 0001), with
 * seq renumbered to that file's next one so seq stays gap-free. Each line
 * is checked by the journal validator before it is written. Answers how
 * many lines were carried.
 */
export async function carryJournalLines(newerRoot: string, olderRoot: string, want: (entry: JournalEntry) => boolean, validate: JournalValidator): Promise<number> {
  const have = new Set((await readJournalEntries(olderRoot)).map((e) => e["id"]).filter((x): x is string => typeof x === "string"));
  const newer = (await readJournalEntries(newerRoot)) as unknown as JournalEntry[];
  let carried = 0;
  for (const entry of newer.sort((a, b) => (a.time < b.time ? -1 : a.time > b.time ? 1 : 0))) {
    if (typeof entry.id !== "string" || have.has(entry.id)) continue;
    const shard = entry.shard as JournalShard | undefined;
    if (!shard || ![shard.device, shard.agent, shard.project].every((x) => typeof x === "string" && SEGMENT.test(x) && x !== ".." && x !== ".") || typeof shard.date !== "string" || !DATE.test(shard.date)) continue;
    if (!want(entry)) continue;
    const file = join(olderRoot, ".journal", shard.device, shard.agent, shard.project, `${shard.date}.jsonl`);
    await mkdir(join(file, ".."), { recursive: true, mode: 0o700 });
    const existing = (await readNoFollow(file)) ?? "";
    const seq = existing.split("\n").filter(isEntryLine).length;
    const valid = validate({ ...entry, seq });
    if (!valid.ok) continue;
    const prefix = existing !== "" && !existing.endsWith("\n") ? "\n" : "";
    const fh = await open(file, fsConstants.O_WRONLY | fsConstants.O_APPEND | fsConstants.O_CREAT | fsConstants.O_NOFOLLOW, 0o600);
    try {
      await fh.writeFile(`${prefix}${JSON.stringify(valid.value)}\n`, "utf8");
    } finally {
      await fh.close();
    }
    have.add(entry.id);
    carried++;
  }
  return carried;
}
