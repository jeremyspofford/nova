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
| Chat, desktop | 1440×900 | open two sessions from the sidebar, Home tab, Chat tab, "All sessions", open a session from the page, type 29 characters in the composer, press Enter (the "Not sent" line appears) | 0 | 0 | 0 | 13 | 16 ms | pass |
| Chat, phone | 390×844 | type 29 characters in the composer, press Send (the "Not sent" line appears), back to Sessions, open a session, Home tab, Chat tab | 0 | 0 | 0 | 13 | 16 ms | pass |
| Home, desktop | 1440×900 | press "Connect a home", Chat tab, Home tab | 0 | 0 | 0 | 3 | 24 ms | pass |
| Home, phone | 390×844 | press "Connect a home", Chat tab, Home tab | 0 | 0 | 0 | 3 | 16 ms | pass |

The table is from the final run. Across two runs, INP was 16–40 ms (the 40 ms
was Chat, desktop, in the first run) and CLS was 0 every time.

## One scroll container per view

For each viewport, screen and state, the check counts elements with
`overflow-y: auto | scroll` whose `scrollHeight > clientHeight`, plus the
document itself. Form fields (textarea, input, select) are skipped on purpose:
the composer's own field scrolling a long draft is the one allowed exception
(README). It also fails if the desktop sidebar's session list is clipped or
"All sessions" is not fully inside the sidebar. Pass = at most one scrolling
element and no clipped sidebar. The sidebar never scrolls: it shows as many
recent sessions as fit, then "All sessions".

Viewports: 1440×900, 1280×720, 1100×600, 1100×480, 1024×400, 390×844.
Screens: Chat, Sessions, Home. States: ready, loading, empty, error,
hub-offline, service-down.

Result: **108 cases, 0 failures** (both runs). Sidebar rows shown: 5 at
1440×900 to 1100×600, 3 at 1100×480, 1 at 1024×400 (always the selected or
most recent session, then "All sessions").

## Live resizing (no reload)

Load at 1440×900, then resize the window down to 1024×400 and back up, measuring
after each step. Same pass rule as above.

Result: **18 steps, 0 failures** (both runs).

```
ok   chat resized to 1440x900: 0 scrolling [] · sidebar rows 5
ok   chat resized to 1280x720: 1 scrolling [nova-message-list] · sidebar rows 5
ok   chat resized to 1100x600: 1 scrolling [nova-message-list] · sidebar rows 5
ok   chat resized to 1100x480: 1 scrolling [nova-message-list] · sidebar rows 3
ok   chat resized to 1024x400: 1 scrolling [nova-message-list] · sidebar rows 1
ok   chat resized to 1100x480: 1 scrolling [nova-message-list] · sidebar rows 3
ok   chat resized to 1100x600: 1 scrolling [nova-message-list] · sidebar rows 5
ok   chat resized to 1280x720: 1 scrolling [nova-message-list] · sidebar rows 5
ok   chat resized to 1440x900: 0 scrolling [] · sidebar rows 5
ok   sessions resized to 1440x900: 0 scrolling [] · sidebar rows 5
ok   sessions resized to 1280x720: 0 scrolling [] · sidebar rows 5
ok   sessions resized to 1100x600: 0 scrolling [] · sidebar rows 5
ok   sessions resized to 1100x480: 1 scrolling [nova-page] · sidebar rows 3
ok   sessions resized to 1024x400: 1 scrolling [nova-page] · sidebar rows 1
ok   sessions resized to 1100x480: 1 scrolling [nova-page] · sidebar rows 3
ok   sessions resized to 1100x600: 0 scrolling [] · sidebar rows 5
ok   sessions resized to 1280x720: 0 scrolling [] · sidebar rows 5
ok   sessions resized to 1440x900: 0 scrolling [] · sidebar rows 5
```

Before this fix (SessionList at commit 02c6351), the same live resize from
1440×900 left all 5 rows in the sidebar: at 1100×480 and at 1024×400 the list
was clipped and "All sessions" was cut off. The list only re-fitted on a
reload. Images: `before-after/graphite-resize-chat-from-1440x900-to-*.png`.
