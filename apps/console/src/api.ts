// The console's only way to the hub: HTTP, through an injected fetch (tests
// pass their own; the app passes window.fetch). Paths are the hub's own; in
// development Vite proxies them to the local hub (vite.config.ts).
//
// Every request carries the sign-in token as `Authorization: Bearer <token>`
// (the hub answers 401 without it), and every request with a body says
// `Content-Type: application/json` (the hub answers 415 otherwise). The
// token comes from the sign-in screen (auth.ts); the hub never hands it out.
// A paired phone has no token: it signs each request instead (phone.ts).

import { readChatStream, readEvents } from "./sse.ts";
import type { ChatMessage, ChatStreamEvent, Device, Health, Pairing, Pick, SeatsResponse, Run, RunAction, RunView, Session, SessionsList, WireError } from "./wire.ts";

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

/** Signs requests where there is no token: a paired phone (phone.ts). */
export interface RequestSigner {
  /** The Authorization header for this request, good once; null when this device is not paired. */
  sign(method: string, target: string, body: string): Promise<string | null>;
  /** The hub refused that signature. `again`: sign it anew; `repeated`: the browser sent it twice, and the hub has the first. */
  refused(refusal: { reason: string; hubTime?: string }, authorization: string): "again" | "repeated" | "no";
}

/** The owner's phones, managed at the hub's own machine only (the hub refuses it from anywhere else). */
export interface PhonesClient {
  phones(): Promise<Device[]>;
  /** The code is in this answer only. `addresses`: where a phone opens Nova; none when the hub has no address off this machine. */
  startPairing(): Promise<{ pairing: Pairing; code: string; addresses: string[] }>;
  pairing(id: string): Promise<Pairing>;
  confirmPairing(id: string, fingerprint: string): Promise<void>;
  cancelPairing(id: string): Promise<void>;
  removePhone(id: string): Promise<void>;
}

export interface HubClientOptions {
  /** Prefix for the hub's paths; "" when the page is served next to the hub (or through the dev proxy). */
  base?: string;
  /** The sign-in token, read for every request; null when signed out. */
  token?: () => string | null;
  /** Used for every request while there is no token. */
  signer?: RequestSigner | undefined;
  /** How long a request may go without its whole answer before the hub counts as not answering. Default 20 s. */
  answerMs?: number;
  /** The same for a message being sent, until its reply stream opens (the hub opens it once the message is stored). Default 30 s. */
  sendMs?: number;
  /**
   * How long a stream (a reply, the events) may be silent before its connection counts as
   * dead. Default 50 s. A model may think for far longer than that; the hub
   * sends a keep-alive comment every 15 s meanwhile (core/hub/chat-routes.ts).
   */
  quietMs?: number;
}

/**
 * Runs something that may never finish; after `ms`, the hub is not answering
 * (`signal` aborts, for what can be told). Counted in quarters rather than by
 * one timer: after the machine slept, every timer is overdue at once, and what
 * arrived meanwhile must still be read before giving up.
 */
async function bounded<T>(ms: number, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const ac = new AbortController();
  let timer: ReturnType<typeof setInterval> | undefined;
  let left = 4;
  const late = new Promise<never>((_, reject) => {
    timer = setInterval(() => {
      if (--left > 0) return;
      reject(new HubRequestError({ kind: "offline" }));
      ac.abort();
    }, ms / 4);
  });
  try {
    return await Promise.race([run(ac.signal), late]);
  } finally {
    clearInterval(timer);
  }
}

/** The same bytes; ends with an error once nothing came for `ms`. */
function notSilent(body: ReadableStream<Uint8Array>, ms: number): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  return new ReadableStream<Uint8Array>({
    async pull(c) {
      try {
        const r = await bounded(ms, () => reader.read());
        if (r.done) c.close();
        else c.enqueue(r.value);
      } catch (e) {
        void reader.cancel().catch(() => {});
        c.error(e);
      }
    },
    cancel: (why) => reader.cancel(why),
  });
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
  /** `startId` names this Start (as `sendId` a Send): the hub starts it once, however often it is posted. */
  createSession(input: { namespace: string; project: string; seat?: string; startId?: string }): Promise<{ session: Session; pick: Pick }>;
  messages(sessionId: string): Promise<ChatMessage[]>;
  /**
   * Sends the owner's message. Resolves once the hub has accepted it (status
   * 200, the stream is open) with the reply's events; rejects with a
   * HubRequestError otherwise. `sendId` names this Send: the hub stores and
   * answers it once, however often it is posted (a browser silently repeats a
   * POST whose reused connection broke before any answer). Not every rejection means "not stored": a
   * connection that broke after the request went out, a 5xx, or a 200 that
   * never confirmed (NO_CONFIRMATION) may follow a stored message; send.ts
   * asks the hub before saying "Not sent". If the stream breaks after the
   * owner's message was stored, the events end with an `error` saying so --
   * the owner's message is never lost from view.
   */
  send(sessionId: string, text: string, sendId?: string): Promise<AsyncIterable<ChatStreamEvent>>;
  deleteMessage(sessionId: string, messageId: string): Promise<void>;
  /** Stops the reply being written to that message. Resolves once the hub has said what became of it ("finished": it was whole before the stop came). */
  stopReply(sessionId: string, messageId: string): Promise<{ state: string }>;
  /**
   * Every background run this device may see. Rejects when the answer is not
   * such a list: a run this console could not read is never left out quietly.
   */
  agents(): Promise<RunView[]>;
  agent(id: string): Promise<RunView>;
  controlAgent(id: string, action: RunAction): Promise<Run>;
  answerAgent(id: string, answer: string): Promise<Run>;
  /**
   * Yields "open" once connected, then "change" for every agent event (they
   * hold no content: ask agents() again). Ends or rejects when the stream
   * does, also when nothing (not even a keep-alive) came for quietMs.
   */
  agentEvents(signal: AbortSignal): AsyncIterable<"open" | "change">;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

