# STATE — Track A (Claude builder)

Updated: 2026-12-05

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

## Open PRs (all waiting on Codex's second cross-review)

- #1 phase0/foundation -> main: workspace + CI checks. Codex's 3 findings fixed (e776e6b) + checker false-positive fix (f64c33b); replies posted.
- #2 phase0/contracts-scaffolding (stacked on #1): Codex's 3 findings fixed (962b3fe); replies posted.
- #3 phase0/design-system (stacked on #1): Graphite picked by owner; Codex's 4 findings + before/after + CLS/INP done; replies posted.
- #4 phase0/hub-skeleton (stacked on #2): hub, Service Manager, process runtime. No review yet.
- Fixes flow down by merge (foundation -> contracts -> hub; foundation -> design). No force-push.

## Next

1. Act on Codex's second reviews. After #1 merges, retarget #2/#3 to main, then #4 after #2.
2. Once Docker works: Authentik SSO behind RequestAuthPort (#27), Uptime Kuma (#37). Then Phase 1.

## Blockers / owner items

- Decision items raised 2026-12-05: approval-tier rulebook location, unsigned packages policy, where skill permissions live, deletion tombstone; variant pick for #3.
- Docker (2026-12-05 23:2x): Docker Desktop engine is up for Ubuntu-26.04 but its distro setup did not finish: no /var/run/docker.sock link, no /usr/bin/docker link, proxy sockets root-only. Owner asked to run `wsl --shutdown` to re-run the integration. CLI is at /mnt/wsl/docker-desktop/cli-tools/usr/bin/docker.
- Go not installed — needed for novad (Phase 1 item 1).
