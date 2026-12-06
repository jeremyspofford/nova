# Architecture decision records

One file per decision: `NNNN-short-title.md` (e.g. `0001-memory-port-delete-guarantees.md`).

A breaking change to any contract in `contracts/` needs a major version bump in
`contracts/versions.json` **and** a new ADR here in the same PR. CI
(`infra/ci/contract-semver.ts`) fails the PR otherwise.

A new **required** member in a port interface or object type is breaking
(every adapter implementing it stops compiling); an optional one is not.

Removing a contract module respects the deprecation window, so it takes two
PRs, each with its own ADR:

1. **Deprecate**: a file-level block at the very top of the module, directly
   above its first exported declaration, plus a minor version bump:

   ```ts
   /**
    * @module
    * @deprecated Replaced by ports/search2.port, see docs/adr/0002-search2.md.
    */
   ```

   The ADR says what replaces the module and how long the window runs.
2. **Remove**, in a later PR after the window: delete the module and its
   version entry. CI refuses the removal unless the module is already
   deprecated on the base branch. Details: `infra/ci/README.md`.

Each ADR says: the context, the decision, what it breaks, and how adapters
move to the new version.
