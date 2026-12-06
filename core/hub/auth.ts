// Request authentication for the hub (contracts/ports/request-auth.port.ts).
//
// Two implementations live here until web SSO lands:
// - DenyAllRequestAuth, the default: every request is refused.
// - DevLoopbackRequestAuth, for development only, used only when the hub is
//   started with the explicit --dev-auth flag on a loopback address. It lets
//   in requests that come straight from this machine, as the owner.
//
// Authentik (#27, docs/spec/13-build-vs-integrate-map-v3.md) lands as an
// adapter behind the same port (adapters/identity-authentik/, wired in
// core/hub/composition-root/), with a break-glass local admin. Nothing else in
// the hub changes when it does.

import { NovaPermissionDeniedError } from "@nova/contracts/errors/errors";
import { err, ok, type Result } from "@nova/contracts/errors/result";
import type { AuthRequest, Principal, RequestAuthPort } from "@nova/contracts/ports/request-auth.port";
import type { Namespace, ServiceHealth } from "@nova/contracts/schemas/common";

const deny = (message: string) => err(new NovaPermissionDeniedError(message, { reason: "permission" }));

export class DenyAllRequestAuth implements RequestAuthPort {
  async authenticate(_request: AuthRequest): Promise<Result<Principal>> {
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
const FORWARDING_HEADERS = ["forwarded", "x-forwarded-for", "x-forwarded-host", "x-real-ip"];

export class DevLoopbackRequestAuth implements RequestAuthPort {
  readonly #namespaces: Namespace[];

  constructor(options: { namespaces: Namespace[] }) {
    this.#namespaces = [...options.namespaces];
  }

  async authenticate(request: AuthRequest): Promise<Result<Principal>> {
    if (!isLoopback(request.remoteAddress)) return deny("dev sign-in only accepts requests from this machine");
    // A local reverse proxy (tunnel, tailscale serve, ...) makes remote clients look local: refuse them.
    if (FORWARDING_HEADERS.some((h) => request.headers[h] !== undefined)) {
      return deny("dev sign-in refuses proxied requests");
    }
    return ok({ id: "dev-owner", kind: "owner", displayName: "Owner (dev sign-in)", via: "dev-loopback", namespaces: [...this.#namespaces] });
  }

  async health(): Promise<ServiceHealth> {
    return { status: "healthy", checkedAt: new Date().toISOString(), message: "DEV sign-in: loopback requests are the owner" };
  }
}
