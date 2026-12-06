// Contract suite for contracts/ports/request-auth.port.ts. Every request
// authenticator (Authentik, the break-glass local admin, any later IdP) runs
// these identical cases. The suite is vendor neutral: it never builds a
// credential itself. The adapter's harness mints them, in whatever form the
// adapter reads (bearer token, session cookie, forward-auth headers, ...).
//
// Entry point:
//
//   import { requestAuthContract } from "../../tests/contract/request-auth/suite.ts";
//
//   requestAuthContract("authentik", async () => {
//     const idp = await startTestIdp();            // however the adapter's tests get one
//     const auth = new AuthentikRequestAuth({ ... });
//     return {
//       auth,
//       credentials: {
//         valid: (scope) => idp.signIn(scope === "narrow" ? "alice" : "bob"),
//         expired: () => idp.expiredSession("alice"),
//         unverifiable: () => idp.forgedSession("alice"),
//         malformed: () => [...],
//       },
//       makeIdpUnreachable: () => idp.stop(),
//       cleanup: () => idp.stop(),
//     };
//   });
//
// Every minted credential comes back as a MintedRequest: the AuthRequest that
// carries it, plus `secrets`, the credential values placed in it (token,
// cookie value, ...). The suite asserts none of those values, nor any long
// slice of one, appears in a principal (JSON.stringify) or an error
// (toWire(), message). The suite itself is proven against the reference
// authenticator in reference-auth.ts (reference.test.ts).
//
// What the suite holds every adapter to (the port's documented guarantees):
// - A valid credential gives a principal with the expected id, kind and
//   namespaces, and two differently scoped credentials give different
//   namespaces: scoping comes from the credential, not the adapter.
// - Default deny: missing, malformed, expired and unverifiable credentials
//   give NovaPermissionDeniedError with reason "permission", never a principal.
// - An identity provider that cannot be reached gives NovaUnavailableError
//   for an otherwise valid credential, and health() stops reporting healthy.
// - authenticate() never throws, whatever the request looks like.
// - No credential value appears in a principal or an error.

import { afterEach, describe, expect, it } from "vitest";
import { NovaError, NovaPermissionDeniedError, NovaUnavailableError } from "@nova/contracts/errors/errors";
import type { Result } from "@nova/contracts/errors/result";
import type { AuthRequest, Principal, RequestAuthPort } from "@nova/contracts/ports/request-auth.port";
import type { Namespace } from "@nova/contracts/schemas/common";

/** A request carrying a credential the harness minted. */
export interface MintedRequest {
  request: AuthRequest;
  /** Every credential value placed in the request (token, cookie value, signed header, ...). Never empty strings. */
  secrets: string[];
}

/** What the adapter must produce for a valid credential. */
export interface ExpectedPrincipal {
  id: string;
  kind: Principal["kind"];
  /** Compared as a set. */
  namespaces: Namespace[];
}

export interface ValidMintedRequest extends MintedRequest {
  expected: ExpectedPrincipal;
}

export interface CredentialMinter {
  /**
   * A credential the adapter accepts. "narrow" and "wide" must be two
   * different principals whose namespace sets differ, so the suite can see
   * that scope comes from the credential.
   */
  valid(scope: "narrow" | "wide"): Promise<ValidMintedRequest>;
  /** A credential that verified once but whose lifetime has ended. */
  expired(): Promise<MintedRequest>;
  /** Well formed, but its signature or issuer cannot be verified (forged, wrong key, unknown session). */
  unverifiable(): Promise<MintedRequest>;
  /** At least one request whose credential is present but cannot be parsed. */
  malformed(): Promise<MintedRequest[]>;
}

export interface RequestAuthHarness {
  auth: RequestAuthPort;
  credentials: CredentialMinter;
  /** From now on the identity provider cannot be reached (stopped, wrong address, network cut). */
  makeIdpUnreachable(): Promise<void>;
  /** Stops anything the harness started. */
  cleanup?(): Promise<void>;
}

/** A request with no credential at all. */
export function bareRequest(overrides: Partial<AuthRequest> = {}): AuthRequest {
  return { method: "GET", path: "/api/services", headers: {}, remoteAddress: "127.0.0.1", ...overrides };
}

const NAMESPACE = /^[a-z0-9]+(-[a-z0-9]+)*(\/[a-z0-9]+(-[a-z0-9]+)*)*$/;
const KINDS: Principal["kind"][] = ["owner", "user", "service", "device"];
/** Slices of a secret this long or longer must not appear either (a truncated token is still a leak). */
const MIN_LEAK = 12;

