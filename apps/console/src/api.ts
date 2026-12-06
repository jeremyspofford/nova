// The console's only way to the hub: HTTP, through an injected fetch (tests
// pass their own; the app passes window.fetch). Paths are the hub's own; in
// development Vite proxies them to the local hub (vite.config.ts).
//
// Every request carries the sign-in token as `Authorization: Bearer <token>`
// (the hub answers 401 without it), and every request with a body says
// `Content-Type: application/json` (the hub answers 415 otherwise). The
// token comes from the sign-in screen (auth.ts); the hub never hands it out.

import { readChatStream } from "./sse.ts";
import type { ChatMessage, ChatStreamEvent, Health, Pick, SeatsResponse, Session, SessionsList, WireError } from "./wire.ts";

/** Why a request did not give an answer, as the console needs to show it. */
export type HubProblem =
  /**
   * No answer at all: the hub (or the network to it) is down. `notReached`:
   * the connection was refused before the request went out, so the hub
   * cannot have acted on it (only a runtime that reports the cause, like
   * Node's fetch, can tell; a browser's fetch never does).
   */
  | { kind: "offline"; notReached?: true }
  /** The hub answered but did not let this device in (401). */
  | { kind: "signed-out"; message: string }
  /** The hub answered with an error. */
  | { kind: "error"; status: number; error: WireError };

export class HubRequestError extends Error {
  readonly problem: HubProblem;
  constructor(problem: HubProblem) {
    super(problem.kind === "error" ? problem.error.message : problem.kind === "signed-out" ? problem.message : "The hub is not answering.");
    this.name = "HubRequestError";
    this.problem = problem;
  }
}

export const problemOf = (e: unknown): HubProblem =>
  e instanceof HubRequestError ? e.problem : { kind: "error", status: 0, error: { code: "internal", message: e instanceof Error ? e.message : String(e), retryable: false } };

export type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

export interface HubClientOptions {
  /** Prefix for the hub's paths; "" when the page is served next to the hub (or through the dev proxy). */
  base?: string;
  /** The sign-in token, read for every request; null when signed out. */
  token?: () => string | null;
}

export interface HubClient {
  health(): Promise<Health>;
  /**
   * Asks the hub whether it accepts `token` (GET /health with it). Resolves
   * when it does; rejects with a HubRequestError otherwise: signed-out for a
   * token it refuses, offline when it does not answer.
   */
  checkToken(token: string): Promise<void>;
  /** With `namespace`, the seat Nova would pick and why; with `seat` too, whether the hub takes that seat (an owner override). */
  seats(query?: { namespace: string; seat?: string }): Promise<SeatsResponse>;
  /** The sessions this device may see, and how many session files the hub could not read. */
  sessions(): Promise<SessionsList>;
  session(id: string): Promise<Session>;
  createSession(input: { namespace: string; project: string; seat?: string }): Promise<{ session: Session; pick: Pick }>;
  messages(sessionId: string): Promise<ChatMessage[]>;
  /**
   * Sends the owner's message. Resolves once the hub has accepted it (status
   * 200, the stream is open) with the reply's events; rejects with a
   * HubRequestError otherwise. Not every rejection means "not stored": a
   * connection that broke after the request went out, a 5xx, or a 200 that
   * never confirmed (NO_CONFIRMATION) may follow a stored message; send.ts
   * asks the hub before saying "Not sent". If the stream breaks after the
   * owner's message was stored, the events end with an `error` saying so --
   * the owner's message is never lost from view.
   */
  send(sessionId: string, text: string, signal?: AbortSignal): Promise<AsyncIterable<ChatStreamEvent>>;
  deleteMessage(sessionId: string, messageId: string): Promise<void>;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

async function readBody(res: Response): Promise<unknown> {
  try {
    return await res.json();
  } catch {
    return undefined;
  }
}

/** Turns a non-2xx response into the problem it describes. */
export async function problemFromResponse(res: Response): Promise<HubProblem> {
  const body = await readBody(res);
  const err = isRecord(body) && isRecord(body["error"]) ? body["error"] : undefined;
  const wire: WireError | undefined =
    err && typeof err["code"] === "string" && typeof err["message"] === "string"
      ? { code: err["code"], message: err["message"], retryable: err["retryable"] === true, ...(isRecord(err["details"]) ? { details: err["details"] } : {}) }
      : undefined;
  if (res.status === 401) return { kind: "signed-out", message: wire?.message ?? "The hub did not let this device in." };
  // No error in the hub's own form from a gateway status: something between
  // here and the hub (the dev proxy, a tunnel) answered because the hub did not.
  if (!wire && [500, 502, 503, 504].includes(res.status)) return { kind: "offline" };
  return { kind: "error", status: res.status, error: wire ?? { code: "upstream-error", message: `The hub answered ${res.status} without saying why.`, retryable: false } };
}

/** Connection errors that happen before a request is written: the hub never saw it. */
const NOT_REACHED_CODES = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "EHOSTUNREACH", "ENETUNREACH"]);
function refusedBeforeSending(e: unknown): boolean {
  const cause = e instanceof Error ? (e as { cause?: unknown }).cause : undefined;
  const code = isRecord(cause) || cause instanceof Error ? (cause as { code?: unknown }).code : undefined;
  return typeof code === "string" && NOT_REACHED_CODES.has(code);
}

