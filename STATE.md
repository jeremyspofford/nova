# STATE — Track A (Claude builder)

Updated: 2026-12-06

## Current milestone

Phase 0 item 1 — repo foundation: spec docs + agent files in the repo, npm
workspace skeleton, CI with the import-boundary and contract-drift checks.
Branch `phase0/foundation`, worktree `.worktrees/p0-1-foundation`.

## Done

- Builder packet files committed (docs/spec, docs/architecture, AGENTS/CLAUDE/GEMINI.md, .mcp.json, .claude/settings.json).
- MCP setup verified: github + playwright connected; Playwright MCP screenshot of about:blank saved (/tmp/mcp-check.png).
- Import-boundary checker (`infra/ci/boundaries.ts`) — own tokenizer, because TypeScript 7 has no JS compiler API yet. Fixture repo with 7 planted violations: all 7 reported, nothing else.
- Contract drift + semver checks (`infra/ci/contract-api.ts`, `contract-semver.ts`), unit-tested; drift failure proven end to end.
- CI workflow `.github/workflows/ci.yml`.

## Operating model (owner, 2026-12-06; docs/spec/19-operating-model-fix.md)

Merge own PR when CI is green + a fresh-context reviewer subagent (spec, structure doc, diff only) finds nothing blocking + screenshots for design PRs. Merge commits, not squash. Never ask the owner to relay to Codex: file a `cross-tool` issue. Never pause. Report only merges, audit-blocker issues, decision items.

## Open PRs (stack)

- #1 phase0/foundation -> main. Codex findings fixed + replied.
- #2 phase0/contracts-scaffolding (on #1). Codex findings fixed + replied; ADR 0001 (journal holds no text, owner 2026-12-06).
- #3 phase0/design-system (on #1). Graphite; Codex findings fixed + replied.
- #4 phase0/hub-skeleton (on #2). Hub, Service Manager, process runtime. Authentik/Uptime Kuma handed to Track B.
- #5 phase1/memory-files (on #4). Memory as files, journal, grep retrieval.
- #6 phase1/agent-runtime (on #4). Background agent runtime.
- #7 phase1/chat-core (on #5). LLM provider port, seat picker, chat sessions.
- #8 phase1/console (on #7, merges #3). Console chat UI.
- Fixes flow down by merge; never force-push. Worktrees: .worktrees/p0-1-foundation, p0-3-contracts, p0-2-design-system, p0-3-hub, p1-2-memory, p1-4-agents, p1-3-chat, p1-3-console.

## Next

1. Merge #1 -> #2 -> #3 under the new gate, then #4-#8 in stack order: after each merge, merge main into the next branch and retarget its PR to main.
3. Remaining Phase 1: novad + agent-seat seam (subscription seats are CLI agents driven on their machine, #10/#13b; needs Go); restore-proof flow + recovery page (restic adapter is Track B).

## Blockers / owner items

- Decision items raised 2026-12-05: approval-tier rulebook location, unsigned packages policy, where skill permissions live, deletion tombstone; variant pick for #3.
- Docker: working since 2026-12-06 (docker 29.6.1, Compose v5.3.0).
- Go not installed — needed for novad (Phase 1 item 1).
