// Request authentication port: who is making an HTTP request to the hub.
//
// The hub asks this port about every request before routing it. This is the
// seam web-UI SSO plugs into: Authentik (#27, docs/spec/13-build-vs-integrate-map-v3.md)
// lands as an adapter behind it (forward-auth headers or OIDC token
// validation), with a break-glass local admin. Until then the hub ships with
// a deny-everything implementation plus a dev-only one that must be switched
// on explicitly.
//
// Pairing and device identity (novad, QR pairing) are a separate layer and
// not part of this port.
//
// Guarantees every implementation keeps:
// - Default deny. Missing, malformed, expired or unverifiable credentials
//   give NovaPermissionDeniedError (reason "permission"), never a principal.
// - No credential, token or cookie value ever appears in an error, a
//   principal or a log line.
// - authenticate() never throws; an identity provider that cannot be reached
//   gives NovaUnavailableError, which the hub treats as deny.

import type { Namespace, Result, ServiceHealth } from "./primitives.ts";

/** The parts of an HTTP request an authenticator may look at. */
export interface AuthRequest {
  method: string;
  /** Path without query string, e.g. "/api/services". */
  path: string;
  /** Header names lower-cased, as node:http gives them. */
  headers: Record<string, string | string[] | undefined>;
  /** Peer address of the TCP connection, e.g. "127.0.0.1" or "::1". */
  remoteAddress?: string;
}

/** Who the request is from. */
export interface Principal {
  /** Stable id from the identity provider, e.g. an OIDC subject. */
  id: string;
  kind: "owner" | "user" | "service" | "device";
  displayName?: string;
  /** Which authenticator vouched for it, e.g. "authentik", "dev-loopback". */
  via: string;
  /** Namespaces this principal may access (e.g. which events it may receive). */
  namespaces: Namespace[];
}

export interface RequestAuthPort {
  authenticate(request: AuthRequest): Promise<Result<Principal>>;
  health(): Promise<ServiceHealth>;
}
