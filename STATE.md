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

## Open PRs (all waiting on Codex cross-review)

- #1 phase0/foundation -> main: workspace + CI checks. CI green on GitHub.
- #2 phase0/contracts-scaffolding (stacked on #1): schemas, errors, events, manifest validator. Worktree .worktrees/p0-3-contracts.
- #3 phase0/design-system (stacked on #1): tokens, components, 3 variants (Graphite, Linen, Deep Field). Owner picks a variant before merge. Worktree .worktrees/p0-2-design-system.

## Next

1. On the owner's variant pick: delete the losing variants, fix the clipped first timestamp in desktop chat, refresh the screenshots.
2. Phase 0 item 3 remainder: hub skeleton + Service Manager (needs Docker for Authentik).
3. After #1 merges: retarget #2 and #3 to main.

## Blockers / owner items

- Decision items raised 2026-12-05: approval-tier rulebook location, unsigned packages policy, where skill permissions live, deletion tombstone; variant pick for #3.
- Docker not available in this WSL distro — needed for Authentik (Phase 0 item 3) and Phase 1.
- Go not installed — needed for novad (Phase 1 item 1).
