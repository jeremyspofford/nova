# core/hub

The hub process: an HTTP API (node:http), the in-process event bus, and the
composition root that wires adapters and services together.

```sh
npm run hub                    # denies every request (no sign-in configured)
npm run hub -- --dev-auth      # DEV ONLY: prints a sign-in token; see "Dev sign-in" below
npm run hub -- --config <file> # another config; see composition-root/config.ts
```

Dev config: `composition-root/hub.dev.json` (listens on 127.0.0.1:7300, data
in `.tmp/hub-data/`, service logs in `.tmp/hub-data/logs/`).

Its local seat answers once the model gateway runs: `npm run llm -- start`
(`adapters/llm-litellm/README.md`).

It also serves the built console at `/`, without signing in, when the config's
`console.dir` holds one (`console-files.ts`, `apps/console/README.md`). Those files
hold nothing of the owner's; everything else still needs a sign-in.

## API

| Route | |
|---|---|
| `GET /health` | hub status, version, uptime, components (service manager, runtime, event bus, auth) and every service's version, state and health. 200 while the hub's own parts are up (`degraded` when a service is not healthy), 503 when a hub part is unhealthy. |
| `GET /api/services` | every installed service (`ServiceRecord`) |
| `GET /api/services/:id` | one service |
| `POST /api/services` | install; body: a service manifest (JSON) |
| `POST /api/services/:id/update` | stage, health-check, promote or roll back; body: the new manifest |
| `POST /api/services/:id/rollback` | one-click rollback to the previous version |
| `GET /api/events?types=service.*` | server-sent events, only from namespaces the caller may access |
| `GET /api/agents?status=running,queued` | background agent runs in the caller's namespaces: `RunView[]` (run, worker, what it is doing, elapsed ms, spend) |
| `GET /api/agents/:id` | one run (404 when outside the caller's namespaces) |
| `POST /api/agents/:id/pause` / `resume` / `stop` | owner pause (subagents too) / undo it / cancel (subagents too); the owner only (403 for any other principal) |
| `POST /api/agents/:id/answer` | answer a parked run; body `{ "answer": "..." }`; the owner only (403 for any other principal) |
| `GET /api/seats[?namespace=&task=&machine=&seat=]` | the seats with availability, whether something serves them (`connected`), whether they are on a turn now (`busy`; a seat takes one at a time), and the Default Seat. The owner sees every seat; any other principal only the seats usable in its namespaces (a cloud seat is not usable in a local-only namespace). With `namespace`, the seat Nova would pick, the plain-words reason, every seat considered, and whether an override (`seat=`) was honoured. The picker is given only the seats the caller can see, so no reason or list names another; `task`, `machine` and `seat` must be identifiers (400 otherwise, value not echoed), and a value that matches no visible seat is never named back. A busy seat is still picked, and its reason says it is busy. A seat that is not connected is never picked, and the reason says why in plain words. A subscription seat is connected when a paired machine whose name is the seat's `machine` runs novad and offers the seat (see "Seat driving" below); otherwise "it is not connected: no paired machine named beelink offers it" (or "its machine beelink is offline"). A seat whose machine reports its CLI missing or not signed in reads offline with that reason |
| `GET /api/sessions` | `{ sessions, unreadable, unreadableIds? }`: chat sessions in the caller's namespaces, newest first. A session's `seatReason` that names a seat the caller cannot see is replaced by a neutral one; a caller who cannot see the session's own seat gets no `seatId`, `agent`, `account`, `machine` or `pinnedMachine` and `seatHidden: true`. A `session.json` that does not fit the session shape is logged (by code) and skipped, never a failed list, and counted in `unreadable` (the caller's namespaces only; a file whose namespace is unknown counts for the owner only); the owner also gets the skipped ids in `unreadableIds`. An unknown session id answers 404 "no session with that id (unknown-session)", naming the id only when it is a valid id |
| `POST /api/sessions` | body `{ namespace, project, machine?, seat?, task?, startId? }`; `startId` is the client's own id for this Start (like `sendId` below): a repeat by the same principal gets the session the first one made (remembered until the hub restarts; other fields under the id are 409); the session keeps its `task` (default `chat`) and the machine it was limited to (`pinnedMachine`), and a move to another seat picks under both; the picker chooses the seat (owner override wins unless it breaks a hard rule) and the session is on that machine/seat/project/namespace (it moves only when its seat hits its usage limit, see below). The session records where its seat runs (`seatLocation`) and whether it has used a local-only scope (`localOnly`, sticky); 201 `{ session, pick }`. With no seat connected (none is in this build yet) 503 "No model seat is connected yet, so nothing can answer. ..." and no session |
| `GET /api/sessions/:id/messages` | the session's messages, oldest first. A caller who cannot see the seat that wrote a message (or the session's seat) gets no `seatId`, `provenance.agentId`, `provenance.deviceId` or `usage.model`, and a seat author reads as `hidden-seat`; the stream's events follow the same rule. A message file that cannot be read (other than one deleted meanwhile) or parsed, or a session folder that cannot be listed, fails the list with 503 and a code, never a list with a silent gap. An owner message without a stored reply says what became of it in `reply`: `{ state: "running" }` (with `unheard: true`, for whoever sent it, when nobody is connected to it any more: a new message of theirs in the session ends it), `{ state: "none", error? }` (why, for whoever sent it and the owner, while the hub remembers), `{ state: "stopped" }` (someone stopped it; known until the hub restarts), or `{ state: "deleted" }` (it had a reply, which was deleted) |
| `POST /api/sessions/:id/messages` | body `{ text, sendId? }`; stores the owner's message, then streams server-sent events (with keep-alive comments every 15 s). `sendId` is the client's own id for this Send (16 to 64 of `A-Za-z0-9_-`): a repeat of the POST with the same id, by the same principal in the same session, is never stored or run twice. It joins the reply still running, or gets the stored message and reply (or an `error` when no reply was stored); other text under the id, or a message deleted since, is 409. Only the principal that sent it sees it in the message list. A reply whose listener is gone runs on for 10 s, or until the same principal sends another message in the session. Events: `owner-message`, `seat-changed`? (the seat hit its usage limit and the session moved: from, to, reason), `seat`, `context` (what went into the model's context and why), `text`..., then exactly one `reply` (stored) or `error`, even on an unexpected failure. A usage-limited seat hands the session to another seat the poster can see (spec 13 #10) and the same message is answered; a local-only session moves only to a local seat; if none qualifies the error says so. A session that has used a local-only scope never goes to a cloud seat, and a seat whose location changed since the session recorded it is refused (409). A local seat or local-only session sends placement `local-only` to the provider; a reply from a model that is not local is discarded and the seat marked offline. If the session's seat is no longer connected the stream ends with an honest error ("No model seat is connected yet ..." or one naming a connected seat that could take over), never a made-up reply. For a cloud seat nothing from a local-only namespace goes into the request: not memory from a local-only namespace below the session's, not a SOUL file kept in one (the file is opened once and its namespace taken from the open file, so a link repointed meanwhile cannot mislead it; a SOUL file with more than one hard link is withheld from cloud seats and logged as `soul-hardlinked`), not a reply a local seat wrote. The journal records who acted: `session.created` and `message.appended` carry the actor's role (owner, agent, or system for a device or service) and the actor. |
| `POST /api/sessions/:id/messages/:mid/stop` | stops the reply being written to that message, at its source, and waits for it to have ended (5 s at most). It names the message, so it never stops a later reply. No body; the same principals as posting, except that a paired machine may stop only the reply to a message it sent itself (403 otherwise: it gains none of the owner's powers); the owner and the owner's paired phone stop any. Answers `{ state }`: `stopped` (nothing of it is stored; its stream ends with an `error` that says `stopped: true`; asked again, the same answer), `finished` (the whole reply was stored first), `none` (no reply was being written) or `stopping` (told to, not ended yet). The journal notes `message.reply-stopped` |
| `DELETE /api/sessions/:id/messages/:mid` | real deletion: the message's file is removed first; the journal then keeps its id and who deleted it (actor kind and id), retried, and a line that still fails is logged (the delete took effect and answers 200). The same principals as posting: a `user` principal is 403, like memory DELETE |
| `GET /api/backup` | owner: `{ status, snapshots }`: the backup status (`schemas/backup-status`: last backup, last restore-proof, last restore, next runs) and the snapshots (ids, times, tags, counts). See "Backups" below |
| `POST /api/backup/run` | owner: back up now; 201 with the run; 409 while a backup or restore-proof runs; 503 with no engine, or when it cannot be made (a wrong backup key too: never 401, which is the caller's sign-in) |
| `POST /api/backup/proof` | owner: run the restore-proof now; 200 with `passed` or `failed` and counts |
| `POST /api/pairings` | owner, at the hub's machine: start a pairing. Body `{ "kind": "phone" }` pairs the owner's phone: it answers `{ pairing, code, addresses }` (the `https://` addresses a phone opens Nova at, from `publicHosts`), and starting one ends any other phone pairing in progress. Otherwise a machine; it answers the pairing code (shown once), the hub's identity and the `novad pair` command to copy, with the address the owner reached the hub at (https when the connection, the browser's Origin, or a local TLS proxy's `X-Forwarded-Proto` says so) |
| `GET /api/pairings` | owner: pairings waiting for a claim or a confirmation |
| `GET /api/pairings/:id` | owner: one pairing, with the claimed key's fingerprint to compare |
| `POST /api/pairings/:id/confirm` | owner: body `{ "fingerprint": "..." }`, the one novad printed; a different one cancels the pairing |
| `POST /api/pairings/:id/cancel` | owner |
| `GET /api/devices` | owner: every paired device (`DeviceRecord`): presence computed when read, health computed by the hub from the report's checks, and the last report (marked `stale` while offline) |
| `GET /api/devices/:id` | owner |
| `POST /api/devices/:id/unpair` | owner: the device's key is refused from now on; a phone's open requests and streams end at once |

The pairing and device routes above are refused (403) from a paired phone and from anywhere but the hub's own machine: a loopback peer, no forwarding or `Tailscale-*` header, and the machine's own name as Host.

Chat data lives under `<dataDir>/chat/` (`sessions/<id>/session.json`, one
`<message id>.md` per message, `.journal/` with content-free lines, `.tmp/`
for atomic writes, named by ids and emptied at start; see `core/chat/store.ts`). Seats and local-only namespaces are configured under
`seats` and `namespaces` in the hub config (`core/seats/config.ts`); a seat label is plain text on one line, at most 64 characters. A reason that lists skipped seats names at most 8 and counts the rest, and a session's stored `seatReason` is cut at 2000 characters, so making or moving a session never fails on length.

Spawning is not an API route yet: sessions, the scheduler and the proactive
loop spawn in code through `AgentRuntimePort`. See `core/agents/README.md`.

```sh
npm run hub:agents-demo -- --spawn 3   # DEV ONLY: hub + a demo "count-files" worker, 3 runs
```

### Backups

`docs/plans/phase1-backup-restore.md`, `core/backup/README.md`. With a `backup` setting
in the config (repository, passwordFile, optional stateDir, backupAt, proofAt, timeZone,
keep, afterDeleteMs; see `composition-root/config.ts`) the hub backs up memory, chat,
agents, devices and services every night, checks the newest backup by restoring it into a
scratch folder (the restore-proof), backs up a minute after a deletion, and reports it all
as the `backup` component of `/health` and in `<stateDir>/backup-status.json`. The hub
refuses to start if the key file is readable by group or others or sits inside a
backed-up folder. The backups are made by restic; how to turn them on is in
`adapters/backup-restic/README.md`. Without restic the hub starts, and health says so.

Restore runs with the hub stopped, on the hub machine:

```sh
npm run hub:restore -- --config <hub config> --list          # the snapshots
npm run hub:restore -- --config <hub config> [--snapshot <id>]   # asks you to type "restore"
npm run hub:restore -- --config <hub config> --accept-unverified # go on although memory or message files differ from the backup's own list
npm run hub:restore -- --config <hub config> --accept-unread-newer # go on although a newer backup cannot be read (deletions only it recorded may come back)
npm run hub:restore -- --config <hub config> --recover       # after an interrupted restore: put every folder back
npm run hub:restore -- --config <hub config> --clear-lock    # remove a data lock whose holder is not running (asks you to type "clear" when that cannot be told)
npm run hub:restore -- --config <hub config> --remove-replaced   # remove the folders restores replaced (type "remove")
```

The hub and a restore share one lock (`<stateDir>/data.lock`): the hub does not start
while a restore runs or after one was interrupted (run `--recover`), and a restore does
not run while the hub does; every mode but `--list` takes that lock, and all but
`--recover` refuse while a restore is interrupted. A restore refuses a snapshot holding a
symbolic link (hard links come back as separate copies), checks it against its own file
list (files the hub rewrites in place by their schema), reads the deletion records of every
newer backup (it stops if one cannot be read) and keeps anything deleted (or unpaired)
after that snapshot deleted, in the data and in later backups, puts each folder back with
journaled renames, keeps the folders it replaced as `<folder>.replaced-<time>` (deletion
does not reach them: `/health` says they are there until `--remove-replaced`), and offers
to put the snapshot's hub config and SOUL file back where the config says (type `put
back`); otherwise they stay in `<stateDir>/restored/`.

### Device routes (novad)

These do not use the owner's sign-in (the browser guards still apply). The
claim carries the one-time pairing code; every other request is signed with
the device's Ed25519 key (`contracts/ports/device-registry.port.ts`). See
`apps/novad/README.md`.

| Route | |
|---|---|
| `POST /api/device/claim` | body `PairingClaimRequest`; 403 for a wrong, spent or expired code |
| `GET /api/device/pairing` | signed with the claimed key: how the pairing stands |
| `POST /api/device/heartbeat` | signed: body `DeviceReport`; answers `HeartbeatResponse` (next interval, peers) |
| `POST /api/device/unpair` | signed: the device leaves (a phone too: signing out) |
| `POST /api/device/seats/poll` | signed: body `SeatPollRequest` (the seats the machine offers, its running turns); held up to `seatDriving.pollWaitMs` until there is a command; answers `SeatPollResponse` (start-turn / stop-turn). One poll per device is held; a newer one ends the older |
| `POST /api/device/seats/events` | signed: body `SeatEventsRequest` (each turn's text, done with usage, usage-limited with a reset time, or failed with a code, numbered per turn); answers `SeatEventsResponse` (turns to stop) |

Every answer to a request whose signature header parses carries
`Nova-Hub-Signature`: the hub key's signature over the request's key id and
nonce, the status and the body. novad checks it against the key it pinned.
A refused signed request is a 401 with a machine-readable reason next to the
error: `{ "error": {...}, "refusal": { "reason", "hubTime" } }`, reason one of
`unknown-device`, `clock-skew`, `predates-restart`, `replay`, `bad-signature`,
`malformed`, `unsigned`. novad forgets its key only on a signed
`unknown-device`. Refusals are logged once per reason per minute, with a
count of the ones in between.

The device registry keeps paired devices in `<dataDir>/devices/devices.json`
and the hub's own key in `<dataDir>/devices/hub-identity.json` (both 0600).
Pairings in progress live in memory only: a hub restart ends them. After a
restart every device reads offline until its next heartbeat, and a request
stamped before the restart (or not after the last request accepted from that
key before it, kept in `devices.json` as `lastAccepted`) is refused as
`predates-restart`. A phone's claim says `"kind": "phone"` and must match the
pairing; a phone is not a machine: it reports nothing, drives no seat and gets
no peers (403 on those routes). Config:
`"devices": { "heartbeatMs", "offlineAfterMs", "pairingTtlMs" }`.

#### Seat driving

`docs/plans/phase1-seat-driving.md`. The composition root builds a
`SeatRelay` (`core/seats/relay.ts`, `SeatDriverPort`) for the subscription
seats in `seats.list`, and gives chat a provider per seat over it
(`core/seats/driven-provider.ts`): each message is one fresh headless run on
the seat's machine, the reply streams back through the same SSE events as an
API seat's, and a usage limit the machine reports marks the seat
usage-limited and moves the session (spec 13 #10). Only the machine bound to
a seat (paired name = the seat's `machine`) may drive or limit it. A turn
whose machine goes quiet ends with an error and the machine is told to stop
it. Config, all milliseconds and optional:
`"seatDriving": { "pollWaitMs": 20000, "staleAfterMs", "firstEventMs": 120000, "idleMs": 600000 }`.
`/health` lists the relay as the `seats` component.

There is one seat list: `seats.list`. The background runtime takes its
scheduling slots from it (a seat's optional `maxConcurrent`; a seat's machine
missing from `agents.machines` is added with 4 slots). `agents.seats` is gone
and refused with a message saying so.

Errors: `{ "error": { code, message, retryable, details? } }` (the shared taxonomy, `contracts/errors/`).

Responses never show a service's environment values: `run.process.env` keeps
its variable names, every value reads `"[redacted]"`.

## Browser guards (every request, before sign-in)

So that a web page open in the owner's browser, or a DNS-rebinding page,
cannot drive the API:

| Rule | Refused with |
|---|---|
| `Host` must be `127.0.0.1`, `localhost` or `[::1]` at the hub's port, or one of `listen.publicHosts` in the config | 421 |
| `Sec-Fetch-Site: cross-site` | 403 |
| an `Origin` other than the hub's own or one in `allowedOrigins` in the config | 403 |
| a request body without `Content-Type: application/json` | 415 |

They apply to every method, `GET /api/events` included. An origin in
`allowedOrigins` (e.g. the console's dev server, `"http://localhost:5173"`)
gets CORS answers: `OPTIONS` preflight (methods GET, POST; headers
`authorization`, `content-type`) and `Access-Control-Allow-Origin` on
responses. No other origin does.

An event-stream client that stops reading is dropped once 1 MiB is queued for
it, and its subscription ends.

## Sign-in seam

Every request goes through `RequestAuthPort` (`contracts/ports/request-auth.port.ts`)
before routing. Default: `DenyAllRequestAuth`, so a fresh hub serves nothing.
Both implementations here pass the port's contract suite
(`tests/contract/request-auth/hub-auth.test.ts`).

### Dev sign-in (`--dev-auth`)

`--dev-auth` switches on `DevTokenRequestAuth`. At every start the hub makes a
random token (32 bytes, base64url), prints it once to the terminal and writes
it to `<dataDir>/dev-auth-token` (mode 0600; removed on a clean shutdown). A
request is the owner only when it carries

```
Authorization: Bearer <token>
```

and comes straight from this machine (loopback peer, no
`Forwarded`/`X-Forwarded-*`/`X-Real-IP` header), to a hub that listens on a
loopback address. No token, wrong token, or a token from an earlier start:
401. The Host asked for must be this machine's own (`127.0.0.1`, `localhost`,
`[::1]`): `tailscale serve` passes the tailnet name on, so a request through it is
refused even if every forwarding header were stripped. That is what refuses `tailscale serve --tcp`
(or `funnel --tcp`), which forwards raw TCP and adds no header at all; never use
either. It is a command-line flag
only, never a config setting.

### A paired phone

`PairedPhoneAuth` stands in front: a request signed (`Nova-Device-Sig-V1`, over
the request target as sent, the body and a single-use nonce) by a phone the
owner paired is the owner, with the dev sign-in's namespaces, `via:
"paired-phone"` and its `deviceId` (owner, 2026-12-06; spec 13, Amendments). It
works without `--dev-auth`, through `tailscale serve`; any other request goes to
the sign-in behind it. A refused signature is a 401 with the `refusal` reason
(see Device routes) so the phone can tell a wrong clock from a removal. The hub
keeps only the phone's public key; nothing it stores or logs signs anything.
`lastSeenAt` is saved at most once a minute. A signed request from a paired
machine is not the owner (403).

```sh
npm run hub -- --dev-auth
curl -H "Authorization: Bearer $(cat .tmp/hub-data/dev-auth-token)" http://127.0.0.1:7300/health
curl -H "Authorization: Bearer $(cat .tmp/hub-data/dev-auth-token)" \
     -H "Content-Type: application/json" --data @manifest.json http://127.0.0.1:7300/api/services
```

A browser client (the console) needs the token too, and its origin in
`allowedOrigins`. `EventSource` cannot send an `Authorization` header, so it
reads `/api/events` with `fetch()` and a streamed body.

Web SSO (Authentik, #27) lands as an adapter behind the same port, wired in
`composition-root/build.ts`, with a break-glass local admin. Nothing else in the
hub changes when it does. `/health` is behind sign-in too, for now: an external
watchdog (Uptime Kuma, #37) will need its own credential or a public liveness
route; that is an open owner question.
