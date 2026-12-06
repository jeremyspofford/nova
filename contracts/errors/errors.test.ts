import { describe, expect, it } from "vitest";
import {
  fromWire,
  isNovaError,
  NovaBudgetExceededError,
  NovaConflictError,
  NovaError,
  NovaInvalidInputError,
  NovaNotFoundError,
  NovaNotSupportedError,
  NovaPermissionDeniedError,
  NovaRateLimitedError,
  NovaTimeoutError,
  NovaUnavailableError,
  NovaUpstreamError,
  redactSecrets,
  sanitizeDetails,
  type NovaErrorWire,
} from "./errors.ts";
import { err, ok, type Result } from "./result.ts";
import { novaErrorSchema } from "../schemas/nova-error.ts";

const every: NovaError[] = [
  new NovaTimeoutError("search took too long", 5000),
  new NovaUnavailableError("SearXNG is not answering"),
  new NovaNotFoundError("no such memory"),
  new NovaPermissionDeniedError("needs tier 2", { reason: "approval-tier", requiredTier: 2, heldTier: 1 }),
  new NovaPermissionDeniedError("outside namespace", { reason: "namespace", namespace: "client/acme" }),
  new NovaBudgetExceededError("frontier budget used up", 3000, 3012),
  new NovaInvalidInputError("bad query", [{ path: "/query", message: "must not be empty" }]),
  new NovaConflictError("memory changed since read"),
  new NovaRateLimitedError("slow down", 1200),
  new NovaRateLimitedError("slow down"),
  new NovaUpstreamError("Tavily failed", { service: "tavily", status: 502, summary: "bad gateway" }),
  new NovaNotSupportedError("extract is not available", "search.extract"),
];

