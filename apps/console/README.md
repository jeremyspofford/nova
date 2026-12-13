# @nova/console

Nova's console: chat in sessions grouped machine → agent → project, with the
seat each session runs on and why it was picked. It talks to the hub only over
HTTP (`src/api.ts`; routes in `core/hub/README.md`) and is assembled only from
`@nova/design-system` components (no styles of its own; `src/test/assembly.test.ts`).

## Run it against a local hub

Two terminals, from the repo root:

```sh
npm run hub -- --dev-auth          # the hub on 127.0.0.1:7300; DEV ONLY: prints a sign-in token
npm run dev -w @nova/console       # the console on http://127.0.0.1:5200/
```

Open the console and paste the token the hub printed (it is also in
`dev-auth-token` in the hub's data folder) on the sign-in screen. The hub
makes a new token each time it starts; the console then shows the sign-in
screen again, saying why. The token is kept in this tab only
(sessionStorage) and is sent only to the hub, as `Authorization: Bearer`.
The hub never hands the token to a page.

The console's dev server proxies `/api` and `/health` to the hub
(`vite.config.ts`; `NOVA_HUB=http://host:port` for another hub), rewriting
Host to the hub's address. The browser's Origin is passed through, so the
console's dev origins are in the hub's `allowedOrigins`
(`core/hub/composition-root/hub.dev.json`). Every request with a body is
`Content-Type: application/json`.

## Served by the hub, and installed

`npm run build -w @nova/console`, then start the hub: it serves the console at
its own address (`http://127.0.0.1:7300/`; `console.dir` in the hub config). A new
build is served after the hub's next start.

The built console can be installed (`pwa.ts`, the interim phone app, spec 15 item 3a):

- **Service worker** (`service-worker.js`): keeps the app's own files, so it opens
  at once and, without the hub, opens to "The hub is not answering". It touches and
  keeps nothing else: no API answer, no stream, no offline data.
- **Updates**: each build is a new worker; it checks every file's hash, takes over
  and deletes the old copy. The app looks at each opening, each time it comes to
  the front and hourly, then offers "Reload" (`src/app-update.ts`).
- **If the worker ever goes wrong**: `npm run build -w @nova/console -- --mode remove-worker`,
  and start the hub again. Each phone that then opens Nova (close it fully and open
  it twice) drops its copy and loads from the hub; the next ordinary build brings
  the worker back. A hub started without a built console is not that switch: it
  answers 401 for `/sw.js`, so phones keep the app they have until one is built.
- **Icons**: `public/icons/`, the owner's artwork (`packages/design-system/scripts/app-icons.py`).
- **Away from the hub's machine, the phone is paired** (owner, 2026-12-06; spec 13,
  Amendments). The dev token works only on the hub's own machine, never through a
  proxy such as `tailscale serve` (`core/hub/auth.ts`), so it is never asked for
  elsewhere (`awayFromHub`, `src/auth.ts`). Instead the phone makes an Ed25519 key
  that can't be read back out (WebCrypto, kept in IndexedDB; iOS 17 or newer) and
  signs every request with it (`src/phone.ts`). No cookie, no token: nothing to
  copy, and no other page can borrow it. The owner adds, sees and removes phones
  under **Phones** at the hub's machine (`src/phones.tsx`); a phone can't. Removed,
  a phone is signed out at once and forgets its key, drafts and what it showed.

On the iPhone, from nothing (checked in Chromium at an iPhone's size against a
stand-in for `tailscale serve`; not yet on a real iPhone or tailnet):

1. On the hub's machine: add `"publicHosts": ["<machine>.<tailnet>.ts.net"]` under
   `listen` in the hub config, build the console, start the hub.
