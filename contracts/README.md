# contracts/

The law every core module and adapter is built against: ports, schemas,
events, errors. No implementations. Nothing here imports anything outside
`contracts/`, and the package has no runtime dependencies.
Background: `docs/architecture/14-repo-structure-and-contracts.md`.

| Folder | What lives there |
|---|---|
| `schemas/` | JSON Schemas (draft 2020-12), the cross-language truth: service manifest, package manifest, skill manifest, memory record, journal entry, run, error wire form, and `common` (namespace, approval tier, provenance, permissions, service health, budget envelope). |
| `events/` | Event-bus envelope and the first event types (`service.health-changed`, `agent.spawned`, `agent.finished`, `memory.written`, `memory.deleted`), also as schemas. |
| `errors/` | The error taxonomy every port returns instead of vendor errors (`NovaTimeoutError`, `NovaUpstreamError`, ...) and `Result<T>`. |
| `ports/` | One file per capability interface. `primitives.ts` re-exports what every port uses. Ports are added one at a time, right before their first adapter. |
| `api/` | Committed API snapshots (generated, do not edit). |
| `versions.json` | Semver of every module. |

## Schemas and generated types

Each `<name>.schema.json` has a generated `<name>.ts` next to it with the
TypeScript types and the schema itself as a `<name>Schema` constant. Never edit
the `.ts`; edit the schema and run:

```sh
npm run contracts:gen   # regenerate the .ts files
npm run contracts:api   # refresh the API snapshots
```

then bump the module in `versions.json`. CI fails if the generated files or the
snapshots are out of date (`npm run check:contracts-gen`, `npm run check:contracts`).

The generator (`infra/ci/contracts-gen.ts`) understands a deliberate subset of
JSON Schema and fails on anything else. Every schema a `$ref` points at needs a
`title`; the title is the type name. Shared shapes go in `common.schema.json`.

Manifests are validated at runtime by `packages/shared/src/manifest-validator.ts`
(it needs Ajv, so it cannot live here).

## Adding a port

A port lands right before its first adapter, never earlier (doc 14, "Build order").

1. **Interface** — `contracts/ports/<port>.port.ts`. Every method returns
   `Promise<Result<T>>`, and every port has `health(): Promise<ServiceHealth>`.
   Import primitives from `./primitives.ts`. Data shapes that cross a process
   boundary get a schema in `contracts/schemas/` first, then are imported from
   the generated `.ts`. Errors are the taxonomy in `contracts/errors/` only.
   Optional capabilities are named `<port>.<capability>`; an implementation
   that lacks one returns `NovaNotSupportedError` and says so in its manifest.
2. **Contract suite** — `tests/contract/<port>/`: one suite of identical
   cases (inputs, result shapes, error codes) that every adapter for the port
   must pass. The suite is the swap guarantee; write it with the interface.
3. **Version** — add `"ports/<port>.port": "1.0.0"` to `versions.json`.
4. **Snapshot** — `npm run contracts:api`, commit `contracts/api/ports/<port>.port.d.ts`.
5. **First adapter** — `adapters/<port>-<service>/` with a `manifest.yaml`
   that validates against `schemas/service-manifest.schema.json` and declares
   `implements: [{ port: "<port>", contractVersion: "1.0.0" }]`.

Changing a port later: an additive change bumps minor; removing or changing
anything is a major bump plus an ADR in `docs/adr/` (`npm run check:contracts-semver`).
A port is never bent to fit a vendor.
