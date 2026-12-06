// Chat sessions and messages on disk. Files are truth:
//
//   <chat root>/sessions/<session id>/session.json   the session (no message text)
//   <chat root>/sessions/<session id>/<message id>.md one file per message (message-file.ts)
//   <chat root>/.journal/<device>/<agent>/<project>/<yyyy-mm-dd>.jsonl
//                                                    append-only journal (#18), shard = the
//                                                    session's machine / seat agent / project
//   <chat root>/.tmp/<key>.<random>.tmp              temp files for atomic writes, named by a
//                                                    key (the session id, or <session id>.<message id>),
//                                                    never by a file name; emptied at open
//
// Every append writes the message file first (atomically), then a journal
// line { kind: "message.appended", ref: { kind: "message", id, path } }; no
// text ever goes in the journal (docs/adr/0001-journal-holds-no-content.md).
// Deleting a message removes its file and appends "message.deleted" with the
// message id and who deleted it (actor kind and id), so the text is gone from
// the data root while the journal keeps a content-free trace.
//
// Listing a session's messages skips a file removed while the list was being
// read (ENOENT: deleted meanwhile). Any other read error fails the whole list
// with the error's code (NovaUnavailableError): a list with a silent gap in it
// would look complete, and a reply would be built on it.
//
// Every write is atomic: a temp file in .tmp/ is written and fsynced, renamed
// over the target, then the target's folder is fsynced so the rename itself
// survives a crash. A failed write removes its temp file; open() empties
// .tmp/ (a temp file left by a crash can hold a message's text); deleting a
// message removes any temp file for it. Errors and log lines carry error
// codes only, never a path or a message's text.

