# CI checks

Run all of them locally with `npm run ci`.

| Check | Command | Enforces (docs/architecture/14-repo-structure-and-contracts.md) |
|---|---|---|
| Tests leave no temp folders | `node infra/ci/temp-guard.ts npm test` (also wraps `npm run test:novad`) | Runs the tests with `TMPDIR` set to a fresh folder of their own and fails if anything is left in it. Tests make temp folders with `tempDir()` from `tests/support/temp.ts`, which removes them after each test file, passed or failed; Go tests use `t.TempDir()`. The command runs in a process group of its own, so it is not in the terminal's foreground group: Ctrl-C reaches the guard, which passes it on to the command's group. Interrupted (Ctrl-C, SIGTERM, SIGHUP), it stops the run and removes its folder; at start it removes run folders whose guard is gone (checked by a lock socket in each folder, then the boot, PID namespace and pid). With `CI` set, new `nova-*` entries in the temp folder itself (outside `TMPDIR`) also fail |
| Import boundaries | `npm run check:boundaries` | Rule 1 (inward dependencies; core imports contracts only; only `core/hub/composition-root/` imports adapters or `packages/shared`) and rule 5 (no adapter→adapter, no service→service) |
| Generated contract types | `npm run check:contracts-gen` | Stack: schemas are the truth; the `.ts` next to each `contracts/**/*.schema.json` must match what `npm run contracts:gen` produces |
| Contract drift | `npm run check:contracts` | Rule 4: every contract's API is snapshotted in `contracts/api/`; a change without an updated snapshot and a version in `contracts/versions.json` fails. Barrel `index` modules carry no version, so they may hold re-exports only (`export * from`, `export { } from`, `export {}`); anything else in one fails |
| Contract semver | `npm run check:contracts-semver -- origin/main` | Rule 4: additive change → version up; removed/changed declaration line, a new required member in an interface or object type, or a new `abstract` member in a class → major bump + new ADR in `docs/adr/`; a module is removed only after it was deprecated on the base branch (see below) |

Changing a contract: edit it (for a schema: edit the `.schema.json`, then run
`npm run contracts:gen`), run `npm run contracts:api`, bump its entry in
`contracts/versions.json`, commit the snapshot with the change.

What counts as breaking: any removed or changed declaration line in the
snapshot, compared per block (moving a member from one interface or class to
another is a removal; reordering inside one block is not), any new
**required** member (no `?`) inside an `interface` or a `type X = {` object
type, at any depth, since every adapter implementing it stops compiling, and
any new non-optional `abstract` member in an existing class, since every
subclass must then implement it. Additive (minor bump): new exports, optional
members (`name?:`, `name?(`), JSDoc and comments (added, edited or removed),
concrete members added to a `class`.

Imports are compared as bindings, not lines: each top-level import is read as
(module, imported name, local name). A binding that is gone, points at another
module, or has another alias (`import { Actor as Source }`) is a breaking change,
since a declaration that reads the same can now mean another type. New bindings,
and the same bindings reordered, regrouped or reformatted, are not.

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

Every source file is scanned, `.d.ts` included; only `contracts/api/`
(generated snapshots) and `infra/ci/test/fixtures/` (this checker's planted
violations) are skipped, plus `node_modules`, `dist` and dot-directories.
`/// <reference path="..." />` and `/// <reference types="..." />` count as
imports. A dynamic `import()` or `require()` whose argument is not one plain
string literal (a template with `${}`, a concatenation, a variable) fails in
every restricted zone, since its target cannot be checked; a template literal
without substitutions counts as a plain string.