/**
 * Fails when any secret, or any MIN_LEAK-long slice of one, appears in `text`.
 * Exported so the check itself is tested (reference.test.ts).
 */
export function findCredentialLeak(text: string, secrets: string[]): string | undefined {
  for (const secret of secrets) {
    if (secret === "") continue;
    if (text.includes(secret)) return secret;
    for (let i = 0; i + MIN_LEAK <= secret.length; i += 1) {
      const slice = secret.slice(i, i + MIN_LEAK);
      if (text.includes(slice)) return slice;
    }
  }
  return undefined;
}

function expectNoLeak(where: string, text: string, secrets: string[]): void {
  const leaked = findCredentialLeak(text, secrets);
  expect(leaked, `${where} contains credential material`).toBeUndefined();
}

/** Every serialised form of an error a caller could log or send. */
function errorTexts(error: NovaError): string[] {
  return [JSON.stringify(error.toWire()), JSON.stringify(error), error.message, JSON.stringify(error.details)];
}

async function authenticate(auth: RequestAuthPort, request: AuthRequest): Promise<Result<Principal>> {
  // authenticate() must never throw; a rejection fails the test here with a clear message.
  let result: Result<Principal> | undefined;
  let thrown: unknown;
  try {
    result = await auth.authenticate(request);
  } catch (e) {
    thrown = e;
  }
  expect(thrown, "authenticate() threw instead of returning a Result").toBeUndefined();
  return result as Result<Principal>;
}

function expectDenied(result: Result<Principal>, secrets: string[]): void {
  expect(result.ok, "a principal was returned for a credential that must be denied").toBe(false);
  if (result.ok) return;
  expect(result.error).toBeInstanceOf(NovaPermissionDeniedError);
  const wire = result.error.toWire();
  expect(wire.code).toBe("permission-denied");
  expect(wire.details?.["reason"]).toBe("permission");
  for (const text of errorTexts(result.error)) expectNoLeak("the error", text, secrets);
}

function expectPrincipal(result: Result<Principal>, minted: ValidMintedRequest): Principal {
  if (!result.ok) {
    expect.fail(`a valid credential was refused: ${result.error.code}: ${result.error.message}`);
  }
  const p = result.value;
  expect(p.id).toBe(minted.expected.id);
  expect(p.kind).toBe(minted.expected.kind);
  expect(KINDS).toContain(p.kind);
  expect(typeof p.via).toBe("string");
  expect(p.via.length).toBeGreaterThan(0);
  if (p.displayName !== undefined) expect(typeof p.displayName).toBe("string");
  expect(Array.isArray(p.namespaces)).toBe(true);
  for (const ns of p.namespaces) expect(ns).toMatch(NAMESPACE);
  expect(new Set(p.namespaces)).toEqual(new Set(minted.expected.namespaces));
  expectNoLeak("the principal", JSON.stringify(p), minted.secrets);
  return p;
}

