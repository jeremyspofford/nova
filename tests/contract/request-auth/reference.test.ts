// Proves the request-auth contract suite against the reference authenticator,
// and proves the suite's leak check catches what it should.

import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { ReferenceIdp, ReferenceRequestAuth } from "./reference-auth.ts";
import { findCredentialLeak, requestAuthContract, type MintedRequest } from "./suite.ts";

function bearer(token: string): MintedRequest {
  return {
    request: { method: "GET", path: "/api/services", headers: { authorization: `Bearer ${token}` }, remoteAddress: "127.0.0.1" },
    secrets: [token],
  };
}

requestAuthContract("reference (signed bearer token)", async () => {
  const idp = new ReferenceIdp();
  const auth = new ReferenceRequestAuth({ idp });
  const forger = new ReferenceIdp();
  return {
    auth,
    credentials: {
      valid: async (scope) => {
        const subject =
          scope === "narrow"
            ? { id: "user-alice", kind: "user" as const, namespaces: ["personal"] }
            : { id: "owner-jo", kind: "owner" as const, namespaces: ["personal", "client/acme", "system"] };
        return { ...bearer(idp.issue(subject)), expected: subject };
      },
      expired: async () => bearer(idp.issue({ id: "user-alice", kind: "user", namespaces: ["personal"] }, { ttlMs: -1000 })),
      unverifiable: async () => bearer(forger.issue({ id: "owner-jo", kind: "owner", namespaces: ["system"] })),
      malformed: async () => {
        const good = idp.issue({ id: "user-alice", kind: "user", namespaces: ["personal"] });
        const garbage = randomBytes(24).toString("base64url");
        return [
          bearer(garbage),
          bearer(`${garbage}.${garbage}.${garbage}`),
          bearer(`${good}x!`),
          bearer(good.split(".")[0] ?? ""),
          { request: { method: "GET", path: "/", headers: { authorization: `Basic ${garbage}` } }, secrets: [garbage] },
          { request: { method: "GET", path: "/", headers: { authorization: [`Bearer ${good}`, `Bearer ${good}`] } }, secrets: [good] },
          { request: { method: "GET", path: "/", headers: { authorization: "Bearer" } }, secrets: [] },
        ];
      },
    },
    makeIdpUnreachable: async () => idp.goOffline(),
  };
});

describe("request auth contract: leak check", () => {
  const token = "eyJzdWIiOiJ1c2VyLWFsaWNlIn0.c2lnbmF0dXJlLXZhbHVlLWhlcmU";

  it("finds a whole credential", () => {
    expect(findCredentialLeak(`bad token ${token}`, [token])).toBe(token);
  });

  it("finds a truncated credential", () => {
    expect(findCredentialLeak(`bad token ${token.slice(5, 25)}...`, [token])).toBeDefined();
  });

  it("passes text without credential material", () => {
    expect(findCredentialLeak("the credential has expired", [token])).toBeUndefined();
  });
});