async function readBody(res: Response): Promise<unknown> {
  try {
    return await res.json();
  } catch {
    return undefined;
  }
}

const NOT_READABLE: WireError = { code: "upstream-error", message: "The hub's answer about background work could not be read.", retryable: true };
const isRun = (v: unknown): v is Run =>
  isRecord(v) && ["id", "status", "goal", "createdAt", "updatedAt"].every((k) => typeof v[k] === "string") && isRecord(v["budget"]);
const isRunView = (v: unknown): v is RunView => isRecord(v) && isRun(v["run"]) && typeof v["elapsedMs"] === "number" && typeof v["doing"] === "string";
/** The value, if it reads as it should; otherwise an error that says nothing about what the hub did. */
function readable<T>(v: unknown, is: (v: unknown) => v is T): T {
  if (!is(v)) throw new HubRequestError({ kind: "error", status: 200, error: NOT_READABLE });
  return v;
}

/** Why the hub refused a signed request, if it says. */
async function refusalOf(res: Response): Promise<{ reason: string; hubTime?: string } | undefined> {
  const body = await readBody(res.clone());
  const r = isRecord(body) ? body["refusal"] : undefined;
  return isRecord(r) && typeof r["reason"] === "string" ? { reason: r["reason"], ...(typeof r["hubTime"] === "string" ? { hubTime: r["hubTime"] } : {}) } : undefined;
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

const NOT_JSON: WireError = { code: "upstream-error", message: "The hub's answer was not JSON.", retryable: true };

/** Connection errors that happen before a request is written: the hub never saw it. */
const NOT_REACHED_CODES = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "EHOSTUNREACH", "ENETUNREACH"]);
function refusedBeforeSending(e: unknown): boolean {
  const cause = e instanceof Error ? (e as { cause?: unknown }).cause : undefined;
  const code = isRecord(cause) || cause instanceof Error ? (cause as { code?: unknown }).code : undefined;
  return typeof code === "string" && NOT_REACHED_CODES.has(code);
}

