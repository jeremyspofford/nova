# Architecture decision records

One file per decision: `NNNN-short-title.md` (e.g. `0001-memory-port-delete-guarantees.md`).

A breaking change to any contract in `contracts/` needs a major version bump in
`contracts/versions.json` **and** a new ADR here in the same PR. CI
(`infra/ci/contract-semver.ts`) fails the PR otherwise.

Each ADR says: the context, the decision, what it breaks, and how adapters
move to the new version.
