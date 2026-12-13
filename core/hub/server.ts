// The hub's HTTP API (node:http). Every request is authenticated through the
// request-auth port first; default deny (the console's own files, which hold
// nothing of the owner's, are the one exception). Routes:
//
//   GET  /health                       hub + component + per-service health summary
//   GET  /api/services                 every installed service (ServiceRecord[])
//   GET  /api/services/:id             one service
//   POST /api/services                 install; body: a service manifest
//   POST /api/services/:id/update      update; body: the new version's manifest
//   POST /api/services/:id/rollback    one-click rollback to the previous version
//   GET  /api/events[?types=a.b,c.*]   server-sent events from the event bus,
//                                      limited to the caller's namespaces
//   GET  /api/agents[?status=a,b]      background agent runs (RunView[]) in the caller's namespaces
//   GET  /api/agents/:id               one run
//   POST /api/agents/:id/pause         owner pause (subagents too)
//   POST /api/agents/:id/resume        undo an owner pause
//   POST /api/agents/:id/stop          cancel (subagents too)
//   POST /api/agents/:id/answer        answer a parked run; body { "answer": "..." }
//   GET    /api/memory[?namespace=&limit=&offset=]   memory records, newest first (no bodies)
//   GET    /api/memory/search?q=[&namespace=&limit=] search, with snippets and provenance
//   POST   /api/memory/scan                          pick up files edited by hand; report broken ones
//   GET    /api/memory/:id[?namespace=]              one record (namespace: exactly that one, when
//                                                    the id is in more than one; ids are per namespace)
//   POST   /api/memory                               write; body { namespace, body, title?, tags?,
//                                                    id? (update), observedAt?, expectedContentSha256? };
//                                                    provenance is stamped by the hub (stampProvenance).
//                                                    An update keeps the record's provenance and records
//                                                    the edit in lastEdit; title, tags and observedAt
//                                                    left out are kept, null clears them; a stale
//                                                    expectedContentSha256 is 409 and writes nothing.
//
// "search" and "scan" are reserved: the memory store refuses them as ids, so
// /api/memory/search and /api/memory/scan can never shadow a record.
//   DELETE /api/memory/:id[?namespace=]              real deletion; returns the tombstone
//   /api/seats, /api/sessions...                     chat and seats: see chat-routes.ts
//   GET  /, /assets/..., /icons/..., /sw.js, ...     the console's files, without signing in: console-files.ts
//   GET /api/backup, POST /api/backup/run|proof      backups, the owner only: see backup-routes.ts
//
// Memory is scoped to the signed-in principal's namespaces: a record outside
// them does not exist for the caller, and naming a namespace outside them is
// 403 (signed in, not allowed), not 401. Provenance is stamped here: the author
// is the principal, never something the request body claims.
//
// Devices (contracts/ports/device-registry.port.ts), the owner at the hub's own
// machine only (never a paired phone, never through a proxy):
//   POST /api/pairings                 start a pairing: the code (shown once) and the novad command;
//                                      body { kind: "phone" }: the owner's phone, with the addresses
//                                      it can open the console at
//   GET  /api/pairings                 pairings waiting for a claim or a confirmation
//   GET  /api/pairings/:id             one pairing (with the claimed key's fingerprint)
//   POST /api/pairings/:id/confirm     body { fingerprint }: the one novad printed
//   POST /api/pairings/:id/cancel
//   GET  /api/devices                  every paired device (DeviceRecord[])
//   GET  /api/devices/:id
//   POST /api/devices/:id/unpair
//
// Device routes, called by novad. They do not use the owner's sign-in: a
// claim carries the one-time pairing code, everything else is signed with
// the device's key (the scheme is on the port). The browser guards apply.
// Every answer to a request whose signature header parses is signed with the
// hub key (Nova-Hub-Signature, over the request's key id and nonce, the
// status and the body), and a 401 carries the machine-readable reason:
//   { "error": {...}, "refusal": { "reason": "clock-skew", "hubTime": "..." } }
//   POST /api/device/claim             body PairingClaimRequest
//   GET  /api/device/pairing           (signed with the claimed key) how the pairing stands
//   POST /api/device/heartbeat         (signed) body DeviceReport -> HeartbeatResponse
//   POST /api/device/unpair            (signed) the device leaves
//   POST /api/device/seats/poll        (signed) body SeatPollRequest -> SeatPollResponse: the seats
//                                      the machine offers; commands back (held open while none)
//   POST /api/device/seats/events      (signed) body SeatEventsRequest -> SeatEventsResponse: a
//                                      driven seat's turn events; the turns to stop back
//                                      (contracts/schemas/seat-drive.schema.json, core/seats/relay.ts)
//
// Errors are the shared taxonomy's wire form: { "error": { code, message, retryable, details? } }.
//
// Before authentication, every request (any method, the event stream
// included) passes the browser guards, so a web page the owner happens to
// open cannot drive the API, and DNS rebinding cannot reach it:
// - Host must be one this hub answers to: 127.0.0.1, localhost or [::1] at
//   the port the request arrived on, or a configured public host name.
//   Otherwise 421.
// - Sec-Fetch-Site: cross-site is refused (403).
// - An Origin header must be the hub's own origin or one in the configured
//   allow-list (the console's). Otherwise 403. Allowed origins get CORS
//   answers (preflight included); no other origin does.
// - A request Tailscale Funnel brought in from the public internet is refused
//   (403): the hub is for the tailnet only.
// - A request body must be Content-Type: application/json (415 otherwise),
//   which a cross-site form or no-cors fetch cannot send.
//
// Responses never carry a service's environment values (run.process.env):
// the variable names stay, the values read "[redacted]".

