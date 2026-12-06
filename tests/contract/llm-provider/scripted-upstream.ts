// A scripted, local, OpenAI-compatible HTTP server for the LLM provider
// contract suite. It speaks the wire shape the LiteLLM gateway (#23) speaks
// (/v1/models, /v1/chat/completions with SSE streaming, the
// x-litellm-response-cost header, budget refusals as error.type
// "budget_exceeded"), so an adapter for that gateway can be pointed at it.
//
// Test-only. It is never shipped and never wired into the hub: Nova has no
// fake model anywhere a real reply could be expected.
//
// Each call the gateway makes to a model takes the next scripted step; with
// none left it answers 500 so a missing script is a loud failure.
//
// Routing, as LiteLLM's router does it (docs.litellm.ai/docs/routing,
// docs.litellm.ai/docs/proxy/reliability):
// - A model name is a group of deployments (one per model by default;
//   addDeployment() adds more under the same name). Each request to a group
//   goes to its next deployment in turn (load balancing). A request may name
//   a deployment by its id (model_info.id) instead: it goes to that one only.
// - A failed call (rate-limited, server-error) is retried on another
//   deployment of the group, unless the request says `num_retries: 0` (body)
//   or `x-litellm-num-retries: 0` (header). Retrying the same, only
//   deployment is not modelled (it cannot change where the prompt goes).
// - When the group's calls have failed, the router falls back to the groups
//   in `fallbacks[group]`, unless the request says `disable_fallbacks: true`.
// - Every call to a deployment is recorded in `calls`, with whether that
//   deployment is local (its provider is in LOCAL_PROVIDERS). A call is
//   recorded before its reply goes anywhere: a prompt sent to a cloud
//   deployment is recorded even if the client then drops the reply.
// - GET /v1/model/info lists every deployment: model_name, model_info.id and
//   model_info.litellm_provider.

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export type UpstreamStep =
  /** `model`: the model the upstream says answered (a gateway fallback); default the model asked for. */
  | { kind: "reply"; chunks: string[]; inputTokens: number; outputTokens: number; costUsd?: number; finish?: "stop" | "length"; model?: string }
  | { kind: "rate-limited"; retryAfterSeconds: number }
  | { kind: "budget-exceeded" }
  | { kind: "server-error"; body: string }
  /** Streams these chunks, then drops the connection without finishing. */
  | { kind: "break-mid-stream"; chunks: string[] }
  /** Sends headers and one chunk, then never finishes (for abort tests). */
  | { kind: "hang"; chunk: string };

export interface RecordedRequest {
  path: string;
  authorization: string | undefined;
  /** The x-litellm-num-retries header, when sent. */
  numRetriesHeader?: string;
  body: Record<string, unknown>;
}

/** One deployment behind a model name. */
export interface Deployment {
  id: string;
  /** The model name (group) it serves. */
  modelName: string;
  /** As LiteLLM names it, e.g. "ollama" or "anthropic". */
  provider: string;
}

/** One call the gateway made to a deployment (the prompt reached it). */
export interface UpstreamCall {
  deploymentId: string;
  modelName: string;
  provider: string;
  /** The deployment runs on the owner's machines (its provider is in LOCAL_PROVIDERS). */
  local: boolean;
}

/** The providers that run on the owner's own hardware. */
export const LOCAL_PROVIDERS: readonly string[] = ["ollama"];

export interface UpstreamOptions {
  /** Router fallbacks: model name -> the model names tried, in order, once its calls have failed. */
  fallbacks?: Record<string, string[]>;
}

/** The key the fake accepts. Any other bearer gets a 401. */
export const UPSTREAM_KEY = "sk-nova-contract-test-key-0123456789";

export class ScriptedUpstream {
  readonly models: { id: string; owned_by: string }[];
  readonly requests: RecordedRequest[] = [];
  /** Every call to a deployment, in order. */
  readonly calls: UpstreamCall[] = [];
  readonly deployments: Deployment[];
  fallbacks: Record<string, string[]>;
  readonly #turn = new Map<string, number>();
  readonly #steps: UpstreamStep[] = [];
  readonly #server: Server;
  readonly #open = new Set<ServerResponse>();
  #url = "";

