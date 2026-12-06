# 19 — Operating model fix (owner, 2026-12-06)

Effective 2026-12-06. This overrides the Git rules and merge gate in `AGENTS.md`, `docs/spec/15-development-plan-and-builder-prompts.md` and `docs/spec/16-builder-readiness.md` wherever they conflict.

## Why

Under the old gate, a builder's PR could merge only after the other tool's session reviewed and merged it. In practice that meant eight stacked Track A PRs waiting on a Track B session that only acts when the owner prompts it. The owner became the relay between two tools. This fix removes that dependency.

## 1. Merge gate

A PR merges when all of these hold:

1. **CI is green.**
2. **A fresh-context reviewer subagent returns no blocking findings.** The builder spawns the reviewer itself. The reviewer gets ONLY:
   - the relevant spec sections,
   - the structure doc (`docs/architecture/14-repo-structure-and-contracts.md`),
   - the PR diff.

   It never gets the builder's reasoning or the conversation.
3. **Design PRs only:** screenshot evidence is attached (phone + desktop, light + dark, before/after).

If the reviewer finds blocking issues, the builder fixes them and spawns a NEW reviewer with fresh context. The loop repeats until a review comes back clean. Then the builder merges its own PR.

Codex review is not required to merge. A Codex or Gemini review that does arrive is still evidence: its findings are triaged like any other review.

## 2. No relaying through the owner

Never ask the owner to prompt Codex or relay anything to Codex. When a builder needs the other tool, it files a GitHub issue labelled `cross-tool` with full context, then keeps working on unblocked work. Asking the owner to relay is a process violation.

## 3. No pausing

Never pause because a stack is deep or because another session has not acted. After each merge, bring the rest of the stack up to date and continue.

**How to update a stack (no force-push):**

1. Merge PRs with a merge commit, not a squash, so stacked branches keep a shared history.
2. Merge the new main into the next branch.
3. Retarget that branch's PR to main.

## 4. Reporting

- Update `STATE.md` at every merge.
- Report to the owner only these:
  - merged PRs,
  - audit-blocker issues filed against the builder,
  - genuine decision items.

## What does not change

- Never force-push main.
- Never paste a secret.
- Never answer an owner decision item yourself.
- The "Always ask" list in `docs/spec/16-builder-readiness.md` still applies.
- The design gates are unchanged.
- The Integrator function for the other track's PRs still exists: review and merge them, implementing nothing in that pass.