2. On the same machine: `tailscale serve --bg 7300` (the tailnet needs MagicDNS and
   HTTPS certificates on). Never `tailscale funnel`: that is the public internet,
   and the hub refuses what comes through it. Never `tailscale serve --tcp` or
   `funnel --tcp` either: raw TCP forwarding adds no header, so its requests look as
   if they came from this machine. The hub still refuses the desk's sign-in and the
   Phones routes through it, because they ask for the tailnet name rather than this
   machine's own (`notFromHere`, `core/hub/auth.ts`), but use the HTTPS form only.
3. On the iPhone, with Tailscale on: open `https://<machine>.<tailnet>.ts.net/` in
   Safari, Share, Add to Home Screen, "Open as Web App" on, Add.
4. At the hub's machine, sign in to the console (`http://127.0.0.1:7300/`), choose
   **Phones**, then **Add a phone**: it shows a code that works once, for ten minutes.
5. Open Nova from its new Home Screen icon (not in Safari: the two sign in
   separately), type the code, keep or change the name, **Pair**.
6. Both screens show a six-digit number. If they match, **Add this phone** at the
   desk. The phone opens to Sessions; start one and chat.

Checked in WebKit and Chromium by `tests/browser/pwa.ts`, and pairing by
`tests/browser/phone.ts` (how to run them is at their top).

## What it shows

- **Sessions**: grouped by machine, newest first; each row is the seat, the
  project and the namespace, with a status dot in plain words (seat not
  connected, at its usage limit until 14:00, replying). Refreshed every 10 s.
- **Chat**: messages with a time on every one, no avatars. Sending posts to
  the hub and reads the reply's server-sent events (`src/sse.ts`). The owner's
  message shows once the hub has stored it and stays whatever happens to the
  reply. Why it got no reply (no seat connected, usage limit, connection cut)
  is a quiet notice saying what happened then, in the hub's words, and once the
  seat can take a message again, to send it again. What keeps the seat from
  answering now is another notice, taken from the seat's state, never from
  those words. Notices sit after
  the last message, inside the conversation's scroll region, so however many
  there are the composer keeps its full height. The owner's text is
  shown as typed; Nova's replies as formatted text (the design system's
  ReplyText: no HTML, and nothing in a reply is ever loaded, images
  included). A seat that a
  machine's novad drives (#22) streams its reply in as it is written.
- **Stop**: while a reply is coming, the composer has Stop (beside Send,
  never in its place). It names the message whose reply it stops, so it can't
  hit a later one; it works after a reload and from another tab too. The part
  already written stays on screen marked "Stopped · not saved, gone on
  reload": the hub never stores part of a reply. If the hub can't be asked,
  the console says it isn't known whether the reply stopped. A Send that
  takes over a second can be stopped too: nothing is sent if it had not gone
  out, else its reply is stopped.
