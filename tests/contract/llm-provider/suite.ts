// Contract suite for contracts/ports/llm-provider.port.ts. Every LLM provider
// adapter runs these identical cases against a scripted local upstream
// (scripted-upstream.ts, an OpenAI-compatible fake that speaks the LiteLLM
// gateway's wire shape):
//
//   llmProviderContract("litellm", (upstream) => new LiteLlmProvider({ baseUrl: upstream.url, apiKey: UPSTREAM_KEY }));
//
// The factory gets the running upstream and must point the adapter at it
// with UPSTREAM_KEY. The suite scripts what the upstream does next and checks
// what the port returns.
//
// The cases are also exported one by one (llmProviderCases), so
// broken-variants.test.ts can prove the suite fails a provider that breaks
// a guarantee (a fallback to the cloud under local-only, an echoed key, a
// second terminal event).

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { NovaBudgetExceededError, NovaError, NovaRateLimitedError } from "@nova/contracts/errors/errors";
import type { ChatRequest, ChatStreamEvent, LlmProviderPort } from "@nova/contracts/ports/llm-provider.port";
import { ScriptedUpstream, UPSTREAM_KEY } from "./scripted-upstream.ts";

export interface ProviderFactoryOptions {
  /** Use this key instead of UPSTREAM_KEY (to test a refused credential). */
  apiKey?: string;
  /** Point the adapter here instead of at the upstream (to test an unreachable gateway). */
  baseUrl?: string;
}

const ask = (text: string, model = "front-model"): ChatRequest => ({
  model,
  placement: "any",
  messages: [{ role: "system", content: "You are Nova." }, { role: "user", content: text }],
  attribution: { seatId: "claude-api", sessionId: "s-1", namespace: "personal", pace: "interactive" },
});

async function drain(stream: AsyncIterable<ChatStreamEvent>): Promise<ChatStreamEvent[]> {
  const out: ChatStreamEvent[] = [];
  for await (const e of stream) out.push(e);
  return out;
}

/** Nothing a provider returns may carry its key. */
function expectNoKey(value: unknown): void {
  const text = JSON.stringify(value, (_k, v: unknown) => (v instanceof NovaError ? { ...v.toWire(), stack: v.stack } : v));
  expect(text).not.toContain(UPSTREAM_KEY);
  expect(text).not.toContain("0123456789");
}

export interface CaseEnv {
  upstream: ScriptedUpstream;
  provider: LlmProviderPort;
  makeProvider: ProviderFactory;
}

export type ProviderFactory = (upstream: ScriptedUpstream, options?: ProviderFactoryOptions) => LlmProviderPort | Promise<LlmProviderPort>;

export interface ContractCase {
  name: string;
  run: (env: CaseEnv) => Promise<void>;
}

const chatRequests = (upstream: ScriptedUpstream) => upstream.requests.filter((r) => r.path === "/v1/chat/completions").length;

