// A minimal LLMProviderPort over an OpenAI-compatible API, used only to prove
// the contract suite is passable and to drive the chat core end to end in
// tests. Test-only: it is not an adapter, has no manifest, and is never wired
// into the hub. The real adapter is adapters/llm-litellm/ (Track B).

import {
  NovaBudgetExceededError,
  NovaInvalidInputError,
  NovaNotFoundError,
  NovaPermissionDeniedError,
  NovaRateLimitedError,
  NovaTimeoutError,
  NovaUnavailableError,
  NovaUpstreamError,
  type NovaError,
} from "@nova/contracts/errors/errors";
import { err, ok, type Result } from "@nova/contracts/errors/result";
import type { ChatCompletion, ChatRequest, ChatStreamEvent, FinishReason, LlmModel, LlmProviderPort, LlmUsage } from "@nova/contracts/ports/llm-provider.port";
import type { ServiceHealth } from "@nova/contracts/schemas/common";

const SERVICE = "openai-compatible";

export interface ReferenceClientOptions {
  baseUrl: string;
  apiKey: string;
  localModels?: string[];
  /** Test-only fault for broken-variants.test.ts: ignore placement (no local-only checks). Never set it otherwise. */
  ignorePlacement?: boolean;
}

export class ReferenceOpenAiClient implements LlmProviderPort {
  readonly #o: ReferenceClientOptions;
  constructor(options: ReferenceClientOptions) {
    this.#o = options;
  }

