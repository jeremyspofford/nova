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

- The frontmatter is YAML 1.2 (core schema), read with the `yaml` package, so
  **Obsidian can edit properties**: its Properties panel rewrites the block in
  block style (`tags:` with `- hub` items, nested maps, quoted or plain strings)
  and the memory stays the same memory. Nova writes its own keys one per line as
  JSON values (valid YAML). `id` and `provenance` are required; `id`, `title` and
  tags are text (`title: 2026` is the text "2026"; `tags: hub, hardware` works too);
  a timestamp stays the text it is. Other keys (e.g. Obsidian's `aliases`,
  `cssclasses`) are kept with their values when Nova rewrites the file (written
  back as YAML; comments and layout in the block are not kept). Refused as a
  problem, never a crash or a hang: YAML tags (`!!binary`, `!!str`, `!x`),
  duplicate keys, keys that are not text, more than 16 alias expansions (an alias
  bomb), nesting deeper than 32, a block larger than 64 KiB (the body has its own
  limit, below), more than 1,000 top-level properties, more than 10,000 values.
  The limits are checked on the text before it is parsed (size, properties) and
  while it is (values), and duplicate keys are found in linear time, so a hostile
  file costs milliseconds, never the hub's attention for minutes; a scan also lets
  other requests (`/health`) run between files. The block ends at the next line
  `---` **at column 0**: an indented `---` is inside a value (a multi-line
  property), so a property Nova writes back reads back the same. Parser:
  `frontmatter.ts`.
- Edit a file by hand and Nova picks it up on the next read/search/scan (change is
  detected by content hash). A file Nova cannot parse is reported by
  `POST /api/memory/scan`, is not served, and is never deleted, unless it is a
  memory's file and you delete that memory (below).
- Nova writes new memories in the layout above, but **a memory is the `id` in a
  file's frontmatter, not the file's name**: any `.md` file inside its namespace's
  folder, at any depth, under any name. Its namespace is the one its `provenance`
  names (a child namespace's folder, `taxes/2026/`, lies inside its parent's, so the
  folder alone cannot say). A file outside that namespace's folder is reported to
  any caller whose namespaces hold both that folder and the record's namespace
  only, not served, and never deleted; nobody whose namespaces do not include the
  record's own can read or delete it through the misplaced file.
- Moving or renaming by hand is never a deletion while a file holding the memory's
  id is left anywhere under the memory root: Obsidian's inline-title rename
  (`<id>.md` to `Dell tailnet.md`), `personal/archive/`, a year folder renamed to
  `2026-old`, ... The record follows it (one inside its namespace's folder first),
  and an update writes it where it now sits. Two files with one id are a duplicate:
  the second is reported and not served. `read`, `write` and `delete` of an id Nova
  has not seen yet look for a file holding it in the caller's folders, so no scan
  is needed first. Nova remembers which id each file holds by its inode, size and
  modified time (which a rename keeps), so it reads only files it has not seen.
- A file named `<id>.<anything>.md` that holds that id is a **copy** (a backup, a
  Syncthing conflict copy), never the memory: it is kept as it is and reported.
  A file's name alone never makes it a memory's: a plain note named `dell.md`
  (no frontmatter) is a note, and a memory you renamed to `dell.setup notes.md`
  is that memory, not a copy of `dell`.
- **Ids are per namespace.** A memory is (namespace, id): `pin` in `personal` and
  `pin` in `work` are two independent memories, with two files, two tombstones
  and two index entries. Deleting one never touches the other, and a caller of
  one namespace never sees anything of the other (its file name, a duplicate
  report). When a caller reaches both and asks for `pin` by id alone, `read`
  and `delete` answer 409 `conflict` and change nothing; name the namespace
  (`GET|DELETE /api/memory/pin?namespace=work`, `{ namespace }` through the
  port: exactly that namespace, not those below it). A duplicate is two files
  with one id *in one namespace*.
- Removing a file by hand (or renaming it to a copy's name, e.g. `<id>.backup.md`,
  so no file holds the memory) deletes that memory from Nova (indexes, tombstone)
  and **removes no file**: a copy you kept stays yours. Because nobody asked for
  that deletion, it is not final: when a file holding the id appears again (renamed
  back, an editor that removes and rewrites a file, a sync tool that deletes before
  it creates), the memory comes back (journal `memory.restored-on-disk`, event
  `memory.written`). A delete you or an agent ask for is final (see below), and
  asking to delete a memory whose file you removed by hand is such a delete: it
  removes the copies the hand removal left you. That holds across restarts: a
  memory the journal knows whose files are gone when Nova starts (removed while
  the hub was down) is removed from Nova the same way, as if it had seen the file
  go; and a delete of an id Nova serves nothing of still looks for what it left
  in the caller's namespaces (a copy holding its id and namespace, or a
  `<id>.sync-conflict-*.md` that holds no other memory) and removes it, answering
  `deleted`. It answers not found only when nothing is left.
