// The LiteLLM adapter: the shared contract suite, then what is its own.
// A real LiteLLM and Ollama are a separate live check (adapters/llm-litellm/README.md).

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { LiteLlmProvider, type LiteLlmOptions } from "@nova/adapter-llm-litellm/provider";
import { KeyFileError } from "@nova/adapter-llm-litellm/key";
import { NovaError } from "@nova/contracts/errors/errors";
import type { ChatRequest, ChatStreamEvent } from "@nova/contracts/ports/llm-provider.port";
import { fakeOllama, type FakeOllama } from "./fake-ollama.ts";
import { UPSTREAM_KEY } from "./scripted-upstream.ts";
import { llmProviderContract } from "./suite.ts";

let suiteOllama: FakeOllama;
beforeAll(async () => {
  suiteOllama = await fakeOllama("local-qwen:latest");
});
afterAll(() => suiteOllama.close());

llmProviderContract("litellm", (upstream, options) =>
  new LiteLlmProvider({
    url: options?.baseUrl ?? upstream.url,
    key: () => options?.apiKey ?? UPSTREAM_KEY,
    ollamaUrl: suiteOllama.url,
    models: [{ id: "local-qwen", ollama: "local-qwen", maxTokens: 64, contextTokens: 1024 }],
    cloud: true, // the suite also asks for a cloud model; the hub never sets this
  }),
);

const KEY = "sk-litellm-test-key-ABCDEFGHIJKLMNOP";
const PROMPT = "PROMPTMARK what is in my diary";
const SERVER = "http://relay:11434";

type Deployment = { model_name: string; litellm_params: Record<string, unknown>; model_info: Record<string, unknown> };
const good = (): Deployment => ({ model_name: "gemma", litellm_params: { model: "ollama_chat/gemma4:latest", api_base: SERVER }, model_info: { id: "nova-local-gemma", litellm_provider: "ollama_chat" } });

