// The hub with an "llm" setting: a local seat served through the LiteLLM
// adapter. The gateway here is the scripted one of the contract suite; a real
// LiteLLM and Ollama are a separate live check (adapters/llm-litellm/README.md).

import { createServer, type Server } from "node:http";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildHub, type Hub } from "../../core/hub/composition-root/build.ts";
import { parseHubConfig } from "../../core/hub/composition-root/config.ts";
import { fakeOllama, type FakeOllama } from "../contract/llm-provider/fake-ollama.ts";
import { ScriptedUpstream, UPSTREAM_KEY } from "../contract/llm-provider/scripted-upstream.ts";

const SEAT = { id: "local-gemma", label: "Gemma (local)", kind: "local", agent: "ollama", machine: "dell", account: "local", models: ["gemma4"], capabilities: ["chat"], costClass: "cheap", location: "local" };
const OTHER = { ...SEAT, id: "local-other", label: "Other (local)", models: ["other"] };
const API = { ...SEAT, id: "api", label: "API", kind: "api", location: "cloud", models: ["claude"] };
const MODEL = { id: "gemma4", ollama: "gemma4:latest" };

let dir: string;
let hub: Hub | undefined;
let ollama: FakeOllama;
let gateway: Server;
let upstream: ScriptedUpstream;
let hang = false;
const logs: string[] = [];

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "nova-llm-hub-"));
  writeFileSync(join(dir, "key"), UPSTREAM_KEY, { mode: 0o600 });
  ollama = await fakeOllama("gemma4:latest");
  upstream = await ScriptedUpstream.start([{ id: "gemma4", owned_by: "ollama" }]);
  hang = false;
  logs.length = 0;
  // In front of the scripted gateway: says which model server a deployment uses, as LiteLLM does, or nothing at all.
  gateway = createServer(async (req, res) => {
    if (hang) return;
    const body: Buffer[] = [];
    for await (const c of req) body.push(c as Buffer);
    const r = await fetch(`${upstream.url}${req.url}`, { method: req.method!, headers: { authorization: req.headers.authorization ?? "", "content-type": "application/json" }, ...(body.length > 0 ? { body: Buffer.concat(body) } : {}) });
    const text = await r.text();
    res.writeHead(r.status, { "content-type": r.headers.get("content-type") ?? "" }).end(req.url === "/v1/model/info" ? text.replaceAll('"ollama/gemma4"', '"ollama/gemma4:latest","api_base":"http://relay:11434"') : text);
  });
  await new Promise<void>((r) => gateway.listen(0, "127.0.0.1", () => r()));
});
afterEach(async () => {
  await hub?.close();
  hub = undefined;
  gateway.closeAllConnections();
  await Promise.all([new Promise((r) => gateway.close(r)), upstream.close(), ollama.close()]);
  rmSync(dir, { recursive: true, force: true });
});

const config = (o: Record<string, unknown> = {}) =>
  parseHubConfig(
    {
      listen: { host: "127.0.0.1", port: 0 },
      dataDir: "data",
      devAuthNamespaces: ["system", "personal"],
      seats: { list: [SEAT, OTHER, API] },
      namespaces: { "personal/health": { localOnly: true } },
      llm: { kind: "litellm", url: `http://127.0.0.1:${(gateway.address() as AddressInfo).port}`, keyFile: "key", ollamaUrl: ollama.url, models: [MODEL] },
      ...o,
    },
    dir,
  );
async function start(o: Record<string, unknown> = {}): Promise<Hub> {
  hub = await buildHub(config(o), { devAuth: true, log: (l) => logs.push(l) });
  await hub.listen();
  return hub;
}
const api = (path: string, body?: unknown) =>
  fetch(new URL(path, hub!.url()), { headers: { authorization: `Bearer ${hub!.devToken}`, "content-type": "application/json" }, ...(body ? { method: "POST", body: JSON.stringify(body) } : {}) });
