// LLMProviderPort over a LiteLLM gateway whose models run in this machine's
// Ollama.
//
// Placement: before every local-only request the adapter reads the gateway's
// deployments (GET /v1/model/info) and Ollama's own list (GET /api/tags). The
// request is sent only if every deployment of that name is this machine's
// Ollama, and Ollama says the model is installed here (not one it runs in its
// cloud). It names the deployment by id, with fallbacks and retries off.
// Unless told otherwise (`cloud`, for the contract suite only), a request
// that may go anywhere is treated the same: no cloud model is reachable.
//
// Thinking: LiteLLM sends a model's thinking apart from its reply
// (reasoning_content). It is never passed on; it only shows the model is alive.
//
// Nothing a server said is put in an error: the words below are all there are.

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
import { isOllamaCloudName, type LlmModelConfig } from "./config.ts";
import { KeyFileError } from "./key.ts";
import { sseData, withoutThinking } from "./wire.ts";

export interface LiteLlmOptions {
  /** The gateway, e.g. http://127.0.0.1:7410. */
  url: string;
  /** Its access key, read for each call (so one made later is found). May throw KeyFileError. */
  key: () => string;
  /** This machine's Ollama. */
  ollamaUrl: string;
  models: Pick<LlmModelConfig, "id" | "ollama" | "maxTokens" | "contextTokens">[];
  /** The model server every deployment must name (its api_base). Absent: not checked (the contract suite's gateway names none). */
  modelServer?: string;
  /** Let a request with placement "any" go to a model that is not local. The contract suite only: the hub never sets it. */
  cloud?: boolean;
  /** Longest wait for the first piece (a cold model load is a minute or more). Default 4 min. */
  firstPieceMs?: number;
  /** Longest silence between two pieces. Default 2 min. */
  idleMs?: number;
  /** How often the state is checked. Default 3 s. */
  checkMs?: number;
  /** Longest a check may take. Default 3 s. */
  checkTimeoutMs?: number;
}

/** How a local model's deployments are named by LiteLLM. */
const LOCAL_PROVIDERS = ["ollama", "ollama_chat"];
const SERVICE = "litellm";
const MAX_JSON = 8 * 1024 * 1024;
const MAX_REPLY = 4 * 1024 * 1024;

type Json = Record<string, unknown>;
const obj = (v: unknown): Json => (v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Json) : {});
const list = (v: unknown): Json[] => (Array.isArray(v) ? v.map(obj) : []);
const str = (v: unknown): string => (typeof v === "string" ? v : "");
const withTag = (name: string) => (/:[^/]*$/.test(name) ? name : `${name}:latest`);

/** A model proven local: the one deployment to send to. */
interface Local {
  deployment: string;
}

export class LiteLlmProvider implements LlmProviderPort {
  readonly #o: LiteLlmOptions;
  readonly #state = new Map<string, string | undefined>();
  #timer: NodeJS.Timeout | undefined;
  #closed = false;

  constructor(options: LiteLlmOptions) {
    this.#o = options;
  }

  // The state of each model, checked in the background.

