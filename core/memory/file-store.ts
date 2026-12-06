// The memory store: Nova's implementation of contracts/ports/memory.port.ts.
// The guarantees are documented on the port; this file keeps them.
//
// On disk (all under one memory root):
//
//   <root>/<namespace path>/<yyyy>/<mm>/<id>.md            one file per record (the truth)
//   <root>/.journal/<device>/<agent>/<project>/<date>.jsonl  append-only journal (journal.ts)
//   <root>/.tombstones/<id>.json                            deletion tombstones (no content)
//   <root>/.tmp/                                            temp files for atomic writes (emptied on open)
//
// Folders starting with "." are never treated as memory (that also skips
// .obsidian and Syncthing's .stversions). The record format is in
// frontmatter.ts. Indexes are derived: on open() every index is rebuilt from
// the files.
//
// Change detection: each file's (inode, size, mtime, ctime) is remembered; a
// file whose stat moved is re-read and compared by SHA-256 of its bytes, and
// only a changed hash counts as an edit. list/search/scan look at the
// folders of the caller's scope first; read looks at its one file, and when
// the id is not known yet (a file added or moved by hand) looks for
// <id>.md in the scope's folders.
//
// Deletion is real and checked: the "store" target of a deletion is
// confirmed only after a search of the record's namespace folder finds no
// file for the id and no temp file for it is left in .tmp/. A deletion that
// could not finish (a read-only folder, a crash) stays "deleting", is not
// served, and is carried on by the next delete() or the next open().
//
// Limits: one memory file is at most maxFileBytes (default 1 MiB). A bigger
// file on disk is reported and never read whole, so the in-memory catalog
// and every index hold at most that much per record.
//
// The journal is history, not truth. A journal line that cannot be appended
// after the change it records has landed does not turn that change into a
// failure: the line is kept in order in memory, health() reports
// "degraded", and every later call retries it first.