- A memory's file whose frontmatter you break by hand (it no longer parses, it is
  over the size limit, its `id` is removed or not a valid id, or the frontmatter
  is gone) is still that memory's file, also after a restart and also when you
  renamed it as well: reported by `scan`, not served, never taken for a deletion,
  and removed by a delete of that memory. Fix it and the memory is served again.
  Nova knows it by the link it keeps in `.links/` (the file's path and its
  identity on disk, which a rename keeps), and a broken file whose `id:` line
  still names a memory Nova knows in that folder's namespace is that memory's
  file too. A file Nova never linked is not a memory's because of its name or
  place: a plain note (no frontmatter) at `personal/2026/12/standup.md` is a
  note, and `delete("standup")` answers not found and leaves it; a broken file
  you named `dell.md` yourself is a note until it parses.
- When Nova starts, a memory whose file is gone is not treated as removed while
  a file in its namespace's folder has frontmatter Nova cannot parse (it may be
  that memory's file, renamed and broken while the hub was down): the memory is
  not served, `scan` reports it (on the namespace folder) next to the broken
  file, and it is settled on a later scan once that file parses (the memory is
  back) or is gone (the memory was removed on disk).
- `.md` files that hold no memory id (notes) are reported and not served (by
  count in the logs; only `scan` names them). Symbolic links are never followed at any depth: a linked
  namespace, year or month folder, or a linked file, is reported by `scan` and
  nothing behind it is served, written or deleted.
- `search` and `scan` are reserved: they are route words of the hub API
  (`/api/memory/search`, `/api/memory/scan`), so no memory may use them as its id. A
  file named `search.md` is reported.
- Bodies are stored with `\n` line endings; a body written with `\r\n` comes back
  with `\n`, from `write` and from `read` alike.
- **Size limit:** one memory file is at most 1 MiB (`MAX_MEMORY_FILE_BYTES`,
  `maxFileBytes` option). A bigger write is refused; a bigger file on disk is
  reported and never read, so the catalog and every index hold at most that much
  per record.
- Problem reports (scan, logs) name the file and a reason (a line number, a schema
  path, a YAML error code), never what the file says.
- **Who is told about a file.** `scan` lists a file only to a caller whose
  namespaces hold the folder it is in and, when its frontmatter names a namespace
  (or it is a known memory's file), that namespace too: a personal memory filed in
  `work/` is reported only to a caller who sees both. Files in no namespace's
  folder (at the memory root, or in a top folder whose name is not a namespace,
  e.g. `My Stuff/`) are reported only to the owner's scan (the hub sets
  `owner` from the signed-in principal).
- **`read` and `write` errors carry the memory's id and an error code, never a
  path or a file name**: "the file for memory `<id>` has a problem" (`scan` says
  which file and why), "cannot be read right now (EACCES)".
- **Logs and errors carry error codes only.** When a file operation fails (a
  read-only folder, a full disk), the log line and the error a caller gets say
  `EACCES` or `ENOSPC`, never the system's message: that message names the
  absolute path, and a file or folder name you typed (`Banking/Chase PIN 4321.md`)
  must not reach the hub's log.

## A folder Nova cannot read is not an empty folder

Only "no such file" (ENOENT) means a memory file is gone. If a folder or file exists
but cannot be read (wrong permissions, a disk error), Nova:

- does not serve the memories in it (`read` answers 503 `unavailable`, `list` and
  `search` leave them out),
- reports it in `POST /api/memory/scan` and as `degraded` in `/health`,
- never treats them as deleted (no tombstone, no `memory.deleted`), and serves them
  again as soon as the folder can be read,
- keeps a deletion of a memory in such a folder in state `deleting` (store pending)
  until it can see the file is gone; the next `delete` or the next start retries.

If `.tombstones/` itself cannot be read, the store does not start: starting without it
could serve memories that were deleted. One tombstone that cannot be read keeps the
memory it names hidden and is reported.

## Updates

An update (`POST /api/memory` with `id`, or `write` with `id` through the port):

