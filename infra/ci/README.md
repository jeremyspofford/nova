# CI checks

Run all of them locally with `npm run ci`.

| Check | Command | Enforces (docs/architecture/14-repo-structure-and-contracts.md) |
|---|---|---|
| Import boundaries | `npm run check:boundaries` | Rule 1 (inward dependencies; core imports contracts only; only `core/hub/composition-root/` imports adapters or `packages/shared`) and rule 5 (no adapter→adapter, no service→service) |
| Generated contract types | `npm run check:contracts-gen` | Stack: schemas are the truth; the `.ts` next to each `contracts/**/*.schema.json` must match what `npm run contracts:gen` produces |
| Contract drift | `npm run check:contracts` | Rule 4: every contract's API is snapshotted in `contracts/api/`; a change without an updated snapshot and a version in `contracts/versions.json` fails |
| Contract semver | `npm run check:contracts-semver -- origin/main` | Rule 4: additive change → version up; removed/changed line, or a new required member in an interface or object type → major bump + new ADR in `docs/adr/`; a module is removed only after it was deprecated on the base branch (see below) |

Changing a contract: edit it (for a schema: edit the `.schema.json`, then run
`npm run contracts:gen`), run `npm run contracts:api`, bump its entry in
`contracts/versions.json`, commit the snapshot with the change.

What counts as breaking: any removed or changed line in the snapshot, and any
new **required** member (no `?`) inside an `interface` or a `type X = {` object
type, at any depth, since every adapter implementing it stops compiling.
Additive (minor bump): new exports, optional members (`name?:`, `name?(`),
JSDoc and comments, members added to a `class`.

Removing a contract module takes two PRs (the deprecation window of rule 4):

1. **Deprecate.** Put this block at the very top of the module, directly above
   its first exported declaration, then run `npm run contracts:api`, bump the
   module's version minor, and add an ADR saying what replaces it:

   ```ts
   /**
    * @module
    * @deprecated Replaced by ports/search2.port, see docs/adr/0002-search2.md.
    */
   ```

   Check that `contracts/api/<module>.d.ts` now starts with that block. TypeScript
   keeps it in the emitted declarations, except when the first statement under it
   is not part of the declarations (e.g. a non-exported `const`); then move it
   above an exported declaration. `@module` is required: a `@deprecated` alone
   marks only the first declaration.
2. **Remove**, in a later PR, once the deprecation is merged and adapters have
   moved: delete the module and its `contracts/versions.json` entry, add an ADR.
   CI refuses to remove a module whose snapshot on the base branch is not
   deprecated.

Import zones (from file path): `contracts/` imports nothing internal;
`core/` → contracts and core only; `core/hub/composition-root/` → also
`packages/shared`, adapters and services (it is the one wiring place, and wires the in-process Service Manager); `adapters/<x>/`, `services/<x>/`, `packages/<x>/` → contracts,
`packages/shared`, themselves; `apps/<x>/` → also `packages/*`; `tests/`,
`tools/`, `infra/` are unrestricted (contract suites import adapters).
