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

  it("caps message length", () => {
    expect(new NovaConflictError("x".repeat(5000)).message).toHaveLength(2048);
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