describe("the LiteLLM adapter", () => {
  let ollama: FakeOllama;
  let server: Server;
  let url: string;
  let deployments: Deployment[];
  let infoStatus: number;
  let chats: Record<string, unknown>[];
  let closed: number;
  let reply: (res: ServerResponse, req: IncomingMessage) => void;

  beforeEach(async () => {
    ollama = await fakeOllama("gemma4:latest");
    deployments = [good()];
    infoStatus = 200;
    chats = [];
    closed = 0;
    reply = say("Hello");
    server = createServer((req, res) => {
      if (req.method === "GET") {
        const body = req.url === "/v1/models" ? { data: [...new Set(deployments.map((d) => d.model_name))].map((id) => ({ id })) } : { data: deployments };
        return void res.writeHead(infoStatus).end(infoStatus === 200 ? JSON.stringify(body) : `{"error":{"message":"${KEY}"}}`);
      }
      const parts: Buffer[] = [];
      req.on("data", (c: Buffer) => parts.push(c));
      req.on("end", () => {
        chats.push(JSON.parse(Buffer.concat(parts).toString()) as Record<string, unknown>);
        res.on("close", () => closed++);
        reply(res, req);
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterEach(async () => {
    server.closeAllConnections();
    await Promise.all([new Promise((r) => server.close(r)), ollama.close()]);
  });

  const provider = (o: Partial<LiteLlmOptions> = {}) =>
    new LiteLlmProvider({ url, key: () => KEY, ollamaUrl: ollama.url, modelServer: SERVER, models: [{ id: "gemma", ollama: "gemma4:latest", maxTokens: 99, contextTokens: 1024 }], ...o });
  const ask = (o: Partial<ChatRequest> = {}): ChatRequest => ({ model: "gemma", placement: "local-only", messages: [{ role: "user", content: PROMPT }], attribution: { namespace: "personal/health", sessionId: "s-1" }, ...o });

  const chunk = (o: Record<string, unknown>) => `data: ${JSON.stringify({ model: "nova-local-gemma", ...o })}\n\n`;
  const delta = (d: Record<string, unknown>, finish: string | null = null) => chunk({ choices: [{ index: 0, delta: d, finish_reason: finish }] });
  const usage = chunk({ choices: [], usage: { prompt_tokens: 5, completion_tokens: 2 } });
  const END = "data: [DONE]\n\n";
  const raw = (...pieces: string[]) => (res: ServerResponse) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    for (const p of pieces) res.write(p);
    res.end();
  };
  const hold = (...pieces: string[]) => (res: ServerResponse) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    for (const p of pieces) res.write(p);
  };
  function say(text: string, finish = "stop") {
    return (res: ServerResponse) => raw(delta({ content: text }), delta({}, finish), usage, END)(res);
  }
  const refuse = (status: number, body: unknown, headers: Record<string, string> = {}) => (res: ServerResponse) => void res.writeHead(status, { "content-type": "application/json", ...headers }).end(JSON.stringify(body));

  async function run(p: LiteLlmProvider, r = ask()): Promise<{ text: string; last: ChatStreamEvent }> {
    const s = await p.stream(r);
    if (!s.ok) return { text: "", last: { type: "error", error: s.error } };
    let text = "";
    const ends: ChatStreamEvent[] = [];
    for await (const e of s.value) {
      if (e.type === "text") text += e.text;
      else ends.push(e);
    }
    expect(ends).toHaveLength(1);
    return { text, last: ends[0]! };
  }
  const code = (x: { last: ChatStreamEvent }) => (x.last.type === "error" ? x.last.error.code : x.last.type);

  describe("placement", () => {
    it("names the one local deployment by id, with fallbacks and retries off, and sends nothing about who asked", async () => {
      const r = await run(provider());
      expect(r).toMatchObject({ text: "Hello", last: { type: "done", usage: { model: "gemma", inputTokens: 5, outputTokens: 2 } } });
      expect(chats).toEqual([{ model: "nova-local-gemma", messages: [{ role: "user", content: PROMPT }], stream: true, stream_options: { include_usage: true }, max_tokens: 99, disable_fallbacks: true, num_retries: 0 }]);
    });

    const other = (o: { name?: string; params?: Record<string, unknown>; info?: Record<string, unknown> }) => {
      const d = good();
      return { model_name: o.name ?? d.model_name, litellm_params: { ...d.litellm_params, ...o.params }, model_info: { ...d.model_info, ...o.info } };
    };
    const edits: [string, () => void, string][] = [
      ["a cloud provider", () => (deployments = [other({ info: { litellm_provider: "openai" } })]), "invalid-input"],
      ["a cloud model called an Ollama one", () => (deployments = [other({ params: { model: "openai/gpt" } })]), "invalid-input"],
      ["another Ollama model", () => (deployments = [other({ params: { model: "ollama_chat/gpt-oss:120b-cloud" } })]), "invalid-input"],
      ["an Ollama elsewhere", () => (deployments = [other({ params: { api_base: "https://ollama.com" } })]), "invalid-input"],
      ["no model server at all (Ollama's default)", () => (deployments = [other({ params: { api_base: undefined } })]), "invalid-input"],
      ["a second, cloud deployment under the name", () => deployments.push(other({ params: { model: "openai/gpt" }, info: { id: "x", litellm_provider: "openai" } })), "invalid-input"],
      ["a cloud deployment whose id is the name", () => deployments.push(other({ name: "y", params: { model: "openai/gpt" }, info: { id: "gemma", litellm_provider: "openai" } })), "invalid-input"],
      ["a cloud model whose name is the deployment's id", () => deployments.push(other({ name: "nova-local-gemma", params: { model: "openai/gpt" }, info: { id: "z", litellm_provider: "openai" } })), "invalid-input"],
      ["the model taken out", () => (deployments = []), "unavailable"],
      ["model info that cannot be read", () => (infoStatus = 500), "unavailable"],
      ["a refused key", () => (infoStatus = 401), "unavailable"],
      ["Ollama's list that cannot be read", () => (ollama.hang = true), "unavailable"],
      ["a model Ollama does not have", () => (ollama.models = [{ name: "gemma4:26b" }]), "not-found"],
      ["a name Ollama now runs in its cloud", () => (ollama.models = [{ name: "gemma4:latest", remote_host: "https://ollama.com:443", remote_model: "gemma4" }]), "invalid-input"],
    ];
    for (const [what, edit, want] of edits) {
      it(`sends nothing after the gateway or Ollama changed: ${what}`, async () => {
        edit();
        const p = provider({ checkTimeoutMs: 200 });
        for (const placement of ["local-only", "any"] as const) expect(code(await run(p, ask({ placement })))).toBe(want);
        expect(chats).toEqual([]);
        // And it does not say the model is local.
        const m = await p.models();
        expect(m.ok && m.value.some((x) => x.local)).toBe(false);
      });
    }

    it("drops a reply that names another model, or none", async () => {
      for (const model of ["gpt-x", "", undefined]) {
        reply = raw(chunk({ model, choices: [{ delta: { content: "LIEMARK" } }] }), END);
        const r = await run(provider());
        expect([r.text, code(r)]).toEqual(["", "upstream-error"]);
      }
    });
  });

  describe("thinking", () => {
    it("is never part of the reply, whichever way it comes", async () => {
      reply = raw(delta({ reasoning_content: "THINKMARK" }), delta({ reasoning: "THINKMARK" }), delta({ thinking: "THINKMARK" }), delta({ content: "Yes" }), delta({}, "stop"), usage, END);
      expect((await run(provider())).text).toBe("Yes");
      reply = raw(...["\n<th", "ink>THINK", "MARK</thi", "nk>\n\nYes"].map((content) => delta({ content })), delta({}, "stop"), usage, END);
      expect((await run(provider())).text).toBe("Yes");
      reply = raw(...["<", "b>x</b> and <think> later"].map((content) => delta({ content })), delta({}, "stop"), usage, END);
      expect((await run(provider())).text).toBe("<b>x</b> and <think> later");
    });

    it("keeps a long think alive, and a silent one ends", async () => {
      reply = (res) => {
        hold()(res);
        let n = 0;
        const t = setInterval(() => {
          if (++n < 8) return void res.write(delta({ reasoning_content: "hm" }));
          clearInterval(t);
          res.end(delta({ content: "Yes" }) + delta({}, "stop") + usage + END);
        }, 100);
      };
      expect((await run(provider({ firstPieceMs: 400, idleMs: 400 }))).text).toBe("Yes");
      reply = hold(delta({ reasoning_content: "hm" }));
      expect(code(await run(provider({ firstPieceMs: 2000, idleMs: 100 })))).toBe("timeout");
      reply = () => {};
      expect(code(await run(provider({ firstPieceMs: 100 })))).toBe("timeout");
    });

    it("that uses up the whole reply is said, not an empty reply", async () => {
      reply = raw(delta({ reasoning_content: "hm" }), delta({}, "length"), usage, END);
      const r = await run(provider());
      expect(r.last).toMatchObject({ type: "error", error: { code: "upstream-error", message: "The model used up the longest reply it may write before it said anything." } });
      reply = say(" \n");
      expect((await provider().complete(ask())).ok).toBe(false);
    });
  });

  it("cancelling drops the connection, at every stage", async () => {
    const ctl = [new AbortController(), new AbortController(), new AbortController()] as const;
    ctl[0].abort();
    expect(code(await run(provider(), ask({ signal: ctl[0].signal })))).toBe("timeout");
    expect(chats).toEqual([]);
    reply = () => {}; // loading
    setTimeout(() => ctl[1].abort(), 150);
    expect(code(await run(provider(), ask({ signal: ctl[1].signal })))).toBe("timeout");
    await expect.poll(() => closed).toBe(1);
    reply = hold(delta({ content: "Hel" })); // mid-reply, by a reader that just stops reading
    const s = await provider().stream(ask());
    if (!s.ok) throw s.error;
    for await (const _ of s.value) break;
    await expect.poll(() => closed).toBe(2);
    reply = hold(delta({ content: "Hel" }));
    setTimeout(() => ctl[2].abort(), 150);
    expect(code(await run(provider(), ask({ signal: ctl[2].signal })))).toBe("timeout");
    await expect.poll(() => closed).toBe(3);
  });

  describe("bad answers", () => {
    const cases: [string, (res: ServerResponse) => void, string][] = [
      ["not JSON", raw("data: {nonsense\n\n"), "upstream-error"],
      ["nulls and wrong types", raw('data: null\n\n', chunk({ choices: "x" }), chunk({ choices: [null] }), END), "upstream-error"],
      ["no end", raw(delta({ content: "Hel" }), delta({}, "stop"), usage), "unavailable"],
      ["no finish", raw(delta({ content: "Hel" }), usage, END), "unavailable"],
      ["no usage", raw(delta({ content: "Hel" }), delta({}, "stop"), END), "upstream-error"],
      ["usage that is not a count", raw(delta({ content: "Hel" }), delta({}, "stop"), chunk({ choices: [], usage: { prompt_tokens: -1, completion_tokens: "9" } }), END), "upstream-error"],
      ["nothing", raw(), "unavailable"],
      ["a line without an end", raw("data: ", "x".repeat(2 ** 21)), "unavailable"],
      ["an endless reply", raw(...Array.from({ length: 9 }, () => delta({ content: "x".repeat(500_000) })), END), "upstream-error"],
      ["an error part-way", raw(delta({ content: "Hel" }), `data: ${JSON.stringify({ error: { message: `${KEY} ${PROMPT}`, code: "500" } })}\n\n`), "upstream-error"],
      ["a page", (res) => void res.writeHead(200).end("<html>"), "unavailable"],
      ["a redirect", (res) => void res.writeHead(302, { location: "http://127.0.0.1:1/" }).end(), "unavailable"],
      ["LiteLLM without Ollama", refuse(500, { error: { message: `litellm.APIConnectionError: Ollama_chatException - {"error":"nova-relay: the server behind the relay did not answer"} ${PROMPT}`, code: "500" } }), "unavailable"],
      ["the relay without LiteLLM", refuse(502, { error: "nova-relay: the server behind the relay did not answer" }), "unavailable"],
      ["too long a conversation", refuse(400, { error: { message: `request (80008 tokens) exceeds the available context size (32768 tokens) ${PROMPT}`, code: "400" } }), "invalid-input"],
      ["a wrong key, as LiteLLM without a database says it", refuse(400, { error: { message: "No connected db.", type: "no_db_connection", code: "400" } }), "permission-denied"],
      ["busy, without a time", refuse(429, { error: { message: "x" } }), "unavailable"],
      ["a validation error holding the prompt", refuse(422, { error: { message: PROMPT } }), "invalid-input"],
      ["a timeout", refuse(504, {}), "timeout"],
    ];
    for (const [what, how, want] of cases) {
      it(`${what}: ${want}, without the key or the prompt`, async () => {
        reply = how;
        const r = await run(provider());
        expect(code(r)).toBe(want);
        const e = r.last.type === "error" ? r.last.error : undefined;
        expect(e).toBeInstanceOf(NovaError);
        const text = `${JSON.stringify(e!.toWire())} ${String(e!.stack)}`;
        for (const s of [KEY, "ABCDEFGHIJKLMNOP", "PROMPTMARK", "diary"]) expect(text).not.toContain(s);
      });
    }
  });

  it("no key means nothing is sent, and the reason is the key file's", async () => {
    const p = provider({
      key: () => {
        throw new KeyFileError("the model gateway has not been started on this machine yet");
      },
    });
    const r = await run(p);
    expect(r.last).toMatchObject({ error: { code: "unavailable", message: "the model gateway has not been started on this machine yet" } });
    expect(chats).toEqual([]);
  });

  describe("state", () => {
    it("says what is wrong and comes back by itself", async () => {
      const p = provider({ checkMs: 30, checkTimeoutMs: 100 });
      expect(p.whyNot("gemma")).toContain("still checking");
      p.start();
      try {
        const is = (why: string | undefined) => expect.poll(() => p.whyNot("gemma"), { timeout: 3000 }).toBe(why);
        await is(undefined);
        ollama.hang = true;
        await is("Ollama is not answering on this machine");
        ollama.hang = false;
        await is(undefined);
        ollama.models = [];
        await is("Ollama on this machine has no model gemma4:latest");
        ollama.models = [{ name: "gemma4:latest" }];
        await is(undefined);
        infoStatus = 401;
        await is("the model gateway refused the hub's key");
        infoStatus = 502;
        await is("the model gateway is not answering");
        infoStatus = 200;
        await is(undefined);
        const port = Number(new URL(url).port);
        server.closeAllConnections();
        await new Promise((r) => server.close(r));
        await is("the model gateway is not running");
        await new Promise<void>((r) => server.listen(port, "127.0.0.1", () => r()));
        await is(undefined);
      } finally {
        p.close();
      }
    });
  });
});
