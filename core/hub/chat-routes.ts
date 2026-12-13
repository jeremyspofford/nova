// The hub's chat and seat routes. Behind request auth like every route;
// sessions are scoped to the signed-in principal's namespaces (a session
// outside them does not exist for the caller).
//
//   GET    /api/seats[?task=chat&namespace=&machine=&seat=]
//            the seats with their availability and whether something serves them
//            (connected); the owner sees every seat, any other principal only the
//            seats usable in its namespaces (a cloud seat is not usable in a
//            local-only namespace). With namespace: the picker's choice for that
//            task, with its reason. The picker is given only the seats the caller
//            can see, so no reason or list names another. task, machine and seat
//            must be identifiers (400 otherwise, the value not echoed); a value
//            that matches no seat the caller can see is never named back
//   GET    /api/sessions                         { sessions, unreadable, unreadableIds? }: sessions, newest
//                                                first; `unreadable` counts the session.json files that
//                                                could not be served (in the caller's namespaces; one whose
//                                                namespace is unknown counts for the owner only), and the
//                                                owner also gets their ids. A reader who cannot see a
//                                                session's seat gets no seat fields (seatHidden: true)
//   POST   /api/sessions                         body { namespace, project, machine?, seat?, task?, startId? }
//                                                -> 201 { session, pick }. startId: the client's own id
//                                                for this Start (as sendId below); a repeat gets
//                                                the session the first one made
//   GET    /api/sessions/:id                     one session (its seatReason as the caller may see it:
//                                                a reason naming a seat the caller cannot see is
//                                                replaced by a neutral one)
//   GET    /api/sessions/:id/messages            its messages, oldest first (seat, model and machine
//                                                fields left out for a reader who cannot see the seat).
//                                                An owner message without a stored reply says what
//                                                became of it: reply { state: "running", unheard? }
//                                                (unheard, to its sender: nobody is connected to it,
//                                                so a new message of theirs here ends it),
//                                                { state: "none", error? } (why, while the hub
//                                                remembers, for its sender and the owner),
//                                                { state: "stopped" } (someone stopped it; until the
//                                                hub restarts) or { state: "deleted" } (the reply was
//                                                deleted)
//   POST   /api/sessions/:id/messages            body { text, sendId? }; the owner's message is stored,
//                                                then the reply streams as server-sent events (with
//                                                keep-alive comments while it is quiet):
//                                                  owner-message, seat-changed?, seat, context, text*,
//                                                  then reply | error (always exactly one of them)
//                                                sendId: the client's own id for this Send (16-64 of
//                                                A-Za-z0-9_-). A repeat with the same id is never stored
//                                                or run twice: it joins the running reply, or gets the
//                                                stored one; 409 for other text under the id, or when the
//                                                message was deleted since. Messages in the list carry it
//                                                back, to whoever sent them only
//                                                An error that is no failure but a stop (below) says
//                                                stopped: true beside it
//   POST   /api/sessions/:id/messages/:mid/stop  stops the reply being written to that message, at its
//                                                source, and waits for it to have ended (5 s at most);
//                                                no body; the same principals as posting, but a paired
//                                                machine only for a message it sent (403 otherwise)
//                                                -> { state }: "stopped" (nothing of it is stored; also
//                                                when asked again), "finished" (it was stored whole
//                                                first), "none" (no reply was being written) or
//                                                "stopping" (told to, not ended yet)
//   DELETE /api/sessions/:id/messages/:mid       real deletion of one message; the same principals
//                                                as posting (a "user" principal is 403, like memory
//                                                DELETE); the journal records who deleted, by id
//
// Errors before the stream starts (bad input, unknown session, outside the
// namespaces) are JSON with an HTTP status, like every hub route. Once the
// owner's message is stored the status is 200 and a failure arrives as the
// stream's final "error" event, carrying the same error wire form.