export function requestAuthContract(name: string, make: () => Promise<RequestAuthHarness>): void {
  describe(`request auth contract: ${name}`, () => {
    let current: RequestAuthHarness | undefined;
    const setup = async (): Promise<RequestAuthHarness> => (current = await make());
    afterEach(async () => {
      await current?.cleanup?.();
      current = undefined;
    });

    describe("accepts", () => {
      it("a valid credential, as the principal it names, with its namespaces", async () => {
        const h = await setup();
        const minted = await h.credentials.valid("narrow");
        expectPrincipal(await authenticate(h.auth, minted.request), minted);
      });

      it("differently scoped credentials as different principals with their own namespaces", async () => {
        const h = await setup();
        const narrow = await h.credentials.valid("narrow");
        const wide = await h.credentials.valid("wide");
        expect(new Set(narrow.expected.namespaces), "harness: narrow and wide must differ in namespaces").not.toEqual(
          new Set(wide.expected.namespaces),
        );
        const a = expectPrincipal(await authenticate(h.auth, narrow.request), narrow);
        const b = expectPrincipal(await authenticate(h.auth, wide.request), wide);
        expect(new Set(a.namespaces)).not.toEqual(new Set(b.namespaces));
      });

      it("the same credential again, with the same answer", async () => {
        const h = await setup();
        const minted = await h.credentials.valid("narrow");
        const first = expectPrincipal(await authenticate(h.auth, minted.request), minted);
        const second = expectPrincipal(await authenticate(h.auth, minted.request), minted);
        expect(second).toEqual(first);
      });

      it("returns a principal the caller cannot use to change the adapter's state", async () => {
        const h = await setup();
        const minted = await h.credentials.valid("narrow");
        const first = expectPrincipal(await authenticate(h.auth, minted.request), minted);
        first.namespaces.push("tampered");
        expectPrincipal(await authenticate(h.auth, minted.request), minted);
      });
    });

    describe("denies by default", () => {
      it("a request with no credential, from this machine or elsewhere", async () => {
        const h = await setup();
        for (const remoteAddress of ["127.0.0.1", "::1", "203.0.113.9"]) {
          expectDenied(await authenticate(h.auth, bareRequest({ remoteAddress })), []);
        }
        const { remoteAddress: _, ...noPeer } = bareRequest();
        expectDenied(await authenticate(h.auth, noPeer), []);
      });

      it("a valid request with its credential removed", async () => {
        const h = await setup();
        const minted = await h.credentials.valid("wide");
        expectDenied(await authenticate(h.auth, { ...minted.request, headers: {} }), minted.secrets);
      });

      it("a malformed credential", async () => {
        const h = await setup();
        const all = await h.credentials.malformed();
        expect(all.length, "harness: malformed() must give at least one request").toBeGreaterThan(0);
        for (const minted of all) expectDenied(await authenticate(h.auth, minted.request), minted.secrets);
      });

      it("an expired credential", async () => {
        const h = await setup();
        const minted = await h.credentials.expired();
        expectDenied(await authenticate(h.auth, minted.request), minted.secrets);
      });

      it("an unverifiable credential", async () => {
        const h = await setup();
        const minted = await h.credentials.unverifiable();
        expectDenied(await authenticate(h.auth, minted.request), minted.secrets);
      });

      it("odd request shapes without throwing", async () => {
        const h = await setup();
        const minted = await h.credentials.valid("narrow");
        const odd: AuthRequest[] = [
          bareRequest({ headers: { authorization: undefined, cookie: undefined } }),
          bareRequest({ headers: { authorization: ["", ""], cookie: [""] } }),
          bareRequest({ headers: { authorization: "x".repeat(64 * 1024) } }),
          bareRequest({ method: "", path: "" }),
        ];
        for (const request of odd) expectDenied(await authenticate(h.auth, request), minted.secrets);
      });
    });

    describe("identity provider unreachable", () => {
      it("gives unavailable for a valid credential, never a principal", async () => {
        const h = await setup();
        const minted = await h.credentials.valid("narrow");
        await h.makeIdpUnreachable();
        const r = await authenticate(h.auth, minted.request);
        expect(r.ok, "a principal was returned while the identity provider was unreachable").toBe(false);
        if (r.ok) return;
        expect(r.error).toBeInstanceOf(NovaUnavailableError);
        expect(r.error.toWire().code).toBe("unavailable");
        for (const text of errorTexts(r.error)) expectNoLeak("the error", text, minted.secrets);
      });

      it("is reported by health()", async () => {
        const h = await setup();
        const before = await h.auth.health();
        expect(before.status).toBe("healthy");
        await h.makeIdpUnreachable();
        const after = await h.auth.health();
        expect(after.status).not.toBe("healthy");
        expect(typeof after.checkedAt).toBe("string");
        expect(Number.isNaN(Date.parse(after.checkedAt))).toBe(false);
      });
    });

    describe("never reveals a credential", () => {
      it("in health()", async () => {
        const h = await setup();
        const secrets = [
          ...(await h.credentials.valid("narrow")).secrets,
          ...(await h.credentials.expired()).secrets,
          ...(await h.credentials.unverifiable()).secrets,
        ];
        expectNoLeak("health()", JSON.stringify(await h.auth.health()), secrets);
        await h.makeIdpUnreachable();
        expectNoLeak("health()", JSON.stringify(await h.auth.health()), secrets);
      });

      it("in a principal or error, even when another principal's credential was seen first", async () => {
        const h = await setup();
        const narrow = await h.credentials.valid("narrow");
        const wide = await h.credentials.valid("wide");
        const expired = await h.credentials.expired();
        const all = [...narrow.secrets, ...wide.secrets, ...expired.secrets];
        const a = await authenticate(h.auth, narrow.request);
        const b = await authenticate(h.auth, wide.request);
        const c = await authenticate(h.auth, expired.request);
        for (const r of [a, b]) {
          expect(r.ok).toBe(true);
          if (r.ok) expectNoLeak("a principal", JSON.stringify(r.value), all);
        }
        expect(c.ok).toBe(false);
        if (!c.ok) for (const text of errorTexts(c.error)) expectNoLeak("the error", text, all);
      });
    });
  });
}
