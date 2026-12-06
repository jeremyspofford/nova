# core/memory

Nova's memory (#6, #18 in `docs/spec/13-build-vs-integrate-map-v3.md`). Implements
`contracts/ports/memory.port.ts`; the guarantees are documented there.

## Files are truth

Every memory is one Markdown file you can open, read, fix and take with you:

```
<memory root>/<namespace>/<yyyy>/<mm>/<id>.md      e.g. personal/2026/12/m-mibx3k2a-7f3c9e01d2.md
```

```markdown
---
id: m-mibx3k2a-7f3c9e01d2
title: "Beelink is the always-on hub"
tags: ["hardware", "hub"]
provenance: {"source":{"kind":"owner-edit","ref":"hub-api"},"createdAt":"2026-12-05T14:03:00Z","namespace":"personal","author":{"kind":"owner","id":"dev-owner"}}
---

The Beelink mini PC is the always-on hub.
```

- One `key: value` per line; a value starting with `"`, `[` or `{` is JSON, anything
  else is plain text (`tags: hub, hardware` works too). `id` and `provenance` are
  required. Other keys (e.g. Obsidian's `aliases`) are kept. The block is valid
  YAML, so Obsidian reads the same files. Parser: `frontmatter.ts`.
- Edit a file by hand and Nova picks it up on the next read/search/scan (change is
  detected by content hash). A file Nova cannot parse is reported by
  `POST /api/memory/scan`, is not served, and is never deleted.
- Removing a file by hand deletes that memory everywhere (indexes, tombstone).
- Moving a file by hand (say to another month folder) is a move: the record follows
  its id to the new path. Two files with one id are a duplicate: the second is
  reported and not served. `read`, `write` and `delete` of an id Nova has not seen
  yet look for `<id>.md` in the caller's folders, so no scan is needed first.
- `.md` files outside the layout are reported and not served. A symbolic link is
  reported and never followed.
- **Size limit:** one memory file is at most 1 MiB (`MAX_MEMORY_FILE_BYTES`,
  `maxFileBytes` option). A bigger write is refused; a bigger file on disk is
  reported and never read, so the catalog and every index hold at most that much
  per record.
- Problem reports (scan, logs) name the file and a reason (a line number, a schema
  path), never what the file says.

## Provenance through the hub API

`POST /api/memory` takes `namespace`, `body`, `title`, `tags`, `id` (update) and
`observedAt`; nothing else. The hub stamps the rest (`stampProvenance` in
`core/hub/server.ts`): `author` is the signed-in principal, `createdAt` is the hub's
clock, and `source` follows the principal (`owner-edit` for the owner, `capture` for
a device, `connector` for a service; ref `hub-api`). `observedAt` (when the fact was
true in the world) is the author's own claim and must not be in the future.
In-process writers (chat, agents) set their own provenance through the port.

## Next to the files

| Path | What |
|---|---|
| `.journal/<device>/<agent>/<project>/<yyyy-mm-dd>.jsonl` | Append-only journal, one `JournalEntry` per line. No content, ever (see below). |
| `.tombstones/<id>.json` | Deletion tombstones: id, namespace and deletion state only. A file for a tombstoned id that comes back (an old backup) stays hidden and is reported. |
| `.tmp/` | Temp files for atomic writes (write, fsync, rename). A failed write removes its temp file; `open()` empties the folder; a deletion removes any temp file for its id. |

## Deletion is checked, not assumed

`delete()` writes a tombstone (`deleting`, targets `store` and `index`) and from
that moment the record is not served. The `store` target confirms only after every
file for the id in its namespace folder is removed, wherever it sits, and no temp
file for it is left, checked by looking again. If that fails (a read-only folder, a
crash between the tombstone and the removal), the deletion stays `deleting`, the
hub's health says so, and the next `delete()` of that id or the next start carries
it on. `memory.deleted` is published once, when the state is `deleted`. A file that
comes back *after* a completed deletion (an old backup) stays hidden and is
reported; Nova does not delete it.

## The journal is history, not truth

A change is reported as failed only if it did not land. If the journal cannot be
appended to after a write or deletion has landed, the call still succeeds, the line
waits in memory in order, `health()` reports `degraded`, and every later call
retries it first. A restart while lines wait loses those lines (the files, which
are the truth, are unaffected).

## The journal holds no content

Per `docs/adr/0001-journal-holds-no-content.md` (owner ruling 2026-12-06), a journal
line records only *that* something happened and points at the memory; the memory's
content lives in its own file, which deletion removes. A line is:

```json
{"id":"j-...","shard":{...},"seq":3,"time":"...","namespace":"personal","sessionId":"hub-...",
 "role":"system","kind":"memory.written","ref":{"kind":"memory","id":"<id>","path":"personal/2026/12/<id>.md"}}
```

Kinds: `memory.written`, `memory.changed-on-disk`, `memory.unreadable` (with the
path), `memory.delete-requested`, `memory.removed-on-disk`, `memory.deleted` (id
only). There is no text field: the schema is closed and every string is a bounded
identifier, and the store validates each line before appending it. Never add a
title, tag, excerpt or body to a journal line; history of what a memory *said* is
not kept anywhere once it is deleted. Memory file names are the id, so the path
carries nothing the owner wrote.

## Indexes

All derived (`contracts/ports/memory-index.port.ts`), rebuilt from the files on every
start. `grep-index.ts` is the keyword index. With more than one index, search results
are merged by reciprocal rank fusion. Retrieval for context assembly is
`core/context/retrieve.ts`.
