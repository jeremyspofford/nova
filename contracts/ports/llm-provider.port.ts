// LLM provider port: how Nova talks to a language model (#10 seats, #23 LLM
// gateway, docs/spec/13-build-vs-integrate-map-v3.md). Chat, completion,
// streaming, the model list, and what each call used and cost.
//
// The first adapter is adapters/llm-litellm/ (Track B): every API seat goes
// through the LiteLLM gateway, which enforces the budget caps and holds the
// virtual keys. Core (chat, context assembly, the seat picker) sees only this
// interface and cannot tell which gateway or vendor is behind it.
//
// Guarantees every implementation keeps:
//
// Errors
// - Only the shared taxonomy, never a vendor error, body or header.
// - A provider that is rate limiting (or a seat that hit its usage limit) is
//   NovaRateLimitedError, with retryAfterMs whenever the upstream says when.
// - A call the gateway refuses because a budget cap would be passed is
//   NovaBudgetExceededError. Budgets are enforced by the gateway, not by
//   core; core only reports them.
// - The gateway refusing the provider's own credential (a wrong or revoked
//   key) is NovaPermissionDeniedError, reason "permission".
// - An unknown model is NovaNotFoundError. A malformed request is
//   NovaInvalidInputError. An upstream that cannot be reached is
//   NovaUnavailableError; one that does not answer in time is NovaTimeoutError.
// - No API key, virtual key or bearer token ever appears in an error,
//   a result or a log line.
//
// Streaming
// - stream() reports failures that happen before the first token as an Err
//   result (so a caller can try another seat without having shown anything).
// - Once it returns Ok, iterating the stream never throws. It yields zero or
//   more "text" deltas, then exactly one terminal event: "done" (with the
//   call's usage) or "error" (with a taxonomy error). Nothing follows the
//   terminal event.
// - Concatenating every "text" delta gives the whole reply; the same request
//   through complete() gives the same shape of result in one piece.
// - Aborting the request's signal ends the stream with an "error" event
//   (NovaTimeoutError or NovaUnavailableError) and releases the connection.
//
// Placement (where a request may be served)
// - Every request says where it may go: placement "local-only" or "any".
//   Core sets "local-only" whenever the seat runs on the owner's machines or
//   the session has used a local-only namespace (#12).
// - Under "local-only" a request is served only by a model that models()
//   reports as local (LlmModel.local === true). The prompt must never reach
//   a model that is not local: not through a fallback, a retry on another
//   deployment, a load-balanced alternative or any other route, whatever the
//   gateway's own routing settings say. Checking the reply afterwards is not
//   enough: by then the prompt has left. So, under "local-only":
//   - a request.model that models() does not report as local is
//     NovaInvalidInputError (issue path "/model"), and nothing is sent;
//   - every request carries the gateway's own per-request instruction to use
//     no fallbacks, no retries on another deployment, and no load-balancing
//     to a deployment that is not local, through whatever mechanism the
//     gateway provides (LiteLLM: `disable_fallbacks: true` and
//     `num_retries: 0` in the request body; it may also name one local
//     deployment by its id, model_info.id, which LiteLLM serves alone). An
//     implementation whose gateway routes but offers no such per-request
//     instruction refuses every local-only request (NovaUnavailableError)
//     and sends nothing: it never relies on the gateway's settings;
//   - the gateway's config for a local model name holds only local
//     deployments: a cloud deployment load-balanced under the same name
//     answers as that name, so usage.model cannot catch it. Where the
//     gateway reports its deployments (LiteLLM: GET /v1/model/info,
//     model_name -> model_info.id, litellm_provider), the implementation
//     reads them before each local-only request; a name with any deployment
//     that is not local is NovaInvalidInputError (issue path "/model"), and
//     model info that cannot be read is NovaUnavailableError; either way
//     nothing is sent. Where the gateway cannot report them, the install
//     checks the gateway's config and refuses to wire a local model name
//     that has a deployment that is not local;
//   - a local model that cannot serve (down, overloaded, rate limiting) fails
//     with its own error (NovaUnavailableError, NovaRateLimitedError, ...),
//     never with a reply from somewhere else;
//   - if the upstream answers from a model that is not local anyway, the
//     reply is not returned: complete() is Err NovaUpstreamError, and stream()
//     yields no text from that model and ends with an "error" event
//     (NovaUpstreamError), never "done".
// - Under "any" a gateway may route to a fallback; usage.model names the
//   model that actually answered.
//
// Usage
// - Every successful call reports its usage: input and output tokens as the
//   provider counted them, and the cost in US cents when the gateway knows it
//   (absent, never guessed, when it does not).
// - usage.model is the model that actually answered. Under "local-only" it
//   is always a model models() reports as local.
//
// Contract suite: tests/contract/llm-provider/.

