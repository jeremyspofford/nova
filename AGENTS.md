# AGENTS.md — Nova repo rules for every AI agent working here

This file is read by Codex, Claude Code, Gemini/Antigravity, and any other agent opened in this repo. It is short on purpose. The detail lives in the docs it points to.

## Read first, in this order

1. `docs/spec/13-build-vs-integrate-map-v3.md` — the spec (v3.2). What Nova is, what is built vs integrated, every ruling.
2. `docs/architecture/14-repo-structure-and-contracts.md` — repo layout, ports & adapters, the five enforcement rules.
3. `docs/spec/15-development-plan-and-builder-prompts.md` — phases, milestones, who builds what, definition of done.
4. `docs/spec/10-nova-in-plain-words.md` — every feature in one plain line each. Use this language with the owner.

If these files are not in the repo yet, they are in the owner's builder packet (`nova-builder-packet/`) — Phase 0, item 1 copies them in before any other work.

## The non-negotiables

- **Spec is the contract.** If you believe part of it is wrong, raise it as a labelled decision item for the owner (plain-words explanation + concrete example, in the same message). Never silently deviate. Never answer an owner question on his behalf; "okay, sounds good" from anyone is not a ruling.
- **Core imports contracts only.** `core/` never imports a concrete adapter. Adapters live in `adapters/`, one per service, each implementing its port in `contracts/ports/`, each with a manifest, each passing its port's contract test suite. A port is never bent to fit a vendor.
- **Contracts land before features.** Interface first, then one adapter, then core use.
- **Continue autonomously.** Work milestone by milestone until the plan is done, you are genuinely blocked, or the owner says stop. Do not stop at each milestone to ask what is next. Do not ask the owner to approve routine work (see Standing Approvals in `docs/spec/16-builder-readiness.md`).
- **Design gates are hard.** Approved components only (design system in `packages/design-system/`). No design change merges without side-by-side screenshots (before/after, phone + desktop, light + dark) attached to the PR and reaching the owner. Real data in mockups, never placeholder content.
- **Report honestly.** Separate "merged" from "verified live". Never manufacture work, time, or progress. If something failed, say what failed and what remains.

## Roles

There are no pre-existing builder sessions. The owner starts ONE Claude session and ONE Codex session in this repo; those two sessions are the builders. Each builder generates and manages its OWN subagents (Claude Code subagents / Codex parallel agents) for parallel workstreams inside its track — subagents are created by the builder as needed, inherit these rules, work in their own worktrees, and report to their parent builder session. Nesting is capped: a subagent does not spawn its own subagents.

- **Claude session (Track A, primary builder)** — core: contracts, hub, memory, novad, console, background-agent runtime; and, since 2026-12-06 (owner), the LLM gateway and the restic backup adapter. Also performs the Integrator function for Track B PRs (reviews and merges them; implements nothing in that pass).
- **Codex session (Track B, second builder)** — adapters/integrations (except the LLM gateway and restic, now Track A), MCP gateway, Site Adapter factory, package manager. May review Track A PRs; its findings are triaged like any review, but its review is not a merge gate (see `docs/spec/19-operating-model-fix.md`).
- **Gemini (Reviewer)** — fresh chat per review, started by the owner when he wants one. Reviews only, never builds.
- **Merge gate (`docs/spec/19-operating-model-fix.md`, overrides older text):** a builder merges its OWN PR when CI is green, a fresh-context reviewer subagent it spawned (given only the spec sections, the structure doc and the diff) returns no blocking findings, and, for design PRs, screenshots are attached. Fix and re-review with a new reviewer until clean.
- Never ask the owner to relay anything to the other tool. File a GitHub issue labelled `cross-tool` and keep working.
- Never pause for stack depth or for another session. Update the stack after each merge and continue.

## Git rules

- Work in an isolated worktree/branch per milestone. PR per milestone. Merge under the gate above, with a merge commit (no squash) so stacked branches stay on a shared history.
- Update `STATE.md` at every merge. Report to the owner only merged PRs, audit-blocker issues filed against you, and genuine decision items.
- Never force-push main. Never delete a branch you did not create in this session.
- Commit messages say what changed and why, in plain words.
