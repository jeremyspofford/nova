# contracts/

The law every core module and adapter is built against: ports, schemas,
events, errors. No implementations. Nothing here imports anything outside
`contracts/`, and the package has no runtime dependencies.
Background: `docs/architecture/14-repo-structure-and-contracts.md`.

| Folder | What lives there |
|---|---|
| `schemas/` | JSON Schemas (draft 2020-12), the cross-language truth: service manifest, package manifest, skill manifest, memory record, journal entry, run, error wire form, and `common` (namespace, approval tier, provenance, permissions, service health, budget envelope). |
| `events/` | Event-bus envelope (the base, never publishable on its own), the core event types (`service.health-changed`, `agent.spawned`, `agent.status-changed`, `agent.parked`, `agent.handoff`, `agent.finished`, `memory.written`, `memory.deleted`, and the device events `device.pairing-claimed`, `device.paired`, `device.unpaired`, `device.presence-changed`, `device.health-changed`) as the `BaseEvent` union, and `known.ts`: the known types and the fail-closed lookup every event validator uses. |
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

A state machine in a schema is written as a discriminated object union: an
object with the shared `properties` plus a `oneOf` whose branches only narrow
them (fix a property with `const` or an `enum` subset, forbid one with
`false`, narrow a nested object's properties, require more). The branches
must exclude each other: they differ on a required property's values, or one
requires a property another forbids. The generator emits one TS union member
per branch, so the TS type rejects the same states the schema does
(`DeletionState` in `memory-record.schema.json` is the example). Independent
rules go in `allOf` as several `oneOf` groups, and the TS type is their
product (`Run` in `run.schema.json`: one group by status, one by kind).

A union of closed objects (a `oneOf` of `$ref`s to objects with
`additionalProperties: false`, like `MemoryRecord`) must name every property
of every member in every member, `false` where a member forbids it; `false`
generates `?: never`. TS checks excess properties loosely across a union, so
without it `{ ...live, deletion: deleted }` would typecheck as a tombstone.
The generator throws if a member leaves a property out.

An object that composes a base with `allOf: [{ "$ref": base }]` and
redeclares some of its properties replaces them (`Omit<Base, "type" |
"payload"> & { ... }`), so the envelope's open `payload` cannot widen an
event's closed one. A redeclared property must narrow the base one: the
same JSON type, values inside the base's enum and passing its pattern,
length and range, and not an object or array whose shape (properties,
closedness, items, length) the base constrains. It keeps the base's
required-ness. A `required` key next to `allOf` must be declared on the
object itself or already required by a member.

`if` / `then` / `else` are not supported: a TS type cannot follow a
conditional, so the schema would reject values its type accepts. Write the
rule as a union instead.

The generator also throws, rather than generate a type that says something
else than the schema, on:

- an `allOf` member with no `type` or `$ref` (a member that only adds
  `required` or a `const` would be missing from the type);
- `minItems` / `maxItems` in a union branch over a `$ref` base property
  (the referenced type is used as it is; an array with `minItems` and no
  `items` generates a non-empty tuple of `unknown`);
- `properties` / `required` / `additionalProperties` without `"type":
  "object"`, or `items` without `"type": "array"` (the schema would accept any
  other type, the type would be `unknown`);
- a plain `oneOf` / `anyOf` whose members can overlap: members must differ in
  JSON type, in their `const`/`enum` values, or (objects in the same file) on
  a required property's values / one requiring what the other forbids;
- `allOf` over a closed base (`additionalProperties: false`) that adds a
  property or requires one the base does not declare, and
  `additionalProperties: false` next to `allOf` (both reject every value).

A closed empty object generates `Record<string, never>` (`{}` would accept
any non-nullish value).

Manifests are validated at runtime by `packages/shared/src/manifest-validator.ts`
(it needs Ajv, so it cannot live here).

## Events fail closed

An event bus validates every event against its **type's own schema** and
refuses an event whose type has none; it never checks an event against the
envelope alone (the envelope's payload is open). `eventSchemaRef(type,
registered)` in `events/known.ts` is that lookup: a core type resolves to its
`BaseEvent` member schema, an extension type to the schema registered for it,
anything else to `undefined` (refuse). Publishers take `BaseEvent`, not
`EventEnvelope`. An adapter, service or package that emits its own event type
declares it in its manifest's `events` (`{ type, schema }`) and ships the
schema; the installer registers it, and it can never replace a core type.
ADR 0001 has the reasoning.

## Package trust and signatures

`package-manifest.schema.json` requires a `signature` on any package from the
Nova catalogue and on any package whose source claims `verified` or
`first-party` trust. That is a presence check only. Trust is **derived at
install time**: the installer verifies the signature against a key Nova holds
and sets the trust level from that result; a manifest's own `trust` claim is
never believed. The installer that enforces this is future Track B work and
does not exist yet. Unsigned packages from external sources (`community` /
`unverified`) are still accepted for now; whether stage-1 sources may install
unsigned at all is a pending owner decision.

## Error details

Details **fail closed**. Each error code names the detail keys it may carry
and the type of each (`ERROR_DETAIL_RULES` / `ERROR_DETAIL_KEYS` in
`errors/errors.ts`, e.g. `timeout` -> `timeoutMs`, `upstream-error` -> `cause:
{ service, status, summary }`, `unavailable` -> nothing). Every other key is
dropped, whatever it holds, when an error is built, when it is serialised
(`toWire()`) and when one is received (`fromWire()`); the constructors take
no free-form details at all. The wire schema says the same: a `oneOf` on
`code` allows each code only its own keys (a test keeps it in step with
`ERROR_DETAIL_RULES`), so another language's error is rejected the same way.
Identifier fields (`namespace`, `capability`, `cause.service`) must match the
schema's `Namespace` / `CapabilityId` / `Identifier` pattern, or they are
dropped. Adding a key is a contract change.

Why an allow-list: pattern redaction can never recognise every credential,
and it cannot recognise the owner's text at all, so it is not what keeps
details clean. It is still applied on top: allowed strings go through
`redactSecrets` and a length cap, and the typed fields (`info.namespace`,
`issues[].path`, `upstream.service`, `capability`) are read back from the
cleaned details. Messages are free text and only pattern-redacted
(`redactSecrets`: PEM/PGP keys, auth headers, `name=value` secrets including
JSON-escaped ones, credential query parameters (`key=`, OAuth `code=`, Firebase
`auth=`) and an opaque `code=` after a space, PINs, multi-word passwords after `:` or `=`, a secret word
followed by an opaque-looking value (`the token is 9f8e7d6c`), well-known token
prefixes, Telegram bot tokens, webhook URLs, URL passwords including ones with
`/` or `@`); every pattern is linear-time. `fromWire()` never throws on malformed input and maps an
unknown code to `NovaUpstreamError` with no details. Adapters must never put
credentials or content in an error message.

`sanitizeDetails` (generic: plain JSON, size caps, secret-looking keys such as
`apiKeys`, `pinCode`, `seedPhrase`, `webhookUrl`, `dsn` redacted, `__proto__`
/ `constructor` / `prototype` keys skipped) runs before the allow-list and is
exported for other structured logs.

## Ports and their first adapters

| Port | Contract suite | First adapter |
|---|---|---|
| `llm-provider.port` 1.1.0 (adds optional `attribution.project`) | `tests/contract/llm-provider/` (scripted OpenAI-compatible upstream in the test; a test-only reference client proves it passable) | `adapters/llm-litellm/`, **Track B's** (the LiteLLM gateway, #23). No LLM adapter exists yet; the hub runs with none and chat says so honestly. |
| `backup.port` 1.0.0 (status file: `schemas/backup-status` 1.0.0, read by novad's recovery page) | `tests/contract/backup/` (12 cases; it reads every byte of the repository for plain text and damages one file; broken variants prove it fails); a test-only reference repository proves it passable | `adapters/backup-restic/`, **Track B's**. No engine is wired yet: with `backup` set in the hub config, health says nothing is being backed up. |
| `seat-driver.port` 1.0.0 (wire shapes: `schemas/seat-drive` 1.0.0) | `tests/contract/seat-driver/` (a scripted machine; broken variants prove it fails) | `core/seats/relay.ts` (`SeatRelay`: the hub side of the novad channel; novad drives the CLI). |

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
