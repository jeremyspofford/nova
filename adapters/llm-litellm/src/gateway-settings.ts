// LiteLLM's own config, written from the hub's "llm" settings.

import type { LlmConfig } from "./config.ts";

/** The only model server LiteLLM can reach: the relay (gateway/relay), which passes chats on to this machine's Ollama. */
export const MODEL_SERVER = "http://relay:11434";

/** The file's text. JSON, which is YAML too. */
export function gatewaySettings(c: LlmConfig): string {
  return `${JSON.stringify(
    {
      model_list: c.models.map((m) => ({
        model_name: m.id,
        litellm_params: {
          model: `ollama_chat/${m.ollama}`,
          api_base: MODEL_SERVER,
          num_ctx: m.contextTokens,
          max_tokens: m.maxTokens,
          // Thinking doubles the time to an answer; off unless asked for.
          reasoning_effort: m.think ? "medium" : "none",
        },
        model_info: { id: `nova-local-${m.id}` },
      })),
      // One machine, one model server: a retry or a pause after a failure only hides what is wrong.
      router_settings: { num_retries: 0, disable_cooldowns: true },
      litellm_settings: { drop_params: true, num_retries: 0, request_timeout: 900, turn_off_message_logging: true, callbacks: [], success_callback: [], failure_callback: [] },
      general_settings: { disable_spend_logs: true, disable_error_logs: true, forward_client_headers_to_llm_api: false },
    },
    null,
    2,
  )}\n`;
}