- **keeps the memory's provenance** (source, createdAt, author, ...): it says where the
  memory came from, which an edit does not change. The edit is recorded on the record
  as `lastEdit: { at, author, source, fields }`, the latest one only; `fields`
  names what the edit changed (`body`, `title`, `tags`, `observedAt`), so a changed
  `observedAt` is the editor's claim, not the original author's. An edit made by hand in
  the file is not attributed (Nova cannot know who); `updatedAt` still moves.
  `updatedAt` is the write's own clock reading (Nova sets the file's modified time to
  it) and is never before `provenance.createdAt`.
- **is refused while the file has a problem**: if the file cannot be parsed (say a
  hand edit broke its frontmatter), an update answers 409 `conflict` and writes
  nothing, because it could not keep the provenance or the extra frontmatter keys
  it cannot read. Fix the file by hand first.
- **merges**: `title`, `tags` and `observedAt` left out are kept. Through the API,
  `null` clears one; through the port, `clear: ["title", "tags", "observedAt"]`. A
  given `observedAt` replaces the old one. The body is always replaced.
- **can be guarded**: pass `expectedContentSha256` (the `contentSha256` you read). If
  the file changed since (say the owner edited it in Obsidian), nothing is written and
  the answer is 409 `conflict`; read again and retry.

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
| `.journal/<device>/<agent>/<project>/<yyyy-mm-dd>.jsonl` | Append-only journal, one `JournalEntry` per line. No content, ever (see below), and no name you typed: a line's `ref.path` is written only when the file sits exactly where Nova writes (`<namespace>/<yyyy>/<mm>/<id>.md`); a file you moved or renamed by hand is journaled by id alone. |
| `.tombstones/<key>.json` | Deletion tombstones: id, namespace and deletion state only. `<key>` is `<id>@<namespace>` with `/` in the namespace written as `.` (`pin@personal.json`, `pin@client.acme.json`; neither part can hold `@` or `.`). A file for a memory whose deletion was asked for that comes back (an old backup) stays hidden and is reported; one whose file was only removed by hand comes back with its file. |
| `.deleting/<key>.json` | While a delete you or an agent asked for is unfinished: the paths Nova knew for the memory when it was asked (paths only, no content). Removed when the deletion's `store` target confirms. One that cannot be read stops `open()`. |
| `.links/<key>.json` | Which files are the memory's: each one's path and its identity on disk (device, inode, birth time), so a file you renamed and broke is still known as the memory's after a restart. No content, but a path can be a name you typed (`personal/My bank pin.md`), so it never reaches the journal or the logs. Written atomically when a memory's file is written, moved or renamed; removed when the memory is deleted (a delete you asked for, or a file you removed by hand), like `.deleting/`. A `.links/` that cannot be read stops `open()`; one link file that cannot be read is reported to the owner's `scan`, and until it is fixed no memory is taken for removed at start. |
| `.tmp/<key>.<random>.tmp` | Temp files for atomic writes (write, fsync, rename), named by the memory's key, never by its file's name (which can be one you typed). A failed write removes its temp file; `open()` empties the folder; a deletion removes any temp file for its key. |

## Deletion is checked, not assumed

This section is about a delete you or an agent ask for (`delete()`, `DELETE
/api/memory/<id>`). A memory whose file you removed by hand removes nothing more
(see above).

`delete()` writes a tombstone (`deleting`, targets `store` and `index`) and from
that moment the record is not served. The `store` target confirms only after every
file of the memory is removed, no folder in its namespace was unreadable, and no
temp file for it is left, checked by looking again. A file is the memory's, and
removed, when:

1. its frontmatter holds the memory's id **and** its provenance names the
   memory's namespace, wherever it sits and whatever its name (`<id>.md`, a file
   you renamed, a copy such as `<id>.orig.md`); or
2. it is a file Nova had linked to the memory (`.links/`: a file it wrote or
   read as this memory, found by its path or, renamed since, by its identity on
   disk), even if its frontmatter broke since (no longer parses, over 1 MiB, id
   removed, frontmatter gone), also after a restart; or a broken file whose
   `id:` line names the memory, inside its namespace's folder. Paths linked when
   the delete was asked for are kept in `.deleting/`, so a restart during the
   deletion still knows them. A linked path that now holds another memory is
   left alone; or
