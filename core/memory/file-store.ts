// The memory store: Nova's implementation of contracts/ports/memory.port.ts.
// The guarantees are documented on the port; this file keeps them.
//
// On disk (all under one memory root):
//
//   <root>/<namespace path>/<yyyy>/<mm>/<id>.md            one file per record (the truth)
//   <root>/.journal/<device>/<agent>/<project>/<date>.jsonl  append-only journal (journal.ts)
//   <root>/.tombstones/<id>.json                            deletion tombstones (no content)
//   <root>/.tmp/                                            temp files for atomic writes
//
// Folders starting with "." are never treated as memory (that also skips
// .obsidian and Syncthing's .stversions). The record format is in
// frontmatter.ts. Indexes are derived: on open() every index is rebuilt from
// the files.
//
// Change detection: each file's (inode, size, mtime, ctime) is remembered; a
// file whose stat moved is re-read and compared by SHA-256 of its bytes, and
// only a changed hash counts as an edit. list/search/scan look at the
// folders of the caller's scope first; read looks at its one file.

import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdir, open, readdir, readFile, rename, rm, stat } from "node:fs/promises";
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
}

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

export class FileMemoryStore implements MemoryPort {
  readonly #o: FileMemoryStoreOptions;
  readonly #journal: Journal;
  readonly #files = new Map<string, FileEntry>(); // by root-relative path
  readonly #byId = new Map<string, string>(); // id -> rel
  readonly #tombstones = new Map<string, DeletedMemoryRecord>();
  readonly #problems = new Map<string, MemoryFileProblem>(); // files that are not records at all
  #lock: Promise<unknown> = Promise.resolve();

  private constructor(options: FileMemoryStoreOptions) {
    this.#o = options;
    this.#journal = new Journal({ root: options.root, ...options.journal, validate: options.validate.journal, ...(options.now ? { now: options.now } : {}) });
  }