import type { IncomingMessage, ServerResponse } from "node:http";
import { NovaInvalidInputError, NovaPermissionDeniedError, NovaUnavailableError } from "@nova/contracts/errors/errors";
import type { Principal } from "@nova/contracts/ports/request-auth.port";
import { SEND_ID, type ChatEventView, type ChatService } from "../chat/service.ts";
import type { SeatViewer } from "../seats/seat.ts";
import type { ChatStore } from "../chat/store.ts";
import type { ChatMessageRecord } from "../chat/types.ts";
import type { SeatRegistry } from "../seats/registry.ts";
import { actorOf, readJson, send, sendError } from "./http.ts";

export interface ChatRoutesOptions {
  chat: ChatService;
  store: ChatStore;
  seats: SeatRegistry;
  maxBodyBytes: number;
  /** Interval of keep-alive comments in a reply stream. Default 15 s. */
  keepAliveMs?: number;
  log: (line: string) => void;
  /** Called after a message was deleted (backups back up soon after). */
  onDeleted?: () => void;
}

const NAMESPACE = /^[a-z0-9]+(-[a-z0-9]+)*(\/[a-z0-9]+(-[a-z0-9]+)*)*$/;
const IDENTIFIER = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const inScope = (ns: string, scope: readonly string[]) => scope.some((a) => ns === a || ns.startsWith(`${a}/`));

function object(body: unknown, allowed: string[]): Record<string, unknown> {
  if (body === null || typeof body !== "object" || Array.isArray(body)) throw new NovaInvalidInputError("body must be a JSON object");
  const o = body as Record<string, unknown>;
  const unknown = Object.keys(o).filter((k) => !allowed.includes(k));
  if (unknown.length > 0) throw new NovaInvalidInputError("unknown fields", unknown.map((k) => ({ path: `/${k}`, message: "is not allowed" })));
  return o;
}

const viewerOf = (p: Principal): SeatViewer => ({ owner: p.kind === "owner", namespaces: p.namespaces });

export function seatsRoute(res: ServerResponse, url: URL, principal: Principal, o: ChatRoutesOptions): void {
  const q = url.searchParams;
  const viewer = viewerOf(principal);
  // The owner sees every seat; any other principal only those usable in at least one of its namespaces.
  const shown = o.seats.status().filter((s) => o.seats.canSee(viewer, s.seat));
  const ids = new Set(shown.map((s) => s.seat.id));
  const seats = shown.map((s) => ({ ...s.seat, availability: s.availability, isDefault: s.isDefault, connected: s.connected, busy: s.busy }));
  const defaultSeat = o.seats.defaultSeatId !== undefined && ids.has(o.seats.defaultSeatId) ? o.seats.defaultSeatId : null;
  const namespace = q.get("namespace");
  if (namespace === null) return send(res, 200, { defaultSeat, seats, pick: null, note: "add ?namespace= (and optionally task, machine, seat) to see which seat Nova would pick and why" });
  if (!NAMESPACE.test(namespace)) return sendError(res, new NovaInvalidInputError("namespace is not a namespace, e.g. personal or client/acme"));
  if (!inScope(namespace, principal.namespaces)) return sendError(res, new NovaPermissionDeniedError(`namespace "${namespace}" is outside what you may reach`, { reason: "namespace", namespace }));
  const issues = ["task", "machine", "seat"].filter((k) => q.has(k) && !IDENTIFIER.test(q.get(k) ?? "")).map((k) => ({ path: `/${k}`, message: "must be an identifier" }));
  if (issues.length > 0) return sendError(res, new NovaInvalidInputError("the query is not valid", issues));
  const machine = q.get("machine");
  const override = q.get("seat");
  const pick = o.seats.pick({
    task: { kind: q.get("task") ?? "chat", pace: "interactive" },
    namespace,
    viewer,
    ...(machine ? { machine } : {}),
    ...(override ? { override } : {}),
  });
  send(res, 200, {
    defaultSeat,
    seats,
    pick: { seatId: pick.chosen?.id ?? null, reason: pick.reason, considered: pick.considered, ...(pick.override ? { override: pick.override } : {}), localOnly: o.seats.isLocalOnly(namespace) },
  });
}