  async models(): Promise<Result<LlmModel[]>> {
    const r = await this.#fetch("/v1/models", { method: "GET" });
    if (!r.ok) return r;
    if (!r.value.ok) return err(await this.#httpError(r.value));
    const body = (await r.value.json()) as { data: { id: string; owned_by?: string }[] };
    return ok(body.data.map((m) => ({ id: m.id, ...(m.owned_by ? { provider: m.owned_by } : {}), local: (this.#o.localModels ?? []).includes(m.id) })));
  }

  /** Under local-only, the request's model must be local and so must the model that answered. */
  #localOnly(request: ChatRequest): boolean {
    return request.placement === "local-only" && this.#o.ignorePlacement !== true;
  }

  #isLocal(model: string): boolean {
    return (this.#o.localModels ?? []).includes(model);
  }

  #checkPlacement(request: ChatRequest): NovaError | undefined {
    if (this.#localOnly(request) && !this.#isLocal(request.model)) {
      return new NovaInvalidInputError("a local-only request asked for a model that is not local", [{ path: "/model", message: "is not a local model" }]);
    }
    return undefined;
  }

  async complete(request: ChatRequest): Promise<Result<ChatCompletion>> {
    const bad = check(request) ?? this.#checkPlacement(request);
    if (bad) return err(bad);
    const r = await this.#fetch("/v1/chat/completions", { method: "POST", body: JSON.stringify(wire(request, false)), ...(request.signal ? { signal: request.signal } : {}) });
    if (!r.ok) return r;
    const res = r.value;
    if (!res.ok) return err(await this.#httpError(res));
    const body = (await res.json()) as { model: string; choices: { message: { content: string }; finish_reason: string }[]; usage: { prompt_tokens: number; completion_tokens: number } };
    if (this.#localOnly(request) && !this.#isLocal(body.model)) return err(notLocal());
    return ok({
      text: body.choices[0]?.message.content ?? "",
      finishReason: finish(body.choices[0]?.finish_reason),
      usage: usageOf(body.model, body.usage, res.headers.get("x-litellm-response-cost")),
    });
  }

  async stream(request: ChatRequest): Promise<Result<AsyncIterable<ChatStreamEvent>>> {
    const bad = check(request) ?? this.#checkPlacement(request);
    if (bad) return err(bad);
    const localOnly = this.#localOnly(request);
    const isLocal = (m: string) => this.#isLocal(m);
    const r = await this.#fetch("/v1/chat/completions", { method: "POST", body: JSON.stringify(wire(request, true)), ...(request.signal ? { signal: request.signal } : {}) });
    if (!r.ok) return r;
    const res = r.value;
    if (!res.ok) return err(await this.#httpError(res));
    const cost = res.headers.get("x-litellm-response-cost");
    const signal = request.signal;
    return ok(
      (async function* (): AsyncGenerator<ChatStreamEvent> {
        let finishReason: FinishReason | undefined;
        let usage: LlmUsage | undefined;
        let sawDone = false;
        try {
          const decoder = new TextDecoder();
          let buf = "";
          for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
            buf += decoder.decode(chunk, { stream: true });
            let at: number;
            while ((at = buf.indexOf("\n\n")) >= 0) {
              const frame = buf.slice(0, at);
              buf = buf.slice(at + 2);
              for (const line of frame.split("\n")) {
                if (!line.startsWith("data: ")) continue;
                const data = line.slice(6);
                if (data === "[DONE]") {
                  sawDone = true;
                  continue;
                }
                const ev = JSON.parse(data) as { model: string; choices: { delta: { content?: string }; finish_reason: string | null }[]; usage?: { prompt_tokens: number; completion_tokens: number } };
                // Every chunk names the model that wrote it: under local-only, nothing from a model that is not local is passed on.
                if (localOnly && !isLocal(ev.model)) {
                  yield { type: "error", error: notLocal() };
                  return;
                }
                const c = ev.choices[0];
                if (c?.delta.content) yield { type: "text", text: c.delta.content };
                if (c?.finish_reason) finishReason = finish(c.finish_reason);
                if (ev.usage) usage = usageOf(ev.model, ev.usage, cost);
              }
            }
          }
        } catch (e) {
          yield { type: "error", error: signal?.aborted ? new NovaTimeoutError("the reply was cancelled", 0) : new NovaUnavailableError("the model's connection dropped mid-reply") };
          return;
        }
        if (!sawDone || finishReason === undefined || usage === undefined) {
          yield { type: "error", error: new NovaUnavailableError("the model's connection ended before the reply finished") };
          return;
        }
        yield { type: "done", finishReason, usage };
      })(),
    );
  }

  async health(): Promise<ServiceHealth> {
    const r = await this.#fetch("/v1/models", { method: "GET" });
    const checkedAt = new Date().toISOString();
    if (!r.ok) return { status: "unhealthy", checkedAt, message: r.error.message };
    return r.value.ok ? { status: "healthy", checkedAt } : { status: "degraded", checkedAt, message: `models list answered ${r.value.status}` };
  }

  async #fetch(path: string, init: RequestInit): Promise<Result<Response>> {
    try {
      return ok(await fetch(new URL(path, this.#o.baseUrl), { ...init, headers: { authorization: `Bearer ${this.#o.apiKey}`, "content-type": "application/json" } }));
    } catch (e) {
      if (init.signal?.aborted) return err(new NovaTimeoutError("the call was cancelled", 0));
      return err(new NovaUnavailableError("the model gateway cannot be reached"));
    }
  }

  async #httpError(res: Response): Promise<NovaError> {
    const body = (await res.json().catch(() => ({}))) as { error?: { type?: string; param?: string; message?: string } };
    const type = body.error?.type;
    if (res.status === 429) {
      const after = Number(res.headers.get("retry-after"));
      return new NovaRateLimitedError("the model provider is rate limiting", Number.isFinite(after) && after > 0 ? after * 1000 : undefined);
    }
    if (type === "budget_exceeded") {
      // Only the two numbers are read from the message; the rest (key aliases) is dropped.
      const m = /Current cost:\s*([\d.]+),\s*Max budget:\s*([\d.]+)/.exec(body.error?.message ?? "");
      const cents = (v: string | undefined) => Math.round(Number(v ?? 0) * 100);
      return new NovaBudgetExceededError("the gateway refused the call: a budget cap would be passed", cents(m?.[2]), cents(m?.[1]));
    }
    if (res.status === 401 || res.status === 403) return new NovaPermissionDeniedError("the gateway refused this provider's key", { reason: "permission" });
    if (res.status === 400 && body.error?.param === "model") return new NovaNotFoundError("the gateway does not serve that model");
    if (res.status === 400) return new NovaInvalidInputError("the gateway rejected the request");
    // Never the upstream body: it may carry keys or prompt text.
    return new NovaUpstreamError("the model gateway failed", { service: SERVICE, status: res.status });
  }
}

function notLocal(): NovaError {
  return new NovaUpstreamError("the gateway answered a local-only request from a model that is not local; the reply was dropped", { service: SERVICE });
}

function check(r: ChatRequest): NovaError | undefined {
  if (r.messages.length === 0) return new NovaInvalidInputError("a chat request needs at least one message", [{ path: "/messages", message: "is empty" }]);
  return undefined;
}

function wire(r: ChatRequest, stream: boolean): Record<string, unknown> {
  return {
    model: r.model,
    messages: r.messages,
    stream,
    ...(stream ? { stream_options: { include_usage: true } } : {}),
    ...(r.maxTokens !== undefined ? { max_tokens: r.maxTokens } : {}),
    ...(r.temperature !== undefined ? { temperature: r.temperature } : {}),
    ...(r.attribution ? { metadata: r.attribution } : {}),
  };
}

function finish(f: string | null | undefined): FinishReason {
  return f === "stop" ? "stop" : f === "length" ? "length" : f === "content_filter" ? "content-filter" : "other";
}

function usageOf(model: string, u: { prompt_tokens: number; completion_tokens: number }, costUsd: string | null): LlmUsage {
  const cost = costUsd === null ? NaN : Number(costUsd) * 100;
  return { model, inputTokens: u.prompt_tokens, outputTokens: u.completion_tokens, ...(Number.isFinite(cost) ? { costCents: cost } : {}) };
}