import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { TLSSocket } from "node:tls";
import { NovaInvalidInputError, NovaNotFoundError, NovaNotSupportedError, NovaPermissionDeniedError, type NovaError } from "@nova/contracts/errors/errors";
import {
  HUB_ANSWER_SIGNATURE_HEADER,
  parseDeviceSignatureHeader,
  type DeviceRegistryPort,
} from "@nova/contracts/ports/device-registry.port";
import type { AgentRuntimePort } from "@nova/contracts/ports/agent-runtime.port";
import { isLoopback, notFromHere } from "./auth.ts";
import type { EventBusPort } from "@nova/contracts/ports/event-bus.port";
import type { MemoryPort, MemoryScope } from "@nova/contracts/ports/memory.port";
import { signedRefusalOf, type Principal, type RequestAuthPort } from "@nova/contracts/ports/request-auth.port";
import type { ServiceManagerPort } from "@nova/contracts/ports/service-manager.port";
import type { HealthStatus, Provenance, ServiceHealth } from "@nova/contracts/schemas/common";
import type { RunStatus } from "@nova/contracts/schemas/run";
import { namespaceMatches } from "./event-bus.ts";
import { actorOf, HttpError, parseJson, readBody, readJson, send, sendError, STATUS_BY_CODE } from "./http.ts";
import { seatsRoute, sessionsRoute, type ChatRoutesOptions } from "./chat-routes.ts";
import { backupRoute } from "./backup-routes.ts";
import { serveConsole, type ConsoleFiles } from "./console-files.ts";
import type { BackupService } from "../backup/service.ts";
import type { ServiceRecord } from "@nova/contracts/schemas/service-record";
import type { Result } from "@nova/contracts/errors/result";
import type { SeatEventsResponse, SeatPollResponse } from "@nova/contracts/schemas/seat-drive";

/** Every run status (schemas/run RunStatus); the satisfies check keeps the list in step with the type. */
const RUN_STATUSES: ReadonlySet<string> = new Set(
  ["queued", "running", "paused", "parked", "succeeded", "failed", "cancelled"] as const satisfies readonly RunStatus[],
);

/** What the hub's device routes call for seat driving (core/seats/relay.ts). */
export interface SeatRelayRoutes {
  poll(deviceId: string, body: unknown, signal?: AbortSignal): Promise<Result<SeatPollResponse>>;
  events(deviceId: string, body: unknown): Promise<Result<SeatEventsResponse>>;
}

export interface HealthReporter {
  health(): Promise<ServiceHealth>;
}

export interface HubServerOptions {
  services: ServiceManagerPort;
  /** Background agents; absent means the /api/agents routes answer 404. */
  agents?: AgentRuntimePort;
  auth: RequestAuthPort;
  bus: EventBusPort;
  /** Memory; the /api/memory routes exist only when it is given. */
  memory?: MemoryPort;
  /** Chat and seats; the /api/sessions and /api/seats routes exist only when it is given. */
  chat?: Omit<ChatRoutesOptions, "maxBodyBytes" | "log">;
  /** Device registry; without it the pairing and device routes answer 404. */
  devices?: DeviceRegistryPort;
  /** The built console (console-files.ts), served without signing in. */
  console?: ConsoleFiles;
  /** Backups; without it the /api/backup routes answer 404. */
  backup?: BackupService;
  /** Called after a memory or a chat message was deleted, or a machine unpaired, through the API (backups use it to back up soon after). */
  onDeleted?: () => void;
  /** Seat driving (novad's side): without it the /api/device/seats/* routes answer 404. */
  seatRelay?: SeatRelayRoutes;
  /** Hub parts reported under "components" in /health (runtime, bus, service manager, auth, ...). */
  components: Record<string, HealthReporter>;
  version: string;
  /** Largest accepted request body. Default 1 MiB. */
  maxBodyBytes?: number;
  /** Interval of SSE keep-alive comments. Default 15 s. */
  keepAliveMs?: number;
  /** An event-stream client whose unsent bytes pass this is dropped (it stopped reading). Default 1 MiB. */
  sseMaxBufferBytes?: number;
  /** Host header values (name or name:port, exactly as clients send them) accepted besides loopback at the listening port. */
  publicHosts?: string[];
  /** Origins (scheme://host[:port]) besides the hub's own that may call the API from a browser, e.g. the console's. */
  allowedOrigins?: string[];
  log?: (line: string) => void;
}

