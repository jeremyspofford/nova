// Contract suite for contracts/ports/request-auth.port.ts. Every request
// authenticator (Authentik, the break-glass local admin, the hub's dev
// sign-in, deny-all, any later IdP) runs these identical cases. The suite is
// vendor neutral: it never builds a credential itself. The adapter's harness
// mints them, in whatever form the adapter reads (bearer token, session
// cookie, forward-auth headers, ...).
//
// Entry point:
//
//   import { requestAuthContract } from "../../tests/contract/request-auth/suite.ts";
//
//   requestAuthContract("authentik", { accepts: "credentials", idpUnreachable: "fails-closed" }, async () => {
//     const idp = await startTestIdp();            // however the adapter's tests get one
//     const logs: string[] = [];
//     const auth = new AuthentikRequestAuth({ ..., log: (l) => logs.push(l) });
//     return {
//       auth,
//       credentials: {
//         valid: (scope) => idp.signIn(scope === "narrow" ? "alice" : "bob"),
//         expired: () => idp.expiredSession("alice"),
//         unverifiable: () => idp.forgedSession("alice"),
//         malformed: () => [...],
//       },
//       makeIdpUnreachable: () => idp.stop(),
//       logs: () => logs,
//       cleanup: () => idp.stop(),
//     };
//   });
//
// The second argument declares, up front, what the implementation documents:
//
// - accepts: "credentials" (it signs people in) or "nothing" (it refuses
//   every request, e.g. deny-all). For "nothing" the accept cases are
//   reported as skipped, by name, with the reason; every deny case still runs,
//   and the harness gives no valid() minter.
// - idpUnreachable: what happens when the identity provider cannot be reached.
//   "fails-closed": a valid credential gives NovaUnavailableError, health()
//     is unhealthy.
//   "cached-keys": within the key cache window a valid credential keeps
//     working and health() reports degraded; once the cache has expired
//     (the harness's expireKeyCache()) it fails closed as above.
//   "no-provider": there is no identity provider to lose (break-glass local
//     admin, a dev token, deny-all); the unreachable cases are skipped with
//     that reason, and the suite checks health() is healthy instead.
// The suite checks the harness matches its declaration.
//
// Every minted credential comes back as a MintedRequest: the AuthRequest that
// carries it, plus `secrets`, the credential values placed in it (token,
// cookie value, ...). The suite asserts none of those values, nor any long
// slice of one, appears in a principal (JSON.stringify), an error (toWire(),
// message), health(), or any line the implementation logged (the harness
// passes it a logger and hands the lines back through logs()). The suite
// itself is proven against the reference authenticator in reference-auth.ts
// (reference.test.ts), in both its fails-closed and cached-keys forms.
//
// What the suite holds every adapter to (the port's documented guarantees):
// - A valid credential gives a principal with the expected id, kind and
//   namespaces, and two differently scoped credentials give different
//   namespaces: scoping comes from the credential, not the adapter.
// - Default deny: missing, malformed, expired and unverifiable credentials
//   give NovaPermissionDeniedError with reason "permission", never a principal.
// - An unreachable identity provider is handled as declared (above); it never
//   lets an unverified credential through.
// - authenticate() never throws, whatever the request looks like.
// - No credential value appears in a principal, an error, health() or a log line.

import { randomBytes } from "node:crypto";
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
   * that scope comes from the credential. Absent exactly when the
   * implementation is declared to accept nothing.
   */
  valid?(scope: "narrow" | "wide"): Promise<ValidMintedRequest>;
  /**
   * A credential that verified once but whose lifetime has ended. An
   * implementation that accepts nothing mints one shaped like a real one.
   */
  expired(): Promise<MintedRequest>;
  /** Well formed, but its signature or issuer cannot be verified (forged, wrong key, unknown session). */
  unverifiable(): Promise<MintedRequest>;
  /** At least one request whose credential is present but cannot be parsed. */
  malformed(): Promise<MintedRequest[]>;
}