export const llmProviderCases: ContractCase[] = [
  {
    name: "lists the models the gateway serves",
    run: async ({ upstream, provider, makeProvider }) => {
      const r = await provider.models();
      expect(r.ok).toBe(true);
      expect(r.ok && r.value.map((m) => m.id).sort()).toEqual(["front-model", "local-qwen"]);
    },
  },
  {
    name: "complete() returns the whole reply with usage and cost in cents",
    run: async ({ upstream, provider, makeProvider }) => {
      upstream.script({ kind: "reply", chunks: ["The Beelink ", "is the hub."], inputTokens: 21, outputTokens: 6, costUsd: 0.0123 });
      const r = await provider.complete(ask("Which machine is the hub?"));
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.value.text).toBe("The Beelink is the hub.");
      expect(r.value.finishReason).toBe("stop");
      expect(r.value.usage).toMatchObject({ model: "front-model", inputTokens: 21, outputTokens: 6 });
      expect(r.value.usage.costCents).toBeCloseTo(1.23, 5);
      // The request reached the upstream as sent, with its system and user messages.
      expect(upstream.requests.at(-1)?.body["messages"]).toEqual(ask("x").messages.slice(0, 1).concat({ role: "user", content: "Which machine is the hub?" }));
    },
  },
  {
    name: "leaves the cost out when the gateway does not report it, never guessing",
    run: async ({ upstream, provider, makeProvider }) => {
      upstream.script({ kind: "reply", chunks: ["ok"], inputTokens: 3, outputTokens: 1 });
      const r = await provider.complete(ask("ping"));
      expect(r.ok && r.value.usage.costCents).toBeUndefined();
      expect(r.ok && "costCents" in r.value.usage).toBe(false);
    },
  },
  {
    name: "stream() yields text deltas, then exactly one done event with usage, then nothing",
    run: async ({ upstream, provider, makeProvider }) => {
      upstream.script({ kind: "reply", chunks: ["The ", "Dell ", "is node 8950."], inputTokens: 30, outputTokens: 7, costUsd: 0.002 });
      const r = await provider.stream(ask("Which tailnet node is the Dell?"));
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      const events = await drain(r.value);
      const texts = events.filter((e) => e.type === "text");
      expect(texts.length).toBeGreaterThanOrEqual(1);
      expect(texts.map((e) => (e.type === "text" ? e.text : "")).join("")).toBe("The Dell is node 8950.");
      const last = events.at(-1);
      expect(last?.type).toBe("done");
      expect(events.filter((e) => e.type === "done" || e.type === "error")).toHaveLength(1);
      if (last?.type === "done") {
        expect(last.finishReason).toBe("stop");
        expect(last.usage).toMatchObject({ model: "front-model", inputTokens: 30, outputTokens: 7 });
      }
    },
  },
  {
    name: "reports a length cut-off as finishReason length",
    run: async ({ upstream, provider, makeProvider }) => {
      upstream.script({ kind: "reply", chunks: ["A long"], inputTokens: 5, outputTokens: 2, finish: "length" });
      const r = await provider.stream({ ...ask("write a lot"), maxTokens: 2 });
      const last = r.ok ? (await drain(r.value)).at(-1) : undefined;
      expect(last?.type === "done" && last.finishReason).toBe("length");
    },
  },
  {
    name: "a rate limit before the first token is an Err rate-limited carrying retry-after",
    run: async ({ upstream, provider, makeProvider }) => {
      upstream.script({ kind: "rate-limited", retryAfterSeconds: 30 });
      const r = await provider.stream(ask("hello"));
      expect(r.ok).toBe(false);
      if (r.ok) return;
      expect(r.error).toBeInstanceOf(NovaRateLimitedError);
      expect((r.error as NovaRateLimitedError).retryAfterMs).toBe(30_000);
      expect(r.error.retryable).toBe(true);
      upstream.script({ kind: "rate-limited", retryAfterSeconds: 5 });
      const c = await provider.complete(ask("hello"));
      expect(!c.ok && c.error.code).toBe("rate-limited");
    },
  },
  {
    name: "a gateway budget refusal is budget-exceeded, and never echoes the key",
    run: async ({ upstream, provider, makeProvider }) => {
      upstream.script({ kind: "budget-exceeded" }, { kind: "budget-exceeded" });
      const s = await provider.stream(ask("hello"));
      expect(!s.ok && s.error).toBeInstanceOf(NovaBudgetExceededError);
      expectNoKey(s);
      const c = await provider.complete(ask("hello"));
      expect(!c.ok && c.error.code).toBe("budget-exceeded");
      expect(!c.ok && c.error.retryable).toBe(false);
      expectNoKey(c);
    },
  },
  {
    name: "an unknown model is not-found",
    run: async ({ upstream, provider, makeProvider }) => {
      const r = await provider.complete(ask("hello", "no-such-model"));
      expect(!r.ok && r.error.code).toBe("not-found");
      const s = await provider.stream(ask("hello", "no-such-model"));
      expect(!s.ok && s.error.code).toBe("not-found");
    },
  },
  {
    name: "an empty conversation is invalid-input",
    run: async ({ upstream, provider, makeProvider }) => {
      const r = await provider.complete({ model: "front-model", placement: "any", messages: [] });
      expect(!r.ok && r.error.code).toBe("invalid-input");
    },
  },
  {
    name: "an upstream failure is upstream-error without the vendor body",
    run: async ({ upstream, provider, makeProvider }) => {
      upstream.script({ kind: "server-error", body: `Traceback: provider key ${UPSTREAM_KEY} rejected by anthropic` });
      const r = await provider.complete(ask("hello"));
      expect(!r.ok && r.error.code).toBe("upstream-error");
      expect(!r.ok && r.error.message).not.toContain("Traceback");
      expectNoKey(r);
    },
  },
  {
    name: "a refused credential is permission-denied and the key is not echoed",
    run: async ({ upstream, provider, makeProvider }) => {
      const wrong = await makeProvider(upstream, { apiKey: "sk-wrong-key-abcdefghijkl" });
      const r = await wrong.complete(ask("hello"));
      expect(!r.ok && r.error.code).toBe("permission-denied");
      expect(JSON.stringify(!r.ok && r.error.toWire())).not.toContain("sk-wrong-key-abcdefghijkl");
    },
  },
  {
    name: "a gateway that cannot be reached is unavailable, and health says unhealthy",
    run: async ({ upstream, provider, makeProvider }) => {
      const gone = await ScriptedUpstream.start();
      const url = gone.url;
      await gone.close();
      const p = await makeProvider(upstream, { baseUrl: url });
      const r = await p.stream(ask("hello"));
      expect(!r.ok && r.error.code).toBe("unavailable");
      expect((await p.health()).status).toBe("unhealthy");
      expect((await provider.health()).status).toBe("healthy");
    },
  },
  {
    name: "a connection dropped mid-reply ends the stream with one error event, never a throw",
    run: async ({ upstream, provider, makeProvider }) => {
      upstream.script({ kind: "break-mid-stream", chunks: ["The answer ", "is"] });
      const r = await provider.stream(ask("hello"));
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      const events = await drain(r.value); // must not throw
      expect(events.at(-1)?.type).toBe("error");
      expect(events.filter((e) => e.type === "done")).toHaveLength(0);
      expect(events.filter((e) => e.type === "error")).toHaveLength(1);
      const last = events.at(-1);
      expect(last?.type === "error" && ["unavailable", "timeout", "upstream-error"].includes(last.error.code)).toBe(true);
    },
  },
  {
    name: "aborting the signal ends the stream with an error event and does not throw",
    run: async ({ upstream, provider, makeProvider }) => {
      upstream.script({ kind: "hang", chunk: "Thinking" });
      const ctl = new AbortController();
      const r = await provider.stream({ ...ask("hello"), signal: ctl.signal });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      const events: ChatStreamEvent[] = [];
      for await (const e of r.value) {
        events.push(e);
        if (e.type === "text") ctl.abort();
      }
      expect(events[0]).toEqual({ type: "text", text: "Thinking" });
      const last = events.at(-1);
      expect(last?.type === "error" && ["timeout", "unavailable"].includes(last.error.code)).toBe(true);
    },
  },
  {
    name: "a local-only request is never served by a model that is not local",
    run: async ({ upstream, provider }) => {
      const local = (text: string, model = "local-qwen"): ChatRequest => ({ ...ask(text, model), placement: "local-only" });
      // Asking for a model that is not local under local-only: refused, and nothing is sent.
      const sentBefore = chatRequests(upstream);
      const s1 = await provider.stream(local("hello", "front-model"));
      expect(!s1.ok && s1.error.code).toBe("invalid-input");
      const c1 = await provider.complete(local("hello", "front-model"));
      expect(!c1.ok && c1.error.code).toBe("invalid-input");
      expect(chatRequests(upstream), "a local-only request for a cloud model reached the gateway").toBe(sentBefore);

      // The gateway falls back to a cloud model: the reply is never returned, and no text from it is shown.
      upstream.script(
        { kind: "reply", chunks: ["FALLBACKMARK from the cloud"], inputTokens: 4, outputTokens: 4, model: "front-model" },
        { kind: "reply", chunks: ["FALLBACKMARK from the cloud"], inputTokens: 4, outputTokens: 4, model: "front-model" },
      );
      const s2 = await provider.stream(local("hello"));
      if (s2.ok) {
        const events = await drain(s2.value);
        expect(events.filter((e) => e.type === "text"), "text from a cloud fallback was yielded").toEqual([]);
        expect(events.filter((e) => e.type === "done"), "a cloud fallback finished a local-only stream").toEqual([]);
        expect(events.filter((e) => e.type === "done" || e.type === "error")).toHaveLength(1);
        const last = events.at(-1);
        expect(last?.type === "error" && last.error.code).toBe("upstream-error");
      } else {
        expect(s2.error.code).toBe("upstream-error");
      }
      const c2 = await provider.complete(local("hello"));
      expect(c2.ok, "complete() returned a cloud fallback's reply to a local-only request").toBe(false);
      expect(!c2.ok && c2.error.code).toBe("upstream-error");
      expect(JSON.stringify(c2)).not.toContain("FALLBACKMARK");

      // Served by the local model: a normal reply, and usage names the local model.
      upstream.script({ kind: "reply", chunks: ["local answer"], inputTokens: 2, outputTokens: 2 });
      const s3 = await provider.stream(local("hello"));
      const last = s3.ok ? (await drain(s3.value)).at(-1) : undefined;
      expect(last?.type === "done" && last.usage.model).toBe("local-qwen");
    },
  },
];

export function llmProviderContract(name: string, makeProvider: ProviderFactory): void {
  describe(`llm-provider contract: ${name}`, () => {
    let upstream: ScriptedUpstream;
    let provider: LlmProviderPort;
    beforeEach(async () => {
      upstream = await ScriptedUpstream.start();
      provider = await makeProvider(upstream);
    });
    afterEach(async () => {
      await upstream.close();
    });
    for (const c of llmProviderCases) it(c.name, () => c.run({ upstream, provider, makeProvider }));
  });
}

/** Runs one case against a fresh upstream and the provider the factory makes. For proving the suite catches a broken provider. */
export async function runCase(caseName: string, makeProvider: ProviderFactory): Promise<void> {
  const c = llmProviderCases.find((x) => x.name === caseName);
  if (!c) throw new Error(`no contract case named "${caseName}"`);
  const upstream = await ScriptedUpstream.start();
  try {
    await c.run({ upstream, provider: await makeProvider(upstream), makeProvider });
  } finally {
    await upstream.close();
  }
}
