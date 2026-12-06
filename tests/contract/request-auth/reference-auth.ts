// Reference RequestAuthPort implementation, used only to prove the contract
// suite (suite.ts) is passable and catches what it should. Not wired into the
// hub. It models the shape of a real IdP integration without a vendor:
//
// - ReferenceIdp issues HMAC-signed bearer tokens and publishes its signing
//   key; it can be taken offline, as a stopped or unreachable IdP would be.
// - ReferenceRequestAuth reads "Authorization: Bearer <token>", fetches the
//   key from the IdP on every request (no cache, so "unreachable" is
//   observable), verifies signature and expiry, and maps the token's claims to
//   a principal. Every failure is translated to a Nova error with a fixed
//   message: no token text, claim or header ever reaches an error.
//
// Token: base64url(JSON claims) "." base64url(HMAC-SHA256(claims part)).

import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { NovaPermissionDeniedError, NovaUnavailableError } from "@nova/contracts/errors/errors";
import { err, ok, type Result } from "@nova/contracts/errors/result";
import type { AuthRequest, Principal, RequestAuthPort } from "@nova/contracts/ports/request-auth.port";
import type { Namespace, ServiceHealth } from "@nova/contracts/schemas/common";

interface Claims {
  sub: string;
  kind: Principal["kind"];
  ns: Namespace[];
  /** Expiry, ms since the epoch. */
  exp: number;
}

export interface Subject {
  id: string;
  kind: Principal["kind"];
  namespaces: Namespace[];
}

const KINDS: readonly string[] = ["owner", "user", "service", "device"];
const NAMESPACE = /^[a-z0-9]+(-[a-z0-9]+)*(\/[a-z0-9]+(-[a-z0-9]+)*)*$/;
const MAX_TOKEN = 4096;

function sign(key: Buffer, data: string): string {
  return createHmac("sha256", key).update(data).digest("base64url");
}

export class ReferenceIdp {
  readonly #key = randomBytes(32);
  #online = true;

  issue(subject: Subject, options: { ttlMs?: number } = {}): string {
    const claims: Claims = { sub: subject.id, kind: subject.kind, ns: [...subject.namespaces], exp: Date.now() + (options.ttlMs ?? 60_000) };
    const body = Buffer.from(JSON.stringify(claims)).toString("base64url");
    return `${body}.${sign(this.#key, body)}`;
  }

  /** The verification key, as a JWKS endpoint would publish it. */
  async signingKey(): Promise<Buffer> {
    if (!this.#online) throw new Error("connect ECONNREFUSED");
    return this.#key;
  }

  goOffline(): void {
    this.#online = false;
  }
}

const deny = () => err(new NovaPermissionDeniedError("sign-in required: no valid credential on this request", { reason: "permission" }));

function parseClaims(body: string): Claims | undefined {
  let value: unknown;
  try {
    value = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
  } catch {
    return undefined;
  }
  if (typeof value !== "object" || value === null) return undefined;
  const c = value as Record<string, unknown>;
  if (typeof c["sub"] !== "string" || c["sub"] === "") return undefined;
  if (typeof c["kind"] !== "string" || !KINDS.includes(c["kind"])) return undefined;
  if (typeof c["exp"] !== "number") return undefined;
  const ns = c["ns"];
  if (!Array.isArray(ns) || !ns.every((n): n is string => typeof n === "string" && NAMESPACE.test(n))) return undefined;
  return { sub: c["sub"], kind: c["kind"] as Principal["kind"], ns, exp: c["exp"] };
}

export class ReferenceRequestAuth implements RequestAuthPort {
  readonly #idp: ReferenceIdp;

  constructor(options: { idp: ReferenceIdp }) {
    this.#idp = options.idp;
  }

  async authenticate(request: AuthRequest): Promise<Result<Principal>> {
    const header = request.headers["authorization"];
    // Absent, empty, or sent twice: no single credential to judge.
    if (typeof header !== "string") return deny();
    const match = /^Bearer ([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/.exec(header);
    if (!match || header.length > MAX_TOKEN) return deny();
    const [, body = "", signature = ""] = match;

    let key: Buffer;
    try {
      key = await this.#idp.signingKey();
    } catch {
      return err(new NovaUnavailableError("the identity provider cannot be reached, so sign-in cannot be checked"));
    }

    const expected = Buffer.from(sign(key, body));
    const given = Buffer.from(signature);
    if (expected.length !== given.length || !timingSafeEqual(expected, given)) return deny();

    const claims = parseClaims(body);
    if (!claims || claims.exp <= Date.now()) return deny();
    return ok({ id: claims.sub, kind: claims.kind, via: "reference", namespaces: [...claims.ns] });
  }

  async health(): Promise<ServiceHealth> {
    const checkedAt = new Date().toISOString();
    try {
      await this.#idp.signingKey();
      return { status: "healthy", checkedAt };
    } catch {
      return { status: "unhealthy", checkedAt, message: "the identity provider cannot be reached" };
    }
  }
}