export function createHubClient(fetchImpl: Fetch, options: HubClientOptions = {}): HubClient & PhonesClient {
  const base = options.base ?? "";
  async function call(path: string, init?: RequestInit, given?: string, alsoOk?: number, again = false): Promise<Response> {
    const token = given ?? options.token?.() ?? null;
    const method = init?.method ?? "GET";
    let signature: string | null = null;
    if (token === null && options.signer) {
      const url = new URL(base + path, globalThis.location?.href);
      signature = await options.signer.sign(method, url.pathname + url.search, typeof init?.body === "string" ? init.body : "");
    }
    let res: Response;
    try {
      res = await fetchImpl(base + path, {
        ...init,
        headers: {
          accept: "application/json",
          ...(init?.body ? { "content-type": "application/json" } : {}),
          ...(token ? { authorization: `Bearer ${token}` } : signature ? { authorization: signature } : {}),
          ...(init?.headers as Record<string, string> | undefined),
        },
      });
    } catch (e) {
      if (e instanceof DOMException && e.name === "AbortError") throw e;
      throw new HubRequestError(refusedBeforeSending(e) ? { kind: "offline", notReached: true } : { kind: "offline" });
    }
    if (res.status === 401 && signature !== null) {
      const refusal = await refusalOf(res);
      const next = refusal ? options.signer!.refused(refusal, signature) : "no";
      if (next !== "no" && !again && (next === "again" || method === "GET")) return call(path, init, given, alsoOk, true);
      if (next === "repeated") throw new HubRequestError({ kind: "offline" });
      // Not "signed out" unless the phone was removed: it would sign in with the very same key.
      if (refusal?.reason !== "unknown-device") {
        const p = await problemFromResponse(res);
        throw new HubRequestError({ kind: "error", status: 401, error: { code: "permission-denied", message: p.kind === "signed-out" ? p.message : "The hub did not let this phone in.", retryable: true } });
      }
    }
    if (!res.ok && res.status !== alsoOk) {
      const p = await problemFromResponse(res);
      // Signed in again meanwhile: a refusal of the token before says nothing about the one now.
      const now = options.token?.() ?? null;
      if (p.kind === "signed-out" && given === undefined && now !== null && now !== token) throw new HubRequestError({ kind: "offline" });
      throw new HubRequestError(p);
    }
    return res;
  }
  /** The hub answers 503 with its health when it is unhealthy: it is up, and says so. Any other 503 is a problem. */
  async function health(token?: string): Promise<Health> {
    return bounded(answerMs, async (signal) => {
      const res = await call("/health", { signal }, token, 503);
      const body = await readBody(res.clone());
      if (isRecord(body) && typeof body["status"] === "string") return body as unknown as Health;
      if (!res.ok) throw new HubRequestError(await problemFromResponse(res));
      throw new HubRequestError({ kind: "error", status: res.status, error: NOT_JSON });
    });
  }
  const answerMs = options.answerMs ?? 20_000;
  const quietMs = options.quietMs ?? 50_000;
  /** call, its answer read by `read`; given up after answerMs unless the caller has its own signal. */
  function answered<T>(path: string, init: RequestInit | undefined, read: (res: Response) => Promise<T>, token?: string): Promise<T> {
    if (init?.signal) return call(path, init, token).then(read);
    return bounded(answerMs, async (signal) => read(await call(path, { ...init, signal }, token)));
  }
  async function json<T>(path: string, init?: RequestInit): Promise<T> {
    const { res, body } = await answered(path, init, async (res) => ({ res, body: await readBody(res) }));
    if (body === undefined) throw new HubRequestError({ kind: "error", status: res.status, error: NOT_JSON });
    return body as T;
  }
  const enc = encodeURIComponent;

  return {
    health: () => health(),
    async checkToken(token) {
      await health(token);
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
    async send(id, text, sendId) {
      const res = await bounded(options.sendMs ?? 30_000, (signal) => call(`/api/sessions/${enc(id)}/messages`, { method: "POST", body: JSON.stringify({ text, ...(sendId !== undefined ? { sendId } : {}) }), headers: { accept: "text/event-stream" }, signal }));
      if (!res.body) throw new HubRequestError({ ...NO_CONFIRMATION, status: res.status });
      return guardStream(notSilent(res.body, quietMs));
    },
    async deleteMessage(id, mid) {
      await answered(`/api/sessions/${enc(id)}/messages/${enc(mid)}`, { method: "DELETE" }, async () => {});
    },
    stopReply: (id, mid) => json<{ state: string }>(`/api/sessions/${enc(id)}/messages/${enc(mid)}/stop`, { method: "POST" }),
    async agents() {
      const r = await json<unknown>("/api/agents");
      return readable(isRecord(r) ? r["agents"] : undefined, (v): v is RunView[] => Array.isArray(v) && v.every(isRunView));
    },
    agent: async (id) => readable(await json<unknown>(`/api/agents/${enc(id)}`), isRunView),
    controlAgent: async (id, action) => readable(await json<unknown>(`/api/agents/${enc(id)}/${action}`, { method: "POST" }), isRun),
    answerAgent: async (id, answer) =>
      readable(await json<unknown>(`/api/agents/${enc(id)}/answer`, { method: "POST", body: JSON.stringify({ answer }) }), isRun),
    async phones() {
      const r = await json<{ devices?: unknown }>("/api/devices");
      if (!Array.isArray(r.devices)) throw new HubRequestError({ kind: "error", status: 200, error: NOT_JSON });
      return (r.devices as Device[]).filter((d) => d.kind === "phone");
    },
    startPairing: () => json("/api/pairings", { method: "POST", body: JSON.stringify({ kind: "phone" }) }),
    pairing: (id) => json<Pairing>(`/api/pairings/${enc(id)}`),
    confirmPairing: async (id, fingerprint) => void (await json(`/api/pairings/${enc(id)}/confirm`, { method: "POST", body: JSON.stringify({ fingerprint }) })),
    cancelPairing: async (id) => void (await json(`/api/pairings/${enc(id)}/cancel`, { method: "POST" })),
    removePhone: async (id) => void (await json(`/api/devices/${enc(id)}/unpair`, { method: "POST" })),
    async *agentEvents(signal) {
      const inner = new AbortController();
      const abort = () => inner.abort();
      signal.addEventListener("abort", abort);
      try {
        const res = await bounded(answerMs, () => call("/api/events?types=agent.*", { headers: { accept: "text/event-stream" }, signal: inner.signal }));
        yield "open";
        if (!res.body) return;
        for await (const e of readEvents(notSilent(res.body, quietMs))) if (e.event.startsWith("agent.")) yield "change";
      } finally {
        signal.removeEventListener("abort", abort);
        inner.abort();
      }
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

/** After a cut, the hub says no reply is being written and none is stored, and does not know why (it restarted, most often). */
export const REPLY_NEVER: WireError = {
  code: "unavailable",
  message: "The connection to the hub closed before the reply finished, and the hub is no longer working on it. Your message is saved, without a reply.",
  retryable: true,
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