  /** Starts checking, and goes on until close(). Never waits for the gateway. */
  start(): void {
    const misses = new Map<string, number>();
    const look = async () => {
      const proofs = await this.#prove();
      for (const m of this.#o.models) {
        const p = proofs.get(m.id)!;
        const n = p.ok ? 0 : (misses.get(m.id) ?? 0) + 1;
        misses.set(m.id, n);
        // One slow answer from a busy machine is not "down"; two are. One that never worked is said at once.
        const worked = this.#state.has(m.id) && this.#state.get(m.id) === undefined;
        if (p.ok || !worked || n > 1) this.#state.set(m.id, p.ok ? undefined : p.error.message);
      }
      if (this.#closed) return;
      this.#timer = setTimeout(() => void look(), this.#o.checkMs ?? 3000);
      this.#timer.unref();
    };
    void look();
  }

  close(): void {
    this.#closed = true;
    clearTimeout(this.#timer);
  }

  /** One look now: why each model cannot answer (undefined: it can). */
  async check(): Promise<Map<string, string | undefined>> {
    return new Map([...(await this.#prove())].map(([id, p]) => [id, p.ok ? undefined : p.error.message]));
  }

  /** Why the model cannot answer now, at the last look; undefined when it can. */
  whyNot(id: string): string | undefined {
    return this.#state.has(id) ? this.#state.get(id) : "the hub is still checking its model gateway";
  }

  // The port.

  async models(): Promise<Result<LlmModel[]>> {
    const r = await this.#get("/v1/models");
    if (!r.ok) return err(sentence(r.error));
    const served = list(r.value["data"]).filter((m) => str(m["id"]) !== "");
    const proofs = await this.#prove();
    // Ollama or the gateway's details cannot be read: not knowing is said, not shown as "not local".
    const down = [...proofs.values()].find((p) => !p.ok && p.error.code === "unavailable" && served.length > 0);
    if (down && !down.ok && !this.#o.cloud) return err(sentence(down.error));
    return ok(
      served.map((m) => {
        const id = str(m["id"]);
        const known = this.#o.models.find((x) => x.id === id);
        return { id, ...(str(m["owned_by"]) ? { provider: str(m["owned_by"]) } : {}), local: proofs.get(id)?.ok === true, ...(known ? { contextWindow: known.contextTokens } : {}) };
      }),
    );
  }

  /** The streamed reply, gathered. */
  async complete(request: ChatRequest): Promise<Result<ChatCompletion>> {
    const s = await this.stream(request);
    if (!s.ok) return s;
    let text = "";
    for await (const e of s.value) {
      if (e.type === "text") text += e.text;
      else if (e.type === "error") return err(e.error);
      else return ok({ text, finishReason: e.finishReason, usage: e.usage });
    }
    return err(new NovaUnavailableError("The model's reply ended before it was finished."));
  }

  async stream(request: ChatRequest): Promise<Result<AsyncIterable<ChatStreamEvent>>> {
    if (request.messages.length === 0) return err(new NovaInvalidInputError("a chat request needs at least one message", [{ path: "/messages", message: "is empty" }]));
    if (request.signal?.aborted) return err(cancelled());
    let local: Local | undefined;
    if (request.placement !== "any" || !this.#o.cloud) {
      const p = (await this.#prove(request.model, request.signal)).get(request.model)!;
      if (request.signal?.aborted) return err(cancelled());
      if (!p.ok) return err(sentence(p.error));
      local = p.value;
    }
    const events = this.#events(request, local);
    const first = await events.next();
    if (first.done) return err(new NovaUnavailableError("The model's reply ended before it was finished."));
    if (first.value.type === "error") return err(sentence(first.value.error));
    return ok(
      (async function* () {
        try {
          yield first.value as ChatStreamEvent;
          yield* events;
        } finally {
          await events.return(undefined);
        }
      })(),
    );
  }

  async health(): Promise<ServiceHealth> {
    const r = await this.#get("/v1/models");
    const checkedAt = new Date().toISOString();
    return r.ok ? { status: "healthy", checkedAt } : { status: "unhealthy", checkedAt, message: r.error.message };
  }

  // Placement.

  /** Each listed model (or the one asked for): the deployment that is proven to run here, or why a request may not be sent. */
  async #prove(only?: string, signal?: AbortSignal): Promise<Map<string, Result<Local>>> {
    const out = new Map<string, Result<Local>>();
    const wanted = only === undefined ? this.#o.models : this.#o.models.filter((m) => m.id === only);
    if (only !== undefined && wanted.length === 0) {
      return out.set(only, err(new NovaInvalidInputError("this request may only go to a local model, and that model is not one", [{ path: "/model", message: "is not a local model" }])));
    }
    const [info, tags] = await Promise.all([this.#get("/v1/model/info", signal), this.#ollama(signal)]);
    for (const m of wanted) out.set(m.id, !info.ok ? err(asUnavailable(info.error)) : !tags.ok ? tags : this.#proveOne(m, info.value, tags.value));
    return out;
  }

  #proveOne(m: LiteLlmOptions["models"][number], info: Json, tags: Json): Result<Local> {
    // LiteLLM takes a deployment's id wherever it takes a name, so both count.
    const deployments = list(info["data"]).filter((d) => d["model_name"] === m.id || obj(d["model_info"])["id"] === m.id);
    if (deployments.length === 0) return err(new NovaUnavailableError("the model gateway was started without this model; start it again"));
    const here = (d: Json) => {
      const p = obj(d["litellm_params"]);
      return (
        LOCAL_PROVIDERS.includes(str(obj(d["model_info"])["litellm_provider"])) &&
        LOCAL_PROVIDERS.some((x) => p["model"] === `${x}/${m.ollama}`) &&
        (this.#o.modelServer === undefined || p["api_base"] === this.#o.modelServer)
      );
    };
    const id = str(obj(deployments[0]!["model_info"])["id"]);
    if (!deployments.every(here) || id === "") {
      return err(new NovaInvalidInputError("the model gateway would send this model's work somewhere other than this machine's Ollama, so nothing is sent to it", [{ path: "/model", message: "is served by a deployment that is not local" }]));
    }
    // The id must lead to that one deployment and nothing else.
    if (list(info["data"]).some((d) => d["model_name"] === id || (obj(d["model_info"])["id"] === id && d !== deployments[0]))) {
      return err(new NovaInvalidInputError("the model gateway's settings name this model twice, so nothing is sent to it", [{ path: "/model", message: "is ambiguous" }]));
    }
    const named = list(tags["models"]).filter((t) => withTag(str(t["name"])) === withTag(m.ollama));
    if (named.length === 0) return err(new NovaNotFoundError(`Ollama on this machine has no model ${m.ollama}`));
    // A model Ollama runs in its cloud carries where (remote_host, remote_model).
    if (named.some((t) => isOllamaCloudName(str(t["name"])) || Object.keys(t).some((k) => /^remote/i.test(k) && t[k]))) {
      return err(new NovaInvalidInputError(`Ollama runs ${m.ollama} in its cloud, not on this machine, so nothing is sent to it`, [{ path: "/model", message: "is not a local model" }]));
    }
    return ok({ deployment: id });
  }

  // The gateway's wire.

  async *#events(request: ChatRequest, local: Local | undefined): AsyncGenerator<ChatStreamEvent, undefined> {
    const known = this.#o.models.find((m) => m.id === request.model);
    const ctl = new AbortController();
    const stop = () => ctl.abort();
    request.signal?.addEventListener("abort", stop, { once: true });
    const wait = { ms: this.#o.firstPieceMs ?? 240_000, over: false };
    const late = () => {
      wait.over = true;
      ctl.abort();
    };
    let timer = setTimeout(late, wait.ms);
    const alive = () => {
      clearTimeout(timer);
      wait.ms = this.#o.idleMs ?? 120_000;
      timer = setTimeout(late, wait.ms);
    };
    try {
      const maxTokens = request.maxTokens ?? known?.maxTokens;
      const sent = await this.#send(
        "/v1/chat/completions",
        {
          model: local?.deployment ?? request.model,
          messages: request.messages.map(({ role, content }) => ({ role, content })),
          stream: true,
          stream_options: { include_usage: true },
          ...(maxTokens !== undefined ? { max_tokens: maxTokens } : {}),
          ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
          ...(local ? { disable_fallbacks: true, num_retries: 0 } : {}),
        },
        ctl.signal,
      );
      if (!sent.ok) return yield { type: "error", error: request.signal?.aborted ? cancelled() : wait.over ? tooLong(wait.ms) : sent.error };
      const res = sent.value;
      if (!res.ok) return yield { type: "error", error: httpError(res.status, res.headers.get("retry-after"), await readJson(res), local !== undefined) };
      const cost = costCents(res.headers.get("x-litellm-response-cost"));
      const shown = withoutThinking();
      let size = 0;
      let said = false;
      let finish: FinishReason | undefined;
      let usage: LlmUsage | undefined;
      let ended = false;
      for await (const data of sseData(res, alive)) {
        if (data === "[DONE]") {
          ended = true;
          break;
        }
        let chunk: Json;
        try {
          chunk = obj(JSON.parse(data));
        } catch {
          return yield { type: "error", error: unreadable() };
        }
        if (chunk["error"] !== undefined) {
          const status = Number(obj(chunk["error"])["code"]);
          const e = httpError(Number.isInteger(status) ? status : 500, null, chunk, local !== undefined);
          return yield { type: "error", error: size > 0 && e.code === "upstream-error" ? new NovaUnavailableError("The model stopped before its reply was finished.") : e };
        }
        const model = str(chunk["model"]);
        if (local && !this.#isModel(model, request.model, local)) {
          return yield { type: "error", error: new NovaUpstreamError("The gateway answered local-only work from another model. The reply was dropped.", { service: SERVICE }) };
        }
        const choice = list(chunk["choices"])[0];
        const text = shown(str(obj(choice?.["delta"])["content"]));
        size += text.length;
        if (size > MAX_REPLY) return yield { type: "error", error: unreadable() };
        if (text.trim() !== "") said = true;
        if (text !== "") yield { type: "text", text };
        const f = choice?.["finish_reason"];
        if (typeof f === "string") finish = f === "stop" || f === "length" ? f : f === "content_filter" ? "content-filter" : "other";
        const u = obj(chunk["usage"]);
        if (isCount(u["prompt_tokens"]) && isCount(u["completion_tokens"])) {
          usage = { model: local ? request.model : model, inputTokens: u["prompt_tokens"], outputTokens: u["completion_tokens"], ...(cost !== undefined ? { costCents: cost } : {}) };
        }
      }
      if (!ended || finish === undefined) return yield { type: "error", error: new NovaUnavailableError("The connection to the model ended before its reply was finished.") };
      if (usage === undefined) return yield { type: "error", error: unreadable() };
      if (!said) {
        return yield {
          type: "error",
          error: new NovaUpstreamError(finish === "length" ? "The model used up the longest reply it may write before it said anything." : "The model finished without saying anything.", { service: SERVICE }),
        };
      }
      yield { type: "done", finishReason: finish, usage };
    } catch {
      yield { type: "error", error: request.signal?.aborted ? cancelled() : wait.over ? tooLong(wait.ms) : new NovaUnavailableError("The connection to the model was lost before its reply was finished.") };
    } finally {
      clearTimeout(timer);
      request.signal?.removeEventListener("abort", stop);
      ctl.abort(); // drops the connection, and with it the generation
    }
  }

  /** Whether the model a reply names is the one asked for, under any of its names. */
  #isModel(said: string, id: string, local: Local): boolean {
    const ollama = this.#o.models.find((m) => m.id === id)?.ollama;
    return said === id || said === local.deployment || (ollama !== undefined && (said === ollama || LOCAL_PROVIDERS.some((p) => said === `${p}/${ollama}`)));
  }

  async #send(path: string, body: Json | undefined, signal: AbortSignal): Promise<Result<Response>> {
    let key: string;
    try {
      key = this.#o.key();
    } catch (e) {
      return err(new NovaUnavailableError(e instanceof KeyFileError ? e.message : "the hub cannot read the model gateway's key file"));
    }
    try {
      return ok(
        await fetch(`${this.#o.url}${path}`, {
          method: body ? "POST" : "GET",
          headers: { authorization: `Bearer ${key}`, ...(body ? { "content-type": "application/json" } : {}) },
          ...(body ? { body: JSON.stringify(body) } : {}),
          redirect: "error", // the key goes nowhere else
          signal,
        }),
      );
    } catch {
      return err(new NovaUnavailableError(signal.aborted ? "the model gateway is not answering" : "the model gateway is not running"));
    }
  }

  async #get(path: string, signal?: AbortSignal): Promise<Result<Json>> {
    const r = await this.#send(path, undefined, this.#soon(signal));
    if (!r.ok) return r;
    const body = await readJson(r.value);
    if (!r.value.ok) return err(httpError(r.value.status, r.value.headers.get("retry-after"), body, false));
    return body ? ok(body) : err(new NovaUnavailableError("the model gateway's answer could not be read"));
  }

  async #ollama(signal?: AbortSignal): Promise<Result<Json>> {
    try {
      const res = await fetch(`${this.#o.ollamaUrl}/api/tags`, { redirect: "error", signal: this.#soon(signal) });
      const body = res.ok ? await readJson(res) : undefined;
      if (body && Array.isArray(body["models"])) return ok(body);
    } catch {
      // said below
    }
    return err(new NovaUnavailableError("Ollama is not answering on this machine"));
  }

  #soon(signal?: AbortSignal): AbortSignal {
    const t = AbortSignal.timeout(this.#o.checkTimeoutMs ?? 3000);
    return signal ? AbortSignal.any([signal, t]) : t;
  }
}

/** The same error as a whole sentence: a message that ends up in the chat, where a seat's state is a few words after a colon. */
function sentence(e: NovaError): NovaError {
  const said = `${e.message.charAt(0).toUpperCase()}${e.message.slice(1).replace(/\.$/, "")}.`;
  if (e instanceof NovaUnavailableError) return new NovaUnavailableError(said);
  if (e instanceof NovaNotFoundError) return new NovaNotFoundError(said);
  if (e instanceof NovaInvalidInputError) return new NovaInvalidInputError(said, e.issues);
  if (e instanceof NovaPermissionDeniedError) return new NovaPermissionDeniedError(said, e.info);
  return e;
}

const isCount = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 0;
const cancelled = () => new NovaTimeoutError("The reply was cancelled.", 0);
const tooLong = (ms: number) => new NovaTimeoutError(`The model did not answer within ${Math.round(ms / 1000)} seconds.`, ms);
const unreadable = () => new NovaUpstreamError("The model gateway sent something Nova could not read, so the reply was dropped.", { service: SERVICE });

/** "Cannot be read" is unavailable, whatever the reason. */
const asUnavailable = (e: NovaError): NovaError => (e.code === "unavailable" ? e : new NovaUnavailableError(e.code === "permission-denied" ? "the model gateway refused the hub's key" : "the model gateway is not working properly"));

function costCents(usd: string | null): number | undefined {
  const n = usd === null || usd.trim() === "" ? NaN : Number(usd) * 100;
  return Number.isFinite(n) && n >= 0 ? n : undefined;
}

/** The body as a JSON object, if it is one and of a sane size. */
async function readJson(res: Response): Promise<Json | undefined> {
  try {
    let size = 0;
    const parts: Uint8Array[] = [];
    for await (const c of (res.body ?? []) as AsyncIterable<Uint8Array>) {
      size += c.length;
      if (size > MAX_JSON) return undefined;
      parts.push(c);
    }
    return obj(JSON.parse(Buffer.concat(parts).toString("utf8")));
  } catch {
    return undefined;
  }
}

/** A refusal as a taxonomy error. The body is only looked at, never repeated: it may hold a key or the prompt. */
function httpError(status: number, retryAfter: string | null, body: Json | undefined, local: boolean): NovaError {
  const e = obj(body?.["error"]);
  const said = str(e["message"]) || str(body?.["error"]);
  if (e["type"] === "budget_exceeded") {
    const m = /Current cost:\s*([\d.]+),\s*Max budget:\s*([\d.]+)/.exec(said);
    const cents = (v: string | undefined) => Math.round(Number(v ?? 0) * 100) || 0;
    return new NovaBudgetExceededError("the gateway refused the call: a budget cap would be passed", cents(m?.[2]), cents(m?.[1]));
  }
  if (status === 429) {
    const s = Number(retryAfter);
    const known = retryAfter !== null && Number.isFinite(s) && s > 0;
    // A model on this machine has no usage limit: without a time it is only busy.
    return local && !known ? new NovaUnavailableError("The model is busy. Try again in a moment.") : new NovaRateLimitedError("the model provider is rate limiting", known ? s * 1000 : undefined);
  }
  // LiteLLM without a database looks a wrong key up in one, and says so.
  if (status === 401 || status === 403 || e["type"] === "no_db_connection") return new NovaPermissionDeniedError("the model gateway refused the hub's key", { reason: "permission" });
  if (said.includes("nova-relay: the server behind")) return new NovaUnavailableError(said.startsWith("nova-relay") ? "the model gateway is not answering" : "Ollama is not answering on this machine");
  if (/context (length|size|window)/i.test(said)) return new NovaInvalidInputError("This conversation is too long for the model.", [{ path: "/messages", message: "is too long for the model" }]);
  if (status === 404 || (status === 400 && (e["param"] === "model" || said.includes("Invalid model name")))) return new NovaNotFoundError("the gateway does not serve that model");
  if (status === 400 || status === 422) return new NovaInvalidInputError("the model gateway rejected the request");
  if (status === 408 || status === 504) return new NovaTimeoutError("The model did not answer in time.", 0);
  if (status === 502 || status === 503) return new NovaUnavailableError("the model gateway is not answering");
  return new NovaUpstreamError("The model failed to answer.", { service: SERVICE, status });
}