  private constructor(models: { id: string; owned_by: string }[], options: UpstreamOptions) {
    this.models = models;
    this.deployments = models.map((m) => ({ id: `dep-${m.id}`, modelName: m.id, provider: m.owned_by }));
    this.fallbacks = { ...options.fallbacks };
    this.#server = createServer((req, res) => {
      this.#open.add(res);
      res.on("close", () => this.#open.delete(res));
      this.#handle(req, res).catch(() => res.destroy());
    });
  }

  static async start(models = [{ id: "front-model", owned_by: "anthropic" }, { id: "local-qwen", owned_by: "ollama" }], options: UpstreamOptions = {}): Promise<ScriptedUpstream> {
    const u = new ScriptedUpstream(models, options);
    await new Promise<void>((r) => u.#server.listen(0, "127.0.0.1", () => r()));
    const a = u.#server.address() as AddressInfo;
    u.#url = `http://127.0.0.1:${a.port}`;
    return u;
  }

  /** Base URL, e.g. http://127.0.0.1:41234 (the API is under /v1). */
  get url(): string {
    return this.#url;
  }

  script(...steps: UpstreamStep[]): void {
    this.#steps.push(...steps);
  }

  /** Drops every step not taken yet. */
  clearScript(): void {
    this.#steps.length = 0;
  }

  /** Adds a deployment under an existing model name (load-balanced with the others). */
  addDeployment(modelName: string, d: { id: string; provider: string }): void {
    this.deployments.push({ id: d.id, modelName, provider: d.provider });
  }

  /** The calls made to a deployment that is not local. */
  get nonLocalCalls(): UpstreamCall[] {
    return this.calls.filter((c) => !c.local);
  }

  async close(): Promise<void> {
    for (const r of this.#open) r.destroy();
    this.#server.closeAllConnections();
    await new Promise<void>((r) => this.#server.close(() => r()));
  }

  async #handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks).toString("utf8");
    const body = raw === "" ? {} : (JSON.parse(raw) as Record<string, unknown>);
    const path = new URL(req.url ?? "/", "http://x").pathname;
    const nrh = req.headers["x-litellm-num-retries"];
    this.requests.push({ path, authorization: req.headers.authorization, ...(typeof nrh === "string" ? { numRetriesHeader: nrh } : {}), body });

    if (req.headers.authorization !== `Bearer ${UPSTREAM_KEY}`) {
      return json(res, 401, { error: { message: `Authentication Error, invalid key ${req.headers.authorization ?? ""}`, type: "auth_error", param: null, code: "401" } });
    }
    if (req.method === "GET" && path === "/v1/models") {
      return json(res, 200, { object: "list", data: this.models.map((m) => ({ ...m, object: "model", created: 0 })) });
    }
    if (req.method === "GET" && path === "/v1/model/info") {
      return json(res, 200, { data: this.deployments.map((d) => ({ model_name: d.modelName, litellm_params: { model: `${d.provider}/${d.modelName}` }, model_info: { id: d.id, litellm_provider: d.provider } })) });
    }
    if (req.method === "GET" && path === "/health/liveliness") return json(res, 200, "I'm alive!");
    if (req.method !== "POST" || path !== "/v1/chat/completions") return json(res, 404, { error: { message: "no route", type: "not_found_error", param: null, code: "404" } });

    const asked = body["model"];
    const pinned = this.deployments.find((d) => d.id === asked);
    if (!pinned && !this.deployments.some((d) => d.modelName === asked)) {
      return json(res, 400, { error: { message: `Invalid model name passed in model=${String(asked)}`, type: "invalid_request_error", param: "model", code: "400" } });
    }
    const numRetries = nrh !== undefined ? Number(nrh) : body["num_retries"] !== undefined ? Number(body["num_retries"]) : undefined;
    const retries = numRetries === undefined ? 2 : numRetries;
    const fallbacks = body["disable_fallbacks"] === true ? [] : [...(this.fallbacks[pinned ? pinned.id : String(asked)] ?? [])];

    // The router: a deployment of the group (or the pinned one), retries on the group's other deployments, then fallbacks.
    let group = pinned ? pinned.modelName : String(asked);
    let tried = new Set<string>();
    let retriesLeft = retries;
    let step: UpstreamStep | undefined;
    for (;;) {
      const deployment = pinned && group === pinned.modelName && tried.size === 0 ? pinned : this.#next(group, tried);
      if (!deployment) return json(res, 500, { error: { message: "scripted upstream: no deployment left", type: "internal", param: null, code: "500" } });
      tried.add(deployment.id);
      step = this.#steps.shift();
      if (step === undefined) return json(res, 500, { error: { message: "scripted upstream: no step left", type: "internal", param: null, code: "500" } });
      this.calls.push({ deploymentId: deployment.id, modelName: deployment.modelName, provider: deployment.provider, local: LOCAL_PROVIDERS.includes(deployment.provider) });
      const failed = step.kind === "rate-limited" || step.kind === "server-error";
      if (!failed) break;
      const others = pinned ? [] : this.deployments.filter((d) => d.modelName === group && !tried.has(d.id));
      if (retriesLeft > 0 && others.length > 0) {
        retriesLeft--;
        continue;
      }
      const fb = fallbacks.shift();
      if (fb === undefined || !this.deployments.some((d) => d.modelName === fb)) break;
      group = fb;
      tried = new Set();
      retriesLeft = retries;
    }
    const stream = body["stream"] === true;
    const id = `chatcmpl-${this.requests.length}`;
    const answered = group;

    switch (step.kind) {
      case "rate-limited":
        res.setHeader("retry-after", String(step.retryAfterSeconds));
        return json(res, 429, { error: { message: "Rate limit reached. Please try again later.", type: "rate_limit_error", param: null, code: "429" } });
      case "budget-exceeded":
        return json(res, 422, { error: { message: `Budget has been exceeded! Key=nova (${UPSTREAM_KEY}) Current cost: 70.01, Max budget: 70.0`, type: "budget_exceeded", param: null, code: "422" } });
      case "server-error":
        return json(res, 500, { error: { message: step.body, type: "internal_server_error", param: null, code: "500" } });
      case "reply": {
        const model = step.model ?? answered;
        const finish = step.finish ?? "stop";
        const usage = { prompt_tokens: step.inputTokens, completion_tokens: step.outputTokens, total_tokens: step.inputTokens + step.outputTokens };
        if (step.costUsd !== undefined) res.setHeader("x-litellm-response-cost", String(step.costUsd));
        if (!stream) {
          return json(res, 200, {
            id, object: "chat.completion", model,
            choices: [{ index: 0, message: { role: "assistant", content: step.chunks.join("") }, finish_reason: finish }],
            usage,
          });
        }
        sseHead(res);
        for (const c of step.chunks) sse(res, { id, object: "chat.completion.chunk", model, choices: [{ index: 0, delta: { content: c }, finish_reason: null }] });
        sse(res, { id, object: "chat.completion.chunk", model, choices: [{ index: 0, delta: {}, finish_reason: finish }] });
        sse(res, { id, object: "chat.completion.chunk", model, choices: [], usage });
        res.end("data: [DONE]\n\n");
        return;
      }
      case "break-mid-stream": {
        const model = answered;
        sseHead(res);
        for (const c of step.chunks) sse(res, { id, object: "chat.completion.chunk", model, choices: [{ index: 0, delta: { content: c }, finish_reason: null }] });
        setTimeout(() => res.destroy(), 20);
        return;
      }
      case "hang": {
        const model = answered;
        sseHead(res);
        sse(res, { id, object: "chat.completion.chunk", model, choices: [{ index: 0, delta: { content: step.chunk }, finish_reason: null }] });
        return;
      }
    }
  }

  /** The group's next deployment in turn (load balancing), skipping those already tried for this request. */
  #next(group: string, tried: Set<string>): Deployment | undefined {
    const all = this.deployments.filter((d) => d.modelName === group && !tried.has(d.id));
    if (all.length === 0) return undefined;
    const n = this.#turn.get(group) ?? 0;
    this.#turn.set(group, n + 1);
    return all[n % all.length];
  }
}

function json(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text) });
  res.end(text);
}

function sseHead(res: ServerResponse): void {
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
}

function sse(res: ServerResponse, data: unknown): void {
  res.write(`data: ${JSON.stringify(data)}\n\n`);
}
