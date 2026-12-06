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
  ERROR_DETAIL_KEYS,
  type NovaErrorCode,
  type NovaErrorOptions,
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

  // Review 2 of PR #2 (B4): details are an allow-list per code. Pattern
  // redaction can never be complete, so a key the code does not name is
  // dropped whatever it holds, in the constructor, toWire() and fromWire().
  it("the constructor ignores details the caller tries to pass", () => {
    const e = new NovaUnavailableError("down", {
      details: { request: { headers: { Authorization: "Bearer abcdef1234567890" } }, note: "my bank PIN is 4921", hits: 3 },
    } as NovaErrorOptions);
    expect(e.details).toEqual({});
    expect(e.toWire()).toEqual({ code: "unavailable", message: "down", retryable: true });
  });

  it("drops details mutated after construction when serialising", () => {
    const e = new NovaConflictError("clash");
    (e.details as Record<string, unknown>)["apiKey"] = "late-leak-0001";
    (e.details as Record<string, unknown>)["note"] = "my bank PIN is 4921";
    expect(JSON.stringify(e)).not.toContain("late-leak-0001");
    expect(JSON.stringify(e)).not.toContain("4921");
    const t = new NovaTimeoutError("slow", 5000);
    (t.details as Record<string, unknown>)["timeoutMs"] = "PIN 4921";
    expect(t.toWire().details).toBeUndefined();
  });

  it.each<[NovaErrorCode, Record<string, unknown>, Record<string, unknown> | undefined]>([
    ["timeout", { timeoutMs: 5000, url: "https://x/?q=PIN" }, { timeoutMs: 5000 }],
    ["unavailable", { note: "PIN 4921", host: "db" }, undefined],
    ["not-found", { id: "PIN 4921" }, undefined],
    ["permission-denied", { reason: "approval-tier", requiredTier: 2, heldTier: 1, note: "PIN 4921" }, { reason: "approval-tier", requiredTier: 2, heldTier: 1 }],
    ["budget-exceeded", { limitCents: 500, spentCents: 512, item: "PIN 4921" }, { limitCents: 500, spentCents: 512 }],
    ["invalid-input", { issues: [{ path: "/q", message: "too short", value: "PIN 4921" }], input: "PIN 4921" }, { issues: [{ path: "/q", message: "too short" }] }],
    ["conflict", { theirs: "PIN 4921" }, undefined],
    ["rate-limited", { retryAfterMs: 1200, body: "PIN 4921" }, { retryAfterMs: 1200 }],
    ["upstream-error", { cause: { service: "tavily", status: 502, summary: "bad gateway", body: "PIN 4921" }, raw: "PIN 4921" }, { cause: { service: "tavily", status: 502, summary: "bad gateway" } }],
    ["not-supported", { capability: "search.extract", hint: "PIN 4921" }, { capability: "search.extract" }],
  ])("fromWire() keeps only the %s detail keys", (code, details, expected) => {
    const back = fromWire({ code, message: "m", retryable: false, details } as NovaErrorWire);
    expect(back.toWire().details).toEqual(expected);
    expect(JSON.stringify(back)).not.toContain("4921");
    expect(Object.keys(back.details).every((k) => ERROR_DETAIL_KEYS[code].includes(k))).toBe(true);
  });

  it("names the allowed detail keys of every code", () => {
    expect(ERROR_DETAIL_KEYS).toEqual({
      timeout: ["timeoutMs"],
      unavailable: [],
      "not-found": [],
      "permission-denied": ["reason", "namespace", "requiredTier", "heldTier"],
      "budget-exceeded": ["limitCents", "spentCents"],
      "invalid-input": ["issues"],
      conflict: [],
      "rate-limited": ["retryAfterMs"],
      "upstream-error": ["cause"],
      "not-supported": ["capability"],
    });
  });

  it.each<[string, unknown]>([
    ["a string where a number belongs", { code: "budget-exceeded", message: "m", retryable: false, details: { limitCents: "PIN 4921", spentCents: 3 } }],
    ["a fractional cent", { code: "budget-exceeded", message: "m", retryable: false, details: { limitCents: 4.921, spentCents: 3 } }],
    ["an object where a number belongs", { code: "timeout", message: "m", retryable: true, details: { timeoutMs: { pin: 4921 } } }],
    ["an unknown permission reason", { code: "permission-denied", message: "m", retryable: false, details: { reason: "PIN 4921" } }],
    ["a tier out of range", { code: "permission-denied", message: "m", retryable: false, details: { reason: "approval-tier", requiredTier: 4921 } }],
    ["an issue that is not an object", { code: "invalid-input", message: "m", retryable: false, details: { issues: ["PIN 4921"] } }],
  ])("fromWire() drops %s", (_n, wire) => {
    expect(JSON.stringify(fromWire(wire).toWire())).not.toContain("4921");
  });

  // Review 2 of PR #2 (N2): typed fields are sanitised when the error is built.
  it("sanitises the typed instance fields at construction", () => {
    const ghp = "ghp_0123456789abcdefghij";
    const denied = new NovaPermissionDeniedError("x", { reason: "namespace", namespace: `token=${ghp}` });
    const invalid = new NovaInvalidInputError("x", [{ path: `/password=${ghp}`, message: "ok" }]);
    const upstream = new NovaUpstreamError("x", { service: `svc ${ghp}` });
    const unsupported = new NovaNotSupportedError("x", ghp);
    for (const e of [denied, invalid, upstream, unsupported]) {
      expect(JSON.stringify(e)).not.toContain(ghp);
      expect(JSON.stringify({ ...e })).not.toContain(ghp);
    }
    expect(denied.info.namespace).toBeUndefined();
    expect(invalid.issues[0]!.path).not.toContain(ghp);
    expect(upstream.upstream.service).not.toContain(ghp);
    expect(unsupported.capability).toBe("unknown");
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
    });
  });

  it("a received capability or namespace field is sanitised before it becomes a typed field", () => {
    const back = fromWire({ code: "not-supported", message: "no", retryable: false, details: { capability: "ghp_0123456789abcdefghij" } });
    expect((back as NovaNotSupportedError).capability).toBe("unknown");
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

  it("redacts keys with spaces and headers in sanitizeDetails, and fromWire() drops them", () => {
    expect(sanitizeDetails({ "Api Key": "SUPERSECRET", headers: { "X-Auth": "SUPERSECRET" } })).toEqual({ "Api Key": "[redacted]", headers: { "X-Auth": "[redacted]" } });
    const received = { code: "unavailable", message: "x", retryable: true, details: { "Api Key": "SUPERSECRET", headers: { "X-Auth": "SUPERSECRET" } } } as NovaErrorWire;
    const back = fromWire(received);
    expect(JSON.stringify(back.toWire())).not.toContain("SUPERSECRET");
    expect(back.toWire().details).toBeUndefined();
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
    "upstream returned code=502",
    "spawn failed with code=ENOENT",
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

describe("redaction, review 2 of PR #2", () => {
  // B5: more credential shapes in free text.
  it.each([
    ["redis://:s3cretpass@cache:6379/0", "s3cretpass"],
    ["postgres://:hunter2@db/x", "hunter2"],
    ['{\\"password\\":\\"x7Yq9\\"}', "x7Yq9"],
    ['body was {\\"api_key\\": \\"k-9f8e7d\\", \\"n\\": 1}', "k-9f8e7d"],
    ["POST https://api.telegram.org/bot123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw/sendMessage failed", "AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw"],
    ["token 123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw", "AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw"],
    ["GET https://maps.example.com/api?key=AbCdEf123456&q=cats", "AbCdEf123456"],
    ["GET /v1/x?q=cats&key=AbCdEf123456", "AbCdEf123456"],
    ["pin=4921", "4921"],
    ["PIN: 4921", "4921"],
    ["pin_code=4921", "4921"],
    ["Ocp-Apim-Subscription-Key: 0a1b2c3d4e5f", "0a1b2c3d4e5f"],
    ["subscription-key=0a1b2c3d4e5f", "0a1b2c3d4e5f"],
    ["-----BEGIN PGP PRIVATE KEY BLOCK-----\nlQOYBF0abc\n=x1y2\n-----END PGP PRIVATE KEY BLOCK-----", "lQOYBF0abc"],
    ["hf_AbCdEfGhIjKlMnOpQrStUvWxYz0123456789", "hf_AbCdEfGhIjKlMnOpQrStUvWxYz0123456789"],
    ["npm_AbCdEfGhIjKlMnOpQrStUvWxYz0123456789", "npm_AbCdEfGhIjKlMnOpQrStUvWxYz0123456789"],
    ["SG.AbCdEfGhIjKlMnOpQr.StUvWxYz0123456789AbCdEfGhIjKlMn", "StUvWxYz0123456789AbCdEfGhIjKlMn"],
    ["hvs.CAESIAbCdEfGhIjKlMnOpQrStUvWxYz0123", "CAESIAbCdEfGhIjKlMnOpQrStUvWxYz0123"],
    ["posting to https://hooks.slack.com/services/T0001/B0002/XXXXabcd1234XXXX failed", "XXXXabcd1234XXXX"],
    ["posting to https://discord.com/api/webhooks/1234567890/AbCdEf-GhIjKl_0123 failed", "AbCdEf-GhIjKl_0123"],
    ["posting to https://discordapp.com/api/webhooks/1234567890/AbCdEf-GhIjKl_0123", "AbCdEf-GhIjKl_0123"],
    ["password: correct horse battery staple", "battery staple"],
    ["login failed, Password: my dog's name 1987\nretrying", "1987"],
    ["passphrase: correct horse battery staple", "staple"],
    // Review 4 of PR #2: Firebase database auth and OAuth codes.
    ["GET https://nova-x.firebaseio.com/users.json?auth=AbCdEf123456xyz failed", "AbCdEf123456xyz"],
    ["GET https://nova-x.firebaseio.com/users.json?print=pretty&auth=AbCdEf123456xyz", "AbCdEf123456xyz"],
    ["token exchange failed for code=4/0AX4XfWhAbCdEf123", "4/0AX4XfWhAbCdEf123"],
    ["callback ?code=4/0AX4XfWhAbCdEf123&state=xyz", "4/0AX4XfWhAbCdEf123"],
    ["callback /cb?state=xyz&code=4/0AX4XfWhAbCdEf123", "4/0AX4XfWhAbCdEf123"],
  ])("redactSecrets removes the credential in %j", (input, secret) => {
    const out = redactSecrets(input);
    expect(out).not.toContain(secret);
    expect(out).toContain("[redacted]");
    expect(redactSecrets(out)).toBe(out);
  });

  it("redacts a multi-word password to the end of its line only", () => {
    expect(redactSecrets("password: correct horse battery\nnext line stays")).toBe("password: [redacted]\nnext line stays");
  });

  it.each([
    "the pinned message was kept",
    "spinning up 3 workers",
    "keyboard layout: us",
    "monkey=3",
    "the bot answered in 12345 ms",
    "a key part of the plan",
    "hooks.slack.com is unreachable",
    "SG. was not configured",
  ])("redactSecrets leaves plain words alone: %j", (input) => {
    expect(redactSecrets(input)).toBe(input);
  });

  it.each([
    "apiKeys", "privateKeys", "tokenValue", "apiKeyValue", "pinCode", "pin_code", "mfaCode", "totp", "seedPhrase", "mnemonic",
    "recoveryCodes", "webhookUrl", "webhook_url", "connectionString", "dsn", "sentryDsn", "accessTokens",
  ])("redacts the value under key %j", (key) => {
    expect(sanitizeDetails({ [key]: "plain words" })).toEqual({ [key]: "[redacted]" });
  });

  it.each(["sessionId", "maxTokens", "tokenCount", "keyId", "publicKey", "author", "token_type", "statusCode", "errorCode", "keys", "url", "phrase"])(
    "keeps the value under the harmless key %j",
    (key) => {
      expect(sanitizeDetails({ [key]: "plain words" })).toEqual({ [key]: "plain words" });
    },
  );

  // N3: a received payload cannot pollute prototypes through details.
  it("skips __proto__, constructor and prototype keys", () => {
    const hostile = JSON.parse('{"__proto__": {"polluted": "yes"}, "constructor": {"prototype": {"polluted": "yes"}}, "prototype": 1, "a": {"__proto__": {"polluted": "yes"}, "b": 1}}') as unknown;
    const out = sanitizeDetails(hostile);
    expect(out).toEqual({ a: { b: 1 } });
    expect(Object.getPrototypeOf(out)).toBe(Object.prototype);
    expect(Object.getPrototypeOf(out["a"])).toBe(Object.prototype);
    expect(({} as Record<string, unknown>)["polluted"]).toBeUndefined();
    const back = fromWire({ code: "invalid-input", message: "m", retryable: false, details: hostile } as NovaErrorWire);
    expect(back.toWire().details).toEqual({ issues: [] });
  });

  // The patterns run on every error; none may be super-linear.
  it.each<[string, string]>([
    ["repeated password labels", "password:".repeat(25_000)],
    ["repeated password labels with spaces", "password ".repeat(25_000)],
    ["a long run of letters", "a".repeat(200_000)],
    ["a long run of digits", "1".repeat(200_000)],
    ["repeated slashes and colons", "//:".repeat(70_000)],
    ["repeated empty-user URLs", "//:a".repeat(50_000)],
    ["repeated BEGIN markers", "-----BEGIN A".repeat(17_000)],
    ["repeated bot prefixes", "bot1".repeat(50_000)],
    ["repeated escaped quotes", '\\"'.repeat(100_000)],
    ["repeated key= params", "?key=".repeat(40_000)],
    ["repeated bearer", "Bearer ".repeat(30_000)],
    ["repeated SG. prefixes", "SG.a".repeat(50_000)],
    ["repeated webhook hosts", "hooks.slack.com/services/".repeat(8_000)],
    ["repeated name=value", "token=a&".repeat(25_000)],
  ])("redactSecrets stays linear on %s (200 KB)", (_n, input) => {
    const t0 = performance.now();
    redactSecrets(input);
    expect(performance.now() - t0).toBeLessThan(500);
  });
});

describe("review 3 of PR #2", () => {
  // N6: identifier-shaped details fail closed: a value that is not an
  // identifier of the right shape is dropped, not redacted and kept.
  it.each<[string, () => NovaError, (e: NovaError) => unknown, unknown]>([
    ["a namespace with spaces", () => new NovaPermissionDeniedError("x", { reason: "namespace", namespace: "My Bank PIN 4921" }), (e) => (e as NovaPermissionDeniedError).info.namespace, undefined],
    ["an upper-case namespace", () => new NovaPermissionDeniedError("x", { reason: "namespace", namespace: "Personal" }), (e) => (e as NovaPermissionDeniedError).info.namespace, undefined],
    ["a capability sentence", () => new NovaNotSupportedError("x", "search extract with my notes"), (e) => (e as NovaNotSupportedError).capability, "unknown"],
    ["a capability without a port", () => new NovaNotSupportedError("x", "extract"), (e) => (e as NovaNotSupportedError).capability, "unknown"],
    ["a service sentence", () => new NovaUpstreamError("x", { service: "tavily said PIN 4921" }), (e) => (e as NovaUpstreamError).upstream.service, "unknown"],
    ["an identifier-shaped credential as the service", () => new NovaUpstreamError("x", { service: "sk-abcdefghijklmnopqrst" }), (e) => (e as NovaUpstreamError).upstream.service, "unknown"],
  ])("drops %s", (_n, make, field, expected) => {
    const e = make();
    expect(field(e)).toBe(expected);
    expect(field(fromWire(JSON.parse(JSON.stringify(e)) as unknown))).toBe(expected);
    expect(JSON.stringify(e)).not.toMatch(/PIN|sentence|notes|Personal|sk-abc|with my/);
  });

  it("keeps identifier-shaped details", () => {
    expect(new NovaPermissionDeniedError("x", { reason: "namespace", namespace: "client/acme" }).info.namespace).toBe("client/acme");
    expect(new NovaNotSupportedError("x", "search.extract").capability).toBe("search.extract");
    expect(new NovaUpstreamError("x", { service: "search-searxng" }).upstream.service).toBe("search-searxng");
  });

  it("received identifier details are checked as well", () => {
    const wire = { code: "permission-denied", message: "m", retryable: false, details: { reason: "namespace", namespace: "notes/my bank PIN" } };
    expect(fromWire(wire).toWire().details).toEqual({ reason: "namespace" });
  });

  // N7: more credential shapes in free text.
  it.each([
    ["password=correct horse battery", "horse battery"],
    ["login with password=correct horse battery\nnext", "horse battery"],
    ["token 9f8e7d6c5b4a", "9f8e7d6c5b4a"],
    ["the token is 9f8e7d6c5b4a", "9f8e7d6c5b4a"],
    ["the token was AbCdEfGhIjKlMnOpQrSt", "AbCdEfGhIjKlMnOpQrSt"],
    ["failed with password hunter2", "hunter2"],
    ["secret x7Yq9zz1", "x7Yq9zz1"],
    ["postgres://u:ab/cd@db/x", "ab/cd"],
    ["postgres://u:ab/cd@db/x", "cd@"],
    ["mysql://root:p@ss/w0rd@db:3306", "w0rd"],
  ])("redactSecrets removes the credential in %j", (input, secret) => {
    const out = redactSecrets(input);
    expect(out).not.toContain(secret);
    expect(out).toContain("[redacted]");
    expect(redactSecrets(out)).toBe(out);
  });

  it("keeps the host after a URL password with a slash", () => {
    expect(redactSecrets("postgres://u:ab/cd@db/x")).toBe("postgres://u:[redacted]@db/x");
  });

  it("redacts password= to the end of its line only", () => {
    expect(redactSecrets("password=correct horse battery\nnext line stays")).toBe("password=[redacted]\nnext line stays");
  });

  it.each([
    "the token is expired",
    "token count 5",
    "password reset failed",
    "with password protection on",
    "the secret santa list",
    "token refresh needed",
    "https://example.com/a/b@c",
  ])("redactSecrets leaves plain words alone: %j", (input) => {
    expect(redactSecrets(input)).toBe(input);
  });

  it.each<[string, string]>([
    ["repeated password= labels", "password=".repeat(22_000)],
    ["repeated secret words", "token ".repeat(33_000)],
    ["repeated 'the token is'", "the token is ".repeat(15_000)],
    ["a secret word then a long run", "token " + "a1".repeat(100_000)],
    ["repeated URL passwords with slashes", "//a:b/".repeat(33_000)],
    ["repeated URL users", "//a:".repeat(50_000) + "@"],
    ["a URL password then a long slash run", "//u:" + "/".repeat(200_000)],
  ])("redactSecrets stays linear on %s (200 KB)", (_n, input) => {
    const t0 = performance.now();
    redactSecrets(input);
    expect(performance.now() - t0).toBeLessThan(500);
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
