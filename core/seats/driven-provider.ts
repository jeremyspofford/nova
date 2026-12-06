// A driven seat (an agent CLI run by its machine's novad, SeatDriverPort) as
// chat sees a seat's provider (LlmProviderPort), so the chat service streams,
// stores and migrates a subscription seat's replies exactly as it does an API
// seat's (docs/plans/phase1-seat-driving.md, section 3).
//
// - Each message is one fresh headless run: the whole working context chat
//   assembled (SOUL, recent turns, memory slices) is rendered as one prompt.
//   The CLI's own session is not resumed (decision item D2).
// - A driven seat is a cloud seat: models() reports its models as not local,
//   so a "local-only" request is refused here before anything is sent (#12).
// - Errors and the stream keep the provider port's shape: a failure before
//   the first word is an Err (a usage limit is NovaRateLimitedError with
//   retryAfterMs, which moves the chat session), then text, then exactly one
//   done or error.

import { NovaInvalidInputError, NovaUnavailableError } from "@nova/contracts/errors/errors";
import { err, ok, type Result } from "@nova/contracts/errors/result";
import type { ChatCompletion, ChatMessage, ChatRequest, ChatStreamEvent, LlmModel, LlmProviderPort } from "@nova/contracts/ports/llm-provider.port";
import type { SeatDriverPort } from "@nova/contracts/ports/seat-driver.port";
import type { ServiceHealth } from "@nova/contracts/schemas/common";

export interface DrivenSeatProviderOptions {
  driver: SeatDriverPort;
  seatId: string;
  /** The seat's models (its first is what chat asks for). */
  models: string[];
}

/** Renders chat's assembled messages as one prompt for an agent CLI. */
export function renderPrompt(messages: readonly ChatMessage[]): string {
  const system = messages.filter((m) => m.role === "system").map((m) => m.content.trim()).filter((t) => t !== "");
  const turns = messages.filter((m) => m.role !== "system");
  const last = turns.at(-1);
  const earlier = last?.role === "user" ? turns.slice(0, -1) : turns;
  const parts: string[] = [];
  if (system.length > 0) parts.push(`Instructions and context from Nova:\n\n${system.join("\n\n")}`);
  if (earlier.length > 0) parts.push(`The conversation so far:\n\n${earlier.map((m) => `${m.role === "user" ? "Owner" : "You"}: ${m.content}`).join("\n\n")}`);
  if (last?.role === "user") parts.push(`The owner's new message (answer this):\n\n${last.content}`);
  return parts.join("\n\n---\n\n");
}

export class DrivenSeatProvider implements LlmProviderPort {
  readonly #o: DrivenSeatProviderOptions;
  constructor(options: DrivenSeatProviderOptions) {
    this.#o = options;
  }

  async models(): Promise<Result<LlmModel[]>> {
    return ok(this.#o.models.map((id) => ({ id, provider: "seat", local: false })));
  }

  #check(request: ChatRequest): Result<string> {
    if (request.placement === "local-only") {
      return err(new NovaInvalidInputError("this seat runs in the cloud and the request may only go to a local model; nothing was sent", [{ path: "/model", message: "not a local model" }]));
    }
    if (!this.#o.models.includes(request.model)) return err(new NovaInvalidInputError("the seat does not serve that model", [{ path: "/model", message: "unknown" }]));
    if (request.messages.length === 0) return err(new NovaInvalidInputError("at least one message", [{ path: "/messages", message: "empty" }]));
    return ok(renderPrompt(request.messages));
  }

  async stream(request: ChatRequest): Promise<Result<AsyncIterable<ChatStreamEvent>>> {
    const prompt = this.#check(request);
    if (!prompt.ok) return prompt;
    const project = request.attribution?.project ?? "general";
    const r = await this.#o.driver.turn({ seatId: this.#o.seatId, project, prompt: prompt.value, ...(request.signal ? { signal: request.signal } : {}) });
    if (!r.ok) return r;
    const model = this.#o.models[0]!;
    const inner = r.value;
    return ok(
      (async function* (): AsyncGenerator<ChatStreamEvent> {
        for await (const e of inner) {
          if (e.type === "text") yield e;
          else if (e.type === "error") {
            yield e;
            return;
          } else {
            // The agent names its own model ("claude-sonnet-4-..."); usage.model keeps the seat's model name chat asked for,
            // since a driven seat is a cloud seat and never under a local-only placement check.
            yield { type: "done", finishReason: "stop", usage: { model, inputTokens: e.usage.inputTokens, outputTokens: e.usage.outputTokens } };
            return;
          }
        }
      })(),
    );
  }

  async complete(request: ChatRequest): Promise<Result<ChatCompletion>> {
    const s = await this.stream(request);
    if (!s.ok) return s;
    let text = "";
    for await (const e of s.value) {
      if (e.type === "text") text += e.text;
      else if (e.type === "error") return err(e.error);
      else return ok({ text, finishReason: e.finishReason, usage: e.usage });
    }
    return err(new NovaUnavailableError("the seat's reply ended without finishing"));
  }

  async health(): Promise<ServiceHealth> {
    return this.#o.driver.health();
  }
}
