// Request authentication for the hub (contracts/ports/request-auth.port.ts).
//
// Two implementations live here until web SSO lands:
// - DenyAllRequestAuth, the default: every request is refused.
// - DevTokenRequestAuth, for development only, used only when the hub is
//   started with the explicit --dev-auth flag on a loopback address. The hub
//   generates a random token at every start (DevTokenRequestAuth.newToken()),
//   prints it once and writes it to a 0600 file in its data directory; a
//   request is the owner only when it carries "Authorization: Bearer <token>",
//   comes straight from this machine, and was not forwarded by a proxy. No
//   token, no entry: a web page in the owner's browser cannot borrow the
//   sign-in, because it does not know the token.
//
// Both pass the request-auth contract suite (tests/contract/request-auth/hub-auth.test.ts).
//
// PairedPhoneAuth stands in front of either: a request signed by a phone the
// owner paired at the hub's machine is the owner's (owner, 2026-12-06); any
// other request goes to the one behind it. The hub keeps only the phone's
// public key (core/devices), so nothing here can be copied and used, and each
// signed request is good once. It is not an ambient credential (no cookie), so
// another page cannot borrow it.
//
// Authentik (#27, docs/spec/13-build-vs-integrate-map-v3.md) lands as an
// adapter behind the same port (adapters/identity-authentik/, wired in
// core/hub/composition-root/), with a break-glass local admin. Nothing else in
// the hub changes when it does.

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { NovaPermissionDeniedError } from "@nova/contracts/errors/errors";
import { err, ok, type Result } from "@nova/contracts/errors/result";
import { parseDeviceSignatureHeader, type DeviceRegistryPort } from "@nova/contracts/ports/device-registry.port";
import type { AuthRequest, Principal, RequestAuthPort, SignedRequestRefusal } from "@nova/contracts/ports/request-auth.port";
import type { Namespace, ServiceHealth } from "@nova/contracts/schemas/common";
import type { DeviceRecord } from "@nova/contracts/schemas/device";

const deny = (message: string) => err(new NovaPermissionDeniedError(message, { reason: "permission" }));

export interface AuthOptions {
  /** Where refusals are logged. Lines never contain a credential. */
  log?: (line: string) => void;
}

export class DenyAllRequestAuth implements RequestAuthPort {
  readonly #log: (line: string) => void;

  constructor(options: AuthOptions = {}) {
    this.#log = options.log ?? (() => {});
  }

  async authenticate(request: AuthRequest): Promise<Result<Principal>> {
    this.#log(`deny-all: refused ${clipForLog(request.method)} ${clipForLog(request.path)}`);
    return deny("this hub has no sign-in configured yet, so it refuses every request (web sign-in arrives with SSO, #27)");
  }

  async health(): Promise<ServiceHealth> {
    return { status: "healthy", checkedAt: new Date().toISOString(), message: "deny-all: no authenticator configured" };
  }
}

/** True for 127.0.0.0/8, ::1 and IPv4-mapped loopback. */
export function isLoopback(address: string | undefined): boolean {
  if (!address) return false;
  const v4 = address.startsWith("::ffff:") ? address.slice(7) : address;
  return v4 === "::1" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(v4);
}

/** Headers a reverse proxy adds; their presence means the peer address is not the real client. */
const FORWARDING_HEADERS = ["forwarded", "x-forwarded-for", "x-forwarded-host", "x-real-ip", "via"];
const LOCAL_HOST = /^(127\.0\.0\.1|localhost|\[::1\])(:\d{1,5})?$/i;

/**
 * Why a request is not from this machine; undefined when it looks to be. A
 * reverse proxy here (`tailscale serve`, a tunnel) makes everyone look local,
 * so a loopback peer is not enough: no proxy's header may be there, and the
 * Host asked for must be this machine's own name (`tailscale serve` passes the
 * tailnet name on; a forwarder that adds no header at all does too, from a
 * browser). Every header can be left out or forged by something that talks to
 * such a forwarder itself, so this is never enough alone: it is asked on top
 * of a sign-in.
 */
export function notFromHere(request: Pick<AuthRequest, "headers" | "remoteAddress">): string | undefined {
  if (!isLoopback(request.remoteAddress)) return "not from this machine";
  if (FORWARDING_HEADERS.some((h) => request.headers[h] !== undefined) || Object.keys(request.headers).some((h) => h.startsWith("tailscale-"))) return "proxied request";
  const host = request.headers["host"];
  if (host !== undefined && (typeof host !== "string" || !LOCAL_HOST.test(host))) return "asked for by another name than this machine's own";
  return undefined;
}

/** Method and path are the caller's text: keep log lines short and on one line. */
function clipForLog(s: string): string {
  const one = s.replace(/[^\x20-\x7e]/g, "?");
  return one.length > 80 ? `${one.slice(0, 80)}...` : one;
}