import type { NovaError, Result, ServiceHealth } from "./primitives.ts";

/** One model the provider can serve. */
export interface LlmModel {
  /** The id to pass as ChatRequest.model, e.g. "claude-sonnet" or "qwen3-14b". */
  id: string;
  /** Who serves it, as the gateway names it (e.g. "anthropic", "ollama"). */
  provider?: string;
  /** True when the model runs on the owner's own hardware (no data leaves the tailnet). */
  local?: boolean;
  /** Largest context in tokens, when known. */
  contextWindow?: number;
}

export type ChatRole = "system" | "user" | "assistant";

export interface ChatMessage {
  role: ChatRole;
  content: string;
}

/**
 * Where a request may be served. "local-only": only by a model models()
 * reports as local; the request tells the gateway, per request, to use no
 * fallback, retry or load-balanced deployment that is not local (see
 * "Placement" above). "any": any
 * model the gateway routes to.
 */
export type LlmPlacement = "local-only" | "any";

export interface ChatRequest {
  /** A model id from models(). */
  model: string;
  /** Where the request may be served. Required: there is no default. */
  placement: LlmPlacement;
  /** In order, oldest first. At least one message. */
  messages: ChatMessage[];
  /** Cap on reply tokens. */
  maxTokens?: number;
  /** 0 to 2. Provider default when absent. */
  temperature?: number;
  /** Aborts the call (and the stream). */
  signal?: AbortSignal;
  /**
   * Attribution the gateway may record against the spend (receipts): which
   * seat, session and namespace the call is for. Identifiers only, never text.
   */
  attribution?: LlmAttribution;
}

export interface LlmAttribution {
  seatId?: string;
  sessionId?: string;
  namespace?: string;
  /** The project the call is for (a chat session's project id). A seat driven on a machine runs the turn in that project's folder. */
  project?: string;
  /** "interactive" work is never paced; "background" work is (budget caps row). */
  pace?: "interactive" | "background";
}

/** What one call used. */
export interface LlmUsage {
  /** The model that actually answered (under placement "any" a gateway may route to a fallback; under "local-only" it is always a local model). */
  model: string;
  inputTokens: number;
  outputTokens: number;
  /** Cost in US cents (may be fractional), when the gateway reports it. Absent when unknown. */
  costCents?: number;
}

export type FinishReason = "stop" | "length" | "content-filter" | "other";

export interface ChatCompletion {
  text: string;
  finishReason: FinishReason;
  usage: LlmUsage;
}

/** One event of a streamed reply. */
export type ChatStreamEvent =
  | { type: "text"; text: string }
  | { type: "done"; finishReason: FinishReason; usage: LlmUsage }
  | { type: "error"; error: NovaError };

export interface LlmProviderPort {
  /** The models this provider can serve right now. */
  models(): Promise<Result<LlmModel[]>>;
  /** One reply, all at once. */
  complete(request: ChatRequest): Promise<Result<ChatCompletion>>;
  /** One reply, as it is written. See "Streaming" above. */
  stream(request: ChatRequest): Promise<Result<AsyncIterable<ChatStreamEvent>>>;
  health(): Promise<ServiceHealth>;
}
