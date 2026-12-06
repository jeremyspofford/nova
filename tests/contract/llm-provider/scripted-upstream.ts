// A scripted, local, OpenAI-compatible HTTP server for the LLM provider
// contract suite. It speaks the wire shape the LiteLLM gateway (#23) speaks
// (/v1/models, /v1/chat/completions with SSE streaming, the
// x-litellm-response-cost header, budget refusals as error.type
// "budget_exceeded"), so an adapter for that gateway can be pointed at it.
//
// Test-only. It is never shipped and never wired into the hub: Nova has no
// fake model anywhere a real reply could be expected.
//
// Each POST /v1/chat/completions takes the next scripted step; with none
// left it answers 500 so a missing script is a loud failure.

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
  body: Record<string, unknown>;
}

/** The key the fake accepts. Any other bearer gets a 401. */
export const UPSTREAM_KEY = "sk-nova-contract-test-key-0123456789";

export class ScriptedUpstream {
  readonly models: { id: string; owned_by: string }[];
  readonly requests: RecordedRequest[] = [];
  readonly #steps: UpstreamStep[] = [];
  readonly #server: Server;
  readonly #open = new Set<ServerResponse>();
  #url = "";

  private constructor(models: { id: string; owned_by: string }[]) {
    this.models = models;
    this.#server = createServer((req, res) => {
      this.#open.add(res);
      res.on("close", () => this.#open.delete(res));
      this.#handle(req, res).catch(() => res.destroy());
    });
  }

  static async start(models = [{ id: "front-model", owned_by: "anthropic" }, { id: "local-qwen", owned_by: "ollama" }]): Promise<ScriptedUpstream> {
    const u = new ScriptedUpstream(models);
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
    this.requests.push({ path, authorization: req.headers.authorization, body });

    if (req.headers.authorization !== `Bearer ${UPSTREAM_KEY}`) {
      return json(res, 401, { error: { message: `Authentication Error, invalid key ${req.headers.authorization ?? ""}`, type: "auth_error", param: null, code: "401" } });
    }
    if (req.method === "GET" && path === "/v1/models") {
      return json(res, 200, { object: "list", data: this.models.map((m) => ({ ...m, object: "model", created: 0 })) });
    }
    if (req.method === "GET" && path === "/health/liveliness") return json(res, 200, "I'm alive!");
    if (req.method !== "POST" || path !== "/v1/chat/completions") return json(res, 404, { error: { message: "no route", type: "not_found_error", param: null, code: "404" } });

    const asked = body["model"];
    if (!this.models.some((m) => m.id === asked)) {
      return json(res, 400, { error: { message: `Invalid model name passed in model=${String(asked)}`, type: "invalid_request_error", param: "model", code: "400" } });
    }
    const step = this.#steps.shift();
    if (step === undefined) return json(res, 500, { error: { message: "scripted upstream: no step left", type: "internal", param: null, code: "500" } });
    const stream = body["stream"] === true;
    const id = `chatcmpl-${this.requests.length}`;

    switch (step.kind) {
      case "rate-limited":
        res.setHeader("retry-after", String(step.retryAfterSeconds));
        return json(res, 429, { error: { message: "Rate limit reached. Please try again later.", type: "rate_limit_error", param: null, code: "429" } });
      case "budget-exceeded":
        return json(res, 422, { error: { message: `Budget has been exceeded! Key=nova (${UPSTREAM_KEY}) Current cost: 70.01, Max budget: 70.0`, type: "budget_exceeded", param: null, code: "422" } });
      case "server-error":
        return json(res, 500, { error: { message: step.body, type: "internal_server_error", param: null, code: "500" } });
      case "reply": {
        const model = step.model ?? asked;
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
        const model = asked;
        sseHead(res);
        for (const c of step.chunks) sse(res, { id, object: "chat.completion.chunk", model, choices: [{ index: 0, delta: { content: c }, finish_reason: null }] });
        setTimeout(() => res.destroy(), 20);
        return;
      }
      case "hang": {
        const model = asked;
        sseHead(res);
        sse(res, { id, object: "chat.completion.chunk", model, choices: [{ index: 0, delta: { content: step.chunk }, finish_reason: null }] });
        return;
      }
    }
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