/** One token the dev sign-in accepts, and who it signs in. */
export interface DevGrant {
  token: string;
  /** Principal id, e.g. "dev-owner". */
  id: string;
  namespaces: Namespace[];
  /** Ms since the epoch after which the token is refused. Default: valid for the life of the hub process. */
  expiresAt?: number;
}

interface StoredGrant {
  digest: Buffer;
  id: string;
  namespaces: Namespace[];
  expiresAt?: number;
}

const TOKEN = /^[A-Za-z0-9_-]{32,256}$/;
const digest = (s: string): Buffer => createHash("sha256").update(s).digest();

export class DevTokenRequestAuth implements RequestAuthPort {
  readonly #grants: StoredGrant[];
  readonly #log: (line: string) => void;

  /** A fresh random token: 32 bytes, base64url. */
  static newToken(): string {
    return randomBytes(32).toString("base64url");
  }

  constructor(options: AuthOptions & { grants: DevGrant[] }) {
    if (options.grants.length === 0) throw new Error("dev sign-in needs at least one token");
    this.#grants = options.grants.map((g) => {
      if (!TOKEN.test(g.token)) throw new Error("a dev sign-in token must be 32-256 base64url characters");
      return { digest: digest(g.token), id: g.id, namespaces: [...g.namespaces], ...(g.expiresAt !== undefined ? { expiresAt: g.expiresAt } : {}) };
    });
    this.#log = options.log ?? (() => {});
  }

  async authenticate(request: AuthRequest): Promise<Result<Principal>> {
    const refuse = (why: string) => {
      this.#log(`dev sign-in: refused ${clipForLog(request.method)} ${clipForLog(request.path)}: ${why}`);
      return deny("sign-in required: send the dev sign-in token as a bearer token, from this machine");
    };
    const away = notFromHere(request);
    if (away !== undefined) return refuse(away);
    const header = request.headers["authorization"];
    if (typeof header !== "string") return refuse("no single authorization header");
    const match = /^Bearer ([A-Za-z0-9_-]{1,256})$/.exec(header);
    if (!match) return refuse("not a bearer token");
    const given = digest(match[1] ?? "");
    // Compare against every grant, in constant time per grant.
    let found: StoredGrant | undefined;
    for (const g of this.#grants) if (timingSafeEqual(g.digest, given)) found = g;
    if (!found) return refuse("unknown token");
    if (found.expiresAt !== undefined && found.expiresAt <= Date.now()) return refuse("token has expired");
    return ok({ id: found.id, kind: "owner", displayName: "Owner (dev sign-in)", via: "dev-token", namespaces: [...found.namespaces] });
  }

  async health(): Promise<ServiceHealth> {
    return { status: "healthy", checkedAt: new Date().toISOString(), message: "DEV sign-in: bearer token from this machine is the owner" };
  }
}

export class PairedPhoneAuth implements RequestAuthPort {
  readonly #devices: Pick<DeviceRegistryPort, "authenticate" | "getDevice">;
  readonly #namespaces: (phone: DeviceRecord) => Namespace[];
  readonly #otherwise: RequestAuthPort;

  constructor(options: {
    devices: Pick<DeviceRegistryPort, "authenticate" | "getDevice">;
    /** What the owner may reach from this phone. */
    namespaces: (phone: DeviceRecord) => Namespace[];
    /** Every request that carries no device signature. */
    otherwise: RequestAuthPort;
  }) {
    this.#devices = options.devices;
    this.#namespaces = options.namespaces;
    this.#otherwise = options.otherwise;
  }

  async authenticate(request: AuthRequest): Promise<Result<Principal>> {
    if (!parseDeviceSignatureHeader(request.headers["authorization"])) return this.#otherwise.authenticate(request);
    const signed = await this.#devices.authenticate({
      method: request.method,
      path: request.target ?? request.path,
      headers: request.headers,
      body: request.body ?? new Uint8Array(),
    });
    if (!signed.ok) {
      const refused: SignedRequestRefusal = { ok: false, error: signed.error, refusal: signed.refusal };
      return refused;
    }
    if (signed.value.kind !== "device") return deny("this device is not paired yet");
    const phone = await this.#devices.getDevice(signed.value.deviceId);
    if (!phone.ok || phone.value.kind !== "phone") return deny("only the owner's phone signs in with its key; a paired machine has none of the owner's powers");
    const { deviceId, name } = phone.value;
    return ok({ id: deviceId, kind: "owner", displayName: `Owner (${name})`, via: "paired-phone", namespaces: [...this.#namespaces(phone.value)], deviceId });
  }

  health(): Promise<ServiceHealth> {
    return this.#otherwise.health();
  }
}
