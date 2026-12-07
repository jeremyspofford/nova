# Phase 1 item 3 (part B): subscription seat driving

Written 2026-12-06 (Track A). Spec rows: 13 #10 (seats), #13b (multi-machine
driving: herdr underneath, console on top), #12 (local-only), #23 (gateway:
API traffic only), #45 (CLI seats are driven directly), #48 (runtime).

## What this milestone does

A chat session on a subscription seat (Claude Code on the Beelink) gets real,
streamed replies. The hub never runs the CLI itself and never holds its login:
the machine's novad runs it, in an allowed project folder, and streams what it
says back. When the CLI reports its usage limit, the session moves to another
seat (spec 13 #10), as it already does for API seats.

## 1. How the hub asks a machine to run a seat: novad pulls

novad's trust model today: novad makes every request, signed with its device
key; the hub answers, signed with the key novad pinned at pairing. The hub
never connects to novad (only peers probe `/probe`, which signs a challenge
and does nothing else). So the channel is a **pull**, over the same signed
routes:

- `POST /api/device/seats/poll` (signed, long-poll up to ~20 s): novad says
  which seats it offers (from its own allow-list) and which turns it is
  running; the hub answers with commands: `start-turn` (turn id, seat id,
  project id, prompt) or `stop-turn`. A start is re-sent until novad lists the
  turn as running or sends an event for it; novad ignores a turn id it has
  seen. At least once, deduplicated.
  The poll also carries `instance`, an id novad makes when it starts. A turn
  novad took and runs no more ends with an error: at once when `instance` is
  new (novad was restarted), else when novad has not listed it and nothing of
  it has come for 60 s (its last events may still be on the way).
- `POST /api/device/seats/events` (signed): novad sends the turn's events
  (text deltas, done with usage, usage-limited with the reset time, failed
  with a code), numbered per turn. The answer lists turns the hub no longer
  wants (the owner stopped it), which novad stops.

Why pull: it adds no listening port and no inbound path to any machine, works
from WSL and behind NAT, and reuses the replay, skew and answer-signature
rules unchanged. A push channel (hub to novad) would need novad to accept
signed hub requests on a port: a new attack surface for no gain at chat
latency. The shapes are `contracts/schemas/seat-drive.schema.json`.

**The hub cannot run arbitrary commands.** A command names a seat id and a
project id, never a program, argument or path. novad maps them through its
own allow-list (`<state-dir>/seats.json`, written by the owner on that
machine; novad refuses a file others can write): per seat, the agent kind, the
CLI's absolute path and the projects (id -> folder). There is no permission
mode to choose: the arguments are fixed per agent kind in novad's code, and
they make a chat turn read-only (D4 below). novad refuses a seat list, or a
CLI file, that is not owned by its user (root for the CLI) or that group or
others can write, and checks the CLI's version before driving it. The prompt goes to the
CLI's standard input, never on its command line (so it is not in the process
list). The CLI keeps its own login on that machine; novad never reads it,
and nothing about it crosses to the hub.

## 2. How herdr fits

Finding (2026-12-06, sources below): herdr is real and active. Repo
`herdrdev/herdr` (was `ogulcancelik/herdr`), Apache-2.0, Rust, ~54k stars,
v0.9.5 (2026-10-14) with previews through 2026-12-05, so still pre-1.0. It is
a terminal multiplexer that owns agent terminals (Claude Code, Codex,
OpenCode, ...), marks each pane working / blocked / idle, survives detach and
restarts (it relaunches supported agents with their own resume command), and
has a local socket API: newline-delimited JSON over a Unix socket
(`~/.config/herdr/herdr.sock`), methods such as `pane.split`, `agent.start`,
`agent.prompt`, `agent.wait`, `pane.read`, `events.subscribe`, and a JSON
Schema from `herdr api schema`. No authentication beyond the socket's file
permissions. It does not detect usage limits. Output comes back as terminal
text (`pane.read`), not as structured agent events.

Verdict: herdr is viable for what #13b gives it, **interactive panes the
owner can attach to**, but it is the wrong layer for a chat reply: reading a
TUI screen loses the structured stream (text deltas, usage, the usage-limit
event with its reset time) that the CLIs' own headless modes give. So:

- novad runs a chat turn through a small **session host** seam
  (`apps/novad/internal/seats`, `Host`): the default host starts the CLI as a
  child process in headless mode and reads its JSON stream.
- A herdr host can be added behind the same seam for long, visible sessions
  (`agent.start` in a pane, `agent.prompt`, `agent.wait`, `pane.read`), once
  the console can show a pane. Not built here.