describe("error taxonomy", () => {
  it("covers every code in the wire schema exactly", () => {
    const codes = new Set(every.map((e) => e.code));
    expect([...codes].sort()).toEqual([...novaErrorSchema.$defs.NovaErrorCode.enum].sort());
  });

  it.each(every.map((e) => [e.code, e] as const))("%s round-trips through the wire form", (_code, e) => {
    const wire = JSON.parse(JSON.stringify(e)) as ReturnType<NovaError["toWire"]>;
    const back = fromWire(wire);
    expect(back).toBeInstanceOf(e.constructor);
    expect(back.toWire()).toEqual(e.toWire());
  });

  it("names errors after their class and keeps them real Errors", () => {
    const e = new NovaTimeoutError("x", 1);
    expect(e.name).toBe("NovaTimeoutError");
    expect(e).toBeInstanceOf(Error);
    expect(isNovaError(e)).toBe(true);
    expect(isNovaError(new Error("raw"))).toBe(false);
  });

  it("sets retryable by code, and lets the caller override it", () => {
    expect(new NovaTimeoutError("x", 1).retryable).toBe(true);
    expect(new NovaUnavailableError("x").retryable).toBe(true);
    expect(new NovaRateLimitedError("x").retryable).toBe(true);
    expect(new NovaNotFoundError("x").retryable).toBe(false);
    expect(new NovaUpstreamError("x", { service: "s" }, { retryable: true }).retryable).toBe(true);
  });

  it("never carries a raw error as `cause`", () => {
    const e = new NovaUpstreamError("failed", { service: "tavily", status: 500 });
    expect(Object.hasOwn(e, "cause")).toBe(false);
    expect(e.upstream).toEqual({ service: "tavily", status: 500 });
  });

  it("redacts secrets an adapter leaked into a message, summary or issue", () => {
    const e = new NovaUpstreamError("call failed with Authorization: Bearer abcdef1234567890", {
      service: "tavily",
      summary: "GET https://user:hunter2@api.example.com/?api_key=tvly-0123456789abcdef failed",
    });
    const text = JSON.stringify(e);
    expect(text).not.toContain("abcdef1234567890");
    expect(text).not.toContain("hunter2");
    expect(text).not.toContain("tvly-0123456789abcdef");
    const i = new NovaInvalidInputError("bad", [{ path: "/k", message: "password=swordfish is too short" }]);
    expect(JSON.stringify(i)).not.toContain("swordfish");
  });

  it.each([
    ["Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abcdefghijk", "Bearer [redacted]"],
    ["token=abc123", "token=[redacted]"],
    ['"secret": "s3cr3t"', '"secret": [redacted]'],
    ["secret: s3cr3t", "secret: [redacted]"],
    ["key sk-ant-0123456789abcdef", "key [redacted]"],
    ["ghp_0123456789abcdefghij", "[redacted]"],
    ["jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abcdefghijk", "jwt [redacted]"],
    ["https://bob:pa55@host/x", "https://bob:[redacted]@host/x"],
    ["search for cats returned 0 hits", "search for cats returned 0 hits"],
  ])("redactSecrets(%j)", (input, expected) => {
    expect(redactSecrets(input)).toBe(expected);
  });

  it("redacts a credential nested in details passed to the constructor", () => {
    const e = new NovaUnavailableError("down", {
      details: {
        request: {
          headers: { Authorization: "Bearer abcdef1234567890", "X-Api-Key": "k-111222333444" },
          attempts: [{ url: "https://bob:hunter2@api.example.com/x" }, { note: "retry with password=swordfish" }],
        },
        db: { PASSWORD: { nested: "still-secret-value" } },
        session_cookie: "s%3Aabc",
        hits: 3,
      },
    });
    const text = JSON.stringify(e.toWire());
    for (const leak of ["abcdef1234567890", "k-111222333444", "hunter2", "swordfish", "still-secret-value", "s%3Aabc"]) {
      expect(text).not.toContain(leak);
    }
    expect(e.toWire().details).toEqual({
      request: {
        headers: { Authorization: "[redacted]", "X-Api-Key": "[redacted]" },
        attempts: [{ url: "https://bob:[redacted]@api.example.com/x" }, { note: "retry with password=[redacted]" }],
      },
      db: { PASSWORD: "[redacted]" },
      session_cookie: "[redacted]",
      hits: 3,
    });
  });

  it("sanitises details mutated after construction when serialising", () => {
    const e = new NovaConflictError("clash");
    (e.details as Record<string, unknown>)["apiKey"] = "late-leak-0001";
    expect(JSON.stringify(e)).not.toContain("late-leak-0001");
  });

  it("redacts credentials in a received wire error, in the parsed error and its re-serialisation", () => {
    const received = {
      code: "upstream-error",
      message: "failed: token=abc123secret",
      retryable: false,
      details: {
        cause: { service: "tavily", status: 401, summary: "Authorization: Bearer zzzzzzzz99999999" },
        echo: { client_secret: "cs-777", nested: [{ refresh_token: "rt-888" }, "Bearer yyyyyyyy88888888"] },
      },
    } as NovaErrorWire;
    const back = fromWire(received);
    const leaks = ["abc123secret", "zzzzzzzz99999999", "cs-777", "rt-888", "yyyyyyyy88888888"];
    for (const text of [JSON.stringify(back.details), JSON.stringify(back.toWire()), back.message, JSON.stringify(back)]) {
      for (const leak of leaks) expect(text).not.toContain(leak);
    }
    expect(back).toBeInstanceOf(NovaUpstreamError);
    expect((back as NovaUpstreamError).upstream.summary).toBe("Authorization: [redacted]");
    expect(back.toWire().details).toEqual({
      cause: { service: "tavily", status: 401, summary: "Authorization: [redacted]" },
      echo: { client_secret: "[redacted]", nested: [{ refresh_token: "[redacted]" }, "Bearer [redacted]"] },
    });
  });

  it("a received capability or namespace field is sanitised before it becomes a typed field", () => {
    const back = fromWire({ code: "not-supported", message: "no", retryable: false, details: { capability: "ghp_0123456789abcdefghij" } });
    expect((back as NovaNotSupportedError).capability).toBe("[redacted]");
  });

  it.each(["password", "Passwd", "client_secret", "accessToken", "API_KEY", "apiKey", "authorization", "Set-Cookie", "credentials", "private_key", "session_cookie"])(
    "redacts the value under key %j",
    (key) => {
      expect(sanitizeDetails({ [key]: "plain words" })).toEqual({ [key]: "[redacted]" });
    },
  );

  it.each(["timeoutMs", "reason", "namespace", "limitCents", "retryAfterMs", "capability", "author"])("keeps the value under key %j", (key) => {
    expect(sanitizeDetails({ [key]: "plain words" })).toEqual({ [key]: "plain words" });
  });

  it("caps depth, breadth, total size and string length, and stays idempotent", () => {
    let deep: Record<string, unknown> = { leaf: 1 };
    for (let i = 0; i < 20; i++) deep = { down: deep };
    const wide = Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`k${i}`, i]));
    const long = Array.from({ length: 200 }, (_, i) => i);
    const huge = Array.from({ length: 49 }, () => Array.from({ length: 49 }, () => "x"));
    const d = sanitizeDetails({ text: "y".repeat(10_000), deep, wide, long, huge, after: "cut by the node budget" });
    const text = JSON.stringify(d);
    expect(text).not.toContain('"leaf"');
    expect(text).toContain("[truncated]");
    expect(Object.keys(d["wide"] as object)).toHaveLength(50);
    expect((d["long"] as unknown[]).at(-1)).toBe("[truncated]");
    expect((d["long"] as unknown[]).length).toBe(50);
    expect((d["text"] as string).length).toBe(1024);
    expect(d["huge"]).toContainEqual("[truncated]");
    expect(d["after"]).toBeUndefined();
    expect(d["[truncated]"]).toBe(true);
    expect(text.length).toBeLessThan(20_000);
    expect(sanitizeDetails(d)).toEqual(d);
  });

  it("drops what is not JSON and ignores non-object details", () => {
    expect(sanitizeDetails({ a: undefined, b: () => 1, c: Number.NaN, d: 1n })).toEqual({ c: null, d: null });
    expect(sanitizeDetails("nope")).toEqual({});
    expect(sanitizeDetails([1, 2])).toEqual({});
    expect(fromWire({ code: "conflict", message: "x", retryable: false, details: "junk" as never }).toWire()).toEqual({
      code: "conflict",
      message: "x",
      retryable: false,
    });
  });

  it("caps message length", () => {
    expect(new NovaConflictError("x".repeat(5000)).message).toHaveLength(2048);
  });

  // Review of PR #2: keys are split into words (camelCase, "_", "-", space,
  // ".") and matched as words, so separators cannot hide a secret key and a
  // harmless word that merely contains "token" or "secret" is kept.
  it.each([
    "Api Key", "api key", "x.api.key", "private key", "auth", "X-Auth", "passphrase", "pass", "privKey", "accessKey",
    "ssh_key", "creds", "bearer", "jwt", "AWS_SECRET_ACCESS_KEY", "clientSecret", "x-amz-security-token", "sessionToken",
    "session", "Proxy-Authorization", "id_token", "signing-key", "encryptionKey", "pin", "otp", "pwd", "PASSWD",
  ])("redacts the value under the separated or abbreviated key %j", (key) => {
    expect(sanitizeDetails({ [key]: "plain words" })).toEqual({ [key]: "[redacted]" });
  });

  it.each(["sessionId", "maxTokens", "inputTokens", "tokenCount", "secretary", "keyboard", "keys", "authorName", "author", "passage", "compass", "bypass", "monkey", "spinner", "sessions", "tokenizer"])(
    "keeps the value under the harmless key %j",
    (key) => {
      expect(sanitizeDetails({ [key]: "plain words" })).toEqual({ [key]: "plain words" });
    },
  );

  it("redacts keys with spaces and headers through toWire() and fromWire()", () => {
    const e = new NovaUnavailableError("x", { details: { "Api Key": "SUPERSECRET", headers: { "X-Auth": "SUPERSECRET" } } });
    expect(JSON.stringify(e.toWire())).not.toContain("SUPERSECRET");
    const received = { code: "unavailable", message: "x", retryable: true, details: { "Api Key": "SUPERSECRET", headers: { "X-Auth": "SUPERSECRET" } } } as NovaErrorWire;
    const back = fromWire(received);
    expect(JSON.stringify(back.toWire())).not.toContain("SUPERSECRET");
    expect(back.toWire().details).toEqual({ "Api Key": "[redacted]", headers: { "X-Auth": "[redacted]" } });
  });

  it.each([
    ["client_secret=abc123xyz", "abc123xyz"],
    ["secret_key=abc123xyz", "abc123xyz"],
    ["AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMIK7MDENG", "wJalrXUtnFEMIK7MDENG"],
    ["Authorization: Token abcdefghijk123", "abcdefghijk123"],
    ["Authorization: Digest username=bob, response=abcdefghijk123", "abcdefghijk123"],
    ["Proxy-Authorization: Basic dXNlcjpwYXNz", "dXNlcjpwYXNz"],
    ["Cookie: sid=abcdef123456", "abcdef123456"],
    ["Set-Cookie: sid=abcdef123456; Path=/", "abcdef123456"],
    ["Bearer: X1y2Z3w4", "X1y2Z3w4"],
    ["Bearer short1", "short1"],
    ["apikey X1y2Z3w4", "X1y2Z3w4"],
    ["api key: X1y2Z3w4", "X1y2Z3w4"],
    ["?password%3DX1y2Z3w4", "X1y2Z3w4"],
    ["/login?user=bob&password=hunter2&x=1", "hunter2"],
    ["key AKIAIOSFODNN7EXAMPLE used", "AKIAIOSFODNN7EXAMPLE"],
    ["key AIzaSyA-1234567890abcdefghijklmnopqrstu used", "AIzaSyA-1234567890abcdefghijklmnopqrstu"],
    ["glpat-abcdefghij1234567890", "glpat-abcdefghij1234567890"],
    ["DefaultEndpointsProtocol=https;AccountName=acct;AccountKey=Zm9vYmFyYmF6cXV4==;EndpointSuffix=core.windows.net", "Zm9vYmFyYmF6cXV4=="],
    ["Endpoint=sb://x.servicebus.windows.net/;SharedAccessKeyName=r;SharedAccessKey=Zm9vYmFyYmF6cXV4=", "Zm9vYmFyYmF6cXV4="],
    ["https://x.blob.core.windows.net/c?SharedAccessSignature=sv=2020&sig=Zm9vYmFyYmF6", "Zm9vYmFyYmF6"],
    ["https://x.blob.core.windows.net/c/b?sv=2020-08-04&sig=Zm9vYmFyYmF6cXV4%3D", "Zm9vYmFyYmF6cXV4"],
    ["-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEAabc\ndef123\n-----END RSA PRIVATE KEY-----", "MIIEowIBAAKCAQEAabc"],
    ["-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAA\n-----END OPENSSH PRIVATE KEY-----", "b3BlbnNzaC1rZXktdjEAAAA"],
    ["-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBg", "MIIEvQIBADANBg"],
    ["passphrase: correct horse", "correct"],
    ["x-api-key=abc123xyz", "abc123xyz"],
    ["sk_live_0123456789abcdef", "sk_live_0123456789abcdef"],
    ["xoxb-1234567890-abcdefghij", "1234567890-abcdefghij"],
  ])("redactSecrets removes the credential in %j", (input, secret) => {
    expect(redactSecrets(input)).not.toContain(secret);
    expect(redactSecrets(input)).toContain("[redacted]");
    expect(redactSecrets(redactSecrets(input))).toBe(redactSecrets(input));
  });

  it.each([
    "search for cats returned 0 hits",
    "maxTokens: 4096 exceeded",
    "the session expired after 30 minutes",
    "token count 512 over the limit",
    "the secretary was not found",
    "upstream returned 502 Bad Gateway",
    "authentication failed for the service",
  ])("redactSecrets leaves plain words alone: %j", (input) => {
    expect(redactSecrets(input)).toBe(input);
  });

  it("redacts a message changed after construction when serialising", () => {
    const e = new NovaConflictError("clash");
    (e as { message: string }).message = "now with password=late-leak-0002";
    expect(JSON.stringify(e.toWire())).not.toContain("late-leak-0002");
    expect(e.toWire().message.length).toBeLessThanOrEqual(2048);
  });

  it("fromWire() on an unknown code still returns a NovaError", () => {
    const back = fromWire({ code: "teapot", message: "short and stout", retryable: false } as unknown as NovaErrorWire);
    expect(back).toBeInstanceOf(NovaError);
    expect(back).toBeInstanceOf(NovaUpstreamError);
    expect(back.code).toBe("upstream-error");
    expect(back.message).toBe("short and stout");
    expect(back.toWire().details).toEqual({ cause: { service: "unknown", summary: "unknown error code" } });
  });

  it.each([42, null, undefined, { text: "x" }, ["x"]])("fromWire() with a non-string message %j does not throw", (message) => {
    const back = fromWire({ code: "conflict", message, retryable: false } as unknown as NovaErrorWire);
    expect(back).toBeInstanceOf(NovaConflictError);
    expect(typeof back.message).toBe("string");
  });

  it.each([null, undefined, "x", 42, []])("fromWire() with a non-object wire %j does not throw", (wire) => {
    expect(fromWire(wire as unknown as NovaErrorWire)).toBeInstanceOf(NovaError);
  });

  it("fromWire() with a non-boolean retryable falls back to the code's default", () => {
    expect(fromWire({ code: "timeout", message: "x", retryable: "yes" } as unknown as NovaErrorWire).retryable).toBe(true);
  });
});

describe("Result", () => {
  const parse = (n: string): Result<number> =>
    /^\d+$/.test(n) ? ok(Number(n)) : err(new NovaInvalidInputError("not a number", [{ path: "", message: n }]));

  it("narrows on ok", () => {
    const good = parse("42");
    const bad = parse("x");
    expect(good.ok && good.value).toBe(42);
    expect(!bad.ok && bad.error.code).toBe("invalid-input");
  });
});
