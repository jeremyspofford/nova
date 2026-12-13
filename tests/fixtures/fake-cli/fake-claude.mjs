// A fake Claude Code CLI for tests: it acts like `claude -p --output-format
// stream-json --verbose --include-partial-messages`, never calls any model
// and never needs a login.
//
// - Answers --version with $FAKE_CLAUDE_VERSION (default 2.1.337).
// - Reads the prompt from standard input.
// - Records how it was run (arguments, folder, whether the prompt was on the
//   command line) as one JSON line in $FAKE_CLAUDE_LOG, when set. Never the prompt.
// - When $FAKE_CLAUDE_NAME is "limited" and the prompt's last owner message
//   holds "[[usage-limit]]", reports a plan usage limit (rate_limit_event
//   rejected, resetsAt $FAKE_CLAUDE_RESETS_AT) and an error result, as Claude
//   Code does.
// - "[[think:<ms>]]" in the message: nothing for that long, then the reply.
//   "[[slow:<ms>]]": the reply's pieces are spread over that long.
//   "[[list:<n>]]": the reply is one list of n items ("- item 0: the backup ran
//   and the log shows **ok**"), as a long answer might be.
// - The same from the environment, for screenshots, where the message must read
//   as a real one: $FAKE_CLAUDE_THINK_MS, $FAKE_CLAUDE_SLOW_MS, $FAKE_CLAUDE_LIMIT
//   (any value: the usage limit), and $FAKE_CLAUDE_REPLY, the reply's words.
// - Otherwise streams "Fake Claude (<name>) heard: <the new message>" in
//   pieces, then a success result with usage.

import { appendFileSync } from "node:fs";

// novad asks the version before it drives a CLI (it needs 2.1.323 or later).
if (process.argv[2] === "--version") {
  process.stdout.write(`${process.env.FAKE_CLAUDE_VERSION ?? "2.1.337"} (Claude Code)\n`);
  process.exit(0);
}

const name = process.env.FAKE_CLAUDE_NAME ?? "fake";
const out = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let prompt = "";
process.stdin.setEncoding("utf8");
for await (const chunk of process.stdin) prompt += chunk;

const marker = "The owner's new message (answer this):";
const message = (prompt.includes(marker) ? prompt.slice(prompt.lastIndexOf(marker) + marker.length) : prompt).trim();

if (process.env.FAKE_CLAUDE_LOG) {
  appendFileSync(
    process.env.FAKE_CLAUDE_LOG,
    `${JSON.stringify({ name, args: process.argv.slice(2), cwd: process.cwd(), promptInArgs: process.argv.some((a) => prompt.length > 0 && a.includes(message.slice(0, 20))), promptChars: prompt.length })}\n`,
  );
}

const session = `fake-${process.pid}`;
out({ type: "system", subtype: "init", model: "claude-fake-1", session_id: session });

if (process.env.FAKE_CLAUDE_LIMIT || (name === "limited" && message.includes("[[usage-limit]]"))) {
  const resetsAt = Number(process.env.FAKE_CLAUDE_RESETS_AT ?? Math.floor(Date.now() / 1000) + 3600);
  out({ type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt }, session_id: session });
  out({ type: "result", subtype: "success", is_error: true, api_error_status: 429, result: "You've hit your limit", session_id: session });
  process.exit(1);
}

const items = Number(/\[\[list:(\d+)\]\]/.exec(message)?.[1] ?? 0);
const reply = items > 0 ? Array.from({ length: items }, (_, i) => `- item ${i}: the backup ran and the log shows **ok**\n`).join("") : process.env.FAKE_CLAUDE_REPLY || `Fake Claude (${name}) heard: ${message}`;
const pieces = reply.match(/.{1,12}/gs) ?? [];
const ms = (word) => Number(new RegExp(`\\[\\[${word}:(\\d+)\\]\\]`).exec(message)?.[1] ?? process.env[`FAKE_CLAUDE_${word.toUpperCase()}_MS`] ?? 0);
await sleep(ms("think"));
for (const text of pieces) {
  out({ type: "stream_event", parent_tool_use_id: null, session_id: session, event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } } });
  await sleep(Math.max(5, ms("slow") / pieces.length));
}
out({ type: "assistant", parent_tool_use_id: null, session_id: session, message: { content: [{ type: "text", text: reply }] } });
out({ type: "result", subtype: "success", is_error: false, result: reply, session_id: session, usage: { input_tokens: prompt.length, output_tokens: reply.length }, total_cost_usd: 0, modelUsage: { "claude-fake-1": {} } });