const seat = async (id = "local-gemma") => ((await (await api("/api/seats")).json()) as { seats: { id: string; connected: boolean; availability: { state: string; reason?: string } }[] }).seats.find((s) => s.id === id)!;
const ready = () => expect.poll(async () => (await seat()).availability.state, { timeout: 5000 }).toBe("available");

describe("the hub with an LLM gateway", () => {
  it("streams a local model's reply and stores it, also in a local-only namespace", async () => {
    await start();
    await ready();
    for (const namespace of ["personal", "personal/health"]) {
      upstream.script({ kind: "reply", chunks: ["From ", "this machine."], inputTokens: 9, outputTokens: 4, ...(namespace === "personal" ? {} : { finish: "length" as const }) });
      const made = (await (await api("/api/sessions", { namespace, project: "general" })).json()) as { session: { id: string; seatId: string } };
      expect(made.session.seatId).toBe("local-gemma");
      const sse = await (await api(`/api/sessions/${made.session.id}/messages`, { text: "PROMPTMARK hello" })).text();
      expect([...sse.matchAll(/^event: (.*)$/gm)].map((m) => m[1])).toEqual(["owner-message", "seat", "context", "text", "text", "reply"]);
      const { messages } = (await (await api(`/api/sessions/${made.session.id}/messages`)).json()) as { messages: Record<string, unknown>[] };
      expect(messages[1]).toMatchObject({ role: "agent", text: "From this machine.", seatId: "local-gemma", usage: { model: "gemma4", inputTokens: 9, outputTokens: 4 } });
      // Stopped at the length limit: the stored reply says it is not whole.
      expect(messages[1]!["cutShort"]).toBe(namespace === "personal" ? undefined : true);
    }
    expect(logs.join("\n")).not.toMatch(/PROMPTMARK|this machine\.|sk-nova/);
    // The key is nowhere in the hub's data.
    for (const f of readdirSync(join(dir, "data"), { recursive: true, withFileTypes: true })) if (f.isFile()) expect(readFileSync(join(f.parentPath, f.name), "utf8")).not.toContain(UPSTREAM_KEY);
  });

  it("starts at once whatever the gateway does, and the seat says what is wrong and comes back", async () => {
    hang = true;
    const t = Date.now();
    await start();
    expect(Date.now() - t).toBeLessThan(3000);
    expect(await seat()).toMatchObject({ connected: true, availability: { state: "offline" } });
    await expect.poll(async () => (await seat()).availability.reason, { timeout: 8000 }).toBe("the model gateway is not answering");
    const refused = (await (await api("/api/sessions", { namespace: "personal", project: "general" })).json()) as { error: { message: string } };
    expect(refused.error.message).toContain("Gemma (local): it is offline (the model gateway is not answering).");
    hang = false;
    await expect.poll(async () => (await seat()).availability.state, { timeout: 12_000 }).toBe("available");
  }, 30_000);

  it("connects only local seats whose model it lists", async () => {
    await start();
    await ready();
    expect([(await seat("local-other")).connected, (await seat("api")).connected]).toEqual([false, false]);
    expect(hub!.seats.whyNotConnected("local-other")).toBe("the hub's model settings do not list other");
  });

  it("without the setting no seat is connected, as before", async () => {
    await start({ llm: undefined });
    expect(await seat()).toMatchObject({ connected: false, availability: { state: "available" } });
    expect(hub!.seats.whyNotConnected("local-gemma")).toBeUndefined();
  });

  it("settings that cannot be safe stop the hub, with the reason", () => {
    const llm = config().llm!;
    const bad = (o: Record<string, unknown>) => () => config(o);
    expect(bad({ llm: { kind: "litellm", models: [{ id: "claude", model: "anthropic/claude" }] } })).toThrow("paid and cloud models are switched off");
    expect(bad({ llm: { ...llm, keyFile: "data/key" } })).toThrow("must be outside the hub's data");
    expect(bad({ llm: { ...llm, models: [{ ...MODEL, contextTokens: 8192, maxTokens: 1024 }] } })).toThrow("contextTokens of at least 17024");
    expect(bad({ seats: { list: [{ ...API, models: ["gemma4"] }] } })).toThrow("must have location local");
  });
});
