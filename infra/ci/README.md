# CI checks

Run all of them locally with `npm run ci`.

| Check | Command | Enforces (docs/architecture/14-repo-structure-and-contracts.md) |
|---|---|---|
| Import boundaries | `npm run check:boundaries` | Rule 1 (inward dependencies; only `core/hub/composition-root/` imports adapters) and rule 5 (no adapter→adapter, no service→service) |
| Contract drift | `npm run check:contracts` | Rule 4: every contract's API is snapshotted in `contracts/api/`; a change without an updated snapshot and a version in `contracts/versions.json` fails |
| Contract semver | `npm run check:contracts-semver -- origin/main` | Rule 4: additive change → version up; removed/changed line → major bump + new ADR in `docs/adr/` |

Changing a contract: edit it, run `npm run contracts:api`, bump its entry in
`contracts/versions.json`, commit the snapshot with the change.

Import zones (from file path): `contracts/` imports nothing internal;
`core/` → contracts, core, `packages/shared`; `core/hub/composition-root/` →
also adapters; `adapters/<x>/`, `services/<x>/`, `packages/<x>/` → contracts,
`packages/shared`, themselves; `apps/<x>/` → also `packages/*`; `tests/`,
`tools/`, `infra/` are unrestricted (contract suites import adapters).