  /** Loads every file and tombstone, rebuilds every index from the files, and finishes interrupted deletions. */
  static async open(options: FileMemoryStoreOptions): Promise<FileMemoryStore> {
    const store = new FileMemoryStore(options);
    await mkdir(options.root, { recursive: true });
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
      const rel = this.#byId.get(id);
      const entry = rel === undefined ? undefined : this.#files.get(rel);
      if (!entry || !inNamespaces(entry.namespace, scope.namespaces)) return err(notFound(id));
      await this.#refreshFile(entry.rel);
      const now = this.#files.get(entry.rel);
      if (!now) return err(notFound(id));
      if (now.problem || !now.record) {
        return err(new NovaConflictError(`the file for memory ${id} (${now.rel}) cannot be read: ${now.problem}`));
      }
      return ok(now.record);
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
        if (!record || !inNamespaces(record.namespace, ns.value)) continue;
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
      const rel = this.#byId.get(id);
      const entry = rel === undefined ? undefined : this.#files.get(rel);
      if (!entry || !inNamespaces(entry.namespace, scope.namespaces)) return err(notFound(id));
      return this.#requestDeletion(entry, requestedBy);
    });
  }

  scan(scope: MemoryScope): Promise<Result<MemoryScanReport>> {
    return this.#locked(async () => ok(await this.#scan(scope.namespaces, true)));
  }

  async health(): Promise<ServiceHealth> {
    const pending = [...this.#tombstones.values()].filter((t) => t.deletion.state === "deleting").length;
    const unreadable = [...this.#files.values()].filter((f) => f.problem).length + this.#problems.size;
    const live = [...this.#files.values()].filter((f) => f.record).length;
    const status = pending > 0 ? "degraded" : "healthy";
    const parts = [`${live} records`];
    if (unreadable > 0) parts.push(`${unreadable} files not served (see scan)`);
    if (pending > 0) parts.push(`${pending} deletions still propagating`);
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
      const at = this.#byId.get(input.id);
      const entry = at === undefined ? undefined : this.#files.get(at);
      if (!entry || this.#tombstones.has(input.id) || !inNamespaces(entry.namespace, scope.namespaces)) return err(notFound(input.id));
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
    const candidate = this.#record(rel, id, input.namespace, text, input, this.#now());
    const valid = this.#o.validate.record(candidate);
    if (!valid.ok) return err(valid.error);

    const abs = join(this.#o.root, rel);
    await this.#atomicWrite(abs, text);
    const st = await stat(abs);
    const record: LiveMemoryRecord = { ...candidate, updatedAt: st.mtime.toISOString() };
    const entry: FileEntry = { rel, namespace: input.namespace, id, sig: sigOf(st), sha: record.contentSha256!, record, extra };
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
    await this.#journalLine(entry.namespace, "memory.delete-requested", entry.id);
    return ok(await this.#propagate(valid.value));
  }

  /** Carries a deletion to every target still pending; completes it when none is left. */
  async #propagate(tomb: DeletedMemoryRecord): Promise<DeletedMemoryRecord> {
    const pending = new Set<DeletionTarget>(tomb.deletion.pending);
    const id = tomb.id;
    if (pending.has("store")) {
      const rel = this.#byId.get(id);
      try {
        if (rel !== undefined) await rm(join(this.#o.root, rel), { force: true });
        if (rel !== undefined) this.#files.delete(rel);
        this.#byId.delete(id);
        pending.delete("store");
      } catch (e) {
        this.#log(`deletion of ${id}: removing the file failed: ${String(e)}`);
      }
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
    await this.#saveTombstone(next);
    if (deletion.state === "deleted") {
      await this.#journalLine(tomb.namespace, "memory.deleted", id);
    }
    await this.#publish({ ...this.#envelope(tomb.namespace), type: "memory.deleted", payload: { recordId: id, state: deletion.state } });
    return next;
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
      try {
        const v = this.#o.validate.tombstone(JSON.parse(await readFile(join(dir, name), "utf8")));
        if (v.ok) this.#tombstones.set(v.value.id, v.value);
        else this.#problems.set(rel, { file: rel, problem: `tombstone does not match its schema: ${v.error.message}` });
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
      for (const rel of await walk(this.#o.root, dir)) {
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
      if (!inArea(entry.namespace) || seen.has(entry.rel)) continue;
      // Removed on disk by hand (or by a sync peer): that is a deletion.
      await this.#fileGone(entry);
      report.removed.push(entry.id);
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
    const st = await stat(abs).catch(() => null);
    if (!st) {
      if (prev) await this.#fileGone(prev);
      return false;
    }
    const sig = sigOf(st);
    if (prev && prev.sig === sig) return false;
    const bytes = await readFile(abs);
    const sha = sha256(bytes);
    if (prev && prev.sha === sha) {
      prev.sig = sig;
      return false;
    }

    const fail = async (problem: string): Promise<false> => {
      if (prev?.record) await this.#indexRemove(prev.id);
      if (prev?.record && announce) await this.#journalLine(prev.namespace, "memory.unreadable", prev.id, rel);
      this.#files.set(rel, { rel, namespace: layout.namespace, id: layout.id, sig, sha, extra: [], problem });
      if (!this.#byId.has(layout.id)) this.#byId.set(layout.id, rel);
      return false;
    };

    const tomb = this.#tombstones.get(layout.id);
    if (tomb) {
      const when = tomb.deletion.state === "deleted" ? `on ${tomb.deletion.completedAt}` : `at ${tomb.deletion.requestedAt}`;
      // A deleted record's file came back (an old backup, a sync peer): hidden, reported, not resurrected.
      this.#problems.set(rel, { file: rel, problem: `this memory was deleted ${when}; the file came back (e.g. from an old backup) and stays hidden` });
      return false;
    }
    const owner = this.#byId.get(layout.id);
    if (owner !== undefined && owner !== rel && this.#files.get(owner)?.record) {
      return fail(`id ${layout.id} is already used by ${owner}`);
    }
    const parsed = parseMemoryFile(bytes.toString("utf8"));
    if (!parsed.ok) return fail(parsed.problem);
    if (parsed.file.id !== layout.id) return fail(`frontmatter id "${parsed.file.id}" does not match the file name "${layout.id}.md"`);
    const p = parsed.file.provenance as { namespace?: unknown } | null;
    if (p === null || typeof p !== "object" || p.namespace !== layout.namespace) {
      return fail(`provenance namespace is not "${layout.namespace}", the folder the file is in`);
    }
    const record = this.#record(rel, layout.id, layout.namespace, bytes.toString("utf8"), parsed.file, st.mtime);
    record.contentSha256 = sha;
    const valid = this.#o.validate.record(record);
    if (!valid.ok) return fail(`${valid.error.message}: ${JSON.stringify((valid.error as NovaInvalidInputError).issues ?? [])}`);

    this.#files.set(rel, { rel, namespace: layout.namespace, id: layout.id, sig, sha, record, extra: parsed.file.extra });
    this.#byId.set(layout.id, rel);
    if (announce) {
      await this.#indexUpsert(record);
      await this.#journalLine(record.namespace, "memory.changed-on-disk", record.id, rel);
      await this.#publishWritten(record);
    }
    return true;
  }

  async #fileGone(entry: FileEntry): Promise<void> {
    this.#files.delete(entry.rel);
    if (this.#byId.get(entry.id) === entry.rel) this.#byId.delete(entry.id);
    if (!entry.record) return;
    const tomb: DeletedMemoryRecord = {
      id: entry.id,
      namespace: entry.namespace,
      deletion: { state: "deleting", requestedAt: this.#now().toISOString(), requestedBy: REMOVED_ON_DISK, pending: ["index"] },
    };
    const valid = this.#o.validate.tombstone(tomb);
    if (!valid.ok) return this.#log(`file for ${entry.id} disappeared but its tombstone is invalid: ${valid.error.message}`);
    await this.#saveTombstone(valid.value);
    await this.#journalLine(entry.namespace, "memory.removed-on-disk", entry.id);
    await this.#propagate(valid.value);
  }

  // ---- helpers ----------------------------------------------------------

  #live(namespaces: Namespace[]): LiveMemoryRecord[] {
    return [...this.#files.values()].flatMap((f) => (f.record && inNamespaces(f.namespace, namespaces) ? [f.record] : []));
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
      const r = await index.upsert(record);
      if (!r.ok) this.#log(`index ${name}: upsert of ${record.id} failed: ${r.error.message}`);
    }
  }

  async #indexRemove(id: string): Promise<void> {
    for (const [name, index] of Object.entries(this.#o.indexes)) {
      const r = await index.remove(id);
      if (!r.ok) this.#log(`index ${name}: remove of ${id} failed: ${r.error.message}`);
    }
  }

  /**
   * One journal line: the event kind and a ref to the memory (its id, and its
   * file path while it has one). Never the memory's content: see ADR 0001.
   */
  async #journalLine(namespace: Namespace, kind: string, id: string, rel?: string): Promise<void> {
    const path = rel !== undefined && rel.length <= 256 ? { path: rel } : {};
    const r = await this.#journal.append({ namespace, role: "system", kind, ref: { kind: "memory", id, ...path } });
    if (!r.ok) throw r.error;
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
    const r = await this.#o.bus.publish(event);
    if (!r.ok) this.#log(`publishing ${event.type} failed: ${r.error.message}`);
  }

  async #atomicWrite(target: string, text: string): Promise<void> {
    const tmpDir = join(this.#o.root, ".tmp");
    await mkdir(tmpDir, { recursive: true });
    const tmp = join(tmpDir, `${basename(target)}.${randomBytes(6).toString("hex")}.tmp`);
    const fh = await open(tmp, "wx", 0o600);
    try {
      await fh.writeFile(text, "utf8");
      await fh.sync();
    } finally {
      await fh.close();
    }
    await mkdir(dirname(target), { recursive: true });
    await rename(tmp, target);
  }

  #locked<T>(fn: () => Promise<Result<T>>): Promise<Result<T>> {
    const run = this.#lock.then(fn).catch((e: unknown) => err(isNovaError(e) ? e : new NovaUnavailableError(`memory store failed: ${e instanceof Error ? e.message : String(e)}`)));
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

/** Root-relative '/'-paths of every file under <root>/<dir>, skipping dot-folders and dot-files. */
async function walk(root: string, dir: string): Promise<string[]> {
  const out: string[] = [];
  const entries = await readdir(join(root, dir), { withFileTypes: true }).catch(() => []);
  for (const e of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
    if (e.name.startsWith(".")) continue;
    const rel = dir === "" ? e.name : `${dir}/${e.name}`;
    if (e.isDirectory()) out.push(...(await walk(root, rel)));
    else if (e.isFile()) out.push(rel);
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
