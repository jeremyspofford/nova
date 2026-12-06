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

export function sendError(res: ServerResponse, error: NovaError, status = STATUS_BY_CODE[error.code] ?? 500): void {
  send(res, status, { error: error.toWire() });
}

export async function readJson(req: IncomingMessage, limit: number): Promise<unknown> {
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

/** Who a principal is, as the author or requester of a memory change. */
export function actorOf(p: Principal): Actor {
  if (p.kind === "user") {
    // Actor has no "user" kind; attributing a user's change to the owner would be a false provenance.
    throw new HttpError(401, new NovaPermissionDeniedError("only the owner, devices and services can change memory for now", { reason: "permission" }));
  }
  return { kind: p.kind, id: p.id };
}

