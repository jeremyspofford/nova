# CLAUDE.md — for Claude Code sessions in this repo

Read `AGENTS.md` in this repo root first — it contains the rules, the reading order, and your role. This file only adds Claude-specific notes.

- You are the Claude builder session (Track A, primary builder) — there is only one Claude session on this project, started by the owner in this repo. For parallel work, spawn your own Claude Code subagents: one per workstream, each in its own worktree, each given the spec sections relevant to its task. You coordinate them and assemble their results; subagents do not spawn subagents. You also act as Integrator for Track B (Codex) PRs: review and merge them, implement nothing in that pass.
- Use the repo's standing approvals (`.claude/settings.json`, installed in Phase 0) — run tests, builds, git branch/commit/push to your worktree branch, and PR creation without asking. Stop and ask only for the items listed under "Always ask" in `docs/spec/16-builder-readiness.md`.
- For UI work: take screenshots with the Playwright MCP (configured in `.mcp.json`) at phone + desktop sizes, light + dark, and attach them to the PR. A design PR without screenshots is not ready for review.
- Long sessions: keep a `STATE.md` in your worktree branch root — current milestone, what's done, what's next, any blockers. Update it at every milestone boundary so a fresh session (or a session resumed after a usage-limit stop) can continue exactly where you stopped.