import { randomBytes } from "node:crypto";
import { mkdir, open, readdir, readFile, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { NovaInvalidInputError, NovaNotFoundError, NovaUnavailableError, isNovaError } from "@nova/contracts/errors/errors";
import { err, ok, type Result } from "@nova/contracts/errors/result";
import type { LlmUsage } from "@nova/contracts/ports/llm-provider.port";
import type { Actor, Namespace, Provenance } from "@nova/contracts/schemas/common";
import type { JournalActor, JournalEntry, JournalRef } from "@nova/contracts/schemas/journal-entry";
import { Journal, type JournalValidator } from "../memory/journal.ts";
import { parseMessage, serializeMessage } from "./message-file.ts";
import type { ChatMessageRecord, ChatSession, MessageRole } from "./types.ts";

const ID = /^[A-Za-z0-9_-]{1,128}$/;
/** An actor id the journal can hold (JournalActor.id). */
const ACTOR_ID = /^[A-Za-z0-9_.:-]{1,128}$/;
/** Longest message text accepted. */
export const MAX_MESSAGE_CHARS = 200_000;

export interface ChatStoreOptions {
  root: string;
  validateJournal: JournalValidator;
  now?: () => Date;
  /** Log lines (codes only, never paths or text). */
  log?: (line: string) => void;
}

export interface AppendInput {
  role: MessageRole;
  text: string;
  author: Actor;
  seatId?: string;
  usage?: LlmUsage;
}

const newId = (prefix: string, now: Date) => `${prefix}-${now.getTime().toString(36)}-${randomBytes(4).toString("hex")}`;

const inScope = (ns: Namespace, scope: readonly Namespace[]) => scope.some((a) => ns === a || ns.startsWith(`${a}/`));

export class ChatStore {
  readonly #o: ChatStoreOptions;
  readonly #journals = new Map<string, Journal>();
  readonly #sessions = new Map<string, ChatSession>();
  #lock: Promise<unknown> = Promise.resolve();

  private constructor(options: ChatStoreOptions) {
    this.#o = options;
  }

  static async open(options: ChatStoreOptions): Promise<ChatStore> {
    const store = new ChatStore(options);
    // Every temp file is abandoned once no store is running: a write either
    // renamed its temp file into place or failed. Message text must not survive in them.
    const tmpDir = join(options.root, ".tmp");
    await rm(tmpDir, { recursive: true, force: true }).catch((e: unknown) => store.#log(`emptying .tmp failed: ${errorCode(e)}`));
    await mkdir(tmpDir, { recursive: true });
    const dir = join(options.root, "sessions");
    await mkdir(dir, { recursive: true });
    for (const id of await readdir(dir)) {
      if (!ID.test(id)) continue;
      const raw = await readFile(join(dir, id, "session.json"), "utf8").catch(() => undefined);
      if (raw === undefined) continue;
      try {
        const s = JSON.parse(raw) as ChatSession;
        if (s.id === id) store.#sessions.set(id, s);
      } catch {
        // A broken session file is left alone, not served.
        store.#log(`session ${id}: session.json is not valid JSON; not served`);
      }
    }
    return store;
  }

  get root(): string {
    return this.#o.root;
  }

  createSession(input: Omit<ChatSession, "id" | "createdAt">): Promise<Result<ChatSession>> {
    return this.#locked(async () => {
      const now = this.#now();
      const session: ChatSession = { ...input, id: newId("s", now), createdAt: now.toISOString() };
      await this.#atomicWrite(join(this.#sessionDir(session.id), "session.json"), `${JSON.stringify(session, null, 2)}\n`, session.id);
      this.#sessions.set(session.id, session);
      const j = await this.#journalLine(session, "owner", "session.created");
      if (!j.ok) return j;
      return ok(structuredClone(session));
    });
  }

  /** Sessions in the scope, newest first. */
  listSessions(scope: readonly Namespace[]): ChatSession[] {
    return [...this.#sessions.values()].filter((s) => inScope(s.namespace, scope)).sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1)).map((s) => structuredClone(s));
  }

  /** A session outside the scope does not exist for the caller. */
  getSession(scope: readonly Namespace[], id: string): Result<ChatSession> {
    const s = this.#sessions.get(id);
    if (!s || !inScope(s.namespace, scope)) return err(new NovaNotFoundError(`no session with id "${id}"`));
    return ok(structuredClone(s));
  }

  append(session: ChatSession, input: AppendInput): Promise<Result<ChatMessageRecord>> {
    return this.#locked(async () => {
      if (input.text.trim() === "") return err(new NovaInvalidInputError("a message needs some text", [{ path: "/text", message: "is empty" }]));
      if (input.text.length > MAX_MESSAGE_CHARS) return err(new NovaInvalidInputError(`a message is at most ${MAX_MESSAGE_CHARS} characters`, [{ path: "/text", message: "is too long" }]));
      const now = this.#now();
      const id = newId("msg", now);
      const path = `sessions/${session.id}/${id}.md`;
      const provenance: Provenance = {
        source: { kind: "conversation", ref: session.id },
        createdAt: now.toISOString(),
        namespace: session.namespace,
        author: input.author,
        deviceId: session.machine,
        ...(input.role === "agent" && input.seatId ? { agentId: input.seatId } : {}),
      };
      const message: ChatMessageRecord = {
        id,
        sessionId: session.id,
        role: input.role,
        text: input.text,
        createdAt: now.toISOString(),
        provenance,
        ...(input.seatId !== undefined ? { seatId: input.seatId } : {}),
        ...(input.usage !== undefined ? { usage: input.usage } : {}),
        path,
      };
      const { path: _p, ...onDisk } = message;
      await this.#atomicWrite(join(this.#o.root, path), serializeMessage(onDisk), messageKey(session.id, id));
      const j = await this.#journalLine(session, input.role, "message.appended", { kind: "message", id, path });
      if (!j.ok) {
        // The line could not be written: take the file back so no message exists without its journal line.
        await rm(join(this.#o.root, path), { force: true });
        await this.#syncDir(this.#sessionDir(session.id));
        return j;
      }
      return ok(message);
    });
  }

  /** The session's messages, oldest first. */
  async listMessages(session: ChatSession): Promise<Result<ChatMessageRecord[]>> {
    const dir = this.#sessionDir(session.id);
    const names = (await readdir(dir).catch(() => [] as string[])).filter((n) => n.endsWith(".md") && ID.test(n.slice(0, -3)));
    const out: ChatMessageRecord[] = [];
    for (const n of names) {
      let text: string;
      try {
        text = await readFile(join(dir, n), "utf8");
      } catch (e) {
        if (errorCode(e) === "ENOENT") continue; // deleted meanwhile
        return err(new NovaUnavailableError(`a message in this session could not be read (${errorCode(e)}); the list is not shown with a gap in it`));
      }
      const p = parseMessage(text, `sessions/${session.id}/${n}`);
      if (p.ok && p.message.sessionId === session.id && p.message.id === n.slice(0, -3)) out.push(p.message);
    }
    return ok(out.sort((a, b) => (a.createdAt === b.createdAt ? (a.id < b.id ? -1 : 1) : a.createdAt < b.createdAt ? -1 : 1)));
  }

  /**
   * Real deletion: the message's file is removed; the journal records the
   * deletion by message id and by who asked (actor kind and id). An actor id
   * that does not fit the journal (letters, digits, "_", ".", ":", "-", at most
   * 128) is refused before anything is removed: a deletion is never journalled
   * without its actor.
   */
  deleteMessage(session: ChatSession, messageId: string, by: Actor): Promise<Result<{ id: string; deleted: true }>> {
    return this.#locked(async () => {
      if (!ID.test(messageId)) return err(new NovaNotFoundError("no message with that id in this session"));
      if (!ACTOR_ID.test(by.id)) return err(new NovaInvalidInputError("who is deleting cannot be recorded: the id does not fit the journal", [{ path: "/actor/id", message: "must be letters, digits, _ . : - (at most 128)" }]));
      const dir = this.#sessionDir(session.id);
      const file = join(dir, `${messageId}.md`);
      const there = await readFile(file, "utf8").then(
        () => true,
        (e: NodeJS.ErrnoException) => (e.code === "ENOENT" ? false : Promise.reject(e)),
      );
      if (!there) return err(new NovaNotFoundError(`no message with id "${messageId}" in this session`));
      await rm(file);
      await this.#syncDir(dir);
      // A temp copy of the message (a write that failed and could not clean up) goes too.
      await this.#sweepTemp(messageKey(session.id, messageId));
      const role = by.kind === "owner" ? "owner" : by.kind === "agent" ? "agent" : "system";
      const j = await this.#journalLine(session, role, "message.deleted", { kind: "message", id: messageId }, { kind: by.kind, id: by.id });
      if (!j.ok) return j;
      return ok({ id: messageId, deleted: true as const });
    });
  }

  /** A content-free journal line about the session (e.g. a reply that failed). */
  note(session: ChatSession, role: MessageRole | "system", kind: string): Promise<Result<JournalEntry>> {
    return this.#journalLine(session, role, kind);
  }

  #journalLine(session: ChatSession, role: MessageRole | "system", kind: string, ref?: JournalRef, actor?: JournalActor): Promise<Result<JournalEntry>> {
    const key = `${session.machine}/${session.agent}/${session.project}`;
    let j = this.#journals.get(key);
    if (!j) {
      j = new Journal({
        root: this.#o.root,
        device: session.machine,
        agent: session.agent,
        project: session.project,
        sessionId: session.id,
        validate: this.#o.validateJournal,
        ...(this.#o.now ? { now: this.#o.now } : {}),
      });
      this.#journals.set(key, j);
    }
    return j.append({ namespace: session.namespace, role: role === "owner" ? "owner" : role === "agent" ? "agent" : "system", kind, sessionId: session.id, ...(ref ? { ref } : {}), ...(actor ? { actor } : {}) });
  }

  #sessionDir(id: string): string {
    if (!ID.test(id)) throw new NovaNotFoundError("no session with that id");
    return join(this.#o.root, "sessions", id);
  }

  /**
   * Write to .tmp/<key>.<random>.tmp, fsync it, rename it over the target,
   * then fsync the target's folder. On any failure the temp file is removed
   * before the error is passed on. The temp name comes from `key` (ids Nova
   * made), never from the target's file name.
   */
  async #atomicWrite(target: string, text: string, key: string): Promise<void> {
    const tmpDir = join(this.#o.root, ".tmp");
    await mkdir(tmpDir, { recursive: true });
    const tmp = join(tmpDir, `${key}.${randomBytes(6).toString("hex")}.tmp`);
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
    await this.#syncDir(dirname(target));
  }

  /** fsync a folder, so a rename or removal in it is durable. Some file systems refuse it (EINVAL/EISDIR/EPERM); that is logged, not fatal. */
  async #syncDir(dir: string): Promise<void> {
    let fh: Awaited<ReturnType<typeof open>> | undefined;
    try {
      fh = await open(dir, "r");
      await fh.sync();
    } catch (e) {
      this.#log(`syncing a folder failed: ${errorCode(e)}`);
    } finally {
      await fh?.close().catch(() => {});
    }
  }

  /** Removes the temp files for a key; a failure is logged (codes only). */
  async #sweepTemp(key: string): Promise<void> {
    const dir = join(this.#o.root, ".tmp");
    const names = await readdir(dir).catch(() => [] as string[]);
    for (const name of names) {
      if (!name.startsWith(`${key}.`)) continue;
      await rm(join(dir, name), { force: true }).catch((e: unknown) => this.#log(`removing a temp file failed: ${errorCode(e)}`));
    }
  }

  #log(line: string): void {
    (this.#o.log ?? (() => {}))(`chat: ${line}`);
  }

  #locked<T>(fn: () => Promise<Result<T>>): Promise<Result<T>> {
    const run = this.#lock.then(fn).catch((e: unknown) => err(isNovaError(e) ? e : new NovaUnavailableError(`chat store failed: ${errorCode(e)}`)));
    this.#lock = run;
    return run;
  }

  #now(): Date {
    return (this.#o.now ?? (() => new Date()))();
  }
}

/** The temp-file key of a message: <session id>.<message id> (both ids Nova made). */
const messageKey = (sessionId: string, messageId: string) => `${sessionId}.${messageId}`;

/** A thrown error's code (ENOENT, EACCES, ...), or "error": never its message, which can hold a path. */
function errorCode(e: unknown): string {
  const code = e !== null && typeof e === "object" ? (e as { code?: unknown }).code : undefined;
  return typeof code === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(code) ? code : "error";
}