const refused = (status: number, message: string) => new HttpError(status, new NovaPermissionDeniedError(message, { reason: "permission" }));

/**
 * The hub address as the owner reached it, for the copyable pairing command:
 * the Host header (already checked by the browser guards) with the scheme the
 * owner used: https when the connection is TLS, when the browser's Origin
 * says so for this same host, or when a reverse proxy on this machine
 * (e.g. `tailscale serve`, connecting from loopback) says it terminated TLS.
 */
export function addressUsed(req: IncomingMessage): string {
  const host = req.headers.host ?? "127.0.0.1";
  const origin = req.headers.origin?.toLowerCase();
  const https =
    (req.socket as TLSSocket).encrypted === true ||
    origin === `https://${host.toLowerCase()}` ||
    (req.headers["x-forwarded-proto"] === "https" && isLoopback(req.socket.remoteAddress));
  return `${https ? "https" : "http"}://${host}`;
}

function notFound(res: ServerResponse, method: string, path: string): void {
  send(res, 404, { error: { code: "not-found", message: `no route for ${method} ${path.slice(0, 200)}`, retryable: false } });
}

const REDACTED = "[redacted]";

/** A record as the API shows it: every version's run.process.env values replaced, names kept. */
export function redactRecord(record: ServiceRecord): ServiceRecord {
  const r = structuredClone(record);
  for (const v of [r.active, ...(r.staged ? [r.staged] : []), ...r.history]) {
    const env = v.manifest.run?.process?.env;
    if (env) for (const k of Object.keys(env)) env[k] = REDACTED;
  }
  return r;
}

/** Worst of several statuses: unhealthy > degraded > unknown > healthy. */
export function worst(statuses: HealthStatus[]): HealthStatus {
  const rank: Record<HealthStatus, number> = { healthy: 0, unknown: 1, degraded: 2, unhealthy: 3 };
  return statuses.reduce<HealthStatus>((w, s) => (rank[s] > rank[w] ? s : w), "healthy");
}

/**
 * Where a memory written through the hub API came from, by who is signed in.
 * The hub stamps every part a caller could forge (spec row #6: provenance
 * says where and when a memory came from, so it must be true):
 * - author: the signed-in principal;
 * - source: its kind follows the principal (the owner typing or editing:
 *   "owner-edit"; a device: "capture"; a service: "connector"), ref "hub-api";
 * - createdAt: now, on the hub.
 * The one part a caller supplies is observedAt, when the fact was true in the
 * world (e.g. an email from last year): only the caller can know it. It is
 * the author's own claim, attributed to them, and must be a timestamp that is
 * not in the future.
 */
export function stampProvenance(principal: Principal, namespace: string, observedAt: unknown, now: Date): Provenance {
  const author = actorOf(principal);
  const kind = principal.kind === "device" ? "capture" : principal.kind === "service" ? "connector" : "owner-edit";
  if (observedAt !== undefined) {
    const t = typeof observedAt === "string" && TIMESTAMP.test(observedAt) ? Date.parse(observedAt) : Number.NaN;
    if (!Number.isFinite(t)) throw new HttpError(400, new NovaInvalidInputError("observedAt must be a timestamp", [{ path: "/observedAt", message: "must be an ISO 8601 timestamp, e.g. 2025-03-01T09:00:00Z" }]));
    if (t > now.getTime() + 5 * 60_000) throw new HttpError(400, new NovaInvalidInputError("observedAt is in the future", [{ path: "/observedAt", message: "must not be in the future" }]));
  }
  return {
    source: { kind, ref: "hub-api" },
    createdAt: now.toISOString(),
    namespace,
    author,
    ...(observedAt !== undefined ? { observedAt: observedAt as string } : {}),
  };
}
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;

