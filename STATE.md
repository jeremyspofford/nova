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

## Next

1. Phase 0 item 2 — design system (`packages/design-system/`): tokens, light/dark themes, components, nova_icon.jpeg moved to `packages/design-system/assets/` as the Nova mark. Variants for chat + home screens, screenshots to the owner.
2. Phase 0 item 3 — contracts scaffolding (schemas, error taxonomy, manifest formats), hub skeleton, Service Manager, Authentik SSO.

## Blockers / owner items

- `main` has no commits, so no PR can target it until a first commit exists there (decision item raised to owner).
- Docker is not available in this WSL distro (Docker Desktop WSL integration off) — needed for Phase 0 item 3 (Authentik) and Phase 1.
- Go is not installed — needed for novad (Phase 1 item 1).
- No Codex (Track B) session seen yet — cross-review/merge of Track A PRs depends on it.
