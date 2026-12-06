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
- `.md` files outside the layout are reported and not served.

## Next to the files

| Path | What |
|---|---|
| `.journal/<device>/<agent>/<project>/<yyyy-mm-dd>.jsonl` | Append-only journal, one `JournalEntry` per line. No content, ever (see below). |
| `.tombstones/<id>.json` | Deletion tombstones: id, namespace and deletion state only. A file for a tombstoned id that comes back (an old backup) stays hidden and is reported. |
| `.tmp/` | Temp files for atomic writes (write, fsync, rename). |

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
