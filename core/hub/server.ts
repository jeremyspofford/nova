// The hub's HTTP API (node:http). Every request is authenticated through the
// request-auth port first; default deny. Routes:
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
// - A request body must be Content-Type: application/json (415 otherwise),
//   which a cross-site form or no-cors fetch cannot send.
//
// Responses never carry a service's environment values (run.process.env):
// the variable names stay, the values read "[redacted]".

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { NovaInvalidInputError, NovaNotFoundError, NovaPermissionDeniedError, type NovaError } from "@nova/contracts/errors/errors";
import type { AgentRuntimePort } from "@nova/contracts/ports/agent-runtime.port";
import type { EventBusPort } from "@nova/contracts/ports/event-bus.port";
import type { Principal, RequestAuthPort } from "@nova/contracts/ports/request-auth.port";
import type { ServiceManagerPort } from "@nova/contracts/ports/service-manager.port";
import type { HealthStatus, ServiceHealth } from "@nova/contracts/schemas/common";
import type { RunStatus } from "@nova/contracts/schemas/run";
import { namespaceMatches } from "./event-bus.ts";
import type { ServiceRecord } from "@nova/contracts/schemas/service-record";

/** Every run status (schemas/run RunStatus); the satisfies check keeps the list in step with the type. */
const RUN_STATUSES: ReadonlySet<string> = new Set(
  ["queued", "running", "paused", "parked", "succeeded", "failed", "cancelled"] as const satisfies readonly RunStatus[],
);

export interface HealthReporter {
  health(): Promise<ServiceHealth>;
}

export interface HubServerOptions {
  services: ServiceManagerPort;
  /** Background agents; absent means the /api/agents routes answer 404. */
  agents?: AgentRuntimePort;
  auth: RequestAuthPort;
  bus: EventBusPort;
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

const STATUS_BY_CODE: Record<string, number> = {
  "invalid-input": 400,
  "permission-denied": 401,
  "not-found": 404,
  conflict: 409,
  "rate-limited": 429,
  "budget-exceeded": 402,
  "not-supported": 501,
  "upstream-error": 502,
  unavailable: 503,
  timeout: 504,
};

class HttpError {
  readonly status: number;
  readonly error: NovaError;
  constructor(status: number, error: NovaError) {
    this.status = status;
    this.error = error;
  }
}

const refused = (status: number, message: string) => new HttpError(status, new NovaPermissionDeniedError(message, { reason: "permission" }));

function send(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(text),
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  res.end(text);
}

function sendError(res: ServerResponse, error: NovaError, status = STATUS_BY_CODE[error.code] ?? 500): void {
  send(res, status, { error: error.toWire() });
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

async function readJson(req: IncomingMessage, limit: number): Promise<unknown> {
  const type = req.headers["content-type"];
  if (type === undefined || !/^application\/json\s*(;|$)/i.test(type)) {
    throw new HttpError(415, new NovaInvalidInputError("request body must be sent with Content-Type: application/json"));
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > limit) throw new HttpError(413, new NovaInvalidInputError(`request body is larger than ${limit} bytes`));
    chunks.push(chunk as Buffer);
  }
  if (size === 0) throw new HttpError(400, new NovaInvalidInputError("request body is empty; expected JSON"));
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, new NovaInvalidInputError("request body is not valid JSON"));
  }
}

/** Worst of several statuses: unhealthy > degraded > unknown > healthy. */
export function worst(statuses: HealthStatus[]): HealthStatus {
  const rank: Record<HealthStatus, number> = { healthy: 0, unknown: 1, degraded: 2, unhealthy: 3 };
  return statuses.reduce<HealthStatus>((w, s) => (rank[s] > rank[w] ? s : w), "healthy");
}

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
    if (req.headers["sec-fetch-site"] === "cross-site") throw refused(403, "cross-site requests are refused");
    const origin = req.headers.origin;
    if (origin === undefined) return "";
    const o = origin.toLowerCase();
    if (o === `http://${host}` || o === `https://${host}`) return "";
    if (allowedOrigins.has(o)) return origin;
    throw refused(403, "requests from that origin are refused");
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

  async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://hub.invalid");
    const method = req.method ?? "GET";
    const corsOrigin = guard(req);
    if (corsOrigin) {
      res.setHeader("access-control-allow-origin", corsOrigin);
      res.setHeader("vary", "Origin");
    }
    if (method === "OPTIONS") {
      // CORS preflight: it carries no credential; answered only for an allowed origin.
      if (!corsOrigin) throw refused(403, "no cross-origin access from here");
      res.writeHead(204, {
        "access-control-allow-methods": "GET, POST",
        "access-control-allow-headers": "authorization, content-type",
        "access-control-max-age": "600",
      });
      res.end();
      return;
    }
    const auth = await options.auth.authenticate({
      method,
      path: url.pathname,
      headers: req.headers,
      ...(req.socket.remoteAddress ? { remoteAddress: req.socket.remoteAddress } : {}),
    });
    if (!auth.ok) {
      // An identity provider that cannot be reached is a deny too, reported as 503.
      return sendError(res, auth.error, auth.error.code === "permission-denied" ? 401 : 503);
    }
    const principal = auth.value;
    let parts: string[];
    try {
      parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
    } catch {
      throw new HttpError(400, new NovaInvalidInputError("the path has a bad percent-encoding"));
    }

    if (url.pathname === "/health" && method === "GET") return health(res);
    if (parts[0] === "api" && parts[1] === "events" && parts.length === 2 && method === "GET") return events(req, res, url, principal);
    if (parts[0] === "api" && parts[1] === "agents" && options.agents) return agentsRoute(req, res, url, method, parts, principal, options.agents);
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
    send(res, 404, { error: { code: "not-found", message: `no route for ${method} ${url.pathname}`, retryable: false } });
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
