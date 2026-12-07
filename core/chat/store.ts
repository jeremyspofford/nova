// Chat sessions and messages on disk. Files are truth:
//
//   <chat root>/sessions/<session id>/session.json   the session (no message text)
//   <chat root>/sessions/<session id>/<message id>.md one file per message (message-file.ts)
//   <chat root>/sessions/<session id>/.sends/<sha256>  an empty file per Send that carried a sendId: that
//                                                    Send was stored once (the hash is of who sent it and the
//                                                    id). It outlives the message, so a late repeat of a Send
//                                                    whose message was deleted never brings it back
//   <chat root>/sessions/<session id>/.replies-deleted/<message id>  an empty file per owner message whose
//                                                    reply was deleted: it had one. Goes with that message
//   <chat root>/.journal/<device>/<agent>/<project>/<yyyy-mm-dd>.jsonl
//                                                    append-only journal (#18), shard = the
//                                                    session's machine / seat agent / project
//   <chat root>/.tmp/<key>.<random>.tmp              temp files for atomic writes, named by a
//                                                    key (the session id, or <session id>.<message id>),
//                                                    never by a file name; emptied at open
//
// No text ever goes in the journal (docs/adr/0001-journal-holds-no-content.md).
//
// Write order (so a failure never leaves a half-done operation answered
// wrongly; "the journal" below is the content-free line):
// - Creating a session, appending a message: the journal line first, then
//   the file. If the line fails, nothing is written and the error is
//   answered. If the file then fails, the error is answered and the line
//   points at a file that does not exist, which reads as "gone" (ADR 0001:
//   a ref whose file is gone means deleted). Nothing is ever answered as an
//   error after its file landed.
//   A message with a sendId: its .sends file first, removed again if the
//   message could not be written. A crash in between leaves a Send that reads
//   as deleted: the client is told so and sends again under a new id.
// - Deleting a message: the file is removed first (the deletion is what must
//   happen), then the "message.deleted" line with who deleted it, tried up to
//   three times. A line that still fails is logged (codes only) and the
//   delete answers ok: it took effect.
// - Updating a session (it moved seat, or became local-only): session.json is
//   the truth and is written first; the line follows, tried up to three
//   times, and a line that still fails is logged.
//
// Reading:
// - At open, every session.json is checked against the session shape; one
//   that does not fit is logged (by session id and a code) and not served,
//   so one bad file never breaks the list. It is still counted
//   (unreadableSessions(), with the namespace the file names when it names
//   a valid one), so the list can say it has a gap: the owner is told the
//   ids, another caller only how many fall in its namespaces.
// - Listing a session's messages skips a file removed while the list was
//   being read (ENOENT: deleted meanwhile). Any other read error, a folder
//   that cannot be listed, or a file that is not a message of this session
//   fails the whole list with a code (NovaUnavailableError): a list with a
//   silent gap in it would look complete, and a reply would be built on it.
//
// Journal roles: a line about something a principal did (a session made, a
// message posted or deleted) carries that principal's role (owner, agent,
// or system for a device or service) and, when its id fits the journal, the
// actor itself. A seat's reply is the agent's. A session update (a move, the
// local-only mark) is the system's.
//
// Every write is atomic: a temp file in .tmp/ is written and fsynced, renamed
// over the target, then the target's folder is fsynced so the rename itself
// survives a crash. A failed write removes its temp file; open() empties
// .tmp/ (a temp file left by a crash can hold a message's text); deleting a
// message removes any temp file for it. Errors and log lines carry error
// codes only, never a path or a message's text.

import { createHash, randomBytes } from "node:crypto";
import { mkdir, open, readdir, readFile, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { NovaConflictError, NovaInvalidInputError, NovaNotFoundError, NovaUnavailableError, isNovaError } from "@nova/contracts/errors/errors";
import { err, ok, type Result } from "@nova/contracts/errors/result";
import type { LlmUsage } from "@nova/contracts/ports/llm-provider.port";
import type { Actor, Namespace, Provenance } from "@nova/contracts/schemas/common";
import type { JournalActor, JournalEntry, JournalRef } from "@nova/contracts/schemas/journal-entry";
import { Journal, type JournalValidator } from "../memory/journal.ts";
import { parseMessage, serializeMessage } from "./message-file.ts";
import type { ChatMessageRecord, ChatSession, MessageRole } from "./types.ts";

/** A repeat of a Send whose message is no longer there. */
export const SEND_GONE = "This message was sent before and is no longer in the session (it was deleted), so this copy was not saved. Send it again to add it as a new message.";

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
  seatLocation?: "local" | "cloud";
  usage?: LlmUsage;
  cutShort?: true;
  /** The client's id for this Send: stored at most once per session and author. */
  sendId?: string;
  inReplyTo?: string;
}

