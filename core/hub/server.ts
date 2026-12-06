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
//   GET    /api/memory[?namespace=&limit=&offset=]   memory records, newest first (no bodies)
//   GET    /api/memory/search?q=[&namespace=&limit=] search, with snippets and provenance
//   POST   /api/memory/scan                          pick up files edited by hand; report broken ones
//   GET    /api/memory/:id                           one record
//   POST   /api/memory                               write; body { namespace, body, title?, tags?,
//                                                    id? (update), source?, observedAt? }
//   DELETE /api/memory/:id                           real deletion; returns the tombstone
//
// Memory is scoped to the signed-in principal's namespaces: a record outside
// them does not exist for the caller. Provenance is stamped here: the author
// is the principal, never something the request body claims.
//
// Errors are the shared taxonomy's wire form: { "error": { code, message, retryable, details? } }.

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { NovaInvalidInputError, NovaPermissionDeniedError, type NovaError } from "@nova/contracts/errors/errors";
import type { EventBusPort } from "@nova/contracts/ports/event-bus.port";
import type { MemoryPort, MemoryScope } from "@nova/contracts/ports/memory.port";
import type { Principal, RequestAuthPort } from "@nova/contracts/ports/request-auth.port";
import type { ServiceManagerPort } from "@nova/contracts/ports/service-manager.port";
import type { Actor, HealthStatus, Provenance, ServiceHealth } from "@nova/contracts/schemas/common";

export interface HealthReporter {
  health(): Promise<ServiceHealth>;
}

