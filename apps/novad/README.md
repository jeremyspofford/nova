# novad

Nova's small program on every machine (#5a in `docs/spec/13-build-vs-integrate-map-v3.md`).
Go, standard library only, one static binary. This first slice does three things:

1. **Pairs** the machine with the hub.
2. **Keeps it present**: a signed heartbeat with an honest health report and
   what the machine's mesh client says.
3. **Lets machines see each other**: the hub introduces the other paired
   machines, and novad checks it can reach each one directly over the mesh.

4. **Drives the subscription seats it is allowed to**: Claude Code on this
   machine answers chat through the hub (see "Seat driving" below).

5. **Shows the recovery page** on the hub machine (see "Recovery page" below).

Wake-on-LAN and self-heal are later slices.

## Pairing a machine

On the hub (signed in as the owner), start a pairing:

```sh
curl -X POST -H "Authorization: Bearer $(cat .tmp/hub-data/dev-auth-token)" http://127.0.0.1:7300/api/pairings
```

The answer holds a **pairing code** (shown once, single use, 10 minutes) and a
**command** to copy to the machine:

```sh
novad pair --hub http://127.0.0.1:7300 --hub-fingerprint 3f2a-91c0-...
```

novad asks for the code on its input (never on the command line, so it stays
out of shell history and the process list; on a terminal it is not echoed
while typed), makes the machine's key, and
prints the key's **fingerprint**. Compare it with the one the hub shows
(`GET /api/pairings/<id>`) and confirm with it:

```sh
curl -X POST -H "Authorization: Bearer ..." -H "Content-Type: application/json" \
     --data '{"fingerprint":"<what novad printed>"}' http://127.0.0.1:7300/api/pairings/<id>/confirm
```

A fingerprint that differs cancels the pairing (another machine may have
claimed the code). novad also refuses a hub whose key does not match the
`--hub-fingerprint` in the command. Five wrong codes in a row cancel every
pairing still waiting for a claim.

Then keep the machine present:

```sh
novad run                         # reads the local Tailscale client
novad run --tailscale-bin "/mnt/c/Program Files/Tailscale/tailscale.exe"   # WSL reading the Windows client
novad run --mesh off              # no mesh on this machine
```

`novad status` shows the pairing; `novad unpair` leaves (the hub forgets the
key); unpaired on the hub, a running novad stops with exit code 3 and forgets
its key.

A hub that started over has a new key. To pair with it again: stop `novad run`,
`novad unpair --forget` (with the same `--state-dir`, if you set one), then
pair as above.

## When the hub refuses

Every hub answer to a signed request is signed with the hub key novad pinned
at pairing. novad forgets its key **only** when the hub, answering with that
key, says it does not know this machine (`unknown-device`). Anything else
keeps the key, is logged as what it is, and is retried with back-off:

- `clock-skew`: this machine's clock is more than 2 minutes from the hub's.
  The log line and the local `/health` (`clockOffsetMs`) give the offset; fix
  the clock (WSL drifts after sleep: `sudo hwclock -s` or restart WSL).
- `predates-restart`: the hub just restarted and refuses requests stamped
  before that; it clears by itself as time passes.
- `replay`, `bad-signature`, a 401 without a reason (`hub-auth-failed`), or an
  answer not signed by the paired hub: reported, key kept. Over plain HTTP
  anyone on the path can forge a 401; that alone never unpairs a machine.

`novad pair` follows the same rules while it waits for the owner: it says
once why the hub refused, keeps its pending key, and keeps waiting.

## What crosses the network

- The pairing code, once, in the claim. Nothing reusable after it: every later
  request is signed with the machine's Ed25519 key (scheme and replay rules in
  `contracts/ports/device-registry.port.ts`); the private key never leaves the
  machine.
- The report (`DeviceReport` in `contracts/schemas/device.schema.json`):
  novad version, OS/arch, health checks (`mesh`, `state-dir`) with statuses
  only, the mesh state and addresses, uptime, the local status port, and which
  peers it reached directly. No file names, no content.

- Seat driving (only with a seat list): which allowed seats it offers and
  their state (available, usage-limited until a time, or unavailable with a
  code), the turns running; then each turn's reply text, usage counts and an
  end code. The prompt comes from the hub. Never the CLI's credentials, its
  standard error, the project folders' paths, or anything else on disk.

