# STATE — Track A (Claude builder)

Updated: 2026-12-13 (formatted replies merged; CI temp guard; main red then green)

Merged to main: #1-#7, #8 (e1c9a1b), #13, #16, #18, #22 (4c9f393), #23 (25578e8), #26 (051f06c), #27 (8fdbbaa), #29 (aebe955), #33 (b07090c), #30 (4e83da9), #34 (204a32f), #35 (c2c59d7), #39 (98d7df4), #42 (b44589e), #41 (4dce203), #48 (aa102e9), #50 (2f48d56), #53 (355ddf8), #52 (4e9380c), #54 (7d3234d), #57 (aca225c), #40 (05295aa).

## Current milestone: service port collisions (PR #58, part of #28)

Branch `fix/runtime-process-flake`, worktree `.worktrees/fix-runtime-flake`. The process runtime
gave a service a released `listen(0)` port; another process could take it in the gap
(EADDRINUSE, or a stranger answering /info). Ports now come from the runtime's own range
(default 20000-29999) outside the kernel's ephemeral range. In fresh review.

## Merged 2026-12-13

- #53 (355ddf8): tests leave nothing in /tmp; `infra/ci/temp-guard.ts` runs both CI test steps.
  #54 (7d3234d): the guard handles interrupts and sweeps dead runs' folders (`nova-tmpguard-*`,
  liveness by a socket lock). Follow-ups: #56.
- #52 (4e9380c): restic power-cut fix (#51 closed). Follow-ups: #55.
- Main went red at 7d3234d: #52 and #54 each had green CI on an older main, never together.
  #57 (aca225c) fixed the two restic test races (not product bugs). safe-merge.sh now refuses a
  PR whose head does not contain the current main.
- #40 (05295aa): formatted replies and Stop, after nine reviews. Follow-ups: #59. The owner's
  `.worktrees/live` is still at b44589e; updating it needs the owner's hub restart.

## Merged milestone: restic follow-ups (#52 MERGED 4e9380c, issue #51)

(see Merged 2026-12-13)

## Merged milestone: restic follow-ups (#50 MERGED 2f48d56, issue #49)

Branch `fix/restic-followups-49`, worktree `.worktrees/fix-restic-49`, PR to main.

- 1 (reproduced, fixed): a restic killed by a signal keeps its run record, so its lock is removed.
- 4: a dead hub's or restore's data lock is not taken over, nor cleared, while a backup program it
  started still runs (the run records, now `engine-runs` in the state folder, read by
  core/backup/lock.ts): also when the restore was killed outright or its note could not be written.
- 2: a lock whose pid a restic has now is kept, whatever the clocks say. 3: test for a lock dated
  after this boot. 5: a backup folder that cannot be written has its own codes and words
  (`read-only`, `no-permission`), checked before "disk full". 6: "never finished" only with no
  snapshots either.

## Merged milestone: restic data-safety follow-ups (#48 MERGED aa102e9, issue #46)

Branch `fix/restic-lock-pid-reuse`, worktree `.worktrees/fix-restic-locks`, PR to main.

- 1 (reproduced on main with a real hand-run restic, fixed): a lock is kept while a process that
  started before it has its pid; a record from an earlier boot removes only locks dated before
  this boot.
- 2: a backup folder restic cannot write to (read-only disk, permissions) fails each locking call
  at once in plain words, and health says so; a restore still reads it.
- 3: a cancelled restore whose restic did not end notes its processes
  (`restore-engine-running.json`); the hub does not take the lock over, nor `--clear-lock` clear
  it, until they have ended.
- 4, 5: a repository with no key says "never finished", not a wrong key; one unplugged during a
  restore is "not there", not damage.
- 6, 7: README commands use the installed restic's full path; health notes a restic that is not
  the checked install.
- Not tried: a real read-only mount (EROFS needs root; tested with permissions and restic's words).

## Merged milestone: the restic adapter (#41 MERGED 4dce203, issue #25)

Branch `phase1/backup-restic`, worktree `.worktrees/p1-13-restic`. Real backups.

- `adapters/backup-restic/`: the adapter, `npm run restic:install` (pinned 0.20.0, sha256 checked;
  CI runs it). How to turn backups on, restore and what is not verified: its README.
- Passes the whole contract suite on real restic. The whole wipe and restore, a new machine and
  a gone repository run on it too (`tests/e2e/backup-restore-restic.test.ts`; the rest of that
  file tests core, on the reference engine), and on the hub as started by hand
  (`tests/e2e/backup-restic.test.ts`: missing repository, wrong key, killed in a backup, hang,
  Ctrl-C while restic writes a restore).
- Review 1 of #41: Ctrl-C stops restic and waits before removing its plain text (was real: the
  test failed 3/3 without); a restic lock is removed only with a run record of this boot and pid
  namespace; an incomplete snapshot that cannot be forgotten is said; a full disk is said;
  a wrong backup key on `POST /api/backup/run` is 503, not 401.
- The config `id` of `restic cat config` is the repository id: checked on 0.20.0.
- Local folders only; a remote is refused at start (D1). New owner decision: D7 (the key's copy).


## Merged milestone: pairing the owner's phone (#42 MERGED b44589e)

Branch `phase1/phone-pairing`, worktree `.worktrees/p1-15-phone-pairing`, PR #42 against main.
The owner chose "Pair my phone" (spec 13, Amendments): a code confirmed at the hub's machine, then
the installed app signs every request with a key it can't give out, until removed at the desk.

- Done: contracts (device kind, phone pairing, `pairingNumber`, signed-request refusal; additive),
  hub (`PairedPhoneAuth`, desk-only pairing and removal, removal cuts open streams, dev token needs
  this machine's Host, bad request targets 400), console (pairing screen and states, desk
  **Phones** page, variant A built; variant B static screenshots `phones-variant-b-*`), tests
  (contract, hub e2e with attacks, console DOM, `tests/browser/phone.ts`).
- Not tried: a real iPhone, a real tailnet. This run had no Docker, so `phone.ts` ran in local
  Chromium only; WebKit last ran for `pwa.ts` on #39.
- Next: owner picks desk variant A or B; review.

## Merged milestone: formatted replies, and Stop (#40 MERGED 05295aa)

Branch `phase1/console-replies`, worktree `.worktrees/p1-12-replies`.

- Nova's replies as formatted text: the design system's `ReplyText` (parser: `@lezer/markdown`,
  pinned; README says why). Never HTML, nothing in a reply is loaded. Adds 74 KB (25 KB gzipped) of JS.
- Stop: `POST /api/sessions/:id/messages/:mid/stop` (additive), `message.reply-stopped` in the
  journal. The part already written stays on screen until a reload and is never stored. That a
  reply was stopped is in the hub's memory: after a hub restart it reads "no reply".
- `apps/console/scripts/check-gates.js`: gates 12 (hostile and wide replies) and 13 (Stop).

Review of 599ea60 fixed: the site beside a link is drawn left to right and a reply's direction
controls are dropped (B1); screen readers hear blocks and cells apart (N1); the spoken line is never
copied (N2); a web address is a link once whole (N7). Typing while one long block streams (N3):
key delay <= 40 ms here (main: up to 2.2 s at 4x CPU slowdown). Follow-up (N4-N6): formatting
off past 8,000 characters in one paragraph, 25+ spaced dashes make the reply plain, link titles
and code-fence info dropped.

Review of 339a140 fixed: a link's words say where it goes only if the site drawn in them is
exactly the one it opens (B1); a paired machine stops only replies to its own messages; spaces
around a link's words are dropped; focus after Stop is tested; the "[" scan while streaming is bounded.

Review of 342aca9 fixed: a link and its "(site)" are one left-to-right piece, so right-to-left text
can't put a site beside the wrong link (gate 12 checks it on screen); direction marks dropped; a
paired machine can't stop a reply to a message no longer listed.

Review of 3ea5377 (new approach, coordinator): every link always shows the site it opens in a chip
inside the link (link glyph, accent fill; nothing a reply writes looks like it), and the link with its
chip is one inline-block box, so its site never sits beside other words. saysWhere is gone. Gate 12
checks chips by on-screen position and that nothing else has the chip's look. New screenshots:
apps/console/screenshots/chat-reply-links{,-before}-{phone,desktop}-{light,dark}.png.

Review of 8f9b592 fixed: a link's hidden screen-reader text widened the message list (gate 12 now
checks every scroll container); combining marks after a link dropped; the registered name leads the
chip; a machine can stop its own reply after its message is deleted; punctuation stays in the link box.