export function createHubServer(options: HubServerOptions): Server {
  const startedAt = new Date();
  const maxBody = options.maxBodyBytes ?? 1024 * 1024;
  const keepAliveMs = options.keepAliveMs ?? 15_000;
  const sseMax = options.sseMaxBufferBytes ?? 1024 * 1024;
  const log = options.log ?? (() => {});
  const publicHosts = new Set((options.publicHosts ?? []).map((h) => h.toLowerCase()));
  const allowedOrigins = new Set((options.allowedOrigins ?? []).map((o) => o.toLowerCase()));

  /**
   * The browser guards (top of this file). Returns the request's Origin when
   * it is an allowed cross-origin caller (it gets CORS headers), "" otherwise.
   */
  function guard(req: IncomingMessage): string {
    const host = (req.headers.host ?? "").toLowerCase();
    const port = req.socket.localPort;
    const loopbackHost = port !== undefined && ["127.0.0.1", "localhost", "[::1]"].some((h) => host === `${h}:${port}`);
    if (!loopbackHost && !publicHosts.has(host)) throw refused(421, "this hub does not answer to that host name");
    if (req.headers["tailscale-funnel-request"] !== undefined) throw refused(403, "this hub is not for the public internet: turn Tailscale Funnel off (tailscale funnel reset)");
    if (req.headers["sec-fetch-site"] === "cross-site") throw refused(403, "cross-site requests are refused");
    const origin = req.headers.origin;
    if (origin === undefined) return "";
    const o = origin.toLowerCase();
    if (o === `http://${host}` || o === `https://${host}`) return "";
    if (allowedOrigins.has(o)) return origin;
    throw refused(403, "requests from that origin are refused");
  }

  // Answers being given to each paired phone (streams above all): cut when it is removed.
  const open = new Map<string, Set<ServerResponse>>();
  const removed = new Set<string>();
  function holdFor(deviceId: string, res: ServerResponse): void {
    // Removed while this request was being let in. Ids are never used again.
    if (removed.has(deviceId)) throw refused(401, "this phone was removed");
    const held = open.get(deviceId) ?? new Set();
    open.set(deviceId, held.add(res));
    res.on("close", () => {
      held.delete(res);
      if (held.size === 0 && open.get(deviceId) === held) open.delete(deviceId);
    });
  }
  function lockOut(deviceId: string): void {
    removed.add(deviceId);
    for (const res of open.get(deviceId) ?? []) res.destroy();
  }

  async function health(res: ServerResponse): Promise<void> {
    const components: Record<string, ServiceHealth> = {};
    for (const [name, c] of Object.entries(options.components)) components[name] = await c.health();
    const listed = await options.services.list();
    const services = listed.ok
      ? listed.value.map((r) => ({ serviceId: r.serviceId, version: r.active.version, state: r.state, health: r.health }))
      : [];
    const hubStatus = worst(Object.values(components).map((c) => c.status));
    // The hub is up if its own parts are; unhealthy services make it "degraded", not down.
    const serviceStatus = worst(
      services.map((s) => (s.state === "running" ? s.health.status : s.state === "failed" || s.state === "exited" ? "unhealthy" : "degraded")),
    );
    const status: HealthStatus = hubStatus !== "healthy" ? hubStatus : serviceStatus === "healthy" ? "healthy" : "degraded";
    send(res, hubStatus === "unhealthy" ? 503 : 200, {
      status,
      version: options.version,
      startedAt: startedAt.toISOString(),
      uptimeSeconds: Math.round((Date.now() - startedAt.getTime()) / 1000),
      components,
      services,
    });
  }

  function events(req: IncomingMessage, res: ServerResponse, url: URL, principal: Principal): void {
    const typesParam = url.searchParams.get("types");
    const types = typesParam ? typesParam.split(",").map((t) => t.trim()).filter(Boolean) : undefined;
    let ended = false;
    let ping: NodeJS.Timeout | undefined;
    let unsubscribe = () => {};
    const end = () => {
      if (ended) return;
      ended = true;
      clearInterval(ping);
      unsubscribe();
    };
    // A client that stops reading must not make the hub buffer without bound.
    const write = (chunk: string) => {
      if (ended) return;
      res.write(chunk);
      if (res.writableLength > sseMax) {
        log(`${principal.id}: event stream dropped, the client is not reading (${res.writableLength} bytes queued)`);
        end();
        res.destroy();
      }
    };
    const sub = options.bus.subscribe({ namespaces: principal.namespaces, ...(types ? { types } : {}) }, (e) => {
      write(`id: ${e.id}\nevent: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
    });
    if (!sub.ok) return sendError(res, sub.error);
    unsubscribe = () => sub.value.unsubscribe();
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-store",
      connection: "keep-alive",
      "x-content-type-options": "nosniff",
    });
    write(`: subscribed to ${principal.namespaces.join(",") || "no namespaces"}\n\n`);
    ping = setInterval(() => write(": keep-alive\n\n"), keepAliveMs);
    req.on("close", end);
    res.on("close", end);
  }

  async function agentsRoute(
    req: IncomingMessage, res: ServerResponse, url: URL, method: string, parts: string[], principal: Principal, agents: AgentRuntimePort,
  ): Promise<void> {
    const id = parts[2];
    const action = parts[3];
    if (parts.length === 2 && method === "GET") {
      const statusParam = url.searchParams.get("status");
      const asked = statusParam ? statusParam.split(",").map((s) => s.trim()).filter(Boolean) : undefined;
      const unknown = asked?.findIndex((s) => !RUN_STATUSES.has(s)) ?? -1;
      if (unknown >= 0) {
        return sendError(res, new NovaInvalidInputError(`status must be one of ${[...RUN_STATUSES].join(", ")}`, [{ path: `/status/${unknown}`, message: "unknown status" }]));
      }
      const statuses = asked as RunStatus[] | undefined;
      const r = await agents.list({ namespaces: principal.namespaces, ...(statuses ? { statuses } : {}) });
      return r.ok ? send(res, 200, { agents: r.value }) : sendError(res, r.error);
    }
    if (id === undefined) return send(res, 404, { error: { code: "not-found", message: `no route for ${method} ${url.pathname}`, retryable: false } });
    // A run outside the caller's namespaces does not exist, as far as the caller can tell.
    const found = await agents.get(id);
    if (!found.ok || !namespaceMatches(found.value.run.namespace, principal.namespaces)) {
      return sendError(res, found.ok ? new NovaNotFoundError(`no run "${id}"`) : found.error);
    }
    if (parts.length === 3 && method === "GET") return send(res, 200, found.value);
    // Reading is namespace-scoped; controlling a run and answering its
    // question are the owner's (spec 13: "a question only the owner can
    // answer"), the same way pairing is.
    if (method === "POST" && principal.kind !== "owner") throw refused(403, "only the owner can pause, resume, stop or answer a background run");
    if (parts.length === 4 && method === "POST" && (action === "pause" || action === "resume" || action === "stop")) {
      const r = await agents[action](id);
      if (r.ok && r.value.status !== found.value.run.status) log(`${principal.id} ${action === "stop" ? "stopped" : `${action}d`} run ${id}`);
      return r.ok ? send(res, 200, r.value) : sendError(res, r.error);
    }
    if (parts.length === 4 && method === "POST" && action === "answer") {
      const body = (await readJson(req, maxBody)) as { answer?: unknown };
      if (typeof body?.answer !== "string") return sendError(res, new NovaInvalidInputError('body must be { "answer": "..." }'));
      const r = await agents.answer(id, body.answer);
      if (r.ok) log(`${principal.id} answered run ${id}`);
      return r.ok ? send(res, 200, r.value) : sendError(res, r.error);
    }
    send(res, 404, { error: { code: "not-found", message: `no route for ${method} ${url.pathname}`, retryable: false } });
  }

  async function memoryRoute(req: IncomingMessage, res: ServerResponse, url: URL, rest: string[], method: string, principal: Principal, memory: MemoryPort): Promise<void> {
    const scope: MemoryScope = { namespaces: principal.namespaces };
    const q = url.searchParams;
    const namespace = q.get("namespace") ?? undefined;
    const num = (name: string): number | undefined => {
      const v = q.get(name);
      if (v === null) return undefined;
      const n = Number(v);
      if (!Number.isInteger(n) || n < 0) throw new HttpError(400, new NovaInvalidInputError(`${name} must be a whole number`));
      return n;
    };
    const limit = num("limit");
    const id = rest[0];
    if (rest.length === 0 && method === "GET") {
      const offset = num("offset");
      const r = await memory.list(scope, { ...(namespace ? { namespace } : {}), ...(limit !== undefined ? { limit } : {}), ...(offset !== undefined ? { offset } : {}) });
      return r.ok ? send(res, 200, { records: r.value }) : sendError(res, r.error);
    }
    if (rest.length === 1 && id === "search" && method === "GET") {
      const text = q.get("q") ?? "";
      if (text.trim() === "") return sendError(res, new NovaInvalidInputError("q is required, e.g. /api/memory/search?q=tailnet"));
      const r = await memory.search(scope, { text, ...(namespace ? { namespace } : {}), ...(limit !== undefined ? { limit } : {}) });
      return r.ok ? send(res, 200, { hits: r.value }) : sendError(res, r.error);
    }
    if (rest.length === 1 && id === "scan" && method === "POST") {
      const r = await memory.scan(scope, { owner: principal.kind === "owner" });
      return r.ok ? send(res, 200, r.value) : sendError(res, r.error);
    }
    if (rest.length === 0 && method === "POST") {
      actorOf(principal); // refuses a principal that cannot change memory before the body is read
      const body = (await readJson(req, maxBody)) as Record<string, unknown>;
      if (body === null || typeof body !== "object" || Array.isArray(body)) return sendError(res, new NovaInvalidInputError("body must be a JSON object"));
      const allowed = ["id", "namespace", "body", "title", "tags", "observedAt", "expectedContentSha256"];
      const unknown = Object.keys(body).filter((k) => !allowed.includes(k));
      if (unknown.length > 0) {
        return sendError(res, new NovaInvalidInputError("unknown fields (provenance is set by the hub from who is signed in)", unknown.map((k) => ({ path: `/${k}`, message: "is not allowed" }))));
      }
      const ns = body["namespace"] as string;
      // null clears an optional field on update; on create it is the same as leaving it out.
      const clear = (["title", "tags", "observedAt"] as const).filter((k) => body[k] === null);
      const given = (k: string) => body[k] !== undefined && body[k] !== null;
      const provenance = stampProvenance(principal, ns, given("observedAt") ? body["observedAt"] : undefined, new Date());
      const r = await memory.write(scope, {
        namespace: ns,
        body: body["body"] as string,
        provenance,
        ...(body["id"] !== undefined ? { id: body["id"] as string } : {}),
        ...(given("title") ? { title: body["title"] as string } : {}),
        ...(given("tags") ? { tags: body["tags"] as string[] } : {}),
        ...(clear.length > 0 ? { clear: [...clear] } : {}),
        ...(body["expectedContentSha256"] !== undefined ? { expectedContentSha256: body["expectedContentSha256"] as string } : {}),
      });
      if (r.ok) log(`${principal.id} wrote memory ${r.value.id} in ${r.value.namespace}`);
      return r.ok ? send(res, body["id"] !== undefined ? 200 : 201, r.value) : sendError(res, r.error);
    }
    if (id !== undefined && rest.length === 1 && method === "GET") {
      const r = await memory.read(scope, id, namespace ? { namespace } : {});
      return r.ok ? send(res, 200, r.value) : sendError(res, r.error);
    }
    if (id !== undefined && rest.length === 1 && method === "DELETE") {
      const r = await memory.delete(scope, id, actorOf(principal), namespace ? { namespace } : {});
      if (r.ok) {
        log(`${principal.id} deleted memory ${id}: ${r.value.deletion.state}`);
        options.onDeleted?.();
      }
      return r.ok ? send(res, 200, r.value) : sendError(res, r.error);
    }
    send(res, 404, { error: { code: "not-found", message: `no route for ${method} ${url.pathname}`, retryable: false } });
  }

  async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = req.method ?? "GET";
    const corsOrigin = guard(req);
    const url = URL.parse(req.url ?? "/", "http://hub.invalid");
    if (!url) throw new HttpError(400, new NovaInvalidInputError("the address asked for is not one"));
    if (corsOrigin) {
      res.setHeader("access-control-allow-origin", corsOrigin);
      res.setHeader("vary", "Origin");
    }
    if (method === "OPTIONS") {
      // CORS preflight: it carries no credential; answered only for an allowed origin.
      if (!corsOrigin) throw refused(403, "no cross-origin access from here");
      res.writeHead(204, {
        "access-control-allow-methods": "GET, POST, DELETE",
        "access-control-allow-headers": "authorization, content-type",
        "access-control-max-age": "600",
      });
      res.end();
      return;
    }
    if (options.console && serveConsole(options.console, req, res, url.pathname)) return;
    if (url.pathname.startsWith("/api/device/") && options.devices) return deviceRoute(req, res, url, method, options.devices);
    const signed = parseDeviceSignatureHeader(req.headers.authorization) !== undefined;
    const auth = await options.auth.authenticate({
      method,
      path: url.pathname,
      headers: req.headers,
      target: req.url ?? url.pathname,
      ...(signed ? { body: await readBody(req, maxBody, false) } : {}),
      ...(req.socket.remoteAddress ? { remoteAddress: req.socket.remoteAddress } : {}),
    });
    if (!auth.ok) {
      const refusal = signedRefusalOf(auth);
      if (refusal) return send(res, 401, { error: auth.error.toWire(), refusal });
      // An identity provider that cannot be reached is a deny too, reported as 503.
      return sendError(res, auth.error, auth.error.code === "permission-denied" ? 401 : 503);
    }
    const principal = auth.value;
    if (principal.deviceId !== undefined) holdFor(principal.deviceId, res);
    let parts: string[];
    try {
      parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
    } catch {
      throw new HttpError(400, new NovaInvalidInputError("the path has a bad percent-encoding"));
    }

    if (url.pathname === "/health" && method === "GET") return health(res);
    if (parts[0] === "api" && parts[1] === "events" && parts.length === 2 && method === "GET") return events(req, res, url, principal);
    if (parts[0] === "api" && parts[1] === "agents" && options.agents) return agentsRoute(req, res, url, method, parts, principal, options.agents);
    if (parts[0] === "api" && parts[1] === "backup" && options.backup) {
      if (await backupRoute(req, res, parts.slice(2), method, principal, options.backup, maxBody)) return;
    }
    if (parts[0] === "api" && parts[1] === "memory" && options.memory) return memoryRoute(req, res, url, parts.slice(2), method, principal, options.memory);
    if (parts[0] === "api" && options.chat) {
      const chat: ChatRoutesOptions = { ...options.chat, maxBodyBytes: maxBody, keepAliveMs, log, ...(options.onDeleted ? { onDeleted: options.onDeleted } : {}) };
      if (parts[1] === "seats" && parts.length === 2 && method === "GET") return seatsRoute(res, url, principal, chat);
      if (parts[1] === "sessions") return sessionsRoute(req, res, parts.slice(2), method, principal, chat);
    }
    if (parts[0] === "api" && parts[1] === "services") {
      const id = parts[2];
      const action = parts[3];
      if (parts.length === 2 && method === "GET") {
        const r = await options.services.list();
        return r.ok ? send(res, 200, { services: r.value.map(redactRecord) }) : sendError(res, r.error);
      }
      if (parts.length === 2 && method === "POST") {
        const body = await readJson(req, maxBody);
        const r = await options.services.install(body);
        if (r.ok) log(`${principal.id} installed ${r.value.serviceId}@${r.value.active.version}`);
        return r.ok ? send(res, 201, redactRecord(r.value)) : sendError(res, r.error);
      }
      if (id !== undefined && parts.length === 3 && method === "GET") {
        const r = await options.services.get(id);
        return r.ok ? send(res, 200, redactRecord(r.value)) : sendError(res, r.error);
      }
      if (id !== undefined && parts.length === 4 && method === "POST" && action === "update") {
        const body = await readJson(req, maxBody);
        const r = await options.services.update(id, body);
        if (r.ok) log(`${principal.id} updated ${id}: ${r.value.outcome}, active ${r.value.record.active.version}`);
        return r.ok ? send(res, 200, { ...r.value, record: redactRecord(r.value.record) }) : sendError(res, r.error);
      }
      if (id !== undefined && parts.length === 4 && method === "POST" && action === "rollback") {
        const r = await options.services.rollback(id);
        if (r.ok) log(`${principal.id} rolled back ${id} to ${r.value.active.version}`);
        return r.ok ? send(res, 200, redactRecord(r.value)) : sendError(res, r.error);
      }
    }
    if (options.devices && (parts[1] === "pairings" || parts[1] === "devices") && parts[0] === "api") {
      return ownerDeviceRoute(req, res, parts, method, principal, options.devices);
    }
    notFound(res, method, url.pathname);
  }

  /** Pairing and device management: the signed-in owner only. */
  async function ownerDeviceRoute(
    req: IncomingMessage,
    res: ServerResponse,
    parts: string[],
    method: string,
    principal: Principal,
    devices: DeviceRegistryPort,
  ): Promise<void> {
    if (principal.kind !== "owner") throw refused(403, "only the owner can pair and unpair machines");
    // A lost phone must not be able to let another device in, or to lock the owner's others out.
    if (principal.deviceId !== undefined || notFromHere({ headers: req.headers, ...(req.socket.remoteAddress ? { remoteAddress: req.socket.remoteAddress } : {}) }) !== undefined) {
      throw refused(403, "devices are added and removed at the hub's own machine only");
    }
    const [, what, id, action] = parts;
    const reply = <T>(r: { ok: true; value: T } | { ok: false; error: NovaError }, status = 200, shape: (v: T) => unknown = (v) => v) =>
      r.ok ? send(res, status, shape(r.value)) : sendError(res, r.error);
    if (what === "pairings") {
      if (parts.length === 2 && method === "POST") {
        const raw = await readBody(req, maxBody, false);
        const asked = raw.length > 0 ? (parseJson(raw) as { kind?: unknown } | null) : {};
        const kind = asked?.kind ?? "machine";
        if (kind !== "machine" && kind !== "phone") throw new HttpError(400, new NovaInvalidInputError('kind must be "machine" or "phone"'));
        if (kind === "phone" && !devices.createPhonePairing) throw new HttpError(501, new NovaNotSupportedError("this hub pairs no phones", "phone pairing"));
        const r = kind === "phone" ? await devices.createPhonePairing!() : await devices.createPairing();
        if (!r.ok) return sendError(res, r.error);
        const { pairing, code, hub } = r.value;
        const hubUrl = addressUsed(req);
        log(`${principal.id} started pairing ${pairing.pairingId}`);
        // The code is in this response only: never logged, never in an event.
        if (kind === "phone") return send(res, 201, { pairing, code, addresses: [...publicHosts].map((h) => `https://${h}/`) });
        return send(res, 201, {
          pairing,
          code,
          hub,
          command: `novad pair --hub ${hubUrl} --hub-fingerprint ${hub.fingerprint}`,
          expiresAt: pairing.expiresAt,
        });
      }
      if (parts.length === 2 && method === "GET") return reply(await devices.listPairings(), 200, (pairings) => ({ pairings }));
      if (id !== undefined && parts.length === 3 && method === "GET") return reply(await devices.getPairing(id));
      if (id !== undefined && parts.length === 4 && method === "POST" && action === "confirm") {
        const body = (await readJson(req, maxBody)) as { fingerprint?: unknown };
        if (typeof body !== "object" || body === null || typeof body.fingerprint !== "string") {
          throw new HttpError(400, new NovaInvalidInputError("expected { fingerprint }: the fingerprint novad printed on the machine"));
        }
        const r = await devices.confirmPairing(id, body.fingerprint);
        if (r.ok) log(`${principal.id} confirmed pairing ${id}: device ${r.value.deviceId}`);
        return reply(r);
      }
      if (id !== undefined && parts.length === 4 && method === "POST" && action === "cancel") return reply(await devices.cancelPairing(id));
    }
    if (what === "devices") {
      if (parts.length === 2 && method === "GET") return reply(await devices.listDevices(), 200, (list) => ({ devices: list }));
      if (id !== undefined && parts.length === 3 && method === "GET") return reply(await devices.getDevice(id));
      if (id !== undefined && parts.length === 4 && method === "POST" && action === "unpair") {
        const r = await devices.unpair(id, "owner");
        if (r.ok) {
          lockOut(id);
          log(`${principal.id} unpaired device ${id}`);
          options.onDeleted?.();
        }
        return reply(r, 200, () => ({ deviceId: id, unpaired: true }));
      }
    }
    notFound(res, method, `/${parts.join("/")}`);
  }

  /** novad's routes: a one-time code (claim) or a signed request (everything else). Answers are signed. */
  async function deviceRoute(req: IncomingMessage, res: ServerResponse, url: URL, method: string, devices: DeviceRegistryPort): Promise<void> {
    const signed = parseDeviceSignatureHeader(req.headers.authorization);
    const reply = (status: number, body: unknown): void => {
      const text = JSON.stringify(body);
      const headers: Record<string, string | number> = {
        "content-type": "application/json; charset=utf-8",
        "content-length": Buffer.byteLength(text),
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
      };
      if (signed) {
        const bodySha256Hex = createHash("sha256").update(text).digest("hex");
        headers[HUB_ANSWER_SIGNATURE_HEADER] = devices.signAnswer({ keyId: signed.keyId, nonce: signed.nonce, status, bodySha256Hex });
      }
      res.writeHead(status, headers);
      res.end(text);
    };
    const fail = (error: NovaError, status = STATUS_BY_CODE[error.code] ?? 500) => reply(status, { error: error.toWire() });
    try {
      const body = await readBody(req, maxBody, method === "POST" && url.pathname === "/api/device/claim");
      if (url.pathname === "/api/device/claim" && method === "POST") {
        const r = await devices.claimPairing(parseJson(body));
        return r.ok ? reply(201, r.value) : fail(r.error, r.error.code === "permission-denied" ? 403 : undefined);
      }
      const auth = await devices.authenticate({ method, path: req.url ?? url.pathname, headers: req.headers, body });
      if (!auth.ok) return reply(401, { error: auth.error.toWire(), refusal: auth.refusal });
      const caller = auth.value;
      if (url.pathname === "/api/device/pairing" && method === "GET") {
        if (caller.kind !== "pairing") throw refused(403, "only a machine waiting for confirmation asks this");
        const r = await devices.pairingStatus(caller.pairingId);
        return r.ok ? reply(200, r.value) : fail(r.error);
      }
      if (caller.kind !== "device") throw refused(403, "this machine is not paired yet");
      // A phone is not a machine, whatever it calls itself: it reports nothing and drives no seat.
      const device = await devices.getDevice(caller.deviceId);
      if (url.pathname !== "/api/device/unpair" && (!device.ok || device.value.kind === "phone")) throw refused(403, "only a machine asks this");
      if (url.pathname === "/api/device/heartbeat" && method === "POST") {
        const r = await devices.heartbeat(caller.deviceId, parseJson(body));
        return r.ok ? reply(200, r.value) : fail(r.error);
      }
      if (url.pathname === "/api/device/seats/poll" && method === "POST" && options.seatRelay) {
        // The poll is held open; a device that hangs up ends it.
        const gone = new AbortController();
        res.on("close", () => gone.abort());
        const r = await options.seatRelay.poll(caller.deviceId, parseJson(body), gone.signal);
        if (res.destroyed) return;
        return r.ok ? reply(200, r.value) : fail(r.error);
      }
      if (url.pathname === "/api/device/seats/events" && method === "POST" && options.seatRelay) {
        const r = await options.seatRelay.events(caller.deviceId, parseJson(body));
        return r.ok ? reply(200, r.value) : fail(r.error);
      }
      if (url.pathname === "/api/device/unpair" && method === "POST") {
        const r = await devices.unpair(caller.deviceId, "device");
        if (r.ok) {
          lockOut(caller.deviceId);
          log(`device ${caller.deviceId} unpaired itself`);
          options.onDeleted?.();
        }
        return r.ok ? reply(200, { deviceId: caller.deviceId, unpaired: true }) : fail(r.error);
      }
      reply(404, { error: { code: "not-found", message: `no route for ${method} ${url.pathname.slice(0, 200)}`, retryable: false } });
    } catch (e) {
      if (e instanceof HttpError && !res.headersSent) return fail(e.error, e.status);
      throw e;
    }
  }

  return createServer((req, res) => {
    route(req, res).catch((e: unknown) => {
      if (e instanceof HttpError) {
        if (!res.headersSent) return sendError(res, e.error, e.status);
        return void res.end();
      }
      log(`request failed: ${e instanceof Error ? e.message : String(e)}`);
      if (!res.headersSent) send(res, 500, { error: { code: "upstream-error", message: "internal error", retryable: false } });
      else res.end();
    });
  });
}