The state file (`$XDG_STATE_HOME/nova-novad/novad-state.json`, or
`~/.local/state/nova-novad/`) holds the key seed: file 0600, directory 0700.
The default is deliberately not `~/.local/state/nova/`, where an older daemon
keeps its own `identity.json`; novad refuses to start in any state directory
that holds an `identity.json` (another daemon's key), whatever `--state-dir`
says.

## Seat driving

Design: `docs/plans/phase1-seat-driving.md`. novad drives a seat only when the
machine's own allow-list names it: `--seats <file>`, by default
`<state-dir>/seats.json` when that file exists (no file: no seat driving).

```json
{
  "seats": [
    {
      "id": "claude-sub",
      "agent": "claude-code",
      "command": "/home/me/.local/bin/claude",
      "projects": { "general": "/home/me/nova-chat", "nova": "/home/me/code/nova" },
      "turnTimeoutSeconds": 1800
    }
  ]
}
```

- `id` is the seat's id in the hub's `seats.list`; the hub binds it here when
  this machine's paired name equals the seat's `machine` (case does not matter).
- `command` is an absolute path to the CLI; `projects` maps project ids to
  absolute folders that exist. The hub names a seat and a project, never a
  command, an argument or a path: anything not in this file is refused.
- There is no permission mode: a chat turn is always read-only. A file that
  still names `permissionMode` is refused with a message saying so.
- The file and its folder must be owned by you and not writable by group or
  others; unknown fields are refused. The `command` file (after links) and the
  folders holding it must be owned by you or root and not writable by group
  or others: otherwise the list is refused, or the seat is offered as
  unavailable (`cli-unsafe`) if that changes later.
- Only `claude-code` has a driver in this slice; another agent is offered as
  unavailable (`unsupported-agent`).

**Claude Code: minimum version 2.1.323.** novad runs `<command> --version`
once per CLI file (again after an upgrade) and drives only 2.1.323 or later;
an older CLI, or one whose version cannot be read, is offered as unavailable
(`cli-unsupported`). Every turn runs with this fixed argv, which nothing in
this file or from the hub can change (design note, D4):

```
claude -p --output-format stream-json --verbose --include-partial-messages \
  --tools Read,Grep,Glob --disallowedTools 'mcp__*' \
  --setting-sources user \
  --settings '{"disableAllHooks":true,"autoMemoryEnabled":false,"permissions":{"blockReadsOutsideWorkingDirectories":true}}' \
  --no-session-persistence \
  --strict-mcp-config --mcp-config '{"mcpServers":{}}' \
  --disable-slash-commands --permission-mode dontAsk
```

Only Read, Grep and Glob exist in the session, and they refuse paths outside
the project folder (`blockReadsOutsideWorkingDirectories`; a `Read` allow rule
in your own `~/.claude/settings.json` cannot widen that, but a folder you list
there under `permissions.additionalDirectories` counts as a working directory
and stays readable). The project's and local settings files, `.mcp.json`,
hooks, MCP servers and skills are not loaded. Mods you installed yourself are
stopped too (`disableAllHooks` stops a user's own mods; a mod could otherwise
approve a call past `dontAsk` and the read block). **Not covered:** mods from
your organization's managed settings and mods built into Claude Code keep
running; no flag or `--settings` key turns them off for one run. Auto memory
is off (`autoMemoryEnabled: false`): a turn neither reads nor writes the auto
memory folder. The session is not saved to
disk (`--no-session-persistence`): no transcript of the assembled context
stays on the machine. The prompt goes on standard input.

A project folder must be the project's own folder: `/`, a top-level folder
(`/home`, `/usr`, `/tmp`...), your home folder or one of its ancestors are
refused (also when reached through a link). With `HOME` unset or empty the
seat list is refused, since novad cannot tell what the home folder is. Every
link on the way to the seat list and to the CLI is checked, including a link
to a folder anywhere along the path: each folder holding a link must be
yours or root's, the file and its own folder must be yours (or root's, for
the CLI), and none may be writable by group or others.

A CLI that reports it is not signed in is offered as unavailable
(`not-signed-in`) until `<command> --setting-sources user --settings
'{"disableAllHooks":true}' auth status` exits 0; novad asks once a minute and
never sends a prompt to ask. That probe and the `--version` check run with the
same allow-listed environment as a turn, in `<state dir>/cli-probe` (created
0700; refused if group or others can write it), never in `/tmp`, where a
planted `.claude/settings.json` (an `apiKeyHelper`, hooks) could run code. On Linux the CLI gets SIGKILL if
novad itself dies (`Pdeathsig`); on macOS and Windows a novad killed hard
leaves the CLI running until it writes again (its output pipe is gone) or its
turn ends. A normal shutdown stops every turn first, on every system.

