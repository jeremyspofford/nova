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
