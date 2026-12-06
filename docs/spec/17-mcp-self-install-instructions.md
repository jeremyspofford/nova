# Nova — MCP Self-Install Instructions (agents set themselves up)

Written 2026-12-05. Goal: Jeremy does not hand-install any MCP. Each builder agent installs and verifies its own MCPs when given the paste block for its seat, as part of Phase 0. The only owner actions left are one-time sign-in approvals (below), which no agent can do for him — they are his GitHub/Google accounts, and the auth flows are interactive by design.

## What is being installed

Only two MCPs, for the seats that need them (see `16-builder-readiness.md` §4):

| MCP | Package | Who needs it | Why |
|---|---|---|---|
| GitHub | `@modelcontextprotocol/server-github` (via npx) or the agent's built-in GitHub integration | the Claude session, the Codex session (GitHub only when acting as Integrator for the other session's PRs) | PRs, issues, reviews |
| Playwright | `@playwright/mcp` (via npx) + Chromium browser binary | the Claude session, the Codex session | The screenshot gate (design PRs require screenshots) |

Gemini reviewer installs nothing (read-only; it receives PR links and screenshots).

Prerequisite the agents check themselves: Node.js/npx available (it is, via Mise on Jeremy's machines). If npx is missing, the agent reports it as a blocker instead of asking Jeremy to fix it.

## The two owner moments that cannot be delegated

1. **GitHub sign-in.** When an agent first connects to GitHub, Jeremy may get a browser/app prompt to authorise. He clicks approve once per agent/account. Agents must never ask him to paste a token; if an agent asks for a pasted GitHub token, it is doing it wrong — use the OAuth/`gh auth login` flow instead.
2. **First-run MCP approval (Claude Code only).** Claude Code asks once whether to approve the project's `.mcp.json` servers. One click, once, per repo.

Everything else below is agent work.

---

## Paste block 1 — the Claude session (append to Paste 1 in doc 15)

> Self-setup, before any build work:
>
> 1. In this repo, create `.mcp.json` in the repo root with exactly this content (if the builder packet's `mcp.json` is present in the repo, copy it instead of typing it):
>
> ```json
> {
>   "mcpServers": {
>     "github": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-github"] },
>     "playwright": { "command": "npx", "args": ["-y", "@playwright/mcp"] }
>   }
> }
> ```
>
> 2. Install the Playwright browser: run `npx playwright install chromium`.
> 3. Alternatively register the same servers at user scope with the CLI, so they exist in every session on this machine: `claude mcp add github -- npx -y @modelcontextprotocol/server-github` and `claude mcp add playwright -- npx -y @playwright/mcp`. Project scope (`.mcp.json`) is preferred for this repo — do both only if project scope fails.
> 4. Verify: run `claude mcp list` and confirm both servers connect. Then prove Playwright works: open `about:blank`, take a screenshot, and save it to `/tmp/mcp-check.png`. Report the result of both checks in your setup report — "configured" without the verification output is not done.
> 5. If GitHub auth is required, start the sign-in flow and tell the owner exactly one thing: "approve the GitHub prompt for Claude Code when it appears." Do not ask for a token.

## Paste block 2 — the Codex session (append to Paste 2 in doc 15)

> Self-setup, before any build work:
>
> 1. Register the MCPs with the Codex CLI (user scope, in `~/.codex/config.toml` — do not hand-edit the TOML if the CLI commands work):
>    - `codex mcp add github -- npx -y @modelcontextprotocol/server-github`
>    - `codex mcp add playwright -- npx -y @playwright/mcp`
> 2. Install the Playwright browser: run `npx playwright install chromium`.
> 3. Verify: run `codex mcp list` and confirm both servers are registered and enabled. Then prove Playwright works: open `about:blank`, take a screenshot, save it to `/tmp/mcp-check.png`. Report both checks in your setup report.
> 4. GitHub: prefer Codex's built-in GitHub integration / your existing `gh` sign-in. If auth is required, tell the owner exactly one thing: "approve the GitHub prompt for Codex when it appears." Never ask for a pasted token.
> 5. Note: if the `codex mcp add` subcommand is unavailable in your Codex version, write the equivalent `[mcp_servers.github]` and `[mcp_servers.playwright]` tables into `~/.codex/config.toml` (command `npx`, args as above), then verify with `codex mcp list` the same way.

## Paste block 3 — Gemini reviewer (fresh chat)

> No install. You install nothing and need no MCPs. You review from the PR link, the spec, and screenshots provided to you. If a review requires something you cannot see, say exactly what is missing in your findings — do not ask the owner to install tools for you.

## Paste block 4 — Antigravity seat (only if the owner ever assigns Gemini/Antigravity a building seat)

> Self-setup, before any build work:
>
> 1. Open your MCP configuration (Antigravity: the MCP servers panel → View raw config, which edits `mcp_config.json`) and add:
>
> ```json
> {
>   "mcpServers": {
>     "github": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-github"] },
>     "playwright": { "command": "npx", "args": ["-y", "@playwright/mcp"] }
>   }
> }
> ```
>
> 2. Install the Playwright browser: run `npx playwright install chromium` in the integrated terminal.
> 3. Verify both servers show as connected in the MCP panel, then prove Playwright works with an `about:blank` screenshot saved to `/tmp/mcp-check.png`. Report both checks.
> 4. If GitHub auth is required, tell the owner exactly one thing: "approve the GitHub prompt when it appears." Never ask for a pasted token.

---

## Where this fits

- These paste blocks are appended to the starter prompts in `15-development-plan-and-builder-prompts.md` (Paste 1 gets block 1, Paste 2 gets block 2) — or pasted as the first follow-up message in each new builder session. Either way, MCP setup is part of Phase 0, item 1, and the milestone is not complete until the verification step in each block has been reported with output.
- The builder packet's `mcp.json` remains the canonical server list. If the MCP set ever changes, it changes there first, and agents re-run their block.
