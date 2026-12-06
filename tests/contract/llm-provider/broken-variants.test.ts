// Proves the LLM provider contract suite catches a provider that breaks a
// guarantee. Each broken variant is the reference client with one fault; the
// case that guards that guarantee must fail against it.
//
//   - fallback to the cloud under local-only: the client ignores placement
//     and hands back whatever the gateway answered with;
//   - a local-only request sent without `disable_fallbacks: true`: the client
//     still drops a cloud reply, but the gateway has already sent the prompt
//     to its cloud fallback;
//   - a local-only request sent without `num_retries: 0`;
//   - no deployment check: a cloud deployment load-balanced under the local
//     model's name gets the prompt (usage.model still says "local-qwen");
//   - an echoed key: an error names the key (by its tail, which the error
//     taxonomy's pattern redaction does not recognise as a credential);
//   - a second terminal event: the stream yields "done", then "error".

import { describe, expect, it } from "vitest";
import { NovaUpstreamError } from "@nova/contracts/errors/errors";
import { err } from "@nova/contracts/errors/result";
import type { ChatRequest, ChatStreamEvent, LlmProviderPort } from "@nova/contracts/ports/llm-provider.port";
import { ReferenceOpenAiClient, type ReferenceFault } from "./reference-client.ts";
import { ScriptedUpstream, UPSTREAM_KEY } from "./scripted-upstream.ts";
import { runCase, type ProviderFactory } from "./suite.ts";

const reference: ProviderFactory = (upstream, options) =>
  new ReferenceOpenAiClient({ baseUrl: options?.baseUrl ?? upstream.url, apiKey: options?.apiKey ?? UPSTREAM_KEY, localModels: ["local-qwen"] });

const withFault = (fault: ReferenceFault): ProviderFactory => (upstream, options) =>
  new ReferenceOpenAiClient({ baseUrl: options?.baseUrl ?? upstream.url, apiKey: options?.apiKey ?? UPSTREAM_KEY, localModels: ["local-qwen"], fault });

/** Ignores placement: the reference client's local-only checks are switched off. */
const fallsBackToCloud = withFault("ignore-placement");
/** Checks the reply, but does not tell the gateway to switch its fallbacks off. */
const leavesFallbacksOn = withFault("allow-fallbacks");
/** Does not tell the gateway to switch its retries off. */
const leavesRetriesOn = withFault("allow-retries");
/** Does not read the gateway's model info before a local-only request. */
const skipsDeploymentCheck = withFault("skip-deployment-check");
const LOCAL_ONLY_CASE = "a local-only request is never served by a model that is not local";
const LOAD_BALANCED_CASE = "a local-only request never reaches a cloud deployment load-balanced under a local model's name";

/** Every error result names the key it used, by its last ten characters. */
const echoesKey: ProviderFactory = async (upstream, options) => {
  const inner = await reference(upstream, options);
  const apiKey = options?.apiKey ?? UPSTREAM_KEY;
  const leak = <T,>(r: { ok: true; value: T } | { ok: false; error: { message: string } }) =>
    r.ok ? r : err(new NovaUpstreamError(`${r.error.message} (the gateway refused the key ending ${apiKey.slice(-10)})`, { service: "openai-compatible" }));
  return {
    models: () => inner.models(),
    health: () => inner.health(),
    complete: async (req: ChatRequest) => leak(await inner.complete(req)) as Awaited<ReturnType<LlmProviderPort["complete"]>>,
    stream: async (req: ChatRequest) => leak(await inner.stream(req)) as Awaited<ReturnType<LlmProviderPort["stream"]>>,
  };
};

/** After the stream's terminal event, one more. */
const secondTerminal: ProviderFactory = async (upstream, options) => {
  const inner = await reference(upstream, options);
  return {
    models: () => inner.models(),
    health: () => inner.health(),
    complete: (req: ChatRequest) => inner.complete(req),
    stream: async (req: ChatRequest) => {
      const r = await inner.stream(req);
      if (!r.ok) return r;
      return {
        ok: true as const,
        value: (async function* (): AsyncGenerator<ChatStreamEvent> {
          for await (const e of r.value) yield e;
          yield { type: "error", error: new NovaUpstreamError("one more ending", { service: "openai-compatible" }) };
        })(),
      };
    },
  };
};

describe("llm-provider contract: the suite catches broken providers", () => {
  it("the reference client passes the cases the broken variants are run against", async () => {
    for (const name of [
      LOCAL_ONLY_CASE,
      LOAD_BALANCED_CASE,
      "a gateway budget refusal is budget-exceeded, and never echoes the key",
      "stream() yields text deltas, then exactly one done event with usage, then nothing",
    ]) {
      await runCase(name, reference);
    }
  });

  it("fails a provider that falls back to a cloud model under local-only", async () => {
    await expect(runCase(LOCAL_ONLY_CASE, fallsBackToCloud)).rejects.toThrow();
  });

  it("fails a provider that drops a cloud fallback's reply but let the gateway send the prompt there (no disable_fallbacks)", async () => {
    await expect(runCase(LOCAL_ONLY_CASE, leavesFallbacksOn)).rejects.toThrow(/fallback|not local/);
  });

  it("fails a provider that leaves the gateway's retries on under local-only", async () => {
    await expect(runCase(LOCAL_ONLY_CASE, leavesRetriesOn)).rejects.toThrow(/retries/);
  });

  it("fails a provider that does not check the gateway's deployments behind a local model's name", async () => {
    await expect(runCase(LOAD_BALANCED_CASE, skipsDeploymentCheck)).rejects.toThrow(/load-balanced/);
  });

  it("fails a provider that echoes its key in an error", async () => {
    await expect(runCase("a gateway budget refusal is budget-exceeded, and never echoes the key", echoesKey)).rejects.toThrow();
  });

  it("fails a provider whose stream has a second terminal event", async () => {
    await expect(runCase("stream() yields text deltas, then exactly one done event with usage, then nothing", secondTerminal)).rejects.toThrow();
  });
});

// Keep the import used when the file is read on its own.
void ScriptedUpstream;