Review of 0063c08 fixed: stacked tables keep their column names as plain words (no hidden
link for Tab); code in link words is plain; a link waits for the ">" of "<address>"; journal and
event agree on stopped vs failed; a gap after a link. The desktop typing INP of 560-632ms is
headless Chromium showing typing only with other changes (main: 4248ms typing alone there);
headed it is 16ms. Gate 13 asks the hub for a long list (opts.fakeCli) and checks that.

Review of 213dca1 fixed: a link table stacks ("column: value") unless every column has 9rem, and
never scrolls; gate 12 makes tables of 2-24 columns; marks capped at 4 a letter; bold only a certain
site name; a gap above a line with Delete; drawing backs off after a long draw.

Review of f5becdb fixed: a table with a link never scrolls sideways (fits in equal columns), so no
link's words show with its chip out of view (gate 12 sweeps every scroll position); stopped and cut-off
text drawn through settleEnd (unfinished); shared suffixes from an explicit list.

Next: review, merge.

## Merged milestone: the interim phone app (#39 MERGED 98d7df4, Phase 1 item 3a)

Branch `phase1/pwa`, worktree `.worktrees/p1-14-pwa`. The hub serves the built console;
it installs as an app (manifest, icons, service worker, phone layout). Details:
`apps/console/README.md`, "Served by the hub, and installed"; `tests/browser/pwa.ts`.

- The phone's sign-in: decided by the owner 2026-12-06 and built in `phase1/phone-pairing` (above).
- Not tried: a real iPhone, a real tailnet.
- Review 1 of #39: with the keyboard up, pressing Send moved it from under the finger (`phone.ts`: only the
  visible window moves the shell, never the focus); landscape with the keyboard; a way to remove the worker.

## Merged milestone: the LLM gateway (#35 MERGED c2c59d7, issue #14)

Branch `phase1/llm-gateway`, worktree `.worktrees/p1-11-gateway`. A local model's reply streams
into the console and is stored. Moved from Codex to Track A by the owner on 2026-12-06.

- `adapters/llm-litellm/`: the adapter, the `llm` hub setting, `npm run llm -- start|stop|status`,
  and the gateway itself (LiteLLM 1.111.1, hash-locked, no enterprise code, no way out; Nova's own
  Go relay). Evidence, isolation and updating: its README.
- Local models only. Any cloud model in the settings stops the hub at start.
- Core: a reply cut at the length limit is stored with `cutShort`, and the console says so.
- Dev config: the local seat is now `local-gemma` (`gemma4:latest`, installed here).


## Track reassignment (owner, 2026-12-06): for both builder sessions