**Decision item D1 (herdr's role).** Plain words: herdr is good at keeping
agent windows alive that you can look at and type into; it is not good at
handing Nova a clean, streamed reply. Example: when you send "summarise the
inbox" from your phone, Nova runs `claude -p` directly and streams the answer
into chat; if you later want to watch Claude Code work in a real terminal pane
on the Dell, that pane would be a herdr pane. Reversible default taken: chat
turns run headless without herdr; herdr comes in for visible panes later,
behind the same seam.

## 3. How output streams back into chat

novad parses the CLI's stream (Claude Code: `-p --output-format stream-json
--verbose --include-partial-messages`; text from `stream_event` text deltas,
usage from the `result` message) and posts events as they come. The hub's
relay (`core/seats/relay.ts`, implementing the new
`contracts/ports/seat-driver.port.ts`) turns them into a stream with the same
guarantees as the LLM provider port: a failure before the first word is an
error result (so chat can move seats without showing anything), then text,
then exactly one done or error. A bridge (`core/seats/driven-provider.ts`)
presents a driven seat to chat as an `LlmProviderPort`, so the chat service,
its stream events, storage and migration are unchanged.

Context: Nova owns the context (#18). Each turn sends the assembled context
(SOUL, recent window, memory slices) as one prompt to a fresh headless run.
The CLI's own session is not resumed, and it is not saved either: every run
has `--no-session-persistence` (print mode only), so Claude Code writes no
transcript of the assembled context (which can hold memory slices) to
`~/.claude/projects/` on the seat's machine. From 2.1.323 that also removes
long tool results the run kept on disk. Auto memory is off for every run
(`"autoMemoryEnabled":false` in the pinned `--settings`): the run neither
reads the owner's auto memory notes into its context nor writes new ones
from Nova's context, so Nova's own memory stays the only memory
(`CLAUDE_CODE_DISABLE_AUTO_MEMORY`, which outranks the key, is not in the
CLI's allow-listed environment).

**Decision item D2 (fresh run per message, or resume the CLI's own
session).** Plain words: Nova can either hand Claude Code the whole working
context every message, or keep Claude Code's own conversation going and send
only the new message. Example: with a fresh run, a session that moves from
Claude to Codex mid-conversation carries on with the same context, and
Claude's own history never holds anything Nova would have left out (a
local-only note); with resume, long conversations start faster and Claude
keeps its own tool history. Reversible default taken: fresh run per message,
with nothing kept on the seat's machine (`--no-session-persistence`): Nova's
own message files are the only copy of the conversation, and auto memory is
off (`autoMemoryEnabled: false`), so Claude keeps no notes of its own from it
either. Choosing resume later means dropping `--no-session-persistence`, so
the machine would then keep Claude's transcripts.

## 4. Usage limits feed the existing migration

Claude Code reports a plan limit as a `rate_limit_event` with status
`rejected` and `resetsAt` (Unix seconds); an assistant message can also carry
`error: "rate_limit"`, and the result `api_error_status: 429`. novad turns
any of them into a `usage-limited` event with the reset time and marks the
seat usage-limited in its offers until then. The relay turns that into
`NovaRateLimitedError` with `retryAfterMs`. The chat service already handles
that error: the seat is marked usage-limited in the registry and the session
moves to another seat the poster can see (a local-only session only to a
local seat). A limit offered in a poll also marks the registry, so the picker
skips the seat before anyone posts.

Codex (`codex exec --json`: `thread.started`, `item.completed` with
`agent_message`, `turn.completed` with usage, `turn.failed`, `error`) and
Gemini CLI (`-p --output-format stream-json`: `init`, `message`, `result`,
`error`) do not document a usage-limit event; their parsers will read the
error events and exit codes. Not built here (next step). Note: Gemini CLI was
replaced by Antigravity CLI for unpaid and Google One users on 2026-06-18;
the owner's AI Pro seat needs checking on his machine.

## 5. Local-only (#12)

A subscription seat is a cloud seat: its configured `location` is `cloud`,
and the bridge reports its models as not local. So a local-only namespace or
session never reaches it, by the picker, by a move, or by the placement check
(a `local-only` request to a driven seat is refused before anything is sent).
A local CLI seat (OpenCode on Ollama) would need the machine to vouch that
its CLI only talks to a local model; not built.

**Decision item D3 (local CLI seats).** Plain words: a CLI like OpenCode can
be pointed at a local model, but Nova can only see what novad's allow-list
says, not where the CLI really sends text. Example: an "OpenCode (local)" seat
on the Dell set to Ollama, later switched by hand to a cloud model, would leak
a health note. Reversible default taken: every driven seat is treated as
cloud; no local CLI seats until a check exists. The hub config enforces it:
a `subscription` seat (the kind the relay drives) with `location: "local"`
is refused (review 2 of PR #22).

## 6. One seat list

Issue #21 item 7: `agents.seats` (runtime slots) and `seats` (chat) were two
registries. Now there is one list, `seats.list` in the hub config. The
runtime's seats are derived from it (`provider` = the seat's agent, its
machine, an optional `maxConcurrent`), and `agents.seats` is gone (no users
yet, so a clean break; the config parser says what to do). A seat's machine
that is not in `agents.machines` is added with the runtime's default limit.
Still two places hold usage-limit state (the chat registry and the runtime's
cooldown); joining them is a follow-up.

## 7. Runtime seat workers call through a runtime-provided client

Issue #20 item 3: today a worker calls its seat itself, so the runtime cannot
hold a seat call to the slot. Design (not built here): the worker context gets
a `seat` client from the runtime (`ctx.seatClient.turn(...)`, the
`SeatDriverPort` shape, bound to the run's assigned seat). The runtime
implements it by taking the slot for the call (as `withSlot` does), calling
the relay, charging nothing for subscription seats, and turning a usage limit
into the run's migration. A seat worker then never touches a provider or the
relay directly. Adding the member is an additive (minor) change to
`agent-worker.port`; it lands with the first seat worker.

## Owner decision items

- **D1** herdr's role (above). Default: headless runs for chat; herdr later
  for visible panes.
- **D2** fresh run vs resume (above). Default: fresh run.
- **D3** local CLI seats (above). Default: none; driven seats are cloud.
- **D4 (what a chat turn may do on the machine).** Plain words: Claude Code in
  a chat turn can read files in the project folder; should it also edit them?
  Example: "fix the typo in README" from your phone would edit the file on the
  Beelink with no tap from you. Default taken: a chat turn is **read-only by
  tool pinning**, not by a permission mode. A mode alone is not enough (review
  1 of PR #22): under `dontAsk` or `plan`, tools pre-approved in the user's,
  the project's or the local settings still run, and so do hooks and a slash
  command's allowed tools; `-p` skips the trust dialog, so a project's own
  `.claude/settings.json` (this repo's allows Edit, Write and Bash) applies.
  So novad runs every turn with a fixed argv the hub cannot influence:

  ```
  claude -p --output-format stream-json --verbose --include-partial-messages
         --tools Read,Grep,Glob --disallowedTools mcp__*
         --setting-sources user
         --settings {"disableAllHooks":true,"autoMemoryEnabled":false,"permissions":{"blockReadsOutsideWorkingDirectories":true}}
         --no-session-persistence
         --strict-mcp-config --mcp-config {"mcpServers":{}}
         --disable-slash-commands --permission-mode dontAsk
  ```

  `--tools` is the set of built-in tools that exist in the session; `mcp__*`
  denies MCP tools, which `--tools` does not cover; `--setting-sources user`
  skips the project's and local settings files and `.mcp.json`;
  `disableAllHooks` given through `--settings` (above user, project and local
  settings) turns hooks off, and with them the mods the owner installed (a
  mod could otherwise approve a call past `dontAsk` and the read block);
  `autoMemoryEnabled: false` keeps auto memory out of the turn (D2);
  `blockReadsOutsideWorkingDirectories` (review 2
  of PR #22) makes Read, Grep and Glob refuse paths outside the working
  directories in every mode, so a bare `Read` allow rule in the user's
  settings cannot widen reads (a `true` in any file applies; none can lift
  it). Not covered: `permissions.additionalDirectories` in the user's own
  settings count as working directories for the block, and that list merges,
  so `--settings` cannot take entries out. Also not covered: mods from
  managed settings (an organization's) and mods built into Claude Code keep
  running under `disableAllHooks` outside managed settings, and no flag or
  `--settings` key turns them off for one run (`--safe-mode` leaves managed
  mods on and also drops CLAUDE.md; `enabledPlugins` only names plugins one
  by one); plugin skills, agents and MCP servers are already out
  (`--disable-slash-commands`, `--tools`, `--strict-mcp-config`). novad
  refuses a project folder that is `/`, a top-level folder, `$HOME` or an
  ancestor of it, and refuses the seat list when `HOME` is unset or empty.
  The sign-in probe (`--setting-sources user --settings
  {"disableAllHooks":true} auth status`; the flags go before the verb, which
  rejects them itself) and the version check run in novad's own
  `<state dir>/cli-probe` (0700) with the turn's environment, never in `/tmp`.
  `--no-session-persistence` keeps no transcript (D2); the strict empty MCP
  config loads no servers; `--disable-slash-commands` loads no skills or
  commands. novad drives Claude Code 2.1.323 or later only (the first release
  with every fix these flags rely on); an older CLI, or one whose version it cannot read, is offered as
  unavailable (`cli-unsupported`). The CLI also runs with an allow-listed
  environment (HOME, PATH, USER, LOGNAME, LANG, LC_*, TERM, TMPDIR, XDG_*,
  SHELL, CLAUDE_CONFIG_DIR; never ANTHROPIC_*, CLAUDE_CODE_USE_*, AWS_*,
  GOOGLE_*, OPENAI_*, NOVA*, or any *_TOKEN, *_KEY, *_SECRET), so an API key
  in novad's environment cannot make a subscription seat bill the API.
  Editing waits for approval tiers.

## Sources

- herdr repo (licence, release, activity): https://github.com/herdrdev/herdr
  (`gh repo view`, 2026-12-06)
- herdr socket API: https://herdr.dev/docs/socket-api/
- herdr session state: https://herdr.dev/docs/session-state/
- Claude Code headless / stream-json: https://code.claude.com/docs/en/headless
- Claude Code CLI flags (`--tools`, `--setting-sources`, `--settings`,
  `--strict-mcp-config`, `--mcp-config`, `--disable-slash-commands`,
  `--permission-mode`, `--no-session-persistence` "sessions are not saved to
  disk and cannot be resumed. Print mode only", `claude auth status` "Exits
  with code 0 if logged in, 1 if not"): https://code.claude.com/docs/en/cli-reference
  (read 2026-12-06)
- `permissions.blockReadsOutsideWorkingDirectories` (Read, Grep, Glob and LSP
  refuse paths outside the working directories in every mode; a `true` in any
  file applies; needs 2.1.257; user/managed `additionalDirectories` count as
  working directories): https://code.claude.com/docs/en/settings-reference,
  https://code.claude.com/docs/en/permissions ("Block file-tool reads and
  writes outside the working directories"),
  https://code.claude.com/docs/en/settings (`--settings` above user, project
  and local; lists merge) (read 2026-12-06)
- What a `-p` run in an untrusted folder reads, `--setting-sources user`:
  https://code.claude.com/docs/en/permissions
- `disableAllHooks` through `--settings`: https://code.claude.com/docs/en/hooks;
  outside managed settings it also stops the user's own mods, not the
  organization's or built-in ones: https://code.claude.com/docs/en/settings-reference
  (`disableAllHooks`), https://code.claude.com/docs/en/plugins/mods/admin
  (read 2026-12-06)
- A mod can approve a call past an ask rule, a `PreToolUse` hook or
  `blockReadsOutsideWorkingDirectories`; `dontAsk` does not stop it:
  https://code.claude.com/docs/en/permissions ("Precedence among rules,
  hooks, and mods"), https://code.claude.com/docs/en/permission-modes
- `autoMemoryEnabled` ("When `false`, Claude doesn't read from or write to the
  auto memory directory"; any file; `CLAUDE_CODE_DISABLE_AUTO_MEMORY`
  outranks it): https://code.claude.com/docs/en/settings-reference,
  https://code.claude.com/docs/en/memory, https://code.claude.com/docs/en/env-vars
  (read 2026-12-06)
- `--safe-mode` (drops CLAUDE.md, plugins, auto memory; managed mods stay
  on), `enabledPlugins` (per plugin, no wildcard):
  https://code.claude.com/docs/en/debug-your-config,
  https://code.claude.com/docs/en/settings-reference (read 2026-12-06)
- `claude auth status` options (`--json`, `--text` only): `claude auth status
  --help`, 2.1.337; top-level `--setting-sources`/`--settings` before the
  verb are applied (a planted project `apiKeyHelper` stops counting), checked
  with an empty throwaway config folder, no account
- `ANTHROPIC_API_KEY` wins over the subscription in `-p`; `CLAUDE_CONFIG_DIR`
  holds the login: https://code.claude.com/docs/en/env-vars,
  https://code.claude.com/docs/en/authentication
- Version floor: https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md
  (2.1.69, 2.1.257, 2.1.274, 2.1.290, 2.1.295, 2.1.314, 2.1.323 entries)
- Claude Agent SDK types (`SDKRateLimitEvent`, `SDKResultMessage`,
  assistant `error` values): https://code.claude.com/docs/en/agent-sdk/typescript
- Codex non-interactive mode: https://learn.chatgpt.com/docs/non-interactive-mode
- Gemini CLI headless mode: https://geminicli.com/docs/cli/headless/

## Built here vs next

Built: the contracts (seat-drive schema, seat-driver port, suite), novad's
seat runner with the Claude Code driver, the hub relay and routes, the chat
bridge, plain-words "not connected" reasons, one seat list, and an end-to-end
test with a fake Claude CLI. Next: Codex and Gemini drivers in novad, the
runtime seat client (#20 item 3), a herdr host, and one usage-limit state.
