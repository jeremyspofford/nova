# CLAUDE.md

Rules for any Claude session working in this repo.

## Source of truth

- `docs/implementation-spec.md` is the source of truth.
- `docs/design-overview.md` is the short human version.
- Keep both in sync when a decision changes. Update the spec first, then the overview, then the code.
- `docs/design-session-handoff.md` says where the design stands and how a new design chat picks it up. Keep it current when a scope closes.

## Rules

- Never break a hard rule (HR-nn).
- Reference component (C-nn), decision (D-nn) and milestone (M-nn) IDs in commits and pull requests.
- Anything marked Proposed needs the owner's approval before you rely on it.
- Do not start a milestone while a question that blocks it is open.
- Do not resolve an open question (Q-nn) by assumption. Ask the owner.
- The `legacy` branch is not a reference for the new design. Do not read it, copy from it or cite it.
- Ask before deleting, pushing to the default branch, or spending money.
- No em dashes in docs or commit messages.
