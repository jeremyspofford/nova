# Nova

Nova is a personal AI hub. It takes a message from any device, decides who should handle it, and hands it to the right specialist agent, called a harness. The hub routes, remembers and enforces the rules. It never does the work itself.

This repo is a fresh build from the design docs. No code exists yet.

## Docs

- [Implementation spec](docs/implementation-spec.md): the source of truth.
- [Design overview](docs/design-overview.md): the short human version.
- [Spec audit, 18 Dec 2026](docs/audits/2026-12-18-spec-audit.md): findings and proposals, not decisions.
- [M-00 design note](docs/design/m-00-foundations.md): Proposed, awaiting the owner's approval.

## Status

Milestone M-00 (Foundations) has not started. No open question blocks it. The stack is Python with FastAPI on PostgreSQL with pgvector (D-21), and Claude is the first model provider (D-22). The build order is still Proposed and needs the owner to confirm it.