export async function sessionsRoute(req: IncomingMessage, res: ServerResponse, rest: string[], method: string, principal: Principal, o: ChatRoutesOptions): Promise<void> {
  const scope = principal.namespaces;
  const viewer = viewerOf(principal);
  try {
    if (rest.length === 0 && method === "GET") {
      // A session.json that could not be served is counted, never a silent gap: the owner sees which; anyone else only how many in its namespaces.
      const bad = o.store.unreadableSessions().filter((u) => viewer.owner || (u.namespace !== undefined && inScope(u.namespace, scope)));
      return send(res, 200, {
        sessions: o.store.listSessions(scope).map((s) => o.chat.present(s, viewer)),
        unreadable: bad.length,
        ...(viewer.owner ? { unreadableIds: bad.map((u) => u.id) } : {}),
      });
    }
    if (rest.length === 0 && method === "POST") {
      const actor = actorOf(principal);
      const b = object(await readJson(req, o.maxBodyBytes), ["namespace", "project", "machine", "seat", "task", "startId"]);
      const issues: { path: string; message: string }[] = [];
      if (typeof b["namespace"] !== "string" || !NAMESPACE.test(b["namespace"])) issues.push({ path: "/namespace", message: "must be a namespace, e.g. personal" });
      if (typeof b["project"] !== "string" || !IDENTIFIER.test(b["project"])) issues.push({ path: "/project", message: 'must be an identifier, e.g. "general"' });
      for (const k of ["machine", "seat", "task"]) if (b[k] !== undefined && (typeof b[k] !== "string" || !IDENTIFIER.test(b[k] as string))) issues.push({ path: `/${k}`, message: "must be an identifier" });
      if (b["startId"] !== undefined && (typeof b["startId"] !== "string" || !SEND_ID.test(b["startId"]))) issues.push({ path: "/startId", message: "must be 16 to 64 letters, digits, - or _" });
      if (issues.length > 0) return sendError(res, new NovaInvalidInputError("the session request is not valid", issues));
      const r = await o.chat.createSession(scope, actor, {
        namespace: b["namespace"] as string,
        project: b["project"] as string,
        ...(b["machine"] !== undefined ? { machine: b["machine"] as string } : {}),
        ...(b["seat"] !== undefined ? { seat: b["seat"] as string } : {}),
        ...(b["task"] !== undefined ? { task: b["task"] as string } : {}),
        ...(b["startId"] !== undefined ? { startId: b["startId"] as string } : {}),
      });
      if (!r.ok) return sendError(res, r.error);
      o.log(`${principal.id} started session ${r.value.session.id} on ${r.value.session.seatId} in ${r.value.session.namespace}`);
      const p = r.value.pick;
      return send(res, 201, { session: o.chat.present(r.value.session, viewer), pick: { seatId: p.chosen?.id ?? null, reason: p.reason, considered: p.considered, ...(p.override ? { override: p.override } : {}) } });
    }
    const id = rest[0]!;
    const s = o.store.getSession(scope, id);
    if (!s.ok) return sendError(res, s.error);
    if (rest.length === 1 && method === "GET") return send(res, 200, o.chat.present(s.value, viewer));
    if (rest.length === 2 && rest[1] === "messages" && method === "GET") {
      const running = o.chat.sendsRunning();
      const r = await o.store.listMessages(s.value);
      if (!r.ok) return sendError(res, r.error);
      const states = o.chat.replyStates(r.value, running, principal, await o.store.repliesDeleted(s.value));
      return send(res, 200, {
        messages: r.value.map((m) => {
          const st = states.get(m.id);
          const reply = st?.state === "none" ? { state: st.state, ...(st.error ? { error: st.error.toWire() } : {}) } : st;
          return { ...o.chat.presentMessage(s.value, ownSendId(m, principal), viewer), ...(reply ? { reply } : {}) };
        }),
      });
    }
    if (rest.length === 2 && rest[1] === "messages" && method === "POST") {
      const actor = actorOf(principal);
      const b = object(await readJson(req, o.maxBodyBytes), ["text", "sendId"]);
      const ac = new AbortController();
      res.on("close", () => {
        if (!res.writableFinished) ac.abort();
      });
      const r = await o.chat.post(scope, actor, id, b["text"], ac.signal, b["sendId"]);
      if (!r.ok) return sendError(res, r.error);
      res.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-store",
        connection: "keep-alive",
        "x-content-type-options": "nosniff",
      });
      // The headers are sent: whatever happens now, the stream ends with exactly one final event.
      // (ChatService already guarantees that; this is the backstop for a throw outside it.)
      let ended = false;
      const ping = setInterval(() => res.write(": keep-alive\n\n"), o.keepAliveMs ?? 15_000);
      res.on("close", () => clearInterval(ping));
      try {
        for await (const e of r.value) {
          writeEvent(res, o.chat.presentEvent(s.value, e, viewer));
          if (e.type === "reply" || e.type === "error") ended = true;
        }
      } catch {
        // Logged by nothing but its fact: an error's message can hold a path or text.
        o.log(`${principal.id}: the reply stream in session ${id} failed unexpectedly`);
      } finally {
        clearInterval(ping);
        if (!ended) writeEvent(res, { type: "error", error: new NovaUnavailableError("The reply failed unexpectedly. Your message is saved.") });
        res.end();
      }
      return;
    }
    if (rest.length === 4 && rest[1] === "messages" && rest[3] === "stop" && method === "POST") {
      const actor = actorOf(principal); // the same principals as posting
      if (actor.kind !== "owner") {
        // A paired machine gains none of the owner's powers (spec 13): it stops only a reply to a message it sent itself.
        // The owner, and the owner's paired phone (signed in as the owner), stop any.
        const l = await o.store.listMessages(s.value);
        if (!l.ok) return sendError(res, l.error);
        // Its sender: from the list, or, for a message deleted while its reply is written, from the reply itself.
        const author = l.value.find((x) => x.id === rest[2])?.provenance.author ?? o.chat.answeringAuthor(s.value, rest[2]!);
        if (!author || !(author.kind === actor.kind && author.id === actor.id)) {
          return sendError(res, new NovaPermissionDeniedError("only the owner, or whoever sent that message, can stop its reply", { reason: "permission" }), 403);
        }
      }
      const r = await o.chat.stopReply(s.value, rest[2]!);
      if (r.ok && r.value.state !== "none") o.log(`${principal.id} asked to stop the reply to message ${rest[2]} in session ${id}: ${r.value.state}`);
      return r.ok ? send(res, 200, r.value) : sendError(res, r.error);
    }
    if (rest.length === 3 && rest[1] === "messages" && method === "DELETE") {
      const actor = actorOf(principal); // the same principals as posting; a "user" is refused (403) before anything is removed
      const r = await o.store.deleteMessage(s.value, rest[2]!, actor);
      if (r.ok) {
        o.log(`${principal.id} deleted message ${rest[2]} in session ${id}`);
        o.onDeleted?.();
      }
      return r.ok ? send(res, 200, r.value) : sendError(res, r.error);
    }
    send(res, 404, { error: { code: "not-found", message: `no route for ${method} /api/sessions/${rest.join("/")}`, retryable: false } });
  } catch (e) {
    if (e instanceof NovaInvalidInputError) return sendError(res, e);
    throw e;
  }
}

/** The message as this principal may read it: a Send's id is its sender's own. */
function ownSendId(m: ChatMessageRecord, p: Principal): ChatMessageRecord {
  if (m.sendId === undefined || (m.provenance.author.kind === p.kind && m.provenance.author.id === p.id)) return m;
  const { sendId: _s, ...rest } = m;
  return rest;
}

function writeEvent(res: ServerResponse, e: ChatEventView): void {
  const data = e.type === "error" ? { error: e.error.toWire(), ...(e.stopped ? { stopped: true } : {}) } : (({ type: _t, ...rest }) => rest)(e);
  res.write(`event: ${e.type}\ndata: ${JSON.stringify(data)}\n\n`);
}