import { createHash, randomBytes, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, rename, rm, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import {
  NovaConflictError,
  NovaInvalidInputError,
  NovaNotFoundError,
  NovaPermissionDeniedError,
  NovaUnavailableError,
  isNovaError,
  type NovaError,
} from "@nova/contracts/errors/errors";
import { err, ok, type Result } from "@nova/contracts/errors/result";
import type { MemoryDeletedEvent, MemoryWrittenEvent } from "@nova/contracts/events/base-events";
import type { EventEnvelope } from "@nova/contracts/events/envelope";
import type { EventBusPort } from "@nova/contracts/ports/event-bus.port";
import type { MemoryIndexPort } from "@nova/contracts/ports/memory-index.port";
import type {
  MemoryFileProblem,
  MemoryListOptions,
  MemoryPort,
  MemoryScanReport,
  MemoryScope,
  MemorySearchHit,
  MemorySearchQuery,
  MemorySummary,
  MemoryWriteInput,
} from "@nova/contracts/ports/memory.port";
import type { Actor, Namespace, ServiceHealth } from "@nova/contracts/schemas/common";
import type { DeletedMemoryRecord, DeletionState, DeletionTarget, LiveMemoryRecord } from "@nova/contracts/schemas/memory-record";
import { parseMemoryFile, serializeMemoryFile } from "./frontmatter.ts";
import { inNamespaces, words } from "./grep-index.ts";
import { Journal, type JournalValidator } from "./journal.ts";

type Validator<T> = (input: unknown) => Result<T, NovaError>;

export interface MemoryValidators {
  record: Validator<LiveMemoryRecord>;
  tombstone: Validator<DeletedMemoryRecord>;
  journal: JournalValidator;
}

export interface FileMemoryStoreOptions {
  root: string;
  /** Every derived index, by name. Each write/delete reaches all of them. */
  indexes: Record<string, MemoryIndexPort>;
  bus: EventBusPort;
  /** Schema validators, injected by the composition root. */
  validate: MemoryValidators;
  /** Journal shard and session for this store's entries. */
  journal: { device: string; agent: string; project: string; sessionId: string };
  now?: () => Date;
  log?: (line: string) => void;
  /** Largest memory file Nova writes or reads, in bytes. Default MAX_MEMORY_FILE_BYTES. */
  maxFileBytes?: number;
}

/** One memory file is at most 1 MiB: bigger writes are refused, bigger files on disk are reported, not read. */
export const MAX_MEMORY_FILE_BYTES = 1024 * 1024;

const NAMESPACE = /^[a-z0-9]+(-[a-z0-9]+)*(\/[a-z0-9]+(-[a-z0-9]+)*)*$/;
const ID = /^[A-Za-z0-9_-]{1,128}$/;
const YEAR = /^\d{4}$/;
const MONTH = /^(0[1-9]|1[0-2])$/;
/** Who a deletion is attributed to when the file was removed on disk rather than through the port. */
const REMOVED_ON_DISK: Actor = { kind: "owner", id: "file-removed-on-disk" };

interface FileEntry {
  rel: string;
  namespace: Namespace;
  /** Id from the file name. */
  id: string;
  sig: string;
  sha: string;
  record?: LiveMemoryRecord;
  extra: string[];
  problem?: string;
}

const sha256 = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");
const sigOf = (s: { ino: number; size: number; mtimeMs: number; ctimeMs: number }) => `${s.ino}:${s.size}:${s.mtimeMs}:${s.ctimeMs}`;

/** Namespace and id of a root-relative path in the layout, or null. */
export function parseLayout(rel: string): { namespace: string; id: string; path: string } | null {
  const seg = rel.split("/");
  if (seg.length < 4) return null;
  const [file, mm, yyyy] = [seg.at(-1)!, seg.at(-2)!, seg.at(-3)!];
  if (!file.endsWith(".md") || !YEAR.test(yyyy) || !MONTH.test(mm)) return null;
  const id = file.slice(0, -3);
  const namespace = seg.slice(0, -3).join("/");
  if (!ID.test(id) || !NAMESPACE.test(namespace)) return null;
  return { namespace, id, path: `${yyyy}/${mm}/${file}` };
}

/** A short excerpt of body around the first match of the query (literal first, then any word). */
export function excerpt(body: string, query: string, size = 200): string {
  const lower = body.toLowerCase();
  let at = query.trim() === "" ? -1 : lower.indexOf(query.trim().toLowerCase());
  if (at < 0) {
    for (const w of words(query)) {
      const i = lower.indexOf(w);
      if (i >= 0 && (at < 0 || i < at)) at = i;
    }
  }
  if (at < 0) at = 0;
  const start = Math.max(0, at - Math.floor(size / 3));
  const text = body.slice(start, start + size).replace(/\s+/g, " ").trim();
  return `${start > 0 ? "..." : ""}${text}${start + size < body.length ? "..." : ""}`;
}

const summary = (r: LiveMemoryRecord): MemorySummary => {
  const { body: _body, ...rest } = r;
  return rest;
};

interface PendingJournalLine {
  namespace: Namespace;
  kind: string;
  id: string;
  rel?: string;
  at: Date;
}

export class FileMemoryStore implements MemoryPort {
  readonly #o: FileMemoryStoreOptions;
  readonly #journal: Journal;
  readonly #maxBytes: number;
  readonly #files = new Map<string, FileEntry>(); // by root-relative path
  readonly #byId = new Map<string, string>(); // id -> rel
  readonly #tombstones = new Map<string, DeletedMemoryRecord>();
  readonly #problems = new Map<string, MemoryFileProblem>(); // files that are not records at all
  /** Journal lines for changes that landed while the journal could not be appended to, oldest first. */
  readonly #journalBacklog: PendingJournalLine[] = [];
  #lock: Promise<unknown> = Promise.resolve();

  private constructor(options: FileMemoryStoreOptions) {
    this.#o = options;
    this.#maxBytes = options.maxFileBytes ?? MAX_MEMORY_FILE_BYTES;
    this.#journal = new Journal({ root: options.root, ...options.journal, validate: options.validate.journal, ...(options.now ? { now: options.now } : {}) });
  }

  /** Loads every file and tombstone, rebuilds every index from the files, and finishes interrupted deletions. */
  static async open(options: FileMemoryStoreOptions): Promise<FileMemoryStore> {
    const store = new FileMemoryStore(options);
    await mkdir(options.root, { recursive: true });
    // Every temp file is abandoned once no store is running: a write either
    // renamed its temp file into place or failed. Old content must not survive in them.
    await rm(join(options.root, ".tmp"), { recursive: true, force: true }).catch((e: unknown) => store.#log(`emptying .tmp failed: ${errorCode(e)}`));
    await mkdir(join(options.root, ".tmp"), { recursive: true });
    await store.#loadTombstones();
    await store.#scan(null, false);
    const live = [...store.#files.values()].flatMap((f) => (f.record ? [f.record] : []));
    for (const [name, index] of Object.entries(options.indexes)) {
      const r = await index.rebuildFrom(live);
      if (!r.ok) store.#log(`index ${name}: rebuild failed: ${r.error.message}`);
    }
    for (const t of [...store.#tombstones.values()]) {
      if (t.deletion.state === "deleting") await store.#propagate(t);
    }
    for (const p of store.#problems.values()) store.#log(`not served: ${p.file}: ${p.problem}`);
    for (const f of store.#files.values()) if (f.problem) store.#log(`not served: ${f.rel}: ${f.problem}`);
    return store;
  }

  // ---- port -------------------------------------------------------------

  write(scope: MemoryScope, input: MemoryWriteInput): Promise<Result<LiveMemoryRecord>> {
    return this.#locked(() => this.#write(scope, input));
  }

  read(scope: MemoryScope, id: string): Promise<Result<LiveMemoryRecord>> {
    return this.#locked(async () => {
      const entry = await this.#find(scope, id);
      if (!entry) return err(notFound(id));
      if (entry.problem || !entry.record) {
        return err(new NovaConflictError(`the file for memory ${id} (${entry.rel}) cannot be read: ${entry.problem}`));
      }
      return ok(entry.record);
    });
  }

  list(scope: MemoryScope, options: MemoryListOptions = {}): Promise<Result<MemorySummary[]>> {
    return this.#locked(async () => {
      const ns = narrow(scope, options.namespace);
      if (!ns.ok) return ns;
      await this.#scan(ns.value, true);
      const limit = Math.min(Math.max(options.limit ?? 100, 0), 1000);
      const offset = Math.max(options.offset ?? 0, 0);
      const records = this.#live(ns.value).sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : a.id < b.id ? -1 : 1));
      return ok(records.slice(offset, offset + limit).map(summary));
    });
  }

  search(scope: MemoryScope, query: MemorySearchQuery): Promise<Result<MemorySearchHit[]>> {
    return this.#locked(async () => {
      if (typeof query.text !== "string") return err(new NovaInvalidInputError("search text is required", [{ path: "/text", message: "must be text" }]));
      const ns = narrow(scope, query.namespace);
      if (!ns.ok) return ns;
      await this.#scan(ns.value, true);
      const limit = Math.min(Math.max(query.limit ?? 20, 0), 200);
      const ranked = await this.#fuse(query.text, ns.value, limit);
      if (!ranked.ok) return ranked;
      const hits: MemorySearchHit[] = [];
      for (const { id, score } of ranked.value) {
        const rel = this.#byId.get(id);
        const record = rel === undefined ? undefined : this.#files.get(rel)?.record;
        // The files decide: an index hit without a live, in-scope file is never served.
        if (!record || this.#tombstones.has(id) || !inNamespaces(record.namespace, ns.value)) continue;
        hits.push({ record: summary(record), score, snippet: excerpt(record.body, query.text) });
        if (hits.length >= limit) break;
      }
      return ok(hits);
    });
  }

  delete(scope: MemoryScope, id: string, requestedBy: Actor): Promise<Result<DeletedMemoryRecord>> {
    return this.#locked(async () => {
      const existing = this.#tombstones.get(id);
      if (existing) {
        if (!inNamespaces(existing.namespace, scope.namespaces)) return err(notFound(id));
        return ok(existing.deletion.state === "deleting" ? await this.#propagate(existing) : existing);
      }
      const entry = await this.#find(scope, id);
      if (!entry) return err(notFound(id));
      return this.#requestDeletion(entry, requestedBy);
    });
  }

  scan(scope: MemoryScope): Promise<Result<MemoryScanReport>> {
    return this.#locked(async () => ok(await this.#scan(scope.namespaces, true)));
  }

  async health(): Promise<ServiceHealth> {
    const pending = [...this.#tombstones.values()].filter((t) => t.deletion.state === "deleting").length;
    const unreadable = [...this.#files.values()].filter((f) => f.problem).length + this.#problems.size;
    const live = [...this.#files.values()].filter((f) => f.record && !this.#tombstones.has(f.id)).length;
    const backlog = this.#journalBacklog.length;
    const status = pending > 0 || backlog > 0 ? "degraded" : "healthy";
    const parts = [`${live} records`];
    if (unreadable > 0) parts.push(`${unreadable} files not served (see scan)`);
    if (pending > 0) parts.push(`${pending} deletions still propagating`);
    if (backlog > 0) parts.push(`${backlog} journal lines not written yet (the journal could not be appended to; retried on the next call)`);
    return { status, checkedAt: this.#now().toISOString(), message: parts.join("; ") };
  }

  // ---- write ------------------------------------------------------------

  async #write(scope: MemoryScope, input: MemoryWriteInput): Promise<Result<LiveMemoryRecord>> {
    const shape = checkWriteInput(input);
    if (!shape.ok) return shape;
    if (!inNamespaces(input.namespace, scope.namespaces)) {
      return err(new NovaPermissionDeniedError(`namespace "${input.namespace}" is outside this caller's namespaces`, { reason: "namespace", namespace: input.namespace }));
    }
    const prov = input.provenance as { namespace?: unknown } | null;
    if (prov === null || typeof prov !== "object" || prov.namespace !== input.namespace) {
      return err(new NovaInvalidInputError("provenance.namespace must be the namespace the memory is written to", [{ path: "/provenance/namespace", message: `must be "${input.namespace}"` }]));
    }

    let rel: string;
    let id: string;
    let extra: string[] = [];
    if (input.id !== undefined) {
      const entry = await this.#find(scope, input.id);
      if (!entry) return err(notFound(input.id));
      if (entry.namespace !== input.namespace) {
        return err(new NovaConflictError(`memory ${input.id} is in namespace "${entry.namespace}"; moving it to "${input.namespace}" is not supported`));
      }
      ({ rel, id } = entry);
      extra = entry.extra;
    } else {
      const now = this.#now();
      id = `m-${now.getTime().toString(36)}-${randomBytes(5).toString("hex")}`;
      rel = `${input.namespace}/${now.getUTCFullYear()}/${String(now.getUTCMonth() + 1).padStart(2, "0")}/${id}.md`;
    }

    const text = serializeMemoryFile({
      id,
      ...(input.title !== undefined && input.title !== "" ? { title: input.title } : {}),
      ...(input.tags !== undefined && input.tags.length > 0 ? { tags: input.tags } : {}),
      provenance: input.provenance,
      body: input.body,
      extra,
    });
    if (Buffer.byteLength(text, "utf8") > this.#maxBytes) {
      return err(new NovaInvalidInputError(`a memory file is at most ${sizeName(this.#maxBytes)}`, [{ path: "/body", message: `the memory file would be larger than ${sizeName(this.#maxBytes)}` }]));
    }
    const candidate = this.#record(rel, id, input.namespace, text, input, this.#now());
    const valid = this.#o.validate.record(candidate);
    if (!valid.ok) return err(valid.error);

    // Nothing has changed until this rename lands; if it fails, the old file
    // stays, the temp file is removed, and the caller hears the failure.
    const abs = join(this.#o.root, rel);
    await this.#atomicWrite(abs, text);
    // From here on the write has landed: it is reported as done whatever
    // happens to the index, the journal or the bus (each is repaired or logged).
    const st = await stat(abs).catch(() => null);
    const record: LiveMemoryRecord = { ...candidate, updatedAt: (st?.mtime ?? this.#now()).toISOString() };
    const entry: FileEntry = { rel, namespace: input.namespace, id, sig: st ? sigOf(st) : "", sha: record.contentSha256!, record, extra };
    this.#files.set(rel, entry);
    this.#byId.set(id, rel);
    await this.#indexUpsert(record);
    await this.#journalLine(record.namespace, "memory.written", id, rel);
    await this.#publishWritten(record);
    return ok(record);
  }

  #record(rel: string, id: string, namespace: string, text: string, f: { title?: string | undefined; tags?: string[] | undefined; body: string; provenance: unknown }, mtime: Date): LiveMemoryRecord {
    const layout = parseLayout(rel)!;
    return {
      id,
      namespace,
      path: layout.path,
      ...(f.title !== undefined && f.title !== "" ? { title: f.title } : {}),
      body: f.body,
      ...(f.tags !== undefined && f.tags.length > 0 ? { tags: f.tags } : {}),
      contentSha256: sha256(text),
      provenance: f.provenance as LiveMemoryRecord["provenance"],
      updatedAt: mtime.toISOString(),
      deletion: { state: "active" },
    };
  }

  /**
   * The catalog entry for a live, in-scope id, its file re-checked. An id
   * not in the catalog yet (a file added or moved by hand, no scan since) is
   * looked for as <id>.md in the scope's folders. A record being deleted is
   * never found.
   */
  async #find(scope: MemoryScope, id: string): Promise<FileEntry | undefined> {
    if (typeof id !== "string" || !ID.test(id) || this.#tombstones.has(id)) return undefined;
    const known = this.#byId.get(id);
    if (known !== undefined && inNamespaces(parseLayout(known)!.namespace, scope.namespaces)) {
      await this.#refreshFile(known); // a vanished file is followed to where it moved, or becomes a deletion
    }
    if (this.#byId.get(id) === undefined && !this.#tombstones.has(id)) {
      for (const rel of await this.#locate(id, topmost(scope.namespaces))) await this.#refreshFile(rel);
    }
    const rel = this.#byId.get(id);
    const entry = rel === undefined ? undefined : this.#files.get(rel);
    if (!entry || this.#tombstones.has(id) || !inNamespaces(entry.namespace, scope.namespaces)) return undefined;
    return entry;
  }

  // ---- deletion ---------------------------------------------------------

  async #requestDeletion(entry: FileEntry, requestedBy: Actor): Promise<Result<DeletedMemoryRecord>> {
    const tomb: DeletedMemoryRecord = {
      id: entry.id,
      namespace: entry.namespace,
      deletion: { state: "deleting", requestedAt: this.#now().toISOString(), requestedBy, pending: ["store", "index"] },
    };
    const valid = this.#o.validate.tombstone(tomb);
    if (!valid.ok) return err(valid.error);
    await this.#saveTombstone(valid.value);
    // From the tombstone on, the record is gone for readers; the files are found again by id.
    this.#forget(entry.id);
    await this.#journalLine(entry.namespace, "memory.delete-requested", entry.id);
    return ok(await this.#propagate(valid.value));
  }

  /** Drops every catalog entry for an id (the files on disk are not touched). */
  #forget(id: string): void {
    for (const f of [...this.#files.values()]) if (f.id === id) this.#files.delete(f.rel);
    this.#byId.delete(id);
  }

  /**
   * Carries a deletion to every target still pending; completes it when none
   * is left. A target leaves `pending` only once it has confirmed: the store
   * when no file and no temp file for the id is found any more, an index when
   * its remove() answered ok. memory.deleted is published once, on completion.
   */
  async #propagate(tomb: DeletedMemoryRecord): Promise<DeletedMemoryRecord> {
    const pending = new Set<DeletionTarget>(tomb.deletion.pending);
    const id = tomb.id;
    if (pending.has("store")) {
      if (await this.#removeStoreCopies(tomb)) pending.delete("store");
    } else {
      await this.#sweepTemp(id);
    }
    if (pending.has("index")) {
      let all = true;
      for (const [name, index] of Object.entries(this.#o.indexes)) {
        const r = await index.remove(id).catch((e: unknown) => err(new NovaUnavailableError(String(e))));
        if (!r.ok) {
          all = false;
          this.#log(`deletion of ${id}: index ${name} did not confirm: ${r.error.message}`);
        }
      }
      if (all) pending.delete("index");
    }
    const base = { requestedAt: tomb.deletion.requestedAt, requestedBy: tomb.deletion.requestedBy };
    const [first, ...rest] = [...pending];
    const deletion: DeletionState =
      first === undefined
        ? { state: "deleted", ...base, completedAt: this.#now().toISOString(), pending: [] }
        : { state: "deleting", ...base, pending: [first, ...rest] };
    const next: DeletedMemoryRecord = { id, namespace: tomb.namespace, deletion };
    if (deletion.state === "deleting" && sameTargets(tomb.deletion.pending, deletion.pending)) {
      return tomb; // nothing moved; the tombstone on disk already says so
    }
    await this.#saveTombstone(next);
    if (deletion.state === "deleted") {
      await this.#journalLine(tomb.namespace, "memory.deleted", id);
      await this.#publish({ ...this.#envelope(tomb.namespace), type: "memory.deleted", payload: { recordId: id, state: "deleted" } });
    }
    return next;
  }

  /**
   * Removes every file for the record in its namespace folder (wherever it
   * sits, whether the catalog knows it or not) and every temp file for it,
   * then looks again. True only when nothing is left.
   */
  async #removeStoreCopies(tomb: DeletedMemoryRecord): Promise<boolean> {
    const id = tomb.id;
    let files: string[];
    try {
      files = await this.#locate(id, [tomb.namespace], tomb.namespace);
    } catch (e) {
      this.#log(`deletion of ${id}: looking for its files failed: ${errorCode(e)}`);
      return false;
    }
    for (const rel of files) {
      try {
        await rm(join(this.#o.root, rel), { force: true });
        this.#files.delete(rel);
        this.#problems.delete(rel);
      } catch (e) {
        this.#log(`deletion of ${id}: removing ${rel} failed: ${errorCode(e)}`);
      }
    }
    this.#forget(id);
    const tempsLeft = await this.#sweepTemp(id);
    const left = await this.#locate(id, [tomb.namespace], tomb.namespace).catch(() => null);
    return left !== null && left.length === 0 && tempsLeft === 0;
  }

  /** Removes the temp files for an id; returns how many could not be removed. */
  async #sweepTemp(id: string): Promise<number> {
    const dir = join(this.#o.root, ".tmp");
    const names = await readdir(dir).catch((e: NodeJS.ErrnoException) => (e.code === "ENOENT" ? [] : Promise.reject(e))).catch(() => null);
    if (names === null) return 1;
    let left = 0;
    for (const name of names) {
      if (!name.startsWith(`${id}.`)) continue;
      await rm(join(dir, name), { force: true }).catch((e: unknown) => {
        left++;
        this.#log(`deletion of ${id}: removing a temp file failed: ${errorCode(e)}`);
      });
    }
    return left;
  }

  async #saveTombstone(t: DeletedMemoryRecord): Promise<void> {
    await this.#atomicWrite(join(this.#o.root, ".tombstones", `${t.id}.json`), `${JSON.stringify(t, null, 2)}\n`);
    this.#tombstones.set(t.id, t);
  }

  async #loadTombstones(): Promise<void> {
    const dir = join(this.#o.root, ".tombstones");
    const names = await readdir(dir).catch(() => [] as string[]);
    for (const name of names.sort()) {
      if (!name.endsWith(".json")) continue;
      const rel = `.tombstones/${name}`;
      const bytes = await readCapped(join(dir, name), 64 * 1024).catch(() => null);
      if (bytes === null) {
        this.#problems.set(rel, { file: rel, problem: "tombstone cannot be read or is too large" });
        continue;
      }
      try {
        const v = this.#o.validate.tombstone(JSON.parse(bytes.toString("utf8")));
        if (v.ok) this.#tombstones.set(v.value.id, v.value);
        else this.#problems.set(rel, { file: rel, problem: `tombstone does not match its schema at ${issuePaths(v.error)}` });
      } catch {
        this.#problems.set(rel, { file: rel, problem: "tombstone is not valid JSON" });
      }
    }
  }

  // ---- scanning ---------------------------------------------------------

  /** Brings the catalog and indexes in line with the files under the given namespaces (null: everything). */
  async #scan(namespaces: Namespace[] | null, announce: boolean): Promise<MemoryScanReport> {
    const report: MemoryScanReport = { files: 0, changed: [], removed: [], problems: [] };
    const dirs = namespaces === null ? [""] : topmost(namespaces);
    const inArea = (ns: string) => namespaces === null || inNamespaces(ns, namespaces);
    // Problems with files in the scanned folders are found afresh; tombstone problems (".tombstones/...") stay.
    for (const k of [...this.#problems.keys()]) {
      if (!k.startsWith(".") && dirs.some((d) => d === "" || k.startsWith(`${d}/`))) this.#problems.delete(k);
    }

    const seen = new Set<string>();
    for (const dir of dirs) {
      const { files, links } = await walk(this.#o.root, dir);
      for (const rel of links) {
        if (rel.endsWith(".md")) this.#problems.set(rel, { file: rel, problem: "a symbolic link: Nova never follows links, so it is not served" });
      }
      for (const rel of files) {
        report.files++;
        seen.add(rel);
        const layout = parseLayout(rel);
        if (!layout) {
          if (rel.endsWith(".md")) this.#problems.set(rel, { file: rel, problem: "not in the memory layout <namespace>/<yyyy>/<mm>/<id>.md, so not served" });
          continue;
        }
        const changed = await this.#refreshFile(rel, announce);
        if (changed) report.changed.push(layout.id);
      }
    }
    for (const entry of [...this.#files.values()]) {
      if (!inArea(entry.namespace) || seen.has(entry.rel) || this.#files.get(entry.rel) !== entry) continue;
      // Gone from its path: moved by hand (followed), or removed by hand or by a sync peer (a deletion).
      if (await this.#fileGone(entry)) report.removed.push(entry.id);
    }
    for (const f of this.#files.values()) if (f.problem && inArea(f.namespace)) report.problems.push({ file: f.rel, problem: f.problem });
    for (const p of this.#problems.values()) {
      if (dirs.some((d) => d === "" || p.file.startsWith(`${d}/`))) report.problems.push(p);
    }
    return report;
  }

  /** Re-reads one file if its stat moved. Returns true when it became a new or changed live record. */
  async #refreshFile(rel: string, announce = true): Promise<boolean> {
    const layout = parseLayout(rel)!;
    const abs = join(this.#o.root, rel);
    const prev = this.#files.get(rel);
    const st = await lstat(abs).catch(() => null);
    if (!st) {
      if (prev) await this.#fileGone(prev);
      return false;
    }
    const sig = sigOf(st);
    if (prev && prev.sig === sig) return false;

    const fail = async (problem: string, sha = ""): Promise<false> => {
      if (prev?.record) await this.#indexRemove(prev.id);
      if (prev?.record && announce) await this.#journalLine(prev.namespace, "memory.unreadable", prev.id, rel);
      this.#files.set(rel, { rel, namespace: layout.namespace, id: layout.id, sig, sha, extra: [], problem });
      if (!this.#byId.has(layout.id)) this.#byId.set(layout.id, rel);
      return false;
    };

    const tomb = this.#tombstones.get(layout.id);
    if (tomb) {
      this.#files.delete(rel);
      const problem =
        tomb.deletion.state === "deleted"
          ? // A deleted record's file came back (an old backup, a sync peer): hidden, reported, not resurrected.
            `this memory was deleted on ${tomb.deletion.completedAt}; the file came back (e.g. from an old backup) and stays hidden`
          : `this memory is being deleted (requested at ${tomb.deletion.requestedAt}); the file is removed when the deletion finishes`;
      this.#problems.set(rel, { file: rel, problem });
      return false;
    }
    if (st.isSymbolicLink()) return fail("a symbolic link: Nova never follows links, so it is not served");
    if (!st.isFile()) return fail("not a regular file");
    if (st.size > this.#maxBytes) return fail(`larger than ${sizeName(this.#maxBytes)}, the limit for one memory; not read`);
    const bytes = await readCapped(abs, this.#maxBytes);
    if (bytes === null) return fail(`larger than ${sizeName(this.#maxBytes)}, the limit for one memory; not read`);
    const sha = sha256(bytes);
    if (prev && prev.sha === sha && !prev.problem) {
      prev.sig = sig;
      return false;
    }

    const owner = this.#byId.get(layout.id);
    if (owner !== undefined && owner !== rel && this.#files.get(owner)?.record) {
      // Two paths, one id: a genuine duplicate only if the other file is still there; otherwise it moved here.
      if (await lstat(join(this.#o.root, owner)).then(() => true, () => false)) return fail(`id ${layout.id} is already used by ${owner}`, sha);
      this.#files.delete(owner);
    }
    const parsed = parseMemoryFile(bytes.toString("utf8"));
    if (!parsed.ok) return fail(parsed.problem, sha);
    if (parsed.file.id !== layout.id) return fail(`the frontmatter id does not match the file name "${layout.id}.md"`, sha);
    const p = parsed.file.provenance as { namespace?: unknown } | null;
    if (p === null || typeof p !== "object" || p.namespace !== layout.namespace) {
      return fail(`provenance namespace is not "${layout.namespace}", the folder the file is in`, sha);
    }
    const record = this.#record(rel, layout.id, layout.namespace, bytes.toString("utf8"), parsed.file, st.mtime);
    record.contentSha256 = sha;
    const valid = this.#o.validate.record(record);
    // Name where the frontmatter is wrong, never what it says.
    if (!valid.ok) return fail(`the frontmatter does not match the memory record schema at ${issuePaths(valid.error)}`, sha);

    this.#files.set(rel, { rel, namespace: layout.namespace, id: layout.id, sig, sha, record, extra: parsed.file.extra });
    this.#byId.set(layout.id, rel);
    if (announce) {
      await this.#indexUpsert(record);
      await this.#journalLine(record.namespace, "memory.changed-on-disk", record.id, rel);
      await this.#publishWritten(record);
    }
    return true;
  }

  /**
   * A catalogued file is no longer at its path. If a file for the same id is
   * anywhere else under the root, the owner moved it: follow it, nothing is
   * deleted. Otherwise it was removed: a deletion everywhere. Returns true
   * for a deletion.
   */
  async #fileGone(entry: FileEntry): Promise<boolean> {
    this.#files.delete(entry.rel);
    if (this.#byId.get(entry.id) === entry.rel) this.#byId.delete(entry.id);
    if (!entry.record) return false;
    const elsewhere = (await this.#locate(entry.id, [""])).filter((r) => r !== entry.rel);
    if (elsewhere.length > 0) {
      for (const rel of elsewhere) {
        this.#files.delete(rel); // re-read it as the record's file, not as a duplicate
        await this.#refreshFile(rel);
      }
      const now = this.#byId.get(entry.id);
      if (now === undefined || !this.#files.get(now)?.record) await this.#indexRemove(entry.id);
      return false;
    }
    const tomb: DeletedMemoryRecord = {
      id: entry.id,
      namespace: entry.namespace,
      deletion: { state: "deleting", requestedAt: this.#now().toISOString(), requestedBy: REMOVED_ON_DISK, pending: ["index"] },
    };
    const valid = this.#o.validate.tombstone(tomb);
    if (!valid.ok) {
      this.#log(`file for ${entry.id} disappeared but its tombstone is invalid: ${valid.error.message}`);
      return false;
    }
    await this.#saveTombstone(valid.value);
    await this.#journalLine(entry.namespace, "memory.removed-on-disk", entry.id);
    await this.#propagate(valid.value);
    return true;
  }

  /**
   * Root-relative paths of the regular files named <id>.md in the layout
   * under the given folders ("" is the whole root), optionally only those in
   * exactly one namespace. Symbolic links are never returned.
   */
  async #locate(id: string, dirs: string[], namespace?: Namespace): Promise<string[]> {
    const found: string[] = [];
    for (const dir of dirs) {
      for (const rel of (await walk(this.#o.root, dir, `${id}.md`)).files) {
        const layout = parseLayout(rel);
        if (layout && layout.id === id && (namespace === undefined || layout.namespace === namespace)) found.push(rel);
      }
    }
    return found;
  }

  // ---- helpers ----------------------------------------------------------

  #live(namespaces: Namespace[]): LiveMemoryRecord[] {
    return [...this.#files.values()].flatMap((f) => (f.record && !this.#tombstones.has(f.id) && inNamespaces(f.namespace, namespaces) ? [f.record] : []));
  }

  /** One index: its own ranking. Several: reciprocal rank fusion (k = 60), so no index's score scale dominates. */
  async #fuse(text: string, namespaces: Namespace[], limit: number): Promise<Result<{ id: string; score: number }[]>> {
    const lists: { id: string; score: number }[][] = [];
    for (const [name, index] of Object.entries(this.#o.indexes)) {
      const r = await index.search({ text, namespaces, limit: limit * 2 });
      if (!r.ok) {
        this.#log(`index ${name}: search failed: ${r.error.message}`);
        continue;
      }
      lists.push(r.value);
    }
    if (lists.length === 0) return Object.keys(this.#o.indexes).length === 0 ? ok([]) : err(new NovaUnavailableError("no memory index could answer the search"));
    if (lists.length === 1) return ok(lists[0]!);
    const fused = new Map<string, number>();
    for (const list of lists) list.forEach((h, rank) => fused.set(h.id, (fused.get(h.id) ?? 0) + 1 / (60 + rank + 1)));
    return ok([...fused].map(([id, score]) => ({ id, score })).sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : 1)));
  }

  async #indexUpsert(record: LiveMemoryRecord): Promise<void> {
    for (const [name, index] of Object.entries(this.#o.indexes)) {
      const r = await index.upsert(record).catch((e: unknown) => err(new NovaUnavailableError(String(e))));
      if (!r.ok) this.#log(`index ${name}: upsert of ${record.id} failed: ${r.error.message}`);
    }
  }

  async #indexRemove(id: string): Promise<void> {
    for (const [name, index] of Object.entries(this.#o.indexes)) {
      const r = await index.remove(id).catch((e: unknown) => err(new NovaUnavailableError(String(e))));
      if (!r.ok) this.#log(`index ${name}: remove of ${id} failed: ${r.error.message}`);
    }
  }

  /**
   * One journal line: the event kind and a ref to the memory (its id, and its
   * file path while it has one). Never the memory's content: see ADR 0001.
   * Called after the change has landed, so it never fails the call: a line
   * the journal does not take waits, in order, for the next attempt.
   */
  async #journalLine(namespace: Namespace, kind: string, id: string, rel?: string): Promise<void> {
    this.#journalBacklog.push({ namespace, kind, id, ...(rel !== undefined && rel.length <= 256 ? { rel } : {}), at: this.#now() });
    await this.#flushJournal();
  }

  /** Appends the journal lines still waiting, oldest first; stops at the first that fails. */
  async #flushJournal(): Promise<void> {
    while (this.#journalBacklog.length > 0) {
      const line = this.#journalBacklog[0]!;
      const r = await this.#journal
        .append({ namespace: line.namespace, role: "system", kind: line.kind, ref: { kind: "memory", id: line.id, ...(line.rel !== undefined ? { path: line.rel } : {}) }, at: line.at })
        .catch((e: unknown) => err(new NovaUnavailableError(`journal append failed: ${errorCode(e)}`)));
      if (r.ok) {
        this.#journalBacklog.shift();
      } else if (r.error.code === "invalid-input") {
        // A line its schema refuses can never be written; keeping it would block every later line.
        this.#journalBacklog.shift();
        this.#log(`journal line ${line.kind} for ${line.id} refused by its schema; dropped: ${r.error.message}`);
      } else {
        this.#log(`journal: ${r.error.message}; ${this.#journalBacklog.length} lines waiting`);
        return;
      }
    }
  }

  /** memory.written carries the id only: no path, title, body or provenance (ADR 0001). */
  async #publishWritten(record: LiveMemoryRecord): Promise<void> {
    await this.#publish({ ...this.#envelope(record.namespace), type: "memory.written", payload: { recordId: record.id } });
  }

  #envelope(namespace: Namespace): Omit<EventEnvelope, "type" | "payload"> {
    return {
      specVersion: 1,
      id: `evt-${randomUUID()}`,
      time: this.#now().toISOString(),
      namespace,
      source: { kind: "core", id: "memory" },
    };
  }

  async #publish(event: MemoryWrittenEvent | MemoryDeletedEvent): Promise<void> {
    const r = await this.#o.bus.publish(event).catch((e: unknown) => err(new NovaUnavailableError(String(e))));
    if (!r.ok) this.#log(`publishing ${event.type} failed: ${r.error.message}`);
  }

  /**
   * Write to a temp file in .tmp/, fsync, rename over the target. On any
   * failure the temp file is removed before the error is passed on, so no
   * content is left behind in .tmp/ (open() empties .tmp/ too, for a crash).
   */
  async #atomicWrite(target: string, text: string): Promise<void> {
    const tmpDir = join(this.#o.root, ".tmp");
    await mkdir(tmpDir, { recursive: true });
    const tmp = join(tmpDir, `${basename(target)}.${randomBytes(6).toString("hex")}.tmp`);
    try {
      const fh = await open(tmp, "wx", 0o600);
      try {
        await fh.writeFile(text, "utf8");
        await fh.sync();
      } finally {
        await fh.close();
      }
      await mkdir(dirname(target), { recursive: true });
      await rename(tmp, target);
    } catch (e) {
      await rm(tmp, { force: true }).catch((e2: unknown) => this.#log(`removing a temp file after a failed write failed: ${errorCode(e2)}`));
      throw e;
    }
  }

  #locked<T>(fn: () => Promise<Result<T>>): Promise<Result<T>> {
    const run = this.#lock
      .then(async () => {
        await this.#flushJournal();
        return fn();
      })
      .catch((e: unknown) => err(isNovaError(e) ? e : new NovaUnavailableError(`memory store failed: ${errorCode(e)}`)));
    this.#lock = run;
    return run;
  }

  #now(): Date {
    return (this.#o.now ?? (() => new Date()))();
  }

  #log(line: string): void {
    (this.#o.log ?? (() => {}))(`memory: ${line}`);
  }
}

const notFound = (id: string) => new NovaNotFoundError(`no memory with id "${id}"`);
const sameTargets = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((t) => b.includes(t));
const sizeName = (bytes: number) => (bytes % (1024 * 1024) === 0 ? `${bytes / (1024 * 1024)} MiB` : `${bytes} bytes`);

/** An error's code and message, for logs. Node's messages name paths (ids), never file content. */
function errorCode(e: unknown): string {
  if (e instanceof Error) {
    const code = (e as NodeJS.ErrnoException).code;
    return code && !e.message.startsWith(code) ? `${code}: ${e.message}` : e.message;
  }
  return String(e);
}

/** Where a schema check failed, as JSON pointers only: never the values or unknown key names. */
function issuePaths(error: NovaError): string {
  const issues = (error as NovaInvalidInputError).issues ?? [];
  const paths = [...new Set(issues.map((i) => i.path || "/"))];
  return paths.length > 0 ? paths.join(", ") : "/";
}

/** The file's bytes, or null when it holds more than max bytes. Never follows a symbolic link. */
async function readCapped(abs: string, max: number): Promise<Buffer | null> {
  const fh = await open(abs, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const size = (await fh.stat()).size;
    const buf = Buffer.alloc(Math.min(size, max) + 1);
    let n = 0;
    while (n < buf.length) {
      const { bytesRead } = await fh.read(buf, n, buf.length - n, n);
      if (bytesRead === 0) break;
      n += bytesRead;
    }
    return n > max ? null : buf.subarray(0, n);
  } finally {
    await fh.close();
  }
}

/** The scope's namespaces, narrowed to one namespace if asked (which must be inside the scope). */
function narrow(scope: MemoryScope, namespace: Namespace | undefined): Result<Namespace[]> {
  if (namespace === undefined) return ok(scope.namespaces.filter((n) => NAMESPACE.test(n)));
  if (!NAMESPACE.test(namespace)) return err(new NovaInvalidInputError("not a namespace", [{ path: "/namespace", message: "is not a namespace" }]));
  if (!inNamespaces(namespace, scope.namespaces)) {
    return err(new NovaPermissionDeniedError(`namespace "${namespace}" is outside this caller's namespaces`, { reason: "namespace", namespace }));
  }
  return ok([namespace]);
}

/** Namespaces with any that lie below another dropped (their folders are inside it). */
function topmost(namespaces: Namespace[]): string[] {
  const valid = [...new Set(namespaces.filter((n) => NAMESPACE.test(n)))];
  return valid.filter((n) => !valid.some((o) => o !== n && n.startsWith(`${o}/`)));
}

/**
 * Root-relative '/'-paths under <root>/<dir>, skipping dot-folders and
 * dot-files: regular files (only those named `only`, when given) and
 * symbolic links, which are reported and never followed.
 */
async function walk(root: string, dir: string, only?: string): Promise<{ files: string[]; links: string[] }> {
  const out = { files: [] as string[], links: [] as string[] };
  const entries = await readdir(join(root, dir), { withFileTypes: true }).catch(() => []);
  for (const e of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
    if (e.name.startsWith(".")) continue;
    const rel = dir === "" ? e.name : `${dir}/${e.name}`;
    if (e.isDirectory()) {
      const sub = await walk(root, rel, only);
      out.files.push(...sub.files);
      out.links.push(...sub.links);
    } else if (e.isSymbolicLink()) out.links.push(rel);
    else if (e.isFile() && (only === undefined || e.name === only)) out.files.push(rel);
  }
  return out;
}

function checkWriteInput(input: MemoryWriteInput): Result<void> {
  const issues: { path: string; message: string }[] = [];
  const o = input as unknown as Record<string, unknown>;
  if (o === null || typeof o !== "object") return err(new NovaInvalidInputError("a memory write needs an object"));
  if (typeof o["namespace"] !== "string" || !NAMESPACE.test(o["namespace"])) issues.push({ path: "/namespace", message: "is not a namespace" });
  if (typeof o["body"] !== "string") issues.push({ path: "/body", message: "must be text" });
  if (o["id"] !== undefined && (typeof o["id"] !== "string" || !ID.test(o["id"]))) issues.push({ path: "/id", message: "is not a memory id" });
  if (o["title"] !== undefined && typeof o["title"] !== "string") issues.push({ path: "/title", message: "must be text" });
  if (o["title"] !== undefined && /[\r\n]/.test(String(o["title"]))) issues.push({ path: "/title", message: "must be one line" });
  if (o["tags"] !== undefined && (!Array.isArray(o["tags"]) || o["tags"].some((t) => typeof t !== "string"))) issues.push({ path: "/tags", message: "must be a list of text" });
  if (o["provenance"] === undefined) issues.push({ path: "/provenance", message: "is required: every memory says where it came from" });
  return issues.length > 0 ? err(new NovaInvalidInputError("invalid memory write", issues)) : ok(undefined);
}
