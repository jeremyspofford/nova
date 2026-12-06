# Performance and layout gates — Graphite gallery

Measured 2026-12-06 in Chromium through the Playwright MCP, running
`gallery/check-gates.js` against the gallery dev server
(`npm run gallery -w @nova/design-system`). The dev server serves React's
development build, which is slower than a production build, so these numbers
are an upper bound. The tables are from the final run of review round 3
(the round's first full run, before the last two fixes, is described under
each gate).

## CLS and INP

Gates: CLS ≤ 0.1, INP ≤ 200 ms.

- **CLS**: sum of `layout-shift` entries without recent input, from page load
  through the whole interaction flow.
- **INP**: the slowest interaction, measured from `event` timing entries
  (longest entry per `interactionId`). The observer threshold is 16 ms, the
  smallest the API allows, so an interaction faster than that records nothing.

| Flow | Viewport | Interactions | CLS on load | CLS total | Layout shifts | Interactions ≥16 ms | INP | Gate |
|---|---|---|---|---|---|---|---|---|
| Chat, desktop | 1440×900 | open two sessions from the sidebar, Home tab, Chat tab, "All sessions", open a session from the page, type 29 characters in the composer, press Enter (the "Not sent" line appears) | 0 | 0 | 0 | 15 | 24 ms | pass |
| Chat, phone | 390×844 | type 29 characters in the composer, press Send (the "Not sent" line appears), back to Sessions, open a session, Home tab, Chat tab | 0 | 0 | 0 | 13 | 16 ms | pass |
| Home, desktop | 1440×900 | press "Connect a home", Chat tab, Home tab | 0 | 0 | 0 | 3 | 16 ms | pass |
| Home, phone | 390×844 | press "Connect a home", Chat tab, Home tab | 0 | 0 | 0 | 3 | 16 ms | pass |

Across the round's two full runs, INP was 16–24 ms and CLS was 0 every time.

## One scroll container per view

For each viewport, screen and state, the check counts elements with
`overflow-y: auto | scroll` whose `scrollHeight > clientHeight`, plus the
document itself. Form fields (textarea, input, select) are skipped on purpose:
the composer's own field scrolling a long draft is the one allowed exception
(README). Pass = at most one scrolling element, nothing overflowing the main
area (content spilling out of `.nova-main` is cut off with nothing to scroll),
the desktop sidebar not clipped with "All sessions" fully inside it, and, on
Chat, the open session's row fully inside the sidebar (new this round).

Viewports: 1440×900, 1280×720, 1100×600, 1100×480, 1024×400, 1024×360,
844×390, 740×360, 667×375, 568×320 (phones on their side; the last three use
the phone layout with the tab bar), 390×844, 390×500.
Screens: Chat, Sessions, Home. States: ready, loading, empty, error,
hub-offline, service-down.

Result: **216 cases, 0 failures.** In the round's first run, 5 failed, all at
1024×360 on Chat (ready, loading, error, hub-offline, service-down): with the
open session now never dropped, its row did not fit under the destinations
and the sidebar was clipped. Below 420px of height the sidebar now drops the
"Nova" wordmark; at 1024×360 it shows the open session (with its machine
heading) and "All sessions". Sidebar rows on Chat: 4 at 1440×900 to 1100×600,
2 at 1100×480, 1 at 1024×400 and 1024×360 (always the open session).

## Live resizing (no reload)

Load at 1440×900, then resize the window down to 1024×400 and back up,
measuring after each step. Same pass rule as above.

Result: **18 steps, 0 failures.**

```
ok   chat resized to 1440x900: 0 scrolling [] · sidebar rows 4
ok   chat resized to 1280x720: 1 scrolling [nova-message-list] · sidebar rows 4
ok   chat resized to 1100x600: 1 scrolling [nova-message-list] · sidebar rows 4
ok   chat resized to 1100x480: 1 scrolling [nova-message-list] · sidebar rows 2
ok   chat resized to 1024x400: 1 scrolling [nova-message-list] · sidebar rows 1
ok   chat resized to 1100x480: 1 scrolling [nova-message-list] · sidebar rows 2
ok   chat resized to 1100x600: 1 scrolling [nova-message-list] · sidebar rows 4
ok   chat resized to 1280x720: 1 scrolling [nova-message-list] · sidebar rows 4
ok   chat resized to 1440x900: 0 scrolling [] · sidebar rows 4
ok   sessions resized to 1440x900: 0 scrolling [] · sidebar rows 4
ok   sessions resized to 1280x720: 0 scrolling [] · sidebar rows 4
ok   sessions resized to 1100x600: 0 scrolling [] · sidebar rows 4
ok   sessions resized to 1100x480: 0 scrolling [] · sidebar rows 2
ok   sessions resized to 1024x400: 0 scrolling [] · sidebar rows 1
ok   sessions resized to 1100x480: 0 scrolling [] · sidebar rows 2
ok   sessions resized to 1100x600: 0 scrolling [] · sidebar rows 4
ok   sessions resized to 1280x720: 0 scrolling [] · sidebar rows 4
ok   sessions resized to 1440x900: 0 scrolling [] · sidebar rows 4
```

(At 1100×480 the sidebar now shows 2 rows where it showed 3: the gallery's
footer has a second line, "Designed state: the hub is not built yet".)

## Long draft

A 30-line draft typed into the composer, then Send (so the "Not sent" line
shows too). Pass = the field is at most 40% of the main area, the conversation
keeps at least 25% of it, the hint stays inside the main area (never under the
tab bar), and the one-scroll-region rule holds.

