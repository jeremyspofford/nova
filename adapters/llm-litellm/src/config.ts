// The "llm" part of the hub config. The hub and the gateway's start command
// (gateway/cli.ts) both read it, so there is one list of models.
//
//   "llm": {
//     "kind": "litellm",
//     "url": "http://127.0.0.1:7410",              // where the gateway listens
//     "keyFile": "~/.config/nova/llm-gateway/key", // made by the start command, 0600
//     "ollamaUrl": "http://127.0.0.1:11434",       // this machine's Ollama
//     "models": [
//       { "id": "gemma4",                          // what a seat's "models" names
//         "ollama": "gemma4:latest",               // the installed Ollama model
//         "contextTokens": 32768,                  // optional: context the model is loaded with
//         "maxTokens": 4096,                       // optional: longest reply (thinking included)
//         "think": false }                         // optional: let a thinking model think first
//     ]
//   }
//
// Local models only. A paid or cloud model is refused here, at start: its use
// needs the owner's approval and budget caps that do not exist yet (README,
// "Adding a cloud model").

import { homedir } from "node:os";
import { join, resolve } from "node:path";

export interface LlmModelConfig {
  id: string;
  ollama: string;
  contextTokens: number;
  maxTokens: number;
  think: boolean;
}

export interface LlmConfig {
  kind: "litellm";
  url: string;
  keyFile: string;
  ollamaUrl: string;
  models: LlmModelConfig[];
}

const ID = /^[a-z0-9]+([.-][a-z0-9]+)*$/;
const OLLAMA = /^[A-Za-z0-9][A-Za-z0-9._/:-]{0,127}$/;
const CLOUD = "paid and cloud models are switched off: they need the owner's approval and working budget caps (adapters/llm-litellm/README.md, \"Adding a cloud model\")";

/** Ollama's own cloud-hosted models: listed like the rest, run elsewhere. */
export const isOllamaCloudName = (name: string): boolean => /[-:]cloud$/i.test(name);

/** The port of "http://127.0.0.1:<port>", or undefined when the address is anything else. */
export function loopbackPort(url: unknown): number | undefined {
  const m = typeof url === "string" ? /^http:\/\/127\.0\.0\.1:(\d{1,5})\/?$/.exec(url) : null;
  const port = Number(m?.[1]);
  return port >= 1 && port <= 65535 ? port : undefined;
}

export function parseLlmConfig(raw: unknown, baseDir: string, problems: string[]): LlmConfig | undefined {
  if (raw === undefined) return undefined;
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    problems.push("llm must be an object");
    return undefined;
  }
  const before = problems.length;
  const o = raw as Record<string, unknown>;
  for (const k of Object.keys(o)) if (!["kind", "url", "keyFile", "ollamaUrl", "models"].includes(k)) problems.push(`unknown setting "llm.${k}"`);
  if (o["kind"] !== "litellm") problems.push('llm.kind must be "litellm" (the only LLM gateway so far)');
  const url = o["url"] ?? "http://127.0.0.1:7410";
  const ollamaUrl = o["ollamaUrl"] ?? "http://127.0.0.1:11434";
  // Never echoed back: an address can hold a credential.
  if (loopbackPort(url) === undefined) problems.push("llm.url must be http://127.0.0.1:<port>: the gateway listens on this machine only");
  if (loopbackPort(ollamaUrl) === undefined) problems.push("llm.ollamaUrl must be http://127.0.0.1:<port>: only this machine's Ollama counts as local");
  const keyFile = o["keyFile"] ?? "~/.config/nova/llm-gateway/key";
  if (typeof keyFile !== "string" || keyFile === "") problems.push("llm.keyFile must be a path");
  const list = o["models"];
  const models: LlmModelConfig[] = [];
  if (!Array.isArray(list) || list.length === 0) problems.push("llm.models must list at least one model");
  else {
    list.forEach((rawModel: unknown, i) => {
      const at = `llm.models[${i}]`;
      if (rawModel === null || typeof rawModel !== "object" || Array.isArray(rawModel)) return void problems.push(`${at} must be an object`);
      const m = rawModel as Record<string, unknown>;
      for (const k of Object.keys(m)) if (!["id", "ollama", "contextTokens", "maxTokens", "think"].includes(k)) problems.push(`unknown setting "${at}.${k}" (${CLOUD})`);
      const { id, ollama } = m;
      if (typeof id !== "string" || !ID.test(id)) problems.push(`${at}.id must be a name like "gemma4"`);
      else if (models.some((x) => x.id === id)) problems.push(`${at}.id is listed twice`);
      if (ollama === undefined) problems.push(`${at}.ollama must name a model installed in this machine's Ollama; ${CLOUD}`);
      else if (typeof ollama !== "string" || !OLLAMA.test(ollama)) problems.push(`${at}.ollama must be an Ollama model name like "gemma4:latest"`);
      else if (isOllamaCloudName(ollama)) problems.push(`${at}.ollama names a model Ollama runs in its cloud; ${CLOUD}`);
      const contextTokens = m["contextTokens"] ?? 32_768;
      const maxTokens = m["maxTokens"] ?? 4096;
      const think = m["think"] ?? false;
      const count = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 256 && v <= 1_048_576;
      if (!count(contextTokens)) problems.push(`${at}.contextTokens must be a whole number from 256 to 1048576`);
      if (!count(maxTokens)) problems.push(`${at}.maxTokens must be a whole number from 256 to 1048576`);
      if (count(contextTokens) && count(maxTokens) && maxTokens >= contextTokens) problems.push(`${at}.maxTokens must be smaller than contextTokens`);
      if (typeof think !== "boolean") problems.push(`${at}.think must be true or false`);
      models.push({ id: String(id), ollama: String(ollama), contextTokens: contextTokens as number, maxTokens: maxTokens as number, think: think === true });
    });
  }
  if (problems.length > before) return undefined;
  const k = keyFile as string;
  return {
    kind: "litellm",
    url: (url as string).replace(/\/$/, ""),
    ollamaUrl: (ollamaUrl as string).replace(/\/$/, ""),
    keyFile: k.startsWith("~/") ? join(homedir(), k.slice(2)) : resolve(baseDir, k),
    models,
  };
}