export interface HubServerOptions {
  services: ServiceManagerPort;
  auth: RequestAuthPort;
  bus: EventBusPort;
  /** Memory; the /api/memory routes exist only when it is given. */
  memory?: MemoryPort;
  /** Hub parts reported under "components" in /health (runtime, bus, service manager, auth, ...). */
  components: Record<string, HealthReporter>;
  version: string;
  /** Largest accepted request body. Default 1 MiB. */
  maxBodyBytes?: number;
  /** Interval of SSE keep-alive comments. Default 15 s. */
  keepAliveMs?: number;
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

async function readJson(req: IncomingMessage, limit: number): Promise<unknown> {
  const type = req.headers["content-type"];
  if (type !== undefined && !/^application\/json\b/i.test(type)) {
    throw new HttpError(415, new NovaInvalidInputError("request body must be application/json"));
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

/** Who a principal is, as the author or requester of a memory change. */
function actorOf(p: Principal): Actor {
  if (p.kind === "user") {
    // Actor has no "user" kind; attributing a user's change to the owner would be a false provenance.
    throw new HttpError(401, new NovaPermissionDeniedError("only the owner, devices and services can change memory for now", { reason: "permission" }));
  }
  return { kind: p.kind, id: p.id };
}

export function createHubServer(options: HubServerOptions): Server {
  const startedAt = new Date();
  const maxBody = options.maxBodyBytes ?? 1024 * 1024;
  const keepAliveMs = options.keepAliveMs ?? 15_000;
  const log = options.log ?? (() => {});

  async function health(res: ServerResponse): Promise<void> {
    const components: Record<string, ServiceHealth> = {};
    for (const [name, c] of Object.entries(options.components)) components[name] = await c.health();
    const listed = await options.services.list();
    const services = listed.ok
      ? listed.value.map((r) => ({ serviceId: r.serviceId, version: r.active.version, state: r.state, health: r.health }))
      : [];
    const hubStatus = worst(Object.values(components).map((c) => c.status));
    // The hub is up if its own parts are; unhealthy services make it "degraded", not down.
    const serviceStatus = worst(services.map((s) => (s.state === "running" ? s.health.status : s.state === "failed" ? "unhealthy" : "degraded")));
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
    const sub = options.bus.subscribe({ namespaces: principal.namespaces, ...(types ? { types } : {}) }, (e) => {
      res.write(`id: ${e.id}\nevent: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
    });
    if (!sub.ok) return sendError(res, sub.error);
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-store",
      connection: "keep-alive",
      "x-content-type-options": "nosniff",
    });
    res.write(`: subscribed to ${principal.namespaces.join(",") || "no namespaces"}\n\n`);
    const ping = setInterval(() => res.write(": keep-alive\n\n"), keepAliveMs);
    req.on("close", () => {
      clearInterval(ping);
      sub.value.unsubscribe();
    });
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
      const r = await memory.scan(scope);
      return r.ok ? send(res, 200, r.value) : sendError(res, r.error);
    }
    if (rest.length === 0 && method === "POST") {
      const actor = actorOf(principal);
      const body = (await readJson(req, maxBody)) as Record<string, unknown>;
      if (body === null || typeof body !== "object" || Array.isArray(body)) return sendError(res, new NovaInvalidInputError("body must be a JSON object"));
      const allowed = ["id", "namespace", "body", "title", "tags", "source", "observedAt"];
      const unknown = Object.keys(body).filter((k) => !allowed.includes(k));
      if (unknown.length > 0) {
        return sendError(res, new NovaInvalidInputError("unknown fields (provenance is set by the hub from who is signed in)", unknown.map((k) => ({ path: `/${k}`, message: "is not allowed" }))));
      }
      const ns = body["namespace"] as string;
      const provenance = {
        source: body["source"] ?? { kind: "owner-edit", ref: "hub-api" },
        createdAt: new Date().toISOString(),
        namespace: ns,
        author: actor,
        ...(body["observedAt"] !== undefined ? { observedAt: body["observedAt"] } : {}),
      } as Provenance;
      const r = await memory.write(scope, {
        namespace: ns,
        body: body["body"] as string,
        provenance,
        ...(body["id"] !== undefined ? { id: body["id"] as string } : {}),
        ...(body["title"] !== undefined ? { title: body["title"] as string } : {}),
        ...(body["tags"] !== undefined ? { tags: body["tags"] as string[] } : {}),
      });
      if (r.ok) log(`${principal.id} wrote memory ${r.value.id} in ${r.value.namespace}`);
      return r.ok ? send(res, body["id"] !== undefined ? 200 : 201, r.value) : sendError(res, r.error);
    }
    if (id !== undefined && rest.length === 1 && method === "GET") {
      const r = await memory.read(scope, id);
      return r.ok ? send(res, 200, r.value) : sendError(res, r.error);
    }
    if (id !== undefined && rest.length === 1 && method === "DELETE") {
      const r = await memory.delete(scope, id, actorOf(principal));
      if (r.ok) log(`${principal.id} deleted memory ${id}: ${r.value.deletion.state}`);
      return r.ok ? send(res, 200, r.value) : sendError(res, r.error);
    }
    send(res, 404, { error: { code: "not-found", message: `no route for ${method} ${url.pathname}`, retryable: false } });
  }

  async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://hub.invalid");
    const method = req.method ?? "GET";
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
    const parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);

    if (url.pathname === "/health" && method === "GET") return health(res);
    if (parts[0] === "api" && parts[1] === "events" && parts.length === 2 && method === "GET") return events(req, res, url, principal);
    if (parts[0] === "api" && parts[1] === "memory" && options.memory) return memoryRoute(req, res, url, parts.slice(2), method, principal, options.memory);
    if (parts[0] === "api" && parts[1] === "services") {
      const id = parts[2];
      const action = parts[3];
      if (parts.length === 2 && method === "GET") {
        const r = await options.services.list();
        return r.ok ? send(res, 200, { services: r.value }) : sendError(res, r.error);
      }
      if (parts.length === 2 && method === "POST") {
        const body = await readJson(req, maxBody);
        const r = await options.services.install(body);
        if (r.ok) log(`${principal.id} installed ${r.value.serviceId}@${r.value.active.version}`);
        return r.ok ? send(res, 201, r.value) : sendError(res, r.error);
      }
      if (id !== undefined && parts.length === 3 && method === "GET") {
        const r = await options.services.get(id);
        return r.ok ? send(res, 200, r.value) : sendError(res, r.error);
      }
      if (id !== undefined && parts.length === 4 && method === "POST" && action === "update") {
        const body = await readJson(req, maxBody);
        const r = await options.services.update(id, body);
        if (r.ok) log(`${principal.id} updated ${id}: ${r.value.outcome}, active ${r.value.record.active.version}`);
        return r.ok ? send(res, 200, r.value) : sendError(res, r.error);
      }
      if (id !== undefined && parts.length === 4 && method === "POST" && action === "rollback") {
        const r = await options.services.rollback(id);
        if (r.ok) log(`${principal.id} rolled back ${id} to ${r.value.active.version}`);
        return r.ok ? send(res, 200, r.value) : sendError(res, r.error);
      }
    }
    send(res, 404, { error: { code: "not-found", message: `no route for ${method} ${url.pathname}`, retryable: false } });
  }

  return createServer((req, res) => {
    route(req, res).catch((e: unknown) => {
      if (e instanceof HttpError) return sendError(res, e.error, e.status);
      log(`request failed: ${e instanceof Error ? e.message : String(e)}`);
      if (!res.headersSent) send(res, 500, { error: { code: "upstream-error", message: "internal error", retryable: false } });
      else res.end();
    });
  });
}
