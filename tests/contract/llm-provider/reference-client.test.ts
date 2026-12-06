// Runs the LLM provider contract suite against the test-only reference
// client, proving the suite is passable. adapters/llm-litellm/ (Track B)
// wires itself into the same suite the same way.

import { ReferenceOpenAiClient } from "./reference-client.ts";
import { UPSTREAM_KEY } from "./scripted-upstream.ts";
import { llmProviderContract } from "./suite.ts";

llmProviderContract("reference OpenAI-compatible client (test-only)", (upstream, options) =>
  new ReferenceOpenAiClient({ baseUrl: options?.baseUrl ?? upstream.url, apiKey: options?.apiKey ?? UPSTREAM_KEY, localModels: ["local-qwen"] }),
);
