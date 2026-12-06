# Nova in plain words — every feature, one line each

Written 2026-11-17 so the whole system fits in one read. No codes, no
task numbers. Status key: **Ruled** = you decided it. **Building** =
in the current build plan. **Later** = decided, but not in version one.
**Open** = still needs your word.

## The shape

- **Hub and spokes** — one always-on machine (your Beelink) is the hub.
  Every other machine runs a small Nova program. The hub holds the
  shared things; the spokes do the work where it lives. *Ruled.*
- **Driving** — any device can drive any other. Your phone can run a
  task on the Dell; the Dell can run one on the work laptop. *Ruled,
  building in Phase 1a.*
- **Namespaces** — everything is filed under personal, work
  (vividcloud), or a named client. The three never mix. Accounts stay
  on their own machines; what is shared is content, not logins.
  *Ruled.*
- **Approvals (tiers)** — Nova asks before risky things. Small things
  run and report. Bigger things wait for your tap. The biggest
  (spending in a checkout, applying an infrastructure plan, restore)
  need your answer plus a typed word. *Ruled by you, all 35 setup
  answers recorded.*

## Memory — the part you said matters most

- **Shared memory** — one memory, held on the hub, used by every agent
  on every machine. Claude on the Dell and Claude at work read the
  same memory (inside its namespace). *Ruled, building in Phase 1a.*
- **Memory is files** — plain files you can open, read, fix, and take
  with you. Not a database you can't see into. *Ruled.*
- **The Brain** — the visual map of the memory: Nova as a black hole
  at the centre, your knowledge arranged around it. This is the
  "cool UI" — you named it as core value on 2026-11-17. *Design
  accepted; building later in Phase 1.*
- **Provenance** — every memory says where it came from and when.
  Nothing appears from nowhere. *Ruled.*
- **Real deletion** — delete means gone: from the store, the indexes,
  and future backups. Old backups hide it at restore and say so.
  *Ruled.*
- **Sync** — memory and settings sync between machines, encrypted.
  Easy pairing and easy syncing were your requirements, not extras.
  *Ruled.*

## Always on

- **Proactive, reactive, looping, improving** — Nova runs non-stop
  from the always-on hub. It speaks first when something matters
  (proactive), answers at once when spoken to (reactive), keeps
  working its queue in loops between conversations, and improves its
  own skills and memory from use. All of it inside your budget caps
  and approval tiers — non-stop never means unbounded. *Your words,
  2026-11-17; the idle loop was already in the design.*

## Talking and working

- **Chat** — one conversation that can reach any machine and agent.
  General chat answers through your Claude subscription by default
  (the "Default Seat" — your pick). *Ruled, building in Phase 1a.*
- **Choosing the agent** — Nova picks which agent does a task
  (Claude, Codex, Gemini, a local model), says which and why, and you
  can override. When one agent hits a usage limit, work moves to
  another and continues. *Ruled.*
- **Runs** — bigger jobs run as a plan: plan → isolated workspace →
  checks → evidence → you accept. Nothing merges itself. *Ruled,
  building in Phase 1b.*
- **Budget caps** — monthly limits you set ($10 cheap / $70 front /
  $30 frontier / $100 total), with receipts. Background work is paced
  so it can't eat the month in a day. *Ruled by you.*
- **Decision help** — for judgement calls, a separate checker model
  gives one honest probability, where 0.5 means "genuinely unsure."
  It advises; it never decides for you. *Ruled.*

## Doing things in the world

- **Browser execution** — Nova has its OWN computer and browser
  (a sandbox, not your personal browser) for web errands: forms,
  bookings, portals. Checkout and payment always ask first. *Ruled;
  the sandbox build is a later phase. A ready-made agent (Nod, below)
  may fill this slot sooner — your call when we get there.*
- **Workflow automation** — repeatable, step-by-step automations run
  through n8n, connected as a swappable part. Nova asks; n8n executes
  the fixed recipe. *Ruled as an adapter, not built into Nova's core.*
- **Scheduled tasks** — jobs that run on a clock: morning checks,
  watches, reminders. *Ruled.*
- **Skills, connectors, plugins** — held once, on the hub. Every agent
  on every machine uses the same set. No more installing the same
  skill five times. *Ruled by you.*

## Work Ledger — the one you just asked about

- **What** — Nova watches work happen (screen recording plus which
  client workspace you're in) and drafts the paperwork: your
  NetSuite timecard (30-minute round-ups, no ticket numbers), your
  morning standup (ticket numbers allowed), and an accomplishments
  log that feeds resume updates and your portfolio site. Only
  cleaned-up accomplishments cross into your personal records.
- **Status** — **Ruled: required** (Jeremy, 2026-11-17, "definitely
  required"). Capture comes from Screenpipe (see Capture, below).
  Designed, not yet built.

## Capture

- **Screen capture** — Screenpipe-style recording of your screens and
  meetings, per machine, OFF unless you turn it on for that machine.
  Raw recordings never leave the machine. This feeds Work Ledger.
  Phones can't do this (Apple blocks it) — settled fact. *Ruled.*

## Home

- **Home automation** — your cameras and devices inside the same
  centre: Reolink cameras via Apple Home today, Home Assistant as a
  swappable part for gear Apple doesn't take. You named home as core
  value on 2026-11-17; the original plan had it as a later module.
  **Open: pull it forward, or keep it later — your word.**

## How Nova gets built — the integration-first rule

- **Rule (Jeremy, 2026-11-17):** for anything Nova was going to
  build, if a free service exists that Nova can legally use and
  integrate — n8n, Nod, or any other — Nova integrates it instead of
  building its own. Nova builds only what is left: the parts that are
  uniquely yours (shared memory, namespaces, the hub, the ledger,
  restore, the Brain).
- Current map, to be confirmed per part before Phase 1a starts:
  browser errands → Nod (candidate); workflows → n8n; screen capture
  → Screenpipe; home devices → Home Assistant; machine config files
  → Fleet; talking and coding → your existing agent subscriptions.

## Safety nets

- **Backups and restore** — nightly backups, and restore is proven by
  an actual wipe-and-rebuild test, early, not at the end. A recovery
  page works even when Nova itself is down. *Ruled, building in
  Phase 1a.*
- **Local-only means local** — a namespace set local-only never falls
  back to the cloud, silently or otherwise. *Ruled.*

## Other systems Nova works with (not part of Nova)

- **Fleet** — your dotfiles/config manager. Separate product, already
  shipped (0.6.0) and running on your machines. Nova can consume its
  files later; neither depends on the other.
- **Nod (n8n Labs)** — a ready-made personal agent with its own
  browser, released 2026-11-10. Evaluated 2026-11-17 as a possible
  managed part inside Nova (browser errands). Not adopted; your call.
- **n8n** — the workflow engine above. Separate; Nova connects to it.
- **OpenClaw** — another agent system; ruled a managed peer (Nova can
  supervise it; it is never the main system).

## Where the build stands today (2026-11-17)

- Design: finished. Every area decided, including all 35 setup
  answers (the last one — partial admin rights on the work Mac —
  answered by you today).
- Phase 0 (preserving the old code and setting up the new repo):
  nearly done; a short chain of builder steps remains.
- Phase 1a (the first working Nova: hub, chat, driving, memory,
  restore): not started. This page is the scope it should be
  re-checked against before it starts.
- Nothing about Nova is in daily use yet, because no version has hit
  production quality — your words, and the reason 1.0.0 waits for
  your declaration on every project.