**Codex (Track B): do not build the LLM gateway (#14) or the restic adapter (#25).**
The owner moved both to Track A (Claude), which does not wait on Codex for
either: the PWA waits on the gateway, real backups wait on restic. Order: gateway,
then restic. Normal merge gate. Each PR gets a `cross-tool` issue; Codex's part is
to audit it after merge. All other Track B work stays with Codex. Plan:
`docs/spec/15-development-plan-and-builder-prompts.md`, "Track reassignments".

Next for Track A: the phone sign-in (#42) and restic (#41), both in review.

## Recovery page (#27 MERGED 8fdbbaa)

### Done (PR #27, recovery page; main 051f06c merged in, no longer stacked)

- Branch `phase1/recovery-page`, worktree `.worktrees/p1-8-backup-restore`.
- The page reads the status as merged (`repository`, leftovers, returned/hidden memories; the
  old strict decoder refused every real status after #26), the data lock and the journal of
  steps, and novad's last heartbeat. Order of problems = the health table. A missing, torn, old
  or newer status is never shown as fine. One next command per state, always with `--config`;
  `--accept-*` only in words. States: design note, "The recovery page".
- Reach: both ends loopback/tailnet, Host check, GET/HEAD only, read limits; `novad recovery`
  refuses any other `--listen`. D5 stays.
- Hub (additive): `lastRestore` codes `unverified`, `mismatch`, `put-back-incomplete`.
- `npm run sync:recovery-css`. 28 states in `docs/plans/screenshots/recovery-page/`.
- Follow-ups: `/health` and `/probe` of novad have no Host check; the hub's own messages name
  restore commands without `--config`; a tailnet with custom address ranges is refused.
- Review 1 of #27: after data loss nothing leads to an empty hub. Status 1.1.0 (additive):
  `restoreOnly` (only the restore command wrote it) and `startedEmpty` (the hub started without
  its data; while backups from before are there, health is degraded and retention waits, until
  one is restored or `--use-repository`). The page no longer reloads by itself.
- Review 2 of #27: whether the hub runs without its data is decided from the hub key in place at
  each start (`core/backup/empty.ts`, `empty-hub.json`), so a disk that is connected again ends
  the warning; retention waits a week more. Also: no false "runs without backups" after a hub that ran
  between two looks, a proxy's 502-504 is a hub that does not answer, `dataRestored`, `--recover`
  of a finished restore records it, the status is saved during a catch-up backup.

- Review 3 of #27: a hub kept after it started empty has a new key: the page and
  `--use-repository` say how to pair again. A damaged status file is left alone by a restore.

### Next

- Owner decision items D1-D6 (design note).

## Merged milestone: console follow-ups (#33 MERGED b07090c)

Console follow-ups, issue #32, items 1-4, 6-8 and 10. Branch
`phase1/console-followups`, worktree `.worktrees/p1-10-console-followups`.
- 1: a busy seat says so on every screen and in the picker's reasons; a Send
  first asks the hub, and one for a busy seat stays in the field.
- 2: the relay ends a turn a restarted novad lost (`SeatPollRequest.instance`,
  seat-drive 1.1.0). A hub older than novad refuses the new field: upgrade the
  hub first.
- 3: while the hub is down, the seat's state is "Unknown" everywhere.
- 4: "Reply deleted" (an empty marker by message id). 6: local times.
- 7: focus stays on Start. 8: no hidden seat's model or id in failures.
- 10: screenshots retaken with real words.
Left in #32: 5 (touch sizes) and 9.

## Merged milestone: the console (#8 MERGED e1c9a1b)

Phase 1 item 3, part B — the console (chat UI). Branch `phase1/console`, PR #8,
base `main` (since #7 merged), worktree `.worktrees/p1-3-console`.

Status (2026-12-06): origin/main at 672094a (#5, #6, #7) merged in (a4d09bc, no
conflicts). Console adapted to the chat API as merged:
- `GET /api/sessions` is `{ sessions, unreadable, unreadableIds? }`: an
  "N sessions couldn't be read" notice (ids for the owner), never a silent gap.
- No seat connected (today's normal state: no LLM adapter, subscription seats
  never connected): said on Sessions (empty), Start a session (before and on
  the 503, fields kept) and in an open chat before sending.
- Seat moves (`seat-changed`): the hub's reason as a notice; a hidden move names
  no seat. Seat page: a session moves on its own at a usage limit.
- Hidden seats (`seatHidden`, absent seat fields, `hidden-seat` author): "A seat
  you can't see", grouped under "Machines you can't see", nothing named.
- Seat location changed (conflict) and local-only refusals: the hub's words,
  with "Start a new session". Unreadable message file (503): a designed error.
- The send path is `src/send.ts`: sent only once the hub stored the message;
  every refusal before that (401/403/409/429/503, offline, stream cut) is
  "Not sent" with the text kept in the field; after storing, the text is the
  saved message, marked "Saved · nothing answered". `src/test/draft-dom.test.ts`
  drives the real Composer through each case.
- Screenshots regenerated (new scenes included) and gates re-run: `apps/console/screenshots/`, `perf.md`.

Main 4c9f393 (#22 seat driving) merged in (8f03ac6; STATE.md conflict only, both
sides kept). Checked live: a seat a paired novad drives (fake Claude Code CLI)
shows "Ready", its reply streams in and is stored; the picker's new
not-connected reasons ("its machine beelink is offline", "no paired machine
named dell offers it") show on Start a session and the seat page.

Main 25578e8 (#23 seat-driving hardening) merged in (8a5d30c; STATE.md conflict
only, both sides kept).

Review 6 (2026-12-06): why a message got no reply is said in the past, by the
hub and novad's relay (it is kept and read later); what stops the seat now is
said from the seat's state (`seatTrouble`, screens.tsx; `busy` on `/api/seats`).
Also: Sessions' notices in its scroll region, a message without a `sendId` reads
as replying, signing out during a Send keeps nothing. Left with the owner: an
unwatched reply ends after 10 s.

Review 5 (2026-12-06), all findings fixed. The rule now: the hub is the truth,
every screen asks again at every refresh the hub answers, and what is kept
here ends with the hub's answer (apps/console/README.md, "The hub is the truth").
- Hub: the message list says of each unanswered owner message whether a reply
  is running or none is coming, and why (`reply`; B1, B4); `POST /api/sessions`
  takes `startId` (one Start, one session); a new Send ends the same author's
  reply in that session that nobody is listening to any more (N4). Additive,
  no contract module changed. novad says a turn it stopped has ended at once,
  so the next one isn't refused as busy.
- Console: a failed reply stays with its own message (B1); a delete or a Start
  whose answer was lost is asked about (B2); picks are re-asked (B3); a reply
  no stream here brings is polled for (B4); N1, N2, N3, N5-N8.
- The fake CLI can be slow: `[[think:<ms>]]`, `[[slow:<ms>]]`.
- Tests: `apps/console/src/test/review5.test.ts`, `tests/e2e/chat-send-id.test.ts`,
  `apps/novad/internal/seats/review5_test.go`,
  `packages/design-system/src/test/review5-dom.test.ts`.

Review 4 (2026-12-06), all findings fixed (N6 left: flaky test outside the diff):
- Hub (PR #8 now changes it): `POST /api/sessions/:id/messages` takes an
  optional `sendId`; a repeat never stores or runs twice (core/chat/turn.ts,
  service.ts "One Send, one message", store.ts `.sends/`), survives a restart
  and a deleted message; replies record `inReplyTo`; reply streams carry
  keep-alives. No contract module changed (chat shapes are not contracts yet).
- Console: `src/chat-sessions.ts` keeps every session's state whatever is on
  screen and settles an unsettled Send before another goes out (B1, B2, N4);
  a Send is recognised by its id (B3, N2); requests and silent streams are
  bounded (N3); Composer ignores its own edits (N1); Start a session's notices
  are in its scroll region (N5, gate 7 in check-gates.js).
- Tests: `tests/e2e/chat-send-id.test.ts`, `apps/console/src/test/review4.test.ts`.

Review 3 (2026-12-06), all findings fixed (73868a3 onward):
- B1: a send the hub may have stored stays unsettled per session (App.tsx
  `useSession`); any refresh the hub answers (the browser's online event
  starts one) re-fetches the open session and settles it: saved (with its
  stored reply) and out of the field via the design system's new
  `settleSend`, or "Not sent", text kept. The same words sent again first ask
  the hub, then warn "this may already be saved — check first"; Send again
  sends anyway. `src/test/review3.test.ts` drives the reviewer's exact steps.
- B2: after a 502, an empty 200 or a cut after owner-message, the reply
  stored after the owner's message is shown; "no reply stored yet" only when
  the list shows none (re-checked when the hub answers again); "couldn't
  tell whether a reply came" when it can't be asked.
- B3: a new owner message brings MessageList to the bottom and it follows
  again; scrolled up while content arrives, a "Jump to latest" button.
  Gate 4 sends from a scrolled-up position: 20/20 (10/20 fail pre-fix).
- B4: "Not confirmed" copy cut to two lines, details in a conversation
  notice; on a phone a status line takes the hint's row. Gate 5 adds
  568x320, status-line/hint checks and long-draft combos: 120/120 (4/120
  fail pre-fix, the reviewer's case).
- N5 StatePanel `takeFocus`; N6 BackLink leaves modified clicks; N7
  aria-busy on the streaming message; N8 Choices ids from useId + index;
  N9 tokens, "machine not known"; N10 screenshots: local-only refusal,
  usage-limited reply (novad + fake CLI), refused delete (EACCES), field
  errors, unconfirmed and settled, hub-offline-send at 568x320; gallery
  Jump to latest.

Review 2 (2026-12-06), all findings fixed (62475f5..c6c4f5d):
- B1: "Not sent" only when proven (a 4xx the hub answers before storing:
  400/401/403/404/409/413/415/429, or a connection refused before sending).
  Anything else (reset, 5xx, proxy 502/504, a 200 that never confirmed, a cut
  stream) asks the hub for the messages; can't ask: "Not confirmed — it may
  have been saved" (new Composer result `{ unconfirmed }`), text kept.
- B2: chat notices live in the conversation's scroll region (`notices` on
  MessageList/StatePanel); the composer is `flex: none`. Gate 5 in
  check-gates.js (composer whole, every notice combination, 9 sizes): 63/63
  (5/63 fail on the old code).
- B3: `.nova-message-body > p` is pre-wrap; gate 6. B4: Delete focus
  (confirm, back after Keep, next message or the list after a delete).
- N1: desktop-send INP 16 ms headed (Xvfb), 1128 ms headless = presentation
  delay only (headless frame scheduling), in perf.md. N2/N3: Choices
  aria-labelledby/-describedby, unavailable muted and still selectable.
  N5: CSP meta (csp.ts). N6/N8: 136 screenshots, new real scenes, simulated
  ones `*-simulated-*` with a caption. N7: gallery Parts screen; before-after
  removed. N9 deferred: SessionList has no keyboard switching yet (doc 18).

Review 1 (2026-12-06), all findings fixed:
- B1: MessageList stops following the bottom only when the reader scrolls up
  (scrollTop went down), never because a scroll event was read after the next
  layout change (that left the saved message 99px under the phone composer);
  the pre-send "not connected" notice stays through the send.
- B2: Composer shows Dictate only with `onDictate`; the console passes none.
- B3: Start a session has the seat override (new design-system `Choices`):
  Let Nova pick (the picker's choice and reason) or any visible seat, each
  with status and the hub's reason; a picked seat re-queries `seat=`, a
  refused one can't be started; POST sends `seat`. Seat page copy now true.
- 4: a stream cut before `owner-message` re-fetches the messages; a new stored
  owner message with the text is shown "Saved · nothing answered".
- 5: a 401 "Not sent" carries cause "signed-out"; signing in clears it
  (`clearNotSent`), text kept. 6: Delete/Keep named after their message.
  7: `BackLink` in the design system.
- Gates widened (desktop 600/768/900/1200 high, 360x640, 844x390, 667x375,
  placeholder contrast, follow-after-send) and re-run; screenshots (104)
  regenerated; design-system screenshots regenerated (no mic).

### Done earlier in this milestone

- Sign-in screen for the hub's dev token (sessionStorage, this tab; a later 401
  returns to it with why); Bearer + JSON content type on every request; vite
  proxy rewrites Host; `hub.dev.json` allows the console's dev origins.
- `apps/console/` (`@nova/console`): Vite + React, only design-system
  components. Sessions grouped machine → agent → project (10 s refresh), chat
  with the SSE reply stream, seat page, start a session (picker's seat + reason
  first), delete in place. Designed states: loading, empty, hub offline (cold
  and last known list), signed out, no seat.
- Design system additions: `Field` (incl. password), `Form`, `Facts`,
  `Message.onDelete`, `MessageList` follow-bottom, `SessionRowData.statusLabel`.

### Next

- Review 6 fixes pushed; next: fresh-context re-review (spec-19 gate), then merge #8.
- Activity view (closes Phase 1 item 4; reads `GET /api/agents`).
- Streaming text measured live once a provider adapter exists (none yet).

### Owner questions from this milestone (#8) (conservative reading in code)

1. No API lists the namespaces the caller may use, so "Start a session" takes a
   typed namespace (pre-filled from the newest session) and the hub refuses ones
   outside scope. A `GET /api/me` (namespaces) would make it a choice.
2. Machines are shown by their seat ids' machine names (`beelink`, `dell`): there
   is no machine registry or presence (novad) yet. Machine status words are
   derived from seats ("1 seat connected" / "No seat connected"), not presence.
3. Sessions have no title; a row shows seat label, project and namespace.
4. A reply failure is not stored by the hub (only a content-free journal line),
   so after a reload the "no seat" notice is gone and the owner's message shows
   without "nothing answered". Persisting that fact would need a hub change.
5. Only one destination (Chat) exists, so the phone tab bar has one tab. Other
   destinations arrive with their screens.
6. (Closed in review 1: Start a session has the seat override.)
7. Wire shapes (session, seat, pick, events) are restated in
   `apps/console/src/wire.ts` because they are TS types in core, not contract
   schemas (part A, owner question 7 below). They should become schemas.
8. Sending while the hub is offline does not queue on the device (the gallery's
   copy suggested queueing); the console says "Not sent" and keeps the draft.
9. Draft after a stored-but-unanswered send (no seat, usage limit with nowhere
   to move, location conflict, stream cut after storing): the field is
   emptied, because the text is the saved message shown above ("Saved ·
   nothing answered"); keeping it in the field too would invite a duplicate.
   Every refusal before storing keeps the text in the field.

## Activity view (Phase 1 item 4, rest): branch `phase1/activity`, PR #30, base `main`

Worktree `.worktrees/p1-9-activity`. Built: console Activity list and run page
(`apps/console/README.md` "Activity"), design-system ActivityList, ConfirmBar,
Prose, Actions, navigation badge. No hub or contract change. Screenshots and
gates: `apps/console/screenshots/` (`activity-*`, `run-*`), `perf.md` "Activity".

Review 1 (PR #30): B1-B4, N1-N6 and N8 fixed, each with a test that failed
first. N7 (an event stream per tab) and N9 (one malformed run fails the list)
are the coordinator's to file.
Review 2: B1 (coming back sorts), B2 (the run page holds still: controls first, a
dock for the rest; replaced in review 3), N1, N2, N3, N5 fixed. N4 left: no field of the run changes only on parking.

origin/main e1c9a1b (#8, #26) merged in.
Review 3: B1 (the dock is gone: what comes and goes is last on the run's page, in full),
N1, N2 (no row of the list moves by itself), N3 fixed.
Review 4: B1 (a failed or unknown action is said in the run page's header), N1, N2, N3, N5
fixed; N4 (the answer POST repeated by Chromium) is the coordinator's to file. origin/main
aebe955 (#33, #27, #29) merged in. Next: a fresh review.

Owner questions (defaults in code):
- "Keep paused" on a run Nova paused itself turns it into an owner pause.
- A coordinator's whole family moves to "Needs your answer" when one subagent asks.
- Rows hold their place while the list is open, with Sort in the header
  (re-sorting live measured CLS 0.35 on a phone).
- Finished shows 10 runs, then "Show older".
- Spec 13's "2-3 variants, owner picks" was not done for this screen.
- The answer route takes no question id. The console ties typed text to the
  question, but a question that changes while the answer is on its way is still
  answered. Proposed: an optional `expected` marker on the answer route; the hub
  answers 409 when it does not match.

## Merged: backup/restore (#26, 051f06c)

Backup/restore (Phase 1 item 5): restic is the engine (Track B), Nova builds the
restore-proof flow and the recovery page; wipe-and-restore proven by test. Branch
`phase1/backup-restore` (from main 25578e8), worktree `.worktrees/p1-8a-backup`.
Design + decision items D1-D6: `docs/plans/phase1-backup-restore.md`.

### Done (PR 1 of 2: contracts, core flow, reference engine, the proof)

- Contracts (additive): `ports/backup.port` 1.0.0, `schemas/backup-status` 1.0.0
  (the status file novad reads). Suite `tests/contract/backup/` (12 cases) + 12
  broken variants; test-only reference engine `tests/contract/backup/reference-repo.ts`.
- Core: `core/backup/` (BackupService: manifest twice, snapshot, retention,
  restore-proof, nightly schedule, after-delete backup, `/health` component `backup`,
  status file; `restoreFromBackup`: hub-lock check, staged + manifest-checked, newer
  deletions carried in, atomic per source, replaced folders kept). Carriers:
  `core/memory/restore-deletions.ts`, `core/chat/restore-deletions.ts`.
- Hub: `backup` config, key-file checks, `GET /api/backup`, `POST /api/backup/run|proof`
  (owner only), `npm run hub:restore` (typed word "restore"). No engine wired:
  `installedBackupEngine` returns none until #25.
- Proof: `tests/e2e/backup-restore.test.ts` (populate incl. deleted memory/message, run,
  paired device; back up; rm -rf the data dir; restore; byte-identical tree; deletions
  stay deleted; journals intact; device heartbeat accepted with the same hub key; older
  snapshot: tombstones win). Unit tests `tests/backup/backup-core.test.ts`.
- Cross-tool issue #25: restic adapter for Track B.

- PR #26 (PR 1 above). PR 2 (branch `phase1/recovery-page`, PR #27): novad
  recovery page `apps/novad/internal/recovery/` (`GET /recovery` via `novad run
  --backup-status`, or `novad recovery` with no pairing), strict status decode, CSS
  copies with a drift test, e2e `tests/e2e/recovery-page.test.ts`; screenshots in
  `docs/plans/screenshots/recovery-page/`.

### Done (review 1 of #26)

- B1: carriers carry the deletion journal lines into the restored journal (chat
  message.deleted; memory delete-requested/deleted/removed-on-disk), seq renumbered per
  shard; devices carrier drops machines unpaired since (same hub key only). E2 ported.
- B2: memory carrier reopens carried owner/agent deletions as "deleting" with the staged
  .links/.deleting paths and opens the store on the staged tree to finish them (its own
  rules); a second DELETE of a finished deletion whose files came back removes them.
- B3: `core/backup/lock.ts` data.lock (link-based exclusive create, pid + procStart +
  bootId); hub takes it before any store opens, restore holds it throughout; dead hub
  lock taken over, dead restore lock -> `--recover`; `--clear-lock`.
- NB: staged tree check (links/hardlinks/specials), restore-in-progress.json journal +
  rollback + `--recover`, leftovers cleaned, `--accept-unverified`, unstable lists ride in
  meta/unstable.json, SOUL file in meta, newer owner tombstone replaces weaker, health:
  proofStaleAt/unprovenSnapshots/replacedFolders/links, engineError fixed messages,
  `--remove-replaced`, port + suite: location rule, malicious snapshot (plantSnapshot).
- PR 2 brought up to date with review 1 (merge of origin/phase1/backup-restore): the
  recovery page reads the new status fields (proof overdue, unproven snapshots, replaced
  folders, a restore in progress or interrupted, links) and shows --recover.
  Screenshots: 8 states (new: proof-overdue, restore-running, restore-interrupted).

### Done (review 2 of #26)

- B1: a restore reads the deletion records of EVERY newer snapshot (port `paths`; suite case
  "a path or source the snapshot does not hold restores nothing") and the live folders;
  carriers take many roots. Devices: registry records unpairings (`unpaired`: id,
  fingerprint, time) and the carrier drops by id or fingerprint, any hub key. A newer
  snapshot that cannot be read refuses (`newer-unread`) unless `--accept-unread-newer`;
  report and status say how many were read. Probe A ported.
- B2: `prepareStagedTree` (hard links to copies, then no link/special file) shared by
  restore and proof; proof fails `symbolic-link`/`special-file`; symlinked source roots
  resolved; manifest flags hard links (`hardLinks` in the run, health note). Probes B, E.
- B3: restore command modes take the data lock and refuse while interrupted (but
  `--recover`); `rollBack` never removes a copy unless the other is in place; `--recover`
  reports per folder. Probe C.
- NB1 schema checks for files the hub rewrites (`hubSchemaCheck`); NB2 scheduled retry with
  back-off; NB3 `after-delete-pending` runs at next start; NB4 meta staging removed after
  backup; NB5 config/SOUL put back after typed "put back"; NB6 lock records host, machine id,
  pid ns, container, no takeover without proof; NB7 `--clear-lock` asks for "clear" on an
  unreadable or uncheckable lock; NB8 no duplicate memory.deleted lines.
- PR 2 brought up to date with review 2 (merge of origin/phase1/backup-restore): the
  recovery page reads hardLinks, schemaChecked, newerSnapshots/unreadNewerSnapshots,
  hubConfig/soulFile; the restore row is honest (no "stays deleted" when a newer backup was
  not read; attention status); a refused `newer-unread` restore; proof codes
  symbolic-link/special-file with advice; the static notes no longer promise deletions
  unconditionally and name `put back` and `--accept-unread-newer`. Screenshots: 9 states
  (new: restored-unread), full page.

### Done (review 3 of #26)

- B1: a memory removed by hand comes back with a backup that holds it (D6): removed-on-disk
  tombstones are not carried, a delete() still always wins, and the report counts both truly.
- N1 devices.json made when the snapshot has none. N2 `--recover` asks ("clear") when the lock
  cannot be checked; a live lock or takeover is never cleared. N3 Ctrl-C before the first move
  leaves nothing; a dead restore's lock without a journal of steps is taken over. N4 pending
  note counts deletions. N5 limit documented, report words. N6 unreadable file kept on put
  back, `meta/` cleaned at start, close waits for a backup (20 s), dangling link and mount
  point refused early.

### Done (review 4 of #26)

- B1: read-only folders in the data: `removeTree` (folders.ts) everywhere a tree Nova made is
  removed; staged trees opened while worked on, modes set last (`openFolders`, `placeTree`);
  cleanup never throws; plain text left behind is in health and the status (`leftovers`).
- B2: an unreadable memory tombstone is carried by its file name (memory stays hidden,
  `unreadableDeletions`); any other unreadable deletion record in a newer snapshot or the live
  folders refuses the restore (`newer-unread`) unless `--accept-unread-newer` (`unreadFolders`).
- N1 takeover by election (`data.lock.takeover-<hash>`). N2 `--recover` sets an unreadable
  journal of steps aside (typed "clear"). N3 put-back that fails half way undoes itself or says
  where the file is. N4 wording + `returnedMemories` in the status.

### Done (review 5 of #26)

- B1: nothing is removed through a mount, a bind mount of the same disk included (`removeTree`
  reads the mount list before it changes anything and again before it removes; no list: only
  trees that never left the state folder). A restore refuses a folder with a mount inside it.
- An emptied chat journal counts as unread. A memory whose tombstone is gone but whose delete
  request is in the journal stays hidden. A rerun of `--recover` says what an earlier run did.
  Temp files left in the state folder are swept. `--accept-unread-newer` lists what it waives
  and asks for `accept`. A missing source folder fails the backup (`source-missing`).
- Left for the coordinator to file: no override for a known-unstable mismatch; hub start waits
  on the engine.

### Done (review 6 of #26)

- B1: a backup repository that is gone, cannot be opened, is another one or lost its newest
  backups is degraded (`status.repository`), never made anew, never backed up to; it is used again by
  itself once it is back. `--use-repository` starts over. Port: `open()`, only `init()` creates. The health table
  is in the design note.
- A carried deletion removes only paths the restored tree knew (N1). A memory un-hidden later
  stays visible (N2). The restore counts the runs that carry on before it asks (N4). A data folder
  that cannot be looked into is an error in plain words (N5).

## Previous milestone: seat driving hardening (#23 MERGED 25578e8)

Seat driving hardening (review 2 of #22, follow-up PR). Branch
`phase1/seat-driving-hardening` (from main 4c9f393, which has #22), worktree
`.worktrees/p1-7-seat-hardening`. Design note updated in place
(`docs/plans/phase1-seat-driving.md`: D2, D3, D4, sources).

### Done

1. Reads outside the project: pinned `--settings` adds
   `permissions.blockReadsOutsideWorkingDirectories:true` (needs 2.1.257);
   seats.json refuses project folders that are `/`, a top-level folder,
   `$HOME` or an ancestor (as written and after links). Residual, documented:
   `additionalDirectories` in the user's own settings still count as working
   directories (lists merge; `--settings` cannot remove them).
2. `--no-session-persistence` pinned; floor raised to 2.1.323 (that release
   removes long tool results of such a run from disk). D2 updated.
3. Relay: a usage-limit mark is accepted only from a device whose paired name
   is the seat's machine, with no other online device of that name; online
   or not does not matter.
4. Relay: a gap on the first event ends `turn()` at once.
5. novad: a turn stops counting as busy (and as running) once its terminal
   event is emitted; the CLI is stopped and its group killed in the background.
6. novad: output closed but CLI alive -> after `OutputGrace` (5 s) the group is
   killed and the turn ends `cli-failed` (no new code: a new enum value would be
   a breaking contract change).
7. novad: `privateFile` walks every hop of a link chain (folder of each hop
   checked; > 40 hops refused).
8. novad: not-signed-in lasts until `claude auth status` exits 0 (probed every
   60 s from Offers, never with a prompt).
9. Hub config: `kind: subscription` + `location: local` refused (D3).
10. Relay: dead stop branch in `events()` removed.
11. novad: `Pdeathsig: SIGKILL` on Linux; macOS/BSD/Windows fallbacks documented
    (proc_unix_nolinux.go, proc_other.go).
12. novad: `refused()` and the 404 long back-off need `HubError.Signed`; unsigned
    errors retry with back-off. Elsewhere in novad only `IsUnknownDevice` acts on
    a refusal, and it already requires `Signed`.

Tests: `apps/novad/internal/seats/review2_test.go`, two cases in
`apps/novad/internal/agent/seats_test.go`, `tests/seats/relay-review2.test.ts`.

### Next

- PR review; owner's manual check with the real CLI (PR body).
- Then: Codex and Gemini drivers, runtime seat client (#20 item 3), herdr host (D1).


## Merged milestone: seat driving (#22 MERGED 4c9f393)

Phase 1 item 3, part B — seat driving: subscription seats (Claude Code CLI
first) driven on the owner's machines through novad, replies streamed into
chat, usage limits moving the session. Branch `phase1/seat-driving` (from
main 672094a), worktree `.worktrees/p1-6-seat-driving`. Design:
`docs/plans/phase1-seat-driving.md` (decision items D1-D4).

### Done in this milestone

- Contracts (additive only): `ports/seat-driver.port` 1.0.0,
  `schemas/seat-drive` 1.0.0 (poll/events wire shapes),
  `ports/llm-provider.port` 1.0.0 -> 1.1.0 (optional `attribution.project`).
  Suite `tests/contract/seat-driver/` (14 cases) + 5 broken variants.
- Hub: `core/seats/relay.ts` (SeatRelay: long-poll commands, ordered events,
  stale/idle/first-event timeouts, usage-limit marks from the bound machine
  only), `core/seats/driven-provider.ts` (a driven seat as an LlmProviderPort;
  fresh run per message, D2), routes `POST /api/device/seats/poll|events`
  (signed), `seatDriving` config, `seats` health component, plain-words
  not-connected reasons naming the machine.
- One seat list: `agents.seats` removed (refused with a message); the runtime
  derives its slots from `seats.list` (`maxConcurrent` per seat).
- novad: `internal/seats` (allow-list `seats.json`, dontAsk/plan only, Claude
  Code stream-json parser, usage-limit/auth detection, one turn per seat,
  SIGINT then kill, timeouts, Host seam for herdr later), `--seats` flag,
  poll/send loops; hubclient refuses redirects (#17).
- Tests: Go unit tests with fake CLIs; `tests/e2e/seat-driving.test.ts` (real
  hub + real novad + fake Claude CLI: streamed reply, usage limit migrates);
  `tests/seats/driven-provider.test.ts`.

### Review 1 fixes (2026-12-06)

- B1: chat turns read-only by tool pinning (fixed argv `ClaudeReadOnlyArgs`
  in `apps/novad/internal/seats/claude.go`: --tools Read,Grep,Glob,
  --disallowedTools mcp__*, --setting-sources user, --settings
  {"disableAllHooks":true}, --strict-mcp-config + empty --mcp-config,
  --disable-slash-commands, --permission-mode dontAsk). `permissionMode`
  removed from seats.json (refused). Claude Code >= 2.1.314 checked via
  `--version` per CLI file, else offer `cli-unsupported`.
- B2: allow-listed child env (`ChildEnv`, host.go).
- B3/N1: own stdout pipe, Wait in a goroutine, SIGKILL -pgid after the CLI
  exits and on every path, drain bound, line limit -> `output-too-long`.
- N2: per-turn batches sized on marshalled bytes; events cleaned to the
  schema before numbering; a refused batch ends its turn with `failed
  bad-output` at the first refused seq; hub ends a turn on a seq gap.
- N3: `started` event; hub first-event timeout counts it, then idle limit.
- N4: shutdown waits for turns and posts their final events (bounded).
- N5: relay forgets turns on timeout/aborted/quiet paths (`trackedTurns()`).
- N6: seats.json + folder owned by user, not g/o-writable; CLI file + folders
  owned by user or root (`cli-unsafe`); hub commands validated (`Valid()`).
- N7: `tests/schemas/seat-drive.test.ts`; stale providerLimits keys logged
  (`stale-provider-limit`).
- Schema seat-drive 1.0.0 (new in this PR): `started`, codes
  cli-unsupported, cli-unsafe, output-too-long.

### Next

- Owner's manual check with the real CLI (PR body); re-review; then Codex and Gemini drivers, the
  runtime seat client (#20 item 3), a herdr host (D1), local CLI seats (D3).


## Previous milestone (part A): chat core, MERGED

Phase 1 item 3, part A — chat core + seat picker. PR #7 (`phase1/chat-core`)
MERGED to main as 672094a (2026-12-06) after review rounds 1-4. The full record
(each review's fixes and test counts) is in STATE.md at 672094a. In short: LLM
provider port with required `placement` (local-only rules incl. LiteLLM
no-fallback), seat picker (connectivity, visibility per caller), chat sessions
and messages as files with a content-free journal, sticky `localOnly` +
recorded `seatLocation`, usage-limit moves (`seat-changed`), seat fields
redacted for readers who cannot see the seat, `unreadable` session count.
Track B: the LiteLLM adapter must implement `placement` (port "Placement").

### Owner questions from part A (#7) (conservative reading in code)

1. Session fixed to its seat vs "on a usage-limit hit, work migrates": chat does
   NOT auto-move a session; it reports the limit and names the seat that could take
   over (start a new session). Migration left to Runs/background work.
2. How does chat reach a *subscription* seat (Claude Code CLI on a machine)? It is
   an agent, not an LLM API; LLMProviderPort covers API/local models via the
   gateway. Needs an agent-seat seam (novad?) — not built.
3. Which override rules are "hard": built as local-only, usage-limited/offline,
   budget used up, wrong machine. A seat not set up for the task kind is honoured
   with a note.
4. Budget caps apply only to metered (API) seats; subscription and local seats
   never count. Budget state is unknown until the gateway is connected (not checked).
5. A reply that fails part-way is not stored (the owner saw partial text).
6. Retrieval for a session is limited to the session's own namespace (and below).
7. Seat and session shapes are TS types in core, not JSON Schemas; they cross to the
   console over HTTP. Make them schemas when the console/novad need them.
8. Session deletion is not built (only message deletion).

## Previous milestone

Phase 1 item 4 — background agent runtime (core). PR #6 (`phase1/agent-runtime`,
worktree `.worktrees/p1-4-agents`) MERGED to main as 0af57ac (2026-12-06).
Its full record (nine review rounds, per-file test counts) is in STATE.md at
0af57ac; the summary:

### Phase 1 item 4: NOT done yet: runtime + API done, Activity view pending

Item 4 is done only when the console's Activity view lands (spec 15). What
is done on this branch: the runtime and its hub API. Pending: the Activity
view in the console (PR #8 line), which reads `GET /api/agents`.

- Contracts: `ports/agent-runtime.port` 1.0.0, `ports/agent-worker.port` 1.0.0,
  `ports/workspace-provider.port` 1.0.0, `schemas/run` 1.0.0 -> 2.0.0
  (optional `progress`, `pauseReason`; each status carries exactly its own
  fields; spawner, machine and seat are identifiers; ADR 0003). The agent events (`agent.status-changed`,
  `agent.parked`, `agent.handoff`) are core events in the `BaseEvent` union
  (`events/base-events` -> 3.0.0, ADR 0002; main's 2.0.0 is the device
  events of ADR 0004, so this branch's further breaking change takes 3.0.0), so the bus knows their
  schemas and fails closed on anything else (ADR 0001). The separate
  `events/agent-events` module is gone.
- `core/agents/`: runtime (spawn/list/pause/resume/stop/answer, handoff,
  limits per machine/seat/provider, budget envelopes, $10/day pacing,
  preemption leases, workspace isolation hook, inherited authority, parking,
  file checkpoints + restart resume, seat usage-limit migration).
- `packages/shared/src/run-validator.ts`. A subagent's `agent.spawned` carries
  its `parentRunId`; a run's question exists only while it is parked.
- Hub: composition root builds the runtime (`agents` config section);
- Tests: `tests/agents/` (runtime, limits, durability, recovery, disk, crash,
  review4-9), `tests/contract/agent-runtime/`, `tests/contract/agent-worker/`,
  workspace-provider suite, API e2e. Live demo done.

  (reviewer's, keys added): 80/80 trials exact spend, no duplicate. Live demo done (list, pause, stop, restart resumes from
  checkpoint 3 of 6 and finishes; owner pause survives restart).

### Phase 1 item 4: next

- Console Activity view (closes item 4). LLM seat workers (Track B adapters
  behind `agent-worker.port`, each runs `tests/contract/agent-worker/`), a git
  worktree `WorkspaceProvider` adapter, spawn from sessions/scheduler.
- Owner questions from this milestone: see "Blockers / owner items" (4-11).

## Earlier milestone

Phase 1 item 2 (part) — memory as files + journal + retrieval (grep; vector comes
with the embedding seam; Syncthing sync later). Branch `phase1/memory-files`,
PR #5 MERGED to main as 487ebce (2026-12-06). Its record (done, owner questions,
review fixes) follows "Merged to main".

## Merged to main

- #1 phase0/foundation — merge commit c3af8ac.
- #2 phase0/contracts-scaffolding — merge commit ed5d79e. Includes ADR 0001
  "Unknown event types fail closed" (`contracts/events/known.ts`), closed
  per-code error details, content-free event payloads.
- #3 phase0/design-system — 7e0b651. #13 docs/pwa-interim — ec3a76d.
- #4 phase0/hub-skeleton — 4a21837.
- #16 phase1/novad — 3ff6a54 (device pairing, device events, ADR 0004,
  base-events 2.0.0). #18 fix/novad-e2e-health-event — b3b657b.
- #5 phase1/memory-files — 487ebce (memory files, journal, grep retrieval;
  per-namespace ids, YAML frontmatter, `.links`/`.deleting`/`.tombstones/<key>`).
- #6 phase1/agent-runtime — 0af57ac (background agent runtime, base-events
  3.0.0, schemas/run 2.0.0, ADRs 0002/0003, `/api/agents`).
- #7 phase1/chat-core — 672094a (LLM provider port, seat picker, chat
  sessions; `/api/seats`, `/api/sessions`).
- #22 phase1/seat-driving — 4c9f393 (subscription seats driven through
  novad into chat; `ports/seat-driver.port`, `schemas/seat-drive`).
- #23 phase1/seat-driving-hardening — 25578e8 (review 2 of #22: reads
  outside the project blocked, usage-limit marks from the bound machine only).
- #26 phase1/backup-restore — 051f06c (backup/restore flow and its proof; `ports/backup.port`).
- #8 phase1/console — e1c9a1b (console chat UI).
- #33 phase1/console-followups — b07090c (busy seats, lost turns, unknown while offline, deleted replies).
- #27 phase1/recovery-page — 8fdbbaa (novad's recovery page). #29 — aebe955 (a test's time limit).

### #5 memory files: done

- Contracts: `ports/memory.port` 1.0.0, `ports/memory-index.port` 1.0.0 (+ snapshots).
- Suites: `tests/contract/memory/`, `tests/contract/memory-index/` (rebuild equivalence,
  delete propagation, namespace isolation).
- `core/memory/`: file store (Markdown + own frontmatter parser, atomic writes,
  content-hash change detection, real deletion with tombstones, restored-file hiding),
  append-only journal, grep index. `core/context/retrieve.ts`.
- `packages/shared/src/memory-validator.ts` (Ajv) injected by the composition root.
- Hub: `/api/memory` routes, `memory` config (root, device), memory in `/health`.
- Live demo done (write, search, hand edit, delete, journal).

### #5 owner questions (conservative reading in code)

1. Journal vs real deletion: RULED 2026-12-06 ("Journal holds no text"), ADR 0001.
   Journal lines carry `kind` + `ref`, never content; content lives in its own
   deletable file. Schema changed on `phase0/contracts-scaffolding`, merged up.
2. Journal shards are device/agent/project/date, not namespace; one file mixes
   namespaces (each line carries its namespace). Readers must filter.
3. A `.md` file with no memory id in its frontmatter (e.g. an Obsidian note) is
   reported and not served; a file holding an id is that memory under any name.
4. A file removed by hand = the memory is removed from Nova (indexes, tombstone
   attributed to `{kind: owner, id: file-removed-on-disk}`) but no other file is
   removed (copies stay the owner's), and it is not final: the memory comes back
   when a file holding its id appears again. Only a delete the owner or an agent
   asks for is final and removes copies.
5. A malformed hand edit drops the record from indexes until fixed (privacy over recall).
6. A restored file of a deleted record stays hidden + reported, never deleted by Nova.
7. Principal kind "user" cannot write/delete memory (Actor has no "user" kind).
8. An update keeps the record's provenance; the latest edit is `lastEdit` {at, author, source}
   (schemas/memory-record 1.1.0). Fixed in review 2 (was: replaced by the latest writer's).
9. Namespace denial on /api/memory returns 403 (fixed in review 2; unauthenticated stays 401).
10. Hub API provenance (PR #5 review): the hub stamps source by principal kind
    (owner -> owner-edit, device -> capture, service -> connector; ref hub-api),
    author and createdAt; the caller may only claim observedAt (not in the future).
11. Memory file size limit 1 MiB (refused on write, reported and not read on disk).

### PR #5 review fixes (2026-12-06)

Interrupted deletion finishes for real (store target confirmed by looking again),
temp files never keep content, deleting = not served, memory.deleted only on
"deleted", hand moves followed, read/write/delete find hand-added ids, symlinks
reported, problems quote no content, size cap, journal failure after a landed
write = success + degraded + retried backlog, hub stamps provenance.

### PR #5 review 2 fixes (2026-12-06)

Only ENOENT is "gone": unreadable folders/files are reported, not served, never
tombstoned; deletion stays `deleting` until it can look; unreadable `.tombstones/`
fails open(). Update keeps provenance + `lastEdit`, merges omitted fields, `clear`,
`expectedContentSha256` (409). Links never followed at any depth (lstat per
component). Delete sweeps `<id>.*.md` copies; dot-folder caveat in README. Journal
torn-line check before every append. Logs count notes, never name them. Reserved ids
`search`/`scan`; CRLF normalised; namespace refusal 403. Semver checker ignores
top-level import lines. Left as-is: O(N) walk per request.

### PR #5 review 3 fixes (2026-12-06)

Hand move/rename never deletes: a vanished file is followed to any `<id>.md` under
the root; a vanished-file deletion removes no file (copies stay); only owner/agent
delete removes copies. A memory is any `<id>.md` in its namespace's folder; its
namespace is the one its provenance names (scans enforce the boundary, so a child
`taxes/2026` never sees `taxes`). Update of a problem file = 409, nothing written.
updatedAt = write clock (file mtime set), never before createdAt. Semver checker
compares import bindings (module, name, alias). Hand-chosen ids outliving deletion:
documented as a known limitation (README), not changed.

### PR #5 review 4 fixes (2026-12-06)

A memory is its frontmatter id, not its file name: a hand rename (Obsidian inline
title) is followed; id->file catalogue keyed by (dev, ino, size, mtime). A file named
`<id>.<anything>.md` is a copy. A tombstone made only because the file vanished
(`file-removed-on-disk`) is revived when a file holding the id reappears (journal
`memory.restored-on-disk`, event `memory.written`); owner/agent deletion stays final.
Misfiled file = its provenance namespace's (not readable/deletable via the folder's
namespace; the real namespace can delete it, misfiled file included). `lastEdit.fields`
(memory-record stays 1.1.0, not on main). Child scans never touch parent records.
Journal seq recounted whenever the file ends mid-line (a whole line without newline is
counted), cache dropped on failed append. Journal `ref.path` only for `<id>.md` names.
Item 6 left as asked.

### PR #5 review 5 fixes (2026-12-06)

Delete removes every path the store knew for the id (a hand-renamed file whose
frontmatter then broke, is over 1 MiB, or lost a valid id), kept in
`.deleting/<id>.json` (paths only) across interrupted deletes and restarts; `store`
confirms only when all are gone. A known file whose frontmatter id is removed or made
invalid stays that memory's file (problem, not served) instead of a removed-on-disk
deletion. `delete()` on a removed-on-disk tombstone starts a real deletion (copies
removed, requester recorded). Journal `ref.path` only for the exact
`<ns>/<yyyy>/<mm>/<id>.md` layout (parseLayout); no schema change. Tests:
`tests/e2e/memory-store-review5.test.ts` (marker absent from every file, log, event,
index after each delete).

### PR #5 review 6 fixes (2026-12-06)

A delete removes only the record's own files: frontmatter id + provenance namespace,
paths the store linked (incl. Nova's layout path `<ns>/<yyyy>/<mm>/<id>.md`), or an
`<id>.sync-conflict-*.md` holding no other memory; a plain note `<id>.md` or another
memory named `<id>.x.md` survives. Ids are per namespace: records keyed by
`<id>@<ns with / as .>` in every map; tombstones `.tombstones/<key>.json`, `.deleting/<key>.json`,
temp files `.tmp/<key>.<hex>.tmp` (layout change, no migration). Duplicates only within
a namespace. `read`/`delete` take optional `{ namespace }` (exact); ambiguous id in scope =
409; hub `?namespace=` on GET/DELETE `/api/memory/:id`; retrieval reads with the hit's
namespace. `MemoryIndexPort.remove(id, namespace)` (port not on main, still 1.0.0); grep
index keyed by (ns, id). Logs and returned errors carry error codes only (no Node
message, no absolute or owner-typed path). Semver import parser: side-effect import no
longer swallows declarations. Tests: `tests/e2e/memory-store-review6.test.ts`.

### PR #5 review 7 fixes (2026-12-06)

1. Delete after the main file was removed while the hub was down: `open()` reads the
   journal's (namespace, id) pairs and turns a known record whose files are all gone
   into a removed-on-disk tombstone; `delete()` with no live record and no tombstone
   looks for copies left in the caller's namespaces (`#leftBehind`: a copy holding the
   id + namespace, an `<id>.sync-conflict-*.md` holding no other memory, or a journal
   line) and runs a real deletion. 2. Frontmatter parsed with `yaml` 2.9.1 (dependency of
   `@nova/core`): core schema, no explicit tags, uniqueKeys, stringKeys, maxAliasCount 16,
   depth 32, no timestamps; extra keys kept as `[key, value][]` and written back as YAML.
   3. read/update errors carry id + code only; scan lists a file only to a caller who
   sees its folder and its provenance namespace; files in no namespace's folder only to
   `scan(scope, { owner: true })` (hub sets it from the principal; `MemoryScanOptions`,
   port still 1.0.0, not on main). 4. A `deleted` tombstone no longer makes a later delete
   ambiguous next to a live record. 5. Conflict-copy matching excludes child namespace
   folders (known namespaces). Tests: `tests/e2e/memory-store-review7.test.ts`.

### PR #5 review 8 fixes (2026-12-06)

1. Frontmatter bounded: `uniqueKeys: false` + a Set per map (linear; yaml's check was
   quadratic: 134k keys took 218 s); block <= 64 KiB and <= 1,000 top-level lines
   checked on the text before parsing, <= 10,000 values while visiting; a scan/locate
   yields to the event loop every 16 files. 2. `.links/<key>.json` (new on-disk file):
   per record, `{key, files: [{path, file: "dev:ino:birthtime"}]}`, written atomically
   on write/follow, removed when the deletion's store target confirms (asked-for or
   removed-on-disk). A file is matched by file identity, then path; a broken file whose
   `id:` line (`sniffId`) names a known record in the deepest namespace folder is that
   record's. A broken/oversized/frontmatter-less linked file stays the record's (problem,
   deletion target, no tombstone). At open (and on later scans for held ones), no
   removed-on-disk tombstone while an unlinked unparsable file sits in the namespace
   folder (`#heldMissing`, reported on the namespace folder). 3. Delimiters only at
   column 0. 4. No id from the layout path: a no-frontmatter file is a memory only if
   linked. 5. `#strayTops` skips namespace-named folders (owner scan counted twice).
   Tests: `tests/e2e/memory-store-review8.test.ts`.

## Done (Phase 0)

- Contracts (versions in `contracts/versions.json`):
  - `ports/service-runtime.port` 1.0.0, `ports/event-bus.port` 1.0.0,
    `ports/request-auth.port` 1.0.0, `ports/service-manager.port` 1.0.0
  - `schemas/service-record` 1.0.0 (new); `schemas/service-manifest` 1.0.0 -> 1.1.0
    (optional `run.process`: command, args, cwd, env)
- Contract suites: `tests/contract/service-runtime/`, `tests/contract/event-bus/`, `tests/contract/request-auth/` (vendor-neutral, harness `requestAuthContract`; proven on a reference fake; issue #9 for Track B).
- `adapters/runtime-process/`: child-process runtime, manifest.yaml, README; passes its suite.
- `core/hub/event-bus.ts`: in-process bus; passes its suite. Fails closed
  (ADR 0001): `packages/shared/src/event-validator.ts` looks each event's
  schema up with `eventSchemaRef()` and refuses a type with none (never the
  envelope alone); `createEventValidator().register(type, schema)` adds an
  extension type by `$id`, refusing core/duplicate types and open payloads.
  The port's `publish()` takes `BaseEvent` only (no raw `EventEnvelope`).
- `service.health-changed` payload: `{serviceId, previous, current: HealthStatus,
  missingCapabilities?}` (no health message in events).
- `services/service-manager/`: registry on plain JSON files, install / update
  (stage -> health gate -> promote, else auto rollback) / one-click rollback,
  restart recovery, designed health polling, `service.health-changed` events.
- `core/hub/`: node:http API (`/health`, `/api/services...`, SSE `/api/events`),
  default-deny auth seam with `--dev-auth` (random bearer token per start,
  `<dataDir>/dev-auth-token` 0600, loopback only, no proxies), browser guards
  (Host / Origin / Sec-Fetch-Site / JSON content type), env values redacted,
  composition root from a JSON config; `npm run hub`.
- Boundary rule: composition root may import `services/*` (to wire the
  in-process Service Manager). Flagged to the owner (see below).
- `npm run ci` green; live demo done (install -> green -> kill -9 -> red + event;
  default deny; restart restores from disk; SIGINT stops all children).

## Operating model (owner, 2026-12-06; docs/spec/19-operating-model-fix.md)

Merge own PR when CI is green + a fresh-context reviewer subagent (spec, structure doc, diff only) finds nothing blocking + screenshots for design PRs. Merge commits, not squash. Never ask the owner to relay to Codex: file a `cross-tool` issue. Never pause. Report only merges, audit-blocker issues, decision items.

## Open PRs (stack)

- #1-#7, #13, #16, #18, #22 (4c9f393), #23 (25578e8): MERGED.
- #8 (e1c9a1b), #26 (051f06c), #33 (b07090c), #27 (8fdbbaa), #29 (aebe955): MERGED.
- #30 phase1/activity -> main. Activity view; review 4 fixed, ready for review 5.
- Fixes flow down by merge; never force-push. Worktrees: .worktrees/p0-1-foundation, p0-3-contracts, p0-2-design-system, p0-3-hub, p1-2-memory, p1-4-agents, p1-3-chat, p1-3-console.

## Next

1. Merge #30 under the spec-19 gate (CI green + clean fresh-context reviewer + screenshots).
2. PR #4: RequestAuthPort suite landed (issue #9 answered); Track B runs it against Authentik
   (declare `idpUnreachable` in the harness). PR #4 review fixes (2026-12-06): dev token sign-in,
   browser guards, process-group reaping, Service Manager contract suite, `exited` state.
   Downstream (#5-#8) must adapt: console sends `Authorization: Bearer <dev token>` and
   `Content-Type: application/json`, its origin goes in `allowedOrigins`, events via fetch stream.
3. Remaining Phase 1: novad + agent-seat seam (subscription seats are CLI agents driven on their machine, #10/#13b; needs Go); restore-proof flow + recovery page (restic adapter is Track B).

## Blockers / owner items

- Owner questions raised by PR #4 (conservative reading taken in code):
  1. Composition root importing `services/*` (boundary rule extended).
  2. Namespace for service health events: used `system` (configurable).
  3. `/health` is behind sign-in too; Uptime Kuma will need a credential or a public liveness route.
  4. "Not signed in" reuses `permission-denied` (no new `unauthenticated` error code); HTTP 401.
  5. No automatic restart of a crashed service (it is reported unhealthy only); restart policy undecided.
  6. Update to a lower version is allowed (any different version); only "same version" is refused.
- Decision items raised 2026-12-05: approval-tier rulebook location, unsigned packages policy, where skill permissions live, deletion tombstone; variant pick for #3.
- Docker: working since 2026-12-06 (docker 29.6.1, Compose v5.3.0).
- Go not installed — needed for novad (Phase 1 item 1).
  4. Agent runs carry ONE namespace (schemas/run); "inherits namespaces" read as: the run's
     namespace equals or lies below one of the spawner's.
  5. Daily pacing past the cap: default "defer" (new runs wait; running runs pause until the
     next day); "refuse" is configurable. Day = calendar day in a configured time zone.
  6. A subagent's budget is reserved out of its coordinator's remaining envelope; its spend
     is charged to the coordinator when it finishes.
  7. A coordinator finishing (any outcome) cancels its unfinished subagents; owner pause/stop
     cascade to subagents.
  8. Seat usage limit with no other eligible seat: parks with a question (per the brief);
     auto-resume after the seat's retry time could replace the question.
  9. Workspace leases ARE released when a run finishes and its last call has ended (changed
     in the fifth PR #6 review; retention waits for the release). The workspace port says
     release() keeps changes nobody took, so the Runs engine #19 accept/reject still decides
     what happens to them. A run holding a workspace stays on its machine until it is
     released (sixth review). Default max concurrent per machine = 4.
  12. Handoffs are at-least-once (a handler may see one twice; dedupe by runId + kind). A result
     whose own spend crosses the run's envelope or the daily cap is kept (succeeds); the limit
     applies from the next step.
  10. maxDurationSeconds counts running time only (not queued, paused, parked, or hub down); changed in the third PR #6 review.
  11. No limit on concurrent idle-loop runs (spec says "the" idle loop; not enforced).

## Phase 1 item 1 — novad + pairing + mesh (branch `phase1/novad`, worktree `.worktrees/p1-1-novad`)

Status: built, all gates green locally, PR open (not merged).

Done:
- Contracts: `schemas/device` 1.0.0, `schemas/pairing` 1.0.0, `ports/device-registry.port` 1.0.0
  (pairing, signed device requests, presence, peers); `events/base-events` 2.0.0 with five
  content-free device events (ADR 0004; #6 also bumps base-events: whichever merges second
  regenerates and takes 3.0.0; done: #6 merged main in 2026-12-06 and took 3.0.0). Cross-language vectors: `tests/fixtures/device-identity/vectors.json`.
- Contract suite `tests/contract/device-registry/` (14 cases + restart case), run against
  `core/devices/registry.ts` (FileDeviceRegistry: 0600 JSON, code digests only until claimed,
  5 wrong codes cancel open pairings, replay/skew checks, offline sweep).
- Hub routes: owner `/api/pairings*`, `/api/devices*`; novad `/api/device/{claim,pairing,heartbeat,unpair}`.
  Validators in `packages/shared/src/device-validator.ts`, wired by the composition root.
- `apps/novad` (Go, stdlib only): pair (code from stdin, pins the hub key), run (heartbeat,
  peer probes, local /health), status, unpair. Mesh: tailscale (`status --json`), loopback-dev, off.
- e2e `tests/e2e/novad.test.ts`: real hub + two real novad processes: pair -> online -> direct
  reach -> unpair -> offline; leak checks over logs, events, API answers, process args/output.
- CI: setup-go + `npm run test:novad`; `npm run ci` runs it.
- Verified live on this machine: novad read the real Windows Tailscale client from WSL
  (running, 2 addresses, DNS name) and the hub accepted the report.

Review fixes (2026-12-06, PR #16 review):
- B1: a 401 no longer unpairs. The hub answers refused device requests with a reason
  (`unknown-device`, `clock-skew` + hubTime, `predates-restart`, `replay`, `bad-signature`,
  `malformed`, `unsigned`) and signs every device answer (`Nova-Hub-Signature`, over key id,
  request nonce, status, body). novad forgets its key only on a correctly signed
  `unknown-device`; anything else keeps the key, logs the real reason (clock offset), backs off.
  `novad pair` follows the same rules while waiting.
- Hub computes health from the checks (worst; none -> unknown; inconsistent report refused;
  schema: a verdict needs >= 1 check). Presence computed on read. Offline: `lastReport` marked
  stale, peers get no addresses. Replay floor after restart (start time + persisted
  `lastAccepted` per key). One pairing per key. Device/pairing ids drawn again on collision.
  Refusal log lines aggregated per reason per minute.
- Contract suite feeds the shared vectors through the registry and the harness's identity
  helpers (core/devices/identity.ts); vectors gain hubAnswer and peerProbe.
- novad: peers probed only on mesh addresses, and reachable only if they sign a fresh challenge
  with the key the hub introduced (`Peer.publicKey`). 2xx hub answers must be signed. Default
  state dir `~/.local/state/nova-novad`; refuses a dir holding `identity.json`. Pairing code not
  echoed on a TTY. Pairing command keeps the owner's scheme/host.
- Schemas `device`/`pairing` and the port are new in this PR, so they stay 1.0.0.

Next / owner items: see the PR body (hub TLS vs tailnet encryption, Headscale manifest kind,
second real machine, WSL port reach).
