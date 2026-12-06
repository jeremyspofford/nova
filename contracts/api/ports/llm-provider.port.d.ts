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
export type ChatStreamEvent = {
    type: "text";
    text: string;
} | {
    type: "done";
    finishReason: FinishReason;
    usage: LlmUsage;
} | {
    type: "error";
    error: NovaError;
};
export interface LlmProviderPort {
    /** The models this provider can serve right now. */
    models(): Promise<Result<LlmModel[]>>;
    /** One reply, all at once. */
    complete(request: ChatRequest): Promise<Result<ChatCompletion>>;
    /** One reply, as it is written. See "Streaming" above. */
    stream(request: ChatRequest): Promise<Result<AsyncIterable<ChatStreamEvent>>>;
    health(): Promise<ServiceHealth>;
}