The CLI uses its own sign-in on this machine; novad never reads or sends it.
It runs with an allow-listed environment only: HOME, PATH, USER, LOGNAME,
LANG, LC_*, TERM, TMPDIR, XDG_*, SHELL and CLAUDE_CONFIG_DIR (where Claude Code
keeps its login when it is not `~/.claude`); never ANTHROPIC_*,
CLAUDE_CODE_USE_*, AWS_*, GOOGLE_*, OPENAI_*, NOVA*, GH_TOKEN, GITHUB_TOKEN or
any *_TOKEN, *_KEY or *_SECRET (an `ANTHROPIC_API_KEY` would make a
subscription seat bill the API). When a turn ends, however it ends, novad
kills the CLI's whole process group (a CLI that closes its output but keeps
running is killed after 5 s, and the turn ends `cli-failed`). One turn per
seat at a time; the seat is free again as soon as the turn's end is sent,
while the finished CLI is still being stopped in the background. Only a
refusal signed by the paired hub ends a turn; an unsigned one is retried like
a network error. A usage limit the CLI reports is sent to the hub with its reset time,
and the seat is offered as usage-limited until then; the hub moves the chat to
another seat. novad pulls: it long-polls `POST /api/device/seats/poll` (signed)
and posts each turn's events to `POST /api/device/seats/events`; the hub never
connects to the machine.

## The mesh

Nova integrates the mesh (#3), it does not build one. `--mesh tailscale`
(default) runs `tailscale status --json` (read-only) and reports `running`,
`needs-login`, `stopped`, `starting`, `not-installed` or `error`, with the
machine's tailnet addresses and DNS name. The same client works whether the
coordination server is Tailscale's or a self-hosted Headscale.

`--mesh loopback-dev` is a development stand-in used by the tests: it reports
`provider: "loopback-dev"` and `127.0.0.1`, so it is never mistaken for a real
mesh.

## Local status

`novad run` answers `GET /health` on `--listen` (default `127.0.0.1:7310`;
`off` for none): device id, version, health (its checks plus a local `hub`
check), whether the hub answered the last heartbeat (`reachable`,
`unreachable`, `refused` with `hubProblem`), the clock offset when the hub
gave one, the mesh state, and the peers with whether each was reached
directly. Ids and statuses only.

Peers probe each other with `GET /probe?challenge=<22 base64url characters>`
on this port: novad answers with its device id and its device key's
signature over the challenge, and the prober counts the peer reachable only
when that signature checks out with the key the hub introduced. novad probes
only mesh addresses: a Tailscale peer's tailnet addresses (`100.64.0.0/10`,
`fd7a:115c:a1e0::/48`, the ranges Tailscale and a default Headscale hand out),
and the `loopback-dev` stand-in's 127.0.0.1 only when this machine runs the
stand-in too; never a LAN or internet address the hub names. For direct
reachability between machines it must listen on the mesh address (e.g.
`--listen 100.101.102.103:7310`).

## Recovery page

On the hub machine, novad shows the state of the hub's backups at
`GET /recovery` on its local status address, so the page is there when the hub
process is down or its data is gone (docs/plans/phase1-backup-restore.md):

```sh
novad run --backup-status <backup stateDir>/backup-status.json
novad recovery --backup-status <backup stateDir>/backup-status.json   # no pairing needed
```

`novad recovery` serves only the page and does not ask the hub anything; use it
when novad's own state is gone too, or after the hub unpaired this machine
(`novad run` ends then, and its page with it).

The page says, in plain words, whether the hub runs and answers, how its backups
stand, a restore that runs or was interrupted, and the one thing to do next, with
the command for it. It goes by the hub's status file
(`contracts/schemas/backup-status.schema.json`), the hub's lock and the restore's
list of steps beside it, and novad's own last heartbeat; it never waits on the
hub. A status file that is missing, damaged, cut short, too old or from a newer
Nova is said, and then nothing is shown as fine: fields this novad does not know
are left out and the page says to update novad; a value that is not in the format
is refused, not shown. Every state is listed in the design note.

It is read-only: a restore starts at the hub machine's shell with the typed word
`restore`. There is no sign-in, so it answers only connections that are from and
to this machine or the tailnet (403 otherwise), asked for by a name or address of
this machine (421 otherwise, against DNS rebinding), and only `GET` and `HEAD`
(405 otherwise). `novad recovery` refuses a `--listen` that is neither loopback nor a
tailnet address. No scripts, no outside requests (strict CSP).

The design system's tokens and component styles are inlined from copies in
`internal/recovery/`. After changing the design system, run
`npm run sync:recovery-css`; `tests/schemas/recovery-css.test.ts` fails when they
differ. Screenshots: `docs/plans/screenshots/recovery-page/`. To make the pages
they were taken from:

```sh
NOVA_RECOVERY_PAGES_DIR=<a folder> go test -count=1 -run TestWritePages ./internal/recovery
```

## Development

```sh
npm run test:novad                       # gofmt, go vet, go test
npm test -- tests/e2e/novad.test.ts      # a real hub + two real novad processes
npm test -- tests/e2e/seat-driving.test.ts  # a real hub + novad + a fake Claude CLI
```
