// HTTP helpers shared by the hub's route modules: JSON replies, the error
// wire form, body reading, and who a principal is as an actor.

import type { IncomingMessage, ServerResponse } from "node:http";
import { NovaInvalidInputError, NovaPermissionDeniedError, type NovaError } from "@nova/contracts/errors/errors";
import type { Principal } from "@nova/contracts/ports/request-auth.port";
import type { Actor } from "@nova/contracts/schemas/common";

export const STATUS_BY_CODE: Record<string, number> = {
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

export class HttpError {
  readonly status: number;
  readonly error: NovaError;
  constructor(status: number, error: NovaError) {
    this.status = status;
    this.error = error;
  }
}

export function send(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(text),
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  res.end(text);
}

/** HTTP status for an error: a refusal by namespace or by principal kind is 403 (signed in, not allowed); other permission-denied is 401. */
export function statusOf(error: NovaError): number {
  if (error.code === "permission-denied" && (error.details?.["reason"] === "namespace" || error.details?.["reason"] === "approval-tier")) return 403;
  return STATUS_BY_CODE[error.code] ?? 500;
}

export function sendError(res: ServerResponse, error: NovaError, status = statusOf(error)): void {
  send(res, status, { error: error.toWire() });
}

export async function readJson(req: IncomingMessage, limit: number): Promise<unknown> {
  return parseJson(await readBody(req, limit, true));
}

export function parseJson(body: Buffer): unknown {
  if (body.length === 0) throw new HttpError(400, new NovaInvalidInputError("request body is empty; expected JSON"));
  try {
    return JSON.parse(body.toString("utf8"));
  } catch {
    // Never the parser's message: it quotes the body, and a body can hold a pairing code.
    throw new HttpError(400, new NovaInvalidInputError("request body is not valid JSON"));
  }
}

/** Bodies already read: a signed request's is read to check its signature, before its route reads it. */
const bodies = new WeakMap<IncomingMessage, Buffer>();

/** The raw body. A non-empty body (or any body when `required`) must be JSON. */
export async function readBody(req: IncomingMessage, limit: number, required: boolean): Promise<Buffer> {
  const type = req.headers["content-type"];
  const announced = req.headers["content-length"] !== undefined && req.headers["content-length"] !== "0";
  const chunked = req.headers["transfer-encoding"] !== undefined;
  if ((required || announced || chunked) && (type === undefined || !/^application\/json\s*(;|$)/i.test(type))) {
    throw new HttpError(415, new NovaInvalidInputError("request body must be sent with Content-Type: application/json"));
  }
  const kept = bodies.get(req);
  if (kept) return kept;
  // Nothing more to come: left alone, since reading to the end closes the request, which some routes listen for.
  if (!required && !announced && !chunked) return Buffer.alloc(0);
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > limit) throw new HttpError(413, new NovaInvalidInputError(`request body is larger than ${limit} bytes`));
    chunks.push(chunk as Buffer);
  }
  const body = Buffer.concat(chunks);
  bodies.set(req, body);
  return body;
}

/** Who a principal is, as the author or requester of a memory change. */
export function actorOf(p: Principal): Actor {
  if (p.kind === "user") {
    // Actor has no "user" kind; attributing a user's change to the owner would be a false provenance.
    throw new HttpError(403, new NovaPermissionDeniedError("only the owner, devices and services can change memory for now", { reason: "permission" }));
  }
  return { kind: p.kind, id: p.id };
}