export function createHubClient(fetchImpl: Fetch, options: HubClientOptions = {}): HubClient {
  const base = options.base ?? "";
  async function call(path: string, init?: RequestInit, token = options.token?.() ?? null): Promise<Response> {
    let res: Response;
    try {
      res = await fetchImpl(base + path, {
        ...init,
        headers: {
          accept: "application/json",
          ...(init?.body ? { "content-type": "application/json" } : {}),
          ...(token ? { authorization: `Bearer ${token}` } : {}),
          ...(init?.headers as Record<string, string> | undefined),
        },
      });
    } catch (e) {
      if (e instanceof DOMException && e.name === "AbortError") throw e;
      throw new HubRequestError(refusedBeforeSending(e) ? { kind: "offline", notReached: true } : { kind: "offline" });
    }
    if (!res.ok) throw new HubRequestError(await problemFromResponse(res));
    return res;
  }
  async function json<T>(path: string, init?: RequestInit): Promise<T> {
    const res = await call(path, init);
    const body = await readBody(res);
    if (body === undefined) throw new HubRequestError({ kind: "error", status: res.status, error: { code: "upstream-error", message: "The hub's answer was not JSON.", retryable: true } });
    return body as T;
  }
  const enc = encodeURIComponent;

  return {
    health: () => json<Health>("/health"),
    async checkToken(token) {
      await call("/health", undefined, token);
    },
    seats: (q) => json<SeatsResponse>(q ? `/api/seats?task=chat&namespace=${enc(q.namespace)}${q.seat ? `&seat=${enc(q.seat)}` : ""}` : "/api/seats"),
    async sessions() {
      const r = await json<Partial<SessionsList>>("/api/sessions");
      const unreadable = typeof r.unreadable === "number" && r.unreadable > 0 ? r.unreadable : 0;
      return {
        sessions: Array.isArray(r.sessions) ? r.sessions : [],
        unreadable,
        ...(Array.isArray(r.unreadableIds) && r.unreadableIds.length > 0 ? { unreadableIds: r.unreadableIds.filter((x): x is string => typeof x === "string") } : {}),
      };
    },
    session: (id) => json<Session>(`/api/sessions/${enc(id)}`),
    createSession: (input) => json<{ session: Session; pick: Pick }>("/api/sessions", { method: "POST", body: JSON.stringify(input) }),
    messages: async (id) => (await json<{ messages: ChatMessage[] }>(`/api/sessions/${enc(id)}/messages`)).messages,
    async send(id, text, signal) {
      const res = await call(`/api/sessions/${enc(id)}/messages`, { method: "POST", body: JSON.stringify({ text }), headers: { accept: "text/event-stream" }, ...(signal ? { signal } : {}) });
      if (!res.body) throw new HubRequestError({ ...NO_CONFIRMATION, status: res.status });
      return guardStream(res.body);
    },
    async deleteMessage(id, mid) {
      await call(`/api/sessions/${enc(id)}/messages/${enc(mid)}`, { method: "DELETE" });
    },
  };
}

/**
 * The stream's last word when it broke after the owner's message was stored.
 * Never shown as it is: send.ts asks the hub for the messages and shows the
 * stored reply, REPLY_NONE_YET or REPLY_UNKNOWN instead.
 */
export const CUT_OFF: WireError = {
  code: "unavailable",
  message: "The connection to the hub closed before the reply finished. Your message is saved.",
  retryable: true,
  details: { reply: "cut" },
};

/** Asked after a cut: the hub's list has the owner's message and no reply after it (yet: the hub may still be answering). */
export const REPLY_NONE_YET: WireError = {
  code: "unavailable",
  message: "The connection to the hub closed before the reply finished. Your message is saved, with no reply stored yet; Nova checks again when the hub is back.",
  retryable: true,
  details: { reply: "none-yet" },
};

/** After a cut the hub could not be asked: whether a reply was stored is not known. */
export const REPLY_UNKNOWN: WireError = {
  code: "unavailable",
  message: "The connection to the hub closed before the reply finished, and the hub can't be asked right now, so Nova couldn't tell whether a reply came. Your message is saved; Nova checks again when the hub is back.",
  retryable: true,
  details: { reply: "unknown" },
};

/**
 * A 200 that never said the message was stored: no body, or a stream that
 * ended without one event. The hub answers 200 only after storing, so this
 * is something between here and the hub (a proxy); the console asks the hub.
 */
export const NO_CONFIRMATION: Extract<HubProblem, { kind: "error" }> = {
  kind: "error",
  status: 200,
  error: { code: "upstream-error", message: "the hub answered but didn't confirm it saved your message", retryable: true },
};

/** The reply stream, always ending in exactly one reply or error once the owner's message was stored. */
async function* guardStream(body: ReadableStream<Uint8Array>): AsyncGenerator<ChatStreamEvent> {
  let stored = false;
  try {
    for await (const e of readChatStream(body)) {
      if (e.type === "owner-message") stored = true;
      yield e;
      if (e.type === "reply" || e.type === "error") return;
    }
  } catch (e) {
    if (e instanceof DOMException && e.name === "AbortError") throw e;
    if (!stored) throw new HubRequestError({ kind: "offline" });
  }
  if (!stored) throw new HubRequestError(NO_CONFIRMATION);
  yield { type: "error", error: CUT_OFF };
}
