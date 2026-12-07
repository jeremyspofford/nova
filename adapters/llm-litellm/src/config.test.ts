import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseLlmConfig } from "./config.ts";
import { gatewaySettings, MODEL_SERVER } from "./gateway-settings.ts";
import { readKeyFile } from "./key.ts";

const MODEL = { id: "gemma4", ollama: "gemma4:latest" };
const parse = (raw: unknown) => {
  const problems: string[] = [];
  return { llm: parseLlmConfig(raw, "/cfg", problems), problems };
};

describe("the llm settings", () => {
  it("absent is absent; the defaults are this machine's", () => {
    expect(parse(undefined)).toEqual({ llm: undefined, problems: [] });
    expect(parse({ kind: "litellm", models: [MODEL] })).toEqual({
      llm: { kind: "litellm", url: "http://127.0.0.1:7410", ollamaUrl: "http://127.0.0.1:11434", keyFile: join(homedir(), ".config/nova/llm-gateway/key"), models: [{ ...MODEL, contextTokens: 32768, maxTokens: 4096, think: false }] },
      problems: [],
    });
    expect(parse({ kind: "litellm", keyFile: "x/key", models: [MODEL] }).llm?.keyFile).toBe("/cfg/x/key");
  });

  it("a paid or cloud model is refused, with the reason", () => {
    for (const m of [
      { id: "claude", model: "anthropic/claude" },
      { id: "gpt", ollama: "gemma4:latest", apiKey: "sk-secret" },
      { id: "gpt", ollama: "gemma4:latest", api_base: "https://api.example" },
      { id: "big", ollama: "gpt-oss:120b-cloud" },
      { id: "big", ollama: "kimi:cloud" },
    ]) {
      const { llm, problems } = parse({ kind: "litellm", models: [m] });
      expect(llm).toBeUndefined();
      expect(problems.join()).toContain("paid and cloud models are switched off: they need the owner's approval");
      expect(problems.join()).not.toContain("sk-secret");
    }
  });

  it("nothing off this machine, nothing unknown, and no credential echoed", () => {
    for (const bad of [
      null,
      [],
      {},
      { kind: "openrouter", models: [MODEL] },
      { kind: "litellm", models: [] },
      { kind: "litellm", models: [null] },
      { kind: "litellm", models: [MODEL, MODEL] },
      { kind: "litellm", models: [{ ...MODEL, ollama: "a,b" }] },
      { kind: "litellm", models: [{ ...MODEL, contextTokens: 1000, maxTokens: 1000 }] },
      { kind: "litellm", models: [MODEL], apiKey: "hunter2" },
      { kind: "litellm", models: [MODEL], keyFile: "" },
      ...["http://0.0.0.0:7410", "http://192.168.0.95:7410", "https://x:hunter2@ollama.com", "http://127.0.0.1:7410/v1", "http://127.0.0.1:0", "http://127.0.0.1.evil.example:80", 7].flatMap((u) => [{ kind: "litellm", models: [MODEL], url: u }, { kind: "litellm", models: [MODEL], ollamaUrl: u }]),
    ]) {
      const { llm, problems } = parse(bad);
      expect([llm, problems.length > 0], JSON.stringify(bad)).toEqual([undefined, true]);
      expect(problems.join()).not.toContain("hunter2");
    }
  });
});

describe("the LiteLLM config written from them", () => {
  it("reaches the relay only, and records nothing", () => {
    const { llm } = parse({ kind: "litellm", models: [MODEL, { id: "deep", ollama: "qwen:27b", think: true, contextTokens: 65536, maxTokens: 512 }] });
    const y = JSON.parse(gatewaySettings(llm!)) as { model_list: unknown[] } & Record<string, Record<string, unknown>>;
    expect(y.model_list).toEqual([
      { model_name: "gemma4", litellm_params: { model: "ollama_chat/gemma4:latest", api_base: MODEL_SERVER, num_ctx: 32768, max_tokens: 4096, reasoning_effort: "none" }, model_info: { id: "nova-local-gemma4" } },
      { model_name: "deep", litellm_params: { model: "ollama_chat/qwen:27b", api_base: MODEL_SERVER, num_ctx: 65536, max_tokens: 512, reasoning_effort: "medium" }, model_info: { id: "nova-local-deep" } },
    ]);
    expect(y["litellm_settings"]).toMatchObject({ callbacks: [], success_callback: [], failure_callback: [], turn_off_message_logging: true });
    expect(y["general_settings"]).toMatchObject({ disable_spend_logs: true, disable_error_logs: true });
    expect(JSON.stringify(y)).not.toMatch(/api_key|master_key|database|fallbacks/);
  });
});

describe("the key file", () => {
  it("must be the owner's alone and hold a key; the reason never holds what is in it", () => {
    const dir = mkdtempSync(join(tmpdir(), "nova-llm-key-"));
    const f = join(dir, "key");
    const why = () => {
      try {
        return readKeyFile(f);
      } catch (e) {
        return (e as Error).message;
      }
    };
    try {
      expect(why()).toBe("the model gateway has not been started on this machine yet");
      writeFileSync(f, "sk-0123456789abcdefghijklmnop\n", { mode: 0o600 });
      expect(why()).toBe("sk-0123456789abcdefghijklmnop");
      chmodSync(f, 0o640);
      expect(why()).toBe("the model gateway's key file can be read by other users (it must be 0600)");
      chmodSync(f, 0o600);
      writeFileSync(f, "SECRETMARK with\r\nheader: injection");
      expect(why()).toBe("the model gateway's key file does not hold a key");
    } finally {
      rmSync(dir, { recursive: true });
    }
  });
});