const newId = (prefix: string, now: Date) => `${prefix}-${now.getTime().toString(36)}-${randomBytes(4).toString("hex")}`;

const inScope = (ns: Namespace, scope: readonly Namespace[]) => scope.some((a) => ns === a || ns.startsWith(`${a}/`));

/** The journal role of whoever acted: the owner, an agent, or the system (a device or a service). */
const roleOf = (a: Actor): "owner" | "agent" | "system" => (a.kind === "owner" ? "owner" : a.kind === "agent" ? "agent" : "system");
/** The actor as the journal records it, when its id fits the journal. */
const journalActor = (a: Actor): JournalActor | undefined => (ACTOR_ID.test(a.id) ? { kind: a.kind, id: a.id } : undefined);

/** A session.json that is not served: its id, and the namespace the file names when it names a valid one. */
export interface UnreadableSession {
  id: string;
  namespace?: Namespace;
}

export class ChatStore {
  readonly #o: ChatStoreOptions;
  readonly #journals = new Map<string, Journal>();
  readonly #sessions = new Map<string, ChatSession>();
  readonly #unreadable = new Map<string, Namespace | undefined>();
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
      let raw: string;
      try {
        raw = await readFile(join(dir, id, "session.json"), "utf8");
      } catch (e) {
        // A folder without its session.json (a create that failed part-way) is not a session; anything else is reported.
        if (errorCode(e) !== "ENOENT") {
          store.#log(`session ${id}: session.json could not be read (${errorCode(e)}); not served`);
          store.#unreadable.set(id, undefined);
        }
        continue;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        store.#log(`session ${id}: session.json is not valid JSON (invalid-json); not served`);
        store.#unreadable.set(id, undefined);
        continue;
      }
      const problem = sessionProblem(parsed, id);
      // A broken session file is left alone, not served: the list never fails on it.
      if (problem !== undefined) {
        store.#log(`session ${id}: session.json is not a valid session (${problem}); not served`);
        const ns = parsed !== null && typeof parsed === "object" ? (parsed as Record<string, unknown>)["namespace"] : undefined;
        store.#unreadable.set(id, typeof ns === "string" && NAMESPACE.test(ns) ? ns : undefined);
      } else store.#sessions.set(id, parsed as ChatSession);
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
      const problem = sessionProblem(session, session.id);
      if (problem !== undefined) return err(new NovaInvalidInputError(`the session is not valid (${problem})`));
      // Journal line first, then the file (see "Write order").
      const j = await this.#journalLine(session, roleOf(input.createdBy), "session.created", undefined, journalActor(input.createdBy));
      if (!j.ok) return j;
      await this.#atomicWrite(join(this.#sessionDir(session.id), "session.json"), `${JSON.stringify(session, null, 2)}\n`, session.id);
      this.#sessions.set(session.id, session);
      return ok(structuredClone(session));
    });
  }

  /**
   * Changes a session's seat or marks it local-only. session.json first (the
   * truth), then the journal line `kind`, retried; a line that still fails is
   * logged and the update stands.
   */
  updateSession(session: ChatSession, patch: Partial<Pick<ChatSession, "machine" | "seatId" | "agent" | "account" | "seatReason" | "consideredSeats" | "seatLocation" | "localOnly">>, kind: string): Promise<Result<ChatSession>> {
    return this.#locked(async () => {
      const current = this.#sessions.get(session.id);
      if (!current) return err(new NovaNotFoundError("no session with that id"));
      const next: ChatSession = { ...current, ...patch, localOnly: current.localOnly || patch.localOnly === true };
      const problem = sessionProblem(next, next.id);
      if (problem !== undefined) return err(new NovaInvalidInputError(`the session is not valid (${problem})`));
      await this.#atomicWrite(join(this.#sessionDir(next.id), "session.json"), `${JSON.stringify(next, null, 2)}\n`, next.id);
      this.#sessions.set(next.id, next);
      await this.#journalRetried(next, "system", kind);
      return ok(structuredClone(next));
    });
  }

  /** Sessions in the scope, newest first. */
  listSessions(scope: readonly Namespace[]): ChatSession[] {
    return [...this.#sessions.values()].filter((s) => inScope(s.namespace, scope)).sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1)).map((s) => structuredClone(s));
  }

  /** The session.json files found at open that are not served (see "Reading"). */
  unreadableSessions(): UnreadableSession[] {
    return [...this.#unreadable].map(([id, namespace]) => ({ id, ...(namespace !== undefined ? { namespace } : {}) })).sort((a, b) => (a.id < b.id ? -1 : 1));
  }

  /**
   * A session outside the scope does not exist for the caller. The error
   * names the id asked for only when it is a valid session id: anything else
   * the caller sent is never echoed.
   */
  getSession(scope: readonly Namespace[], id: string): Result<ChatSession> {
    const s = this.#sessions.get(id);
    if (!s || !inScope(s.namespace, scope)) return err(new NovaNotFoundError(ID.test(id) ? `no session with id "${id}" (unknown-session)` : "no session with that id (unknown-session)"));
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
        ...(input.seatLocation !== undefined ? { seatLocation: input.seatLocation } : {}),
        ...(input.usage !== undefined ? { usage: input.usage } : {}),
        ...(input.cutShort ? { cutShort: true as const } : {}),
        ...(input.sendId !== undefined ? { sendId: input.sendId } : {}),
        ...(input.inReplyTo !== undefined ? { inReplyTo: input.inReplyTo } : {}),
        path,
      };
      const { path: _p, ...onDisk } = message;
      const claim = input.sendId !== undefined ? await this.#claim(session, input.author, input.sendId) : undefined;
      let stored = false;
      try {
        // Journal line first, then the file (see "Write order"): no message ever exists without its line.
        const j = await this.#journalLine(session, roleOf(input.author), "message.appended", { kind: "message", id, path }, journalActor(input.author));
        if (!j.ok) return j;
        await this.#atomicWrite(join(this.#o.root, path), serializeMessage(onDisk), messageKey(session.id, id));
        stored = true;
        return ok(message);
      } finally {
        if (!stored && claim !== undefined) await rm(claim, { force: true }).catch((e: unknown) => this.#log(`removing a send's mark after a failed write failed: ${errorCode(e)}`));
      }
    });
  }

  /** Marks this Send as stored (see ".sends" above). Already marked, with no message left: the message was deleted. */
  async #claim(session: ChatSession, author: Actor, sendId: string): Promise<string> {
    const dir = join(this.#sessionDir(session.id), ".sends");
    const file = join(dir, createHash("sha256").update(JSON.stringify([author.kind, author.id, sendId])).digest("hex"));
    await mkdir(dir, { recursive: true });
    try {
      await (await open(file, "wx", 0o600)).close();
    } catch (e) {
      if (errorCode(e) === "EEXIST") throw new NovaConflictError(SEND_GONE);
      throw e;
    }
    await this.#syncDir(dir);
    return file;
  }

  /** The session's messages, oldest first. */
  async listMessages(session: ChatSession): Promise<Result<ChatMessageRecord[]>> {
    const dir = this.#sessionDir(session.id);
    let all: string[];
    try {
      all = await readdir(dir);
    } catch (e) {
      return err(new NovaUnavailableError(`this session's folder could not be read (${errorCode(e)}); the list is not shown with a gap in it`));
    }
    const names = all.filter((n) => n.endsWith(".md") && ID.test(n.slice(0, -3)));
    const out: ChatMessageRecord[] = [];
    for (const n of names) {
      let text: string;
      try {
        text = await readFile(join(dir, n), "utf8");
      } catch (e) {
        if (errorCode(e) === "ENOENT") continue; // deleted meanwhile
        return err(new NovaUnavailableError(`a message in this session could not be read (${errorCode(e)}); the list is not shown with a gap in it`));
      }
      const id = n.slice(0, -3); // matches ID: safe to name
      const p = parseMessage(text, `sessions/${session.id}/${n}`);
      if (!p.ok) return err(new NovaUnavailableError(`message ${id} in this session is not a message file Nova can read (invalid-message); the list is not shown with a gap in it`));
      if (p.message.sessionId !== session.id || p.message.id !== id) {
        return err(new NovaUnavailableError(`message ${id} in this session names another session or id (mismatch); the list is not shown with a gap in it`));
      }
      out.push(p.message);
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
      const text = await readFile(file, "utf8").catch((e: NodeJS.ErrnoException) => (e.code === "ENOENT" ? undefined : Promise.reject(e)));
      if (text === undefined) return err(new NovaNotFoundError(`no message with id "${messageId}" in this session`));
      // Marked before the file goes, the reply being there until then: a crash in between says nothing untrue.
      const m = parseMessage(text, `sessions/${session.id}/${messageId}.md`);
      if (m.ok) await markReplyDeleted(dir, m.message).catch((e: unknown) => this.#log(`marking a message's reply as deleted failed: ${errorCode(e)}`));
      // The file goes first (see "Write order"): once it is gone the delete took effect and is answered ok.
      await rm(file);
      await this.#syncDir(dir);
      // A temp copy of the message (a write that failed and could not clean up) goes too.
      await this.#sweepTemp(messageKey(session.id, messageId));
      await rm(join(dir, REPLIES_DELETED, messageId), { force: true }).catch((e: unknown) => this.#log(`removing a deleted message's mark failed: ${errorCode(e)}`));
      await this.#journalRetried(session, roleOf(by), "message.deleted", { kind: "message", id: messageId }, { kind: by.kind, id: by.id });
      return ok({ id: messageId, deleted: true as const });
    });
  }

  /** The ids of the owner messages whose reply was deleted. */
  async repliesDeleted(session: ChatSession): Promise<ReadonlySet<string>> {
    const names = await readdir(join(this.#sessionDir(session.id), REPLIES_DELETED)).catch((e: unknown) => {
      if (errorCode(e) !== "ENOENT") this.#log(`reading which replies were deleted failed: ${errorCode(e)}`);
      return [] as string[];
    });
    return new Set(names);
  }

  /** A content-free journal line about the session (e.g. a reply that failed). */
  note(session: ChatSession, role: MessageRole | "system", kind: string): Promise<Result<JournalEntry>> {
    return this.#journalLine(session, role, kind);
  }

  /** A journal line for something that already took effect: tried up to three times, then logged (codes only). */
  async #journalRetried(session: ChatSession, role: MessageRole | "system", kind: string, ref?: JournalRef, actor?: JournalActor): Promise<void> {
    let code = "error";
    for (let i = 0; i < 3; i++) {
      const j = await this.#journalLine(session, role, kind, ref, actor).catch((e: unknown) => err(new NovaUnavailableError(errorCode(e))));
      if (j.ok) return;
      code = j.error.code;
    }
    this.#log(`session ${session.id}: the journal line ${kind} could not be written (${code}); what it records took effect`);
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

const REPLIES_DELETED = ".replies-deleted";

/** A message about to be deleted from this session's folder: if it is a reply, the one it answered had one. */
export async function markReplyDeleted(dir: string, m: Pick<ChatMessageRecord, "inReplyTo">): Promise<void> {
  if (m.inReplyTo === undefined || !ID.test(m.inReplyTo)) return;
  await mkdir(join(dir, REPLIES_DELETED), { recursive: true });
  await (await open(join(dir, REPLIES_DELETED, m.inReplyTo), "a", 0o600)).close();
}

const NAMESPACE = /^[a-z0-9]+(-[a-z0-9]+)*(\/[a-z0-9]+(-[a-z0-9]+)*)*$/;
const IDENTIFIER = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const SESSION_KEYS = ["id", "namespace", "project", "machine", "task", "pinnedMachine", "seatId", "agent", "account", "createdAt", "createdBy", "seatReason", "consideredSeats", "seatLocation", "localOnly"];

/**
 * Why a value is not a ChatSession with this id, as a short code-like
 * phrase naming the field (never its value), or undefined when it is one.
 */
export function sessionProblem(v: unknown, id: string): string | undefined {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return "not-an-object";
  const o = v as Record<string, unknown>;
  for (const k of Object.keys(o)) if (!SESSION_KEYS.includes(k)) return "unknown-field";
  if (o["id"] !== id) return "id";
  if (typeof o["namespace"] !== "string" || !NAMESPACE.test(o["namespace"])) return "namespace";
  for (const k of ["project", "machine", "task", "seatId", "agent"]) if (typeof o[k] !== "string" || !IDENTIFIER.test(o[k] as string)) return k;
  if (o["pinnedMachine"] !== undefined && (typeof o["pinnedMachine"] !== "string" || !IDENTIFIER.test(o["pinnedMachine"]))) return "pinnedMachine";
  if (typeof o["account"] !== "string" || o["account"] === "" || o["account"].length > 200) return "account";
  if (typeof o["createdAt"] !== "string" || Number.isNaN(new Date(o["createdAt"]).getTime())) return "createdAt";
  const by = o["createdBy"] as Record<string, unknown> | null;
  if (by === null || typeof by !== "object" || Array.isArray(by) || !["owner", "agent", "service", "device"].includes(by["kind"] as string) || typeof by["id"] !== "string" || by["id"] === "") return "createdBy";
  if (typeof o["seatReason"] !== "string" || o["seatReason"].length > 8000) return "seatReason";
  if (!Array.isArray(o["consideredSeats"]) || !o["consideredSeats"].every((x) => typeof x === "string" && IDENTIFIER.test(x))) return "consideredSeats";
  if (o["seatLocation"] !== "local" && o["seatLocation"] !== "cloud") return "seatLocation";
  if (typeof o["localOnly"] !== "boolean") return "localOnly";
  return undefined;
}

/** The temp-file key of a message: <session id>.<message id> (both ids Nova made). */
const messageKey = (sessionId: string, messageId: string) => `${sessionId}.${messageId}`;

/** A thrown error's code (ENOENT, EACCES, ...), or "error": never its message, which can hold a path. */
function errorCode(e: unknown): string {
  const code = e !== null && typeof e === "object" ? (e as { code?: unknown }).code : undefined;
  return typeof code === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(code) ? code : "error";
}
