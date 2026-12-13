import type { Identifier } from "../schemas/common.ts";
import type { DeviceAuthRefusal } from "../schemas/device.ts";
import type { Err, Namespace, Result, ServiceHealth } from "./primitives.ts";
/** The parts of an HTTP request an authenticator may look at. */
export interface AuthRequest {
    method: string;
    /** Path without query string, e.g. "/api/services". */
    path: string;
    /** Header names lower-cased, as node:http gives them. */
    headers: Record<string, string | string[] | undefined>;
    /** Peer address of the TCP connection, e.g. "127.0.0.1" or "::1". */
    remoteAddress?: string;
    /** The path with its query string, exactly as sent: what a signed request signs. */
    target?: string;
    /** The raw body. The hub gives it when the request carries a device signature. */
    body?: Uint8Array;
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
    /** The paired phone the request was signed by, when it was. What is done only at the hub's own machine is refused to it. */
    deviceId?: Identifier;
}
/** A refusal of a signed device request, saying why, so that a phone can tell "removed" from "try again". */
export type SignedRequestRefusal = Err & {
    readonly refusal: DeviceAuthRefusal;
};
/** The reason in authenticate()'s answer, when it is a SignedRequestRefusal. */
export declare function signedRefusalOf(result: Result<Principal>): DeviceAuthRefusal | undefined;
export interface RequestAuthPort {
    authenticate(request: AuthRequest): Promise<Result<Principal>>;
    health(): Promise<ServiceHealth>;
}