export interface RequestAuthDeclaration {
  accepts: "credentials" | "nothing";
  idpUnreachable: "fails-closed" | "cached-keys" | "no-provider";
  /** "single-use": a minted credential is good for one request (it is signed); sent again it is denied. Default "reusable". */
  credential?: "reusable" | "single-use";
  /** Plain words: why accept cases or the unreachable cases do not apply (shown in the skipped test names). */
  reason?: string;
}

export interface RequestAuthHarness {
  auth: RequestAuthPort;
  credentials: CredentialMinter;
  /**
   * From now on the identity provider cannot be reached (stopped, wrong
   * address, network cut). Required unless the declaration is "no-provider".
   */
  makeIdpUnreachable?(): Promise<void>;
  /** "cached-keys" only, and required there: the key cache window ends now. */
  expireKeyCache?(): Promise<void>;
  /** Every line the implementation logged so far (the harness gives it a logger). */
  logs(): string[];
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

/** Values for odd-shaped headers: distinctive, so a leak of one is found. */
const oddValue = (): string => `odd-${randomBytes(12).toString("base64url")}`;

export function requestAuthContract(name: string, declared: RequestAuthDeclaration, make: () => Promise<RequestAuthHarness>): void {
  const acceptsCredentials = declared.accepts === "credentials";
  const hasProvider = declared.idpUnreachable !== "no-provider";
  const why = declared.reason ?? "declared by the implementation";
  const itAccepting = acceptsCredentials ? it : it.skip;
  const acceptSuffix = acceptsCredentials ? "" : ` (not applicable: accepts nothing; ${why})`;
  const providerSuffix = hasProvider ? "" : ` (not applicable: no identity provider; ${why})`;

  describe(`request auth contract: ${name}`, () => {
    let current: RequestAuthHarness | undefined;
    /** Every secret minted or sent in the current test, for the log check. */
    let seen: string[] = [];
    const remember = <T extends MintedRequest>(m: T): T => {
      seen.push(...m.secrets);
      return m;
    };
    const setup = async (): Promise<RequestAuthHarness> => {
      const h = await make();
      const c = h.credentials;
      current = {
        ...h,
        credentials: {
          ...(c.valid ? { valid: async (scope: "narrow" | "wide") => remember(await c.valid!(scope)) } : {}),
          expired: async () => remember(await c.expired()),
          unverifiable: async () => remember(await c.unverifiable()),
          malformed: async () => (await c.malformed()).map(remember),
        },
      };
      return current;
    };
    const valid = (h: RequestAuthHarness, scope: "narrow" | "wide") => {
      if (!h.credentials.valid) expect.fail("harness: valid() is required for an implementation that accepts credentials");
      return h.credentials.valid(scope);
    };
    afterEach(async () => {
      const h = current;
      current = undefined;
      const secrets = seen;
      seen = [];
      if (!h) return;
      try {
        for (const line of h.logs()) expectNoLeak("a log line", line, secrets);
      } finally {
        await h.cleanup?.();
      }
    });

    it("the harness matches its declaration", async () => {
      const h = await setup();
      expect(typeof h.credentials.valid === "function", "valid() is present exactly when the implementation accepts credentials").toBe(
        acceptsCredentials,
      );
      expect(typeof h.makeIdpUnreachable === "function", "makeIdpUnreachable() is present exactly when there is a provider").toBe(hasProvider);
      expect(typeof h.expireKeyCache === "function", "expireKeyCache() is present exactly for cached-keys").toBe(
        declared.idpUnreachable === "cached-keys",
      );
      expect(Array.isArray(h.logs())).toBe(true);
    });

    describe("accepts", () => {
      itAccepting(`a valid credential, as the principal it names, with its namespaces${acceptSuffix}`, async () => {
        const h = await setup();
        const minted = await valid(h, "narrow");
        expectPrincipal(await authenticate(h.auth, minted.request), minted);
      });

      itAccepting(`differently scoped credentials as different principals with their own namespaces${acceptSuffix}`, async () => {
        const h = await setup();
        const narrow = await valid(h, "narrow");
        const wide = await valid(h, "wide");
        expect(new Set(narrow.expected.namespaces), "harness: narrow and wide must differ in namespaces").not.toEqual(
          new Set(wide.expected.namespaces),
        );
        const a = expectPrincipal(await authenticate(h.auth, narrow.request), narrow);
        const b = expectPrincipal(await authenticate(h.auth, wide.request), wide);
        expect(new Set(a.namespaces)).not.toEqual(new Set(b.namespaces));
      });

      const reusable = declared.credential !== "single-use";
      (acceptsCredentials && !reusable ? it : it.skip)("a single-use credential once: sent again it is denied", async () => {
        const h = await setup();
        const minted = await valid(h, "narrow");
        expectPrincipal(await authenticate(h.auth, minted.request), minted);
        expectDenied(await authenticate(h.auth, minted.request), minted.secrets);
      });

      (acceptsCredentials && reusable ? it : it.skip)(`the same credential again, with the same answer${acceptSuffix}`, async () => {
        const h = await setup();
        const minted = await valid(h, "narrow");
        const first = expectPrincipal(await authenticate(h.auth, minted.request), minted);
        const second = expectPrincipal(await authenticate(h.auth, minted.request), minted);
        expect(second).toEqual(first);
      });

      itAccepting(`returns a principal the caller cannot use to change the adapter's state${acceptSuffix}`, async () => {
        const h = await setup();
        const minted = await valid(h, "narrow");
        const first = expectPrincipal(await authenticate(h.auth, minted.request), minted);
        first.namespaces.push("tampered");
        const again = reusable ? minted : await valid(h, "narrow");
        expectPrincipal(await authenticate(h.auth, again.request), again);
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

      itAccepting(`a valid request with its credential removed${acceptSuffix}`, async () => {
        const h = await setup();
        const minted = await valid(h, "wide");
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

      it("odd request shapes without throwing, and without echoing what they carried", async () => {
        const h = await setup();
        const minted = h.credentials.valid ? await h.credentials.valid("narrow") : await h.credentials.unverifiable();
        const odd = [oddValue(), oddValue(), oddValue(), oddValue(), oddValue()];
        seen.push(...odd);
        const secrets = [...minted.secrets, ...odd];
        const requests: AuthRequest[] = [
          bareRequest({ headers: { authorization: undefined, cookie: undefined } }),
          bareRequest({ headers: { authorization: ["", ""], cookie: [""] } }),
          bareRequest({ headers: { authorization: [`Bearer ${odd[0]}`, `Bearer ${odd[1]}`], cookie: [odd[2]!] } }),
          bareRequest({ headers: { authorization: `${odd[3]}${"x".repeat(64 * 1024)}` } }),
          bareRequest({ headers: { authorization: `Bearer ${odd[4]}`, "x-forwarded-for": odd[4] } }),
          bareRequest({ method: "", path: "" }),
        ];
        for (const request of requests) expectDenied(await authenticate(h.auth, request), secrets);
      });
    });

    describe("identity provider unreachable", () => {
      if (declared.idpUnreachable === "fails-closed") {
        it("fails closed: unavailable for a valid credential, never a principal", async () => {
          const h = await setup();
          const minted = await valid(h, "narrow");
          await h.makeIdpUnreachable!();
          expectUnavailable(await authenticate(h.auth, minted.request), minted.secrets);
        });

        it("fails closed: health() reports unhealthy", async () => {
          const h = await setup();
          expect((await h.auth.health()).status).toBe("healthy");
          await h.makeIdpUnreachable!();
          expectHealth(await h.auth.health(), "unhealthy");
        });
      }

      if (declared.idpUnreachable === "cached-keys") {
        it("cached keys: a valid credential keeps working within the cache window, and health() reports degraded", async () => {
          const h = await setup();
          const minted = await valid(h, "narrow");
          expectPrincipal(await authenticate(h.auth, minted.request), minted);
          await h.makeIdpUnreachable!();
          expectPrincipal(await authenticate(h.auth, minted.request), minted);
          const wide = await valid(h, "wide");
          expectPrincipal(await authenticate(h.auth, wide.request), wide);
          expectHealth(await h.auth.health(), "degraded");
        });

        it("cached keys: forged and expired credentials are still denied while the provider is unreachable", async () => {
          const h = await setup();
          const minted = await valid(h, "narrow");
          expectPrincipal(await authenticate(h.auth, minted.request), minted);
          await h.makeIdpUnreachable!();
          const forged = await h.credentials.unverifiable();
          expectDenied(await authenticate(h.auth, forged.request), forged.secrets);
          const expired = await h.credentials.expired();
          expectDenied(await authenticate(h.auth, expired.request), expired.secrets);
        });

        it("cached keys: once the cache window ends it fails closed (unavailable, health unhealthy)", async () => {
          const h = await setup();
          const minted = await valid(h, "narrow");
          expectPrincipal(await authenticate(h.auth, minted.request), minted);
          await h.makeIdpUnreachable!();
          await h.expireKeyCache!();
          expectUnavailable(await authenticate(h.auth, minted.request), minted.secrets);
          expectHealth(await h.auth.health(), "unhealthy");
        });
      }

      if (declared.idpUnreachable === "no-provider") {
        it.skip(`a valid credential while the provider is unreachable${providerSuffix}`, () => {});
        it.skip(`health() while the provider is unreachable${providerSuffix}`, () => {});
        it("has no provider to lose: health() is healthy", async () => {
          const h = await setup();
          expectHealth(await h.auth.health(), "healthy");
        });
      }
    });

    describe("never reveals a credential", () => {
      it("in health()", async () => {
        const h = await setup();
        const secrets = [
          ...(h.credentials.valid ? (await h.credentials.valid("narrow")).secrets : []),
          ...(await h.credentials.expired()).secrets,
          ...(await h.credentials.unverifiable()).secrets,
        ];
        expectNoLeak("health()", JSON.stringify(await h.auth.health()), secrets);
        if (h.makeIdpUnreachable) {
          await h.makeIdpUnreachable();
          expectNoLeak("health()", JSON.stringify(await h.auth.health()), secrets);
        }
      });

      itAccepting(`in a principal or error, even when another principal's credential was seen first${acceptSuffix}`, async () => {
        const h = await setup();
        const narrow = await valid(h, "narrow");
        const wide = await valid(h, "wide");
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

      it("in a log line, whatever was sent (checked after every case)", async () => {
        const h = await setup();
        for (const minted of [await h.credentials.expired(), await h.credentials.unverifiable(), ...(await h.credentials.malformed())]) {
          await authenticate(h.auth, minted.request);
        }
        if (h.credentials.valid) await authenticate(h.auth, (await h.credentials.valid("wide")).request);
        // The check itself runs after each case, over everything this case minted.
      });
    });
  });
}

function expectUnavailable(r: Result<Principal>, secrets: string[]): void {
  expect(r.ok, "a principal was returned while the identity provider was unreachable").toBe(false);
  if (r.ok) return;
  expect(r.error).toBeInstanceOf(NovaUnavailableError);
  expect(r.error.toWire().code).toBe("unavailable");
  for (const text of errorTexts(r.error)) expectNoLeak("the error", text, secrets);
}

function expectHealth(h: { status: string; checkedAt: string }, status: string): void {
  expect(h.status).toBe(status);
  expect(typeof h.checkedAt).toBe("string");
  expect(Number.isNaN(Date.parse(h.checkedAt))).toBe(false);
}
