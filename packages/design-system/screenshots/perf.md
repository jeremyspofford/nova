# Performance and layout gates — Graphite gallery

Measured 2026-12-06 in Chromium through the Playwright MCP, running
`gallery/check-gates.js` against the gallery dev server
(`npm run gallery -w @nova/design-system`). The dev server serves React's
development build, which is slower than a production build, so these numbers
are an upper bound.

## CLS and INP

Gates: CLS ≤ 0.1, INP ≤ 200 ms.

- **CLS**: sum of `layout-shift` entries without recent input, from page load
  through the whole interaction flow.
- **INP**: the slowest interaction, measured from `event` timing entries
  (longest entry per `interactionId`). The observer threshold is 16 ms, the
  smallest the API allows, so an interaction faster than that records nothing.

| Flow | Viewport | Interactions | CLS on load | CLS total | Layout shifts | Interactions ≥16 ms | INP | Gate |
|---|---|---|---|---|---|---|---|---|
| Chat, desktop | 1440×900 | open two sessions from the sidebar, Home tab, Chat tab, "All sessions", open a session from the page, type 29 characters in the composer, press Enter (the "Not sent" line appears) | 0 | 0 | 0 | 15 | 32 ms | pass |
| Chat, phone | 390×844 | type 29 characters in the composer, press Send (the "Not sent" line appears), back to Sessions, open a session, Home tab, Chat tab | 0 | 0 | 0 | 12 | 16 ms | pass |
| Home, desktop | 1440×900 | press "Connect a home", Chat tab, Home tab | 0 | 0 | 0 | 3 | 16 ms | pass |
| Home, phone | 390×844 | press "Connect a home", Chat tab, Home tab | 0 | 0 | 0 | 3 | 16 ms | pass |

The table is from the final run. Across two runs, INP was 16–32 ms (the 32 ms
was Chat, desktop, in both runs) and CLS was 0 every time.

## One scroll container per view

For each viewport, screen and state, the check counts elements with
`overflow-y: auto | scroll` whose `scrollHeight > clientHeight`, plus the
document itself. Form fields (textarea, input, select) are skipped on purpose:
the composer's own field scrolling a long draft is the one allowed exception
(README). It also fails if the desktop sidebar's session list is clipped or
"All sessions" is not fully inside the sidebar. Pass = at most one scrolling
element, no clipped sidebar, and nothing overflowing the main area (content
spilling out of `.nova-main` is cut off with nothing to scroll; this is how the
Home hub-offline and service-down pages failed at 1024×360, 844×390 and
390×500 before this round's fix). The sidebar never scrolls: it shows as many
recent sessions as fit, then "All sessions".

Viewports: 1440×900, 1280×720, 1100×600, 1100×480, 1024×400, 1024×360,
844×390 (a phone on its side), 390×844, 390×500.
Screens: Chat, Sessions, Home. States: ready, loading, empty, error,
hub-offline, service-down.

Result: **162 cases, 0 failures** (both runs). Before the fix, 4 failed:
Home service-down at 1024×360 (main overflowed by 30px), 844×390 (8px) and
390×500 (19px), and Home hub-offline at 1024×360 (18px). Now the state page
is the view's one scroll region (at 1024×360, service-down: 1 scrolling
[nova-state]). Sidebar rows shown: 4 (all sessions) at 1440×900 to 1100×600,
3 at 1100×480, 1 at 1024×400 (always the selected or
most recent session, then "All sessions").

## Live resizing (no reload)

Load at 1440×900, then resize the window down to 1024×400 and back up, measuring
after each step. Same pass rule as above.

Result: **18 steps, 0 failures** (both runs).

```
ok   chat resized to 1440x900: 0 scrolling [] · sidebar rows 4
ok   chat resized to 1280x720: 1 scrolling [nova-message-list] · sidebar rows 4
ok   chat resized to 1100x600: 1 scrolling [nova-message-list] · sidebar rows 4
ok   chat resized to 1100x480: 1 scrolling [nova-message-list] · sidebar rows 3
ok   chat resized to 1024x400: 1 scrolling [nova-message-list] · sidebar rows 1
ok   chat resized to 1100x480: 1 scrolling [nova-message-list] · sidebar rows 3
ok   chat resized to 1100x600: 1 scrolling [nova-message-list] · sidebar rows 4
ok   chat resized to 1280x720: 1 scrolling [nova-message-list] · sidebar rows 4
ok   chat resized to 1440x900: 0 scrolling [] · sidebar rows 4
ok   sessions resized to 1440x900: 0 scrolling [] · sidebar rows 4
ok   sessions resized to 1280x720: 0 scrolling [] · sidebar rows 4
ok   sessions resized to 1100x600: 0 scrolling [] · sidebar rows 4
ok   sessions resized to 1100x480: 0 scrolling [] · sidebar rows 3
ok   sessions resized to 1024x400: 0 scrolling [] · sidebar rows 1
ok   sessions resized to 1100x480: 0 scrolling [] · sidebar rows 3
ok   sessions resized to 1100x600: 0 scrolling [] · sidebar rows 4
ok   sessions resized to 1280x720: 0 scrolling [] · sidebar rows 4
ok   sessions resized to 1440x900: 0 scrolling [] · sidebar rows 4
```

Before this fix (SessionList at commit 02c6351), the same live resize from
1440×900 left all 5 rows in the sidebar: at 1100×480 and at 1024×400 the list
was clipped and "All sessions" was cut off. The list only re-fitted on a
reload. (Those before/after images are in git at a84d9eb,
`screenshots/before-after/`; the current `before-after/` folder compares this
round with a84d9eb.)

## Long draft

A 30-line draft typed into the composer, then Send (so the "Not sent" line
shows too). Pass = the field is at most 40% of the main area, the conversation
keeps at least 25% of it, the hint stays inside the main area (never under the
tab bar), and the one-scroll-region rule holds.

Result: **5 viewports, 0 failures** (both runs). Before the fix (field capped
at a fixed 200px), 3 failed: 390×500 (conversation 47px, 11%), 1024×360 (17px,
5%) and 1024×400 (57px, 14%).

```
ok   390x500 30-line draft + Not sent: main 444px, field 133px (30%), conversation 114px (26%), hint inside the main area · 1 scrolling [nova-message-list]
ok   390x844 30-line draft + Not sent: main 788px, field 200px (25%), conversation 391px (50%), hint inside the main area · 1 scrolling [nova-message-list]
ok   1024x360 30-line draft + Not sent: main 360px, field 108px (30%), conversation 109px (30%), hint inside the main area · 1 scrolling [nova-message-list]
ok   1024x400 30-line draft + Not sent: main 400px, field 120px (30%), conversation 137px (34%), hint inside the main area · 1 scrolling [nova-message-list]
ok   1440x900 30-line draft + Not sent: main 900px, field 200px (22%), conversation 557px (62%), hint inside the main area · 1 scrolling [nova-message-list]
```
