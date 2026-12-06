# ADR 0001: The journal holds no content

- Status: accepted
- Date: 2026-12-06
- Decided by: Jeremy (owner), in his words: "Journal holds no text"
- Contract: `contracts/schemas/journal-entry.schema.json` (`schemas/journal-entry` 1.0.0)

## Context

The spec asks for two things that pull against each other:

- The journal (#18 in `docs/spec/13-build-vs-integrate-map-v3.md`) is
  append-only: a line is never edited or removed in place.
- Deletion is real: when the owner deletes something it is gone, from the
  files, the indexes and the backups, not just hidden.

The first draft of the journal entry carried the message text in a `content`
field. With that shape, anything the owner ever typed would live forever in an
append-only file, and in every backup of it, whatever he later deleted.

The example that settled it: the owner types a bank PIN into a message by
mistake and deletes the message. The PIN must not survive in the journal or in
any backup of the journal.

## Decision

The journal stays strictly append-only, and it never holds content.

- A journal line records *that* something happened: an event `kind` (a
  dotted identifier such as `message.appended` or `memory.written`), the time,
  session, namespace, shard and seq, and optionally the run and the entry it
  corrects.
- A line points to where the content lives through an optional `ref`:
  `{ kind: "message" | "memory" | "run", id, path? }`.
- The content (message text, memory body) lives in its own file. Real deletion
  removes that file.
- The schema makes this mechanical, not a convention: `content` is gone, every
  object is `additionalProperties: false`, and every string is a bounded
  identifier (`kind` is a dotted lower-case pattern of at most 64 characters;
  ids and session ids are `[A-Za-z0-9_-]`; `ref.path` is a strict relative path
  of at most 256 characters with no spaces). A writer cannot put free text in a
  line, and a validator that runs before every append refuses a line that
  tries.

## Consequences

- Every message gets its own content file; the journal line for it carries a
  `ref` to that file.
- Deleting a message or a memory deletes its file. The journal keeps a
  content-free trace: what happened, when, in which session and namespace, and
  the id of the thing (a later line records the deletion itself).
- Hub ingest reads content through `ref`, not from the journal. A `ref` whose
  file is gone means the content was deleted; ingest skips it.
- Backups of the journal can be kept indefinitely without holding anything the
  owner deleted.
- What stays behind after deletion is identifiers: ids, the event kinds and,
  when a writer includes it, the content file's relative path. A path is a name
  the owner or agent chose, so a writer that names files after their content
  would leak through it; writers name content files by id or by a slug the
  owner chose for the memory, and `ref.path` is optional.
- Breaking for any writer of the draft shape: `content` is removed and `kind`
  is required. The module was new and unreleased (not on `main`), so it stays
  at 1.0.0. Writers move by replacing `content: "<event> <details>"` with
  `kind: "<event>"` plus a `ref` to the content's own file.

## Alternatives rejected

- **Rewrite journal lines in place on delete** (redact the text, or drop the
  line). This breaks append-only, breaks seq/gap checks and any hash chain or
  replication built on them, and does nothing for backups already taken.
- **Keep text in the journal and accept it.** Deletion would then be a lie:
  the PIN would remain in the journal and in every backup of it.
- **Encrypt journal text with a per-message key and destroy the key on
  delete** (crypto-shredding). Workable, but it adds key management to every
  journal reader and writer for no benefit over keeping content in its own
  deletable file.

## The actor of a deletion

Added 2026-12-06 (PR #7 review 2). `schemas/journal-entry` 1.1.0 adds an
optional `actor` field (`JournalActor`: a closed object `{ kind, id }`, the
id an identifier). The chat store writes it on `message.deleted`, so the
journal records who deleted a message by kind and id, and still no content.
The rule above is unchanged: `actor` is an identifier, never free text, and
an actor id that does not fit is refused before anything is removed. The
Contract line at the top names 1.0.0, the version this decision was taken
on; 1.1.0 is additive.

## Applies to events too

Added 2026-12-06 (PR #2 review). The event log is append-only like the
journal and is kept and backed up the same way, so the same rule holds for
every event payload in `contracts/events/`: identifiers, never the owner's
text.

- `memory.written` / `memory.deleted` carry the record id only (no body,
  title, path or provenance).
- `agent.spawned` carries the run id, not the goal; `agent.finished` carries
  the run id, status and spend, not the summary, and for a failed run only the
  error `code` and `retryable` flag, not its message or details. The goal,
  summary and full error live in the run record (`schemas/run`), which is
  deleted with the run.
- `service.health-changed` carries the service id, the previous and current
  status, and optionally a bounded list of capability ids; never the health
  check's message, which is free text that can quote a failing request.
- The envelope's `id`, `correlationId`, `causationId` and `source.id` are
  identifier-patterned, so no free text rides in the envelope either.
- Every payload is closed (`additionalProperties: false`), and the schema
  rejects an extra field.

### Unknown event types fail closed

Added 2026-12-06 (PR #2 review 4). **The bus refuses any event whose type
has no registered payload schema.** The envelope (`EventEnvelope`) is only
the base every event composes: its payload is an open object, so an event
checked against the envelope alone could carry anything (a
`message.appended` with `payload: { text: "my PIN is 1234" }` passes it).
No event is ever envelope-checked only.

- Event types come from two places. Core types are the `BaseEvent` union in
  `contracts/events/base-events.schema.json`. An extension type (an
  adapter's, a service's or a package's own event) is declared in its
  manifest's optional `events` list (`{ type, schema }`, `EventDeclaration`
  in `schemas/common`), where `schema` is the path of the event's JSON
  Schema inside the package. The installer registers that schema with the
  bus's event validator at install; an undeclared type has nothing
  registered and is refused. An extension schema must compose the envelope
  and close its payload (identifiers, never text), like the core ones.
- Registration can add types, never replace a core one, and a type is
  registered once (a second package declaring it is refused at install).
- The rule is in the contracts in testable form: `contracts/events/known.ts`
  exports `KNOWN_EVENT_TYPES` and `KNOWN_EVENT_SCHEMA_REFS` (derived from the
  generated `BaseEvent` schema), `isKnownEventType` and
  `eventSchemaRef(type, registered)`, which returns the schema to validate
  against or `undefined`, meaning refuse. `tests/schemas/schemas.test.ts`
  holds the reference behaviour a bus suite repeats.
- Publishers take `BaseEvent` (the union of known types), not
  `EventEnvelope`: a raw envelope does not typecheck as a `BaseEvent`
  because its `type` is any string.

The generated TS type of each event is only a help to the author:
TypeScript's excess-property check catches an extra field in an object
literal written inline where the type is expected, and nothing else (a
payload built in a variable first, spread from another object, cast, or
coming from JavaScript or another language passes the type check). **The
enforcement is the schema validator at the bus**: it looks the event's
schema up with `eventSchemaRef`, refuses the event when there is none, and
otherwise validates the whole event against that schema and refuses what
fails. That validator is not in this branch: it is
`packages/shared/src/event-validator.ts` with the in-process bus
(`core/hub/event-bus.ts`, which takes it as a required constructor argument)
in the hub-skeleton branch (PR #4), which must implement exactly this rule.
Until that lands nothing enforces this section at runtime.