3. it is a Syncthing conflict copy, `<id>.sync-conflict-<date>-<time>-<device>.md`,
   inside the namespace's own folder (not inside a child namespace's folder:
   deleting `personal`'s `pin` never touches `personal/taxes/`), that holds no
   other memory, even one that
   cannot be parsed at all. Syncthing names a conflict copy after the file it
   copies, so such a file plausibly holds the memory's content; keeping it would
   keep what you deleted. The safe side is to remove it. (One that holds another
   memory's valid id, or this id in another namespace, is kept.)

Nothing else is removed. A plain note named `<id>.md` with no frontmatter, a
`<id>.backup.md` that does not hold the memory, another memory whose file name
starts with the id, the same id in another namespace (`pin` in `work` when
`personal`'s `pin` is deleted): all stay as they are. A finished deletion of `pin`
in one namespace does not stand in the way of a later delete of `pin` in another:
a caller who reaches both deletes (and reads) the live one. If that fails (a read-only folder, a
crash between the tombstone and the removal), the deletion stays `deleting`, the
hub's health says so, and the next `delete()` of that id or the next start carries
it on. `memory.deleted` is published once, when the state is `deleted`. A file that
comes back *after* a completed deletion (an old backup) stays hidden and is
reported; Nova does not delete it.

### What Nova does not delete: dot-folders

Nova never looks inside folders whose name starts with `.`, and that includes
deletion. Tools that keep their own copies there keep them after Nova deletes a
memory:

- **Obsidian** moves deleted files to `.trash/` in the vault by default. In
  Obsidian, Settings > Files and links > "Deleted files": choose "Permanently delete"
  (or the system trash, and empty it), and empty `.trash/` once if it already holds
  memory files.
- **Syncthing** file versioning keeps old versions in `.stversions/`. Turn
  versioning off for the memory folder, or empty `.stversions/` after deleting
  something that must be gone.
- Anything else you point at the memory folder that keeps copies (backups, other
  sync tools) is outside Nova's reach the same way.

So: if a deletion must be complete, check those folders; Nova cannot.

### Known limitation: a name you chose outlives the memory

Ids Nova generates (`m-<time>-<random>`) say nothing. But a memory file you make by
hand has the id you give it (`id: pin-for-bank` in `personal/notes/pin-for-bank.md`). After the memory is deleted, that name stays in places that are
kept on purpose: `.tombstones/pin-for-bank@personal.json` (which keeps a restored file
hidden), journal lines (`ref.id`, and `ref.path` while the file existed), and the
`memory.written` / `memory.deleted` events. ADR 0001 says it: what stays behind
after deletion is identifiers, and "a path is a name the owner or agent chose, so a
writer that names files after their content would leak through it". Storing a keyed
hash instead of a hand-chosen id there is not done yet. Until it is: **do not put
anything secret in a memory's file name.**

## The journal is history, not truth

A change is reported as failed only if it did not land. If the journal cannot be
appended to after a write or deletion has landed, the call still succeeds, the line
waits in memory in order, `health()` reports `degraded`, and every later call
retries it first. A restart while lines wait loses those lines (the files, which
are the truth, are unaffected). A line torn by a crash or a full disk is left as it
is, and the next line always starts on a fresh line (checked before every append);
`seq` counts whole lines only, so it has no gap, and it never repeats: a whole line
that landed without its newline (its append failed after the line was written)
is counted, the next line ends it, and seq is counted again from the file.

## The journal holds no content

Per `docs/adr/0001-journal-holds-no-content.md` (owner ruling 2026-12-06), a journal
line records only *that* something happened and points at the memory; the memory's
content lives in its own file, which deletion removes. A line is:

```json
{"id":"j-...","shard":{...},"seq":3,"time":"...","namespace":"personal","sessionId":"hub-...",
 "role":"system","kind":"memory.written","ref":{"kind":"memory","id":"<id>","path":"personal/2026/12/<id>.md"}}
```

Kinds: `memory.written`, `memory.changed-on-disk`, `memory.unreadable` (with the
path), `memory.delete-requested`, `memory.removed-on-disk`, `memory.restored-on-disk`,
`memory.deleted` (id only). `ref.path` is given only for a file named `<id>.md`: a
name you gave a file by hand (`Dell tailnet.md`) never reaches the journal. `role` says who made the change when that is known: `owner` or `agent` for a
write or deletion by them, `system` otherwise (devices, services, changes found on
disk); the full author of an edit is the record's `lastEdit`. There is no text field: the schema is closed and every string is a bounded
identifier, and the store validates each line before appending it. Never add a
title, tag, excerpt or body to a journal line; history of what a memory *said* is
not kept anywhere once it is deleted. Memory files Nova writes are named by
a generated id, so their path carries nothing the owner wrote; a file you named by
hand carries your name (see the known limitation above).

## Indexes

All derived (`contracts/ports/memory-index.port.ts`), rebuilt from the files on every
start. `grep-index.ts` is the keyword index. With more than one index, search results
are merged by reciprocal rank fusion. Retrieval for context assembly is
`core/context/retrieve.ts`.