Result: **5 viewports, 0 failures.**

```
ok   390x500 30-line draft + Not sent: main 456px, field 137px (30%), conversation 208px (46%), hint inside the main area · 1 scrolling [nova-message-list]
ok   390x844 30-line draft + Not sent: main 788px, field 200px (25%), conversation 391px (50%), hint inside the main area · 1 scrolling [nova-message-list]
ok   1024x360 30-line draft + Not sent: main 360px, field 108px (30%), conversation 109px (30%), hint inside the main area · 1 scrolling [nova-message-list]
ok   1024x400 30-line draft + Not sent: main 400px, field 120px (30%), conversation 137px (34%), hint inside the main area · 1 scrolling [nova-message-list]
ok   1440x900 30-line draft + Not sent: main 900px, field 200px (22%), conversation 557px (62%), hint inside the main area · 1 scrolling [nova-message-list]
```

## Short phone windows: notice + long draft + status lines (new this round)

Phone layout with the tab bar, on a phone held sideways (667×375, 740×360,
568×320) and at 390×500. Chat in ready, hub-offline and service-down (a notice
above the conversation): send once (ready: refused, "Not sent"; the others:
queued), then a 12-line draft (ready: sent again so the "Not sent" line shows
with it). Pass = nothing overflows the main area, the conversation keeps its
minimum (25% of the main area), the field keeps at least one line, both status
lines (feedback and hint) are fully inside the main area above the tab bar,
and the one-scroll-region rule holds.

Result: **12 cases, 0 failures.** Before the fix (commit 90c5408, measured
with the same steps), the conversation shrank to 0px with a notice at
667×375, 740×360 and 568×320, and the main area overflowed by 9–81px, so the
status lines went under the tab bar (568×320 service-down: 81px; the hint's
bottom at 337px with the tab bar starting at 264px).

```
ok   667x375 chat/ready, 12-line draft + "Not sent — the gallery is not connected to a hub": main 331px, conversation 121px (36%), field 99px, status lines in view · 1 scrolling [nova-message-list]
ok   667x375 chat/hub-offline, 12-line draft + "Queued on this device until the hub is back": main 331px, conversation 83px (25%), field 96px, status lines in view · 1 scrolling [nova-message-list]
ok   667x375 chat/service-down, 12-line draft + "Waiting on the hub until Claude responds": main 331px, conversation 83px (25%), field 88px, status lines in view · 1 scrolling [nova-message-list]
ok   740x360 chat/ready, 12-line draft + "Not sent — the gallery is not connected to a hub": main 316px, conversation 110px (35%), field 95px, status lines in view · 1 scrolling [nova-message-list]
ok   740x360 chat/hub-offline, 12-line draft + "Queued on this device until the hub is back": main 316px, conversation 79px (25%), field 85px, status lines in view · 1 scrolling [nova-message-list]
ok   740x360 chat/service-down, 12-line draft + "Waiting on the hub until Claude responds": main 316px, conversation 79px (25%), field 77px, status lines in view · 1 scrolling [nova-message-list]
ok   568x320 chat/ready, 12-line draft + "Not sent — the gallery is not connected to a hub": main 276px, conversation 82px (30%), field 83px, status lines in view · 1 scrolling [nova-message-list]
ok   568x320 chat/hub-offline, 12-line draft + "Queued on this device until the hub is back": main 276px, conversation 69px (25%), field 55px, status lines in view · 1 scrolling [nova-message-list]
ok   568x320 chat/service-down, 12-line draft + "Waiting on the hub until Claude responds": main 276px, conversation 69px (25%), field 47px, status lines in view · 1 scrolling [nova-message-list]
ok   390x500 chat/ready, 12-line draft + "Not sent — the gallery is not connected to a hub": main 456px, conversation 208px (46%), field 137px, status lines in view · 1 scrolling [nova-message-list]
ok   390x500 chat/hub-offline, 12-line draft + "Queued on this device until the hub is back": main 456px, conversation 149px (33%), field 137px, status lines in view · 1 scrolling [nova-message-list]
ok   390x500 chat/service-down, 12-line draft + "Waiting on the hub until Claude responds": main 456px, conversation 143px (31%), field 137px, status lines in view · 1 scrolling [nova-message-list]
```


## Review 2 of PR #8 (2026-12-06)

The composer no longer shrinks (`flex: none`): notices live in the
conversation's scroll region (`MessageList`'s and `StatePanel`'s `notices`),
so the chat states put their notice after the messages. Re-run headed
(Chromium 1255 under Xvfb): every gate passes.

| Flow | CLS total | Interactions ≥16 ms | INP | Gate |
|---|---|---|---|---|
| chat-desktop | 0 | 12 | 16 ms | pass |
| chat-phone | 0 | 14 | 16 ms | pass |
| home-desktop | 0 | 3 | 16 ms | pass |
| home-phone | 0 | 3 | 16 ms | pass |

One scroll container: 216 checks, 0 failures. Live
resize: 18 checks, 0 failures. Long drafts: 5
checks, 0 failures. Short phones: 12 checks,
0 failures.

Headless Chromium reports 1392-1496 ms for Chat, desktop: the Enter keydown,
with 0 ms of processing and 0 ms of input delay, all presentation delay
(headless produced no frame for over a second). Headed, the same flow is
16 ms. The console's perf.md has the same finding for its desktop send.
