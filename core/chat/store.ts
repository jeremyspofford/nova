// Chat sessions and messages on disk. Files are truth:
//
//   <chat root>/sessions/<session id>/session.json   the session (no message text)
//   <chat root>/sessions/<session id>/<message id>.md one file per message (message-file.ts)
//   <chat root>/.journal/<device>/<agent>/<project>/<yyyy-mm-dd>.jsonl
//                                                    append-only journal (#18), shard = the
//                                                    session's machine / seat agent / project
//   <chat root>/.tmp/                                temp files for atomic writes
//
// Every append writes the message file first (atomically), then a journal
// line { kind: "message.appended", ref: { kind: "message", id, path } }; no
// text ever goes in the journal (docs/adr/0001-journal-holds-no-content.md).
// Deleting a message removes its file and appends "message.deleted" with the
// id only, so the text is gone from the data root while the journal keeps a
// content-free trace.

import { randomBytes } from "node:crypto";
import { mkdir, open, readdir, readFile, rename, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { NovaInvalidInputError, NovaNotFoundError, NovaUnavailableError, isNovaError } from "@nova/contracts/errors/errors";
import { err, ok, type Result } from "@nova/contracts/errors/result";
import type { LlmUsage } from "@nova/contracts/ports/llm-provider.port";
import type { Actor, Namespace, Provenance } from "@nova/contracts/schemas/common";
import type { JournalEntry, JournalRef } from "@nova/contracts/schemas/journal-entry";
import { Journal, type JournalValidator } from "../memory/journal.ts";
import { parseMessage, serializeMessage } from "./message-file.ts";
import type { ChatMessageRecord, ChatSession, MessageRole } from "./types.ts";

const ID = /^[A-Za-z0-9_-]{1,128}$/;
/** Longest message text accepted. */
export const MAX_MESSAGE_CHARS = 200_000;

export interface ChatStoreOptions {
  root: string;
  validateJournal: JournalValidator;
  now?: () => Date;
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
      await this.#atomicWrite(join(this.#sessionDir(session.id), "session.json"), `${JSON.stringify(session, null, 2)}\n`);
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
      await this.#atomicWrite(join(this.#o.root, path), serializeMessage(onDisk));
      const j = await this.#journalLine(session, input.role, "message.appended", { kind: "message", id, path });
      if (!j.ok) {
        // The line could not be written: take the file back so no message exists without its journal line.
        await rm(join(this.#o.root, path), { force: true });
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
      const text = await readFile(join(dir, n), "utf8").catch(() => undefined);
      if (text === undefined) continue; // deleted meanwhile
      const p = parseMessage(text, `sessions/${session.id}/${n}`);
      if (p.ok && p.message.sessionId === session.id && p.message.id === n.slice(0, -3)) out.push(p.message);
    }
    return ok(out.sort((a, b) => (a.createdAt === b.createdAt ? (a.id < b.id ? -1 : 1) : a.createdAt < b.createdAt ? -1 : 1)));
  }

  /** Real deletion: the message's file is removed; the journal records the deletion by id only. */
  deleteMessage(session: ChatSession, messageId: string): Promise<Result<{ id: string; deleted: true }>> {
    return this.#locked(async () => {
      if (!ID.test(messageId)) return err(new NovaNotFoundError(`no message with id "${messageId}"`));
      const file = join(this.#sessionDir(session.id), `${messageId}.md`);
      const text = await readFile(file, "utf8").catch(() => undefined);
      if (text === undefined) return err(new NovaNotFoundError(`no message with id "${messageId}" in this session`));
      await rm(file);
      const j = await this.#journalLine(session, "owner", "message.deleted", { kind: "message", id: messageId });
      if (!j.ok) return j;
      return ok({ id: messageId, deleted: true as const });
    });
  }

  /** A content-free journal line about the session (e.g. a reply that failed). */
  note(session: ChatSession, role: MessageRole | "system", kind: string): Promise<Result<JournalEntry>> {
    return this.#journalLine(session, role, kind);
  }

  #journalLine(session: ChatSession, role: MessageRole | "system", kind: string, ref?: JournalRef): Promise<Result<JournalEntry>> {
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
    return j.append({ namespace: session.namespace, role: role === "owner" ? "owner" : role === "agent" ? "agent" : "system", kind, sessionId: session.id, ...(ref ? { ref } : {}) });
  }

  #sessionDir(id: string): string {
    if (!ID.test(id)) throw new NovaNotFoundError(`no session with id "${id}"`);
    return join(this.#o.root, "sessions", id);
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
    const run = this.#lock.then(fn).catch((e: unknown) => err(isNovaError(e) ? e : new NovaUnavailableError(`chat store failed: ${e instanceof Error ? e.message : String(e)}`)));
    this.#lock = run;
    return run;
  }

  #now(): Date {
    return (this.#o.now ?? (() => new Date()))();
  }
}