- **A busy seat**: says "Busy answering a message" wherever a seat's state is
  shown ("Replying" under the session's own reply). Send first asks the hub;
  if the seat is busy then, nothing goes out (the hub would save the message
  and nothing would answer it) and the text stays in the field: "Not sent".
  The screen's last word never keeps a Send back, nor does a hub that doesn't
  say within 3 s. While the hub is down, a seat's state is "Unknown".
- **Times** in the hub's words (UTC there) are shown in this device's time.
- **Seat page** (one tap from the chat, a page, never a popover): why the seat
  was picked, what the seat is, and what Nova would pick now.
- **Start a session**: namespace and project; the picker's seat and reason
  are shown before starting.
- **Delete** a message: asks in place ("Delete for good?"), then removes the
  message's file on the hub. Keyboard focus follows: the confirming Delete,
  back to Delete after Keep, the next message (or the list) after a delete.
- **Sending**: a message is sent once the hub has stored it. The console
  does not queue: if the hub refuses, the message field says "Not sent" with
  the reason and keeps the text; if it can't be known whether the hub stored
  it, the field says "Not confirmed" (it may already be saved) and keeps it. Each session keeps its
  own draft (switching sessions or reloading the tab keeps it).
- **States**: sign in (with why, when a kept token stopped working),
  loading, empty, hub offline (with and without a last known list), errors
  in the hub's words.
- **Chat API states** (core/hub/README.md):
  - no seat connected (today's normal state): said on Sessions, on Start a
    session (before starting, and on the hub's 503, with the fields kept) and
    in an open chat before sending;
  - some sessions couldn't be read: a count (with ids for the owner), never a
    silent gap; a message file that can't be read: a designed error;
  - the seat moved (usage limit): the hub's reason, or, when the seats are
    hidden from this device, a notice that names neither;
  - a hidden seat: "A seat you can't see", no seat, machine or model named;
  - the seat's location changed (conflict) or a local-only refusal: the hub's
    words with "Start a new session".
- **The text survives every failure** (`src/send.ts`): "Not sent" only when
  nothing can have been stored: a 4xx the hub answers before storing (400,
  401, 403, 404, 409, 413, 415, 429) or a connection refused before the
  request went out. After anything else (a connection that broke after the
  request went out, a 5xx from the hub or a proxy, a 200 that never
  confirmed, a cut stream) the console asks the hub for the messages: stored,
  it is shown as the saved message; not there, "Not sent"; the hub can't be
  asked, "Not confirmed — it may already be saved" (the details in a notice
  in the conversation). The text stays in the field unless it was stored.
  Stored, then the hub said nothing answered: the text is the saved message,
  marked "Saved · nothing answered".
- **Settling later** (review 3): a send or a reply the hub couldn't be asked
  about stays unsettled for its session. When the hub answers again (any
  refresh it answers; the browser's online event starts one), the open
  session's messages are asked for: the send is shown as saved (with its
  reply, if one was stored) and leaves the field ("Saved — the hub had
  stored it ..."), or "Not sent" with the text kept. Any Send before that
  settles the earlier one first: if it had been saved, it is shown and other
  words stay in the field until Send is pressed again; if the hub still can't
  be asked, nothing goes out. A reload of the tab keeps it unsettled.
- **One Send, one message** (review 4): each Send carries an id (`sendId`,
  `core/hub/README.md`). The hub stores and answers it once, also when the
  browser silently repeats the POST, and gives the id back in the message
  list, so whether a Send was stored is known by its id, never by its words.
- **Sessions outlive the screen** (`src/chat-sessions.ts`): replies, failures
  and unsettled sends are kept per session while the app runs, whatever is on
  screen; the hub's list is merged in, never put in their place.
- **A connection that hangs**: a request without an answer for 20 s (a send:
  30 s), or a reply stream silent for 50 s, counts as the hub not answering.
  The hub sends a keep-alive every 15 s, so a model that thinks for minutes is
  not cut off.
- **Replies after a cut**: the stored reply is shown when the hub's list has
  one after the owner's message (a proxy's 502 after the full stream, an
  empty 200, a stream cut after the message was stored). "No reply stored
  yet" only when the list shows none; when the hub can't be asked, "couldn't
  tell whether a reply came", settled when it is back.
- **Scrolling**: sending brings the conversation to its newest message;
  scrolled up while something new arrives, "Jump to latest" takes you down.
- **The hub is the truth** (review 5): what a screen shows is asked for again
  at every refresh the hub answers (every 10 s while the tab is visible, when
  it becomes visible, when the network is back, after a Send), and what was on
  screen stays until the answer: the session list, the seats, the open
  session's messages, the picker's answer on Start a session and the seat page.
  While the hub writes a reply that no stream here brings (after a reload, a
  cut, or a send from another tab) the open session is asked for every 3 s.
  Kept here only: a Send, Start or delete whose answer was lost, a reply
  streaming in, typed text. Each ends with the hub's answer.
- **A message without a reply** says what the hub says about it (`reply` in
  its list): "Saved · replying", "Saved · nothing answered", "Saved · no
  reply", "Reply deleted". The part of a reply that streamed in before it broke off stays under
  its own message; only the newest message's failure is also a notice.
- **Delete and Start**: "Not deleted" and "Not started" only when the hub's
  list says so. A lost answer is asked about; until the hub can be asked, it
  "isn't known". Start carries an id (`startId`), so it is done once.
- **Signing out** deletes unsent text from this tab, and says so first. Being
  signed out by the hub (401) keeps it.
- **Content Security Policy** (`csp.ts`, a meta tag in `index.html`):
  `default-src 'self'`, `connect-src 'self'` (the hub is reached through this
  origin), no inline script; only the dev server allows inline styles.

## Activity

The second destination (`#activity`; a run's page is `#activity/<runId>`):
every background run on the hub, what it is doing, how long, what it has
spent, with pause, resume, stop and answer. Reference: Things 3.

- **Order**: "Needs your answer" (a coordinator's whole family, when any of
  it waits for the owner), "Now", "Finished" (10, then "Show older").
  Subagents sit indented under their coordinator. The navigation shows how
  many runs wait for an answer.
- **Keeping current** (`src/activity-store.ts`): events hold no content (ADR
  0001) and progress has no events, so an `agent.*` event, coming back to the
  tab, and the console's own refresh (10 s; every 4 s on Activity) each fetch
  the list again.
  When a refresh fails, or the list is older than 35 s, the header says "Last
  known" and when, times stop, the controls are off and the badge goes.
- **Rows hold their place** while the list is open: a run that ends or asks
  something changes its words where it is, a run the hub no longer lists says
  so, and a run that starts goes under "New" at the end. The header offers Sort
  or Show new. Opening the view or coming back to it (the tab, the phone, after
  35 s without the hub) sorts with the first list asked for since: not while a
  finger is down, or within half a second of the last touch, key or scroll, or
  with a stop question open; and for half a second after the rows moved, a tap
  on one does nothing. A stop question opens under its row and goes only when
  the owner closes it: if the run ends first it says so and can't be confirmed.
  A refusal takes the row's own line; the run's page says it in full. On a phone
  a row's line may take a second line, so the rows below shift by that much. The
  view never scrolls or moves the focus by itself.
- **A run's page holds still**: Stop and Pause, the goal, and a few short facts come
  first. All that comes and goes by itself (subagents, then the question, the
  result or what it is doing, then notices) is last, in full, in the page's one
  scroll region. While it asks, "Read the question" beside Stop goes to it.
- **Pause, resume, stop**: only what the run's state allows. Stop asks first,
  in place, and says how many subagents stop with it. When the answer is lost,
  "not confirmed yet" until the hub's list says what happened. A refusal
  (403: only the owner) is said on the run's row, and in its page's header, where
  "Why" goes to the rest; it goes when the run ends.
- **Answering**: the text leaves the field only once the hub has accepted it.
  Refused: "Not sent". Lost: "Not confirmed", and every list after that is
  checked until the run has moved on; the console then says it most likely has
  the answer (while it asks in the same words: that it may not).
- **An answer belongs to its question**: typed text is kept with the question
  it was typed under (its words and the run's `updatedAt`). When the run asks
  something else, the text stays but cannot be sent until "It still fits" or
  "Discard my text". The hub gives a question no id, and `updatedAt` also
  changes when a finished subagent's spend is added to its coordinator, so the
  console sometimes asks when nothing changed. It cannot rule out a question
  that changes while the answer is on its way.
- **Signing out** deletes typed answers with the chat's unsent text (above).

## Screenshots and gates

`screenshots/<scene>-<phone|desktop>-<light|dark>.png`, of the real app on a
real dev hub (`scripts/shoot.js` through the Playwright MCP). A scene whose
state is simulated with `page.route` is named `<scene>-simulated-...` and
carries a "Simulated" caption. Gate numbers
(one scroll container, CLS, INP, text contrast): `screenshots/perf.md`, from
`scripts/check-gates.js`. Activity's scenes: `scripts/shoot-activity.js`.
