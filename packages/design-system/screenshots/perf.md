# Performance and layout gates — Graphite gallery

Measured 2026-12-05 in Chromium through the Playwright MCP, running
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
| Chat, desktop | 1440×900 | open two sessions from the sidebar, Home tab, Chat tab, "All sessions", open a session from the page, type 29 characters in the composer | 0 | 0 | 0 | 13 | 24 ms | pass |
| Chat, phone | 390×844 | type 29 characters in the composer, back to Sessions, open a session, Home tab, Chat tab | 0 | 0 | 0 | 12 | 16 ms | pass |
| Home, desktop | 1440×900 | press Porch light, press Good night, Chat tab, Home tab | 0 | 0 | 0 | 4 | 24 ms | pass |
| Home, phone | 390×844 | press Porch light, press Good night, Chat tab, Home tab | 0 | 0 | 0 | 4 | 16 ms | pass |

The table is from the final run. Across three runs, INP was 16–24 ms in
every flow and CLS was 0 every time.

## One scroll container per view

For each viewport, screen and state, the check counts elements with
`overflow-y: auto | scroll` whose `scrollHeight > clientHeight`, plus the
document itself. It also fails if the desktop sidebar's session list is
clipped. Pass = at most one scrolling element and no clipped sidebar. The
sidebar never scrolls: it shows as many recent sessions as fit, then "All
sessions" (3 rows fit at 1100×480).

Result: **45 cases, 0 failures.**

```
ok   1440x900 chat/ready: 0 scrolling [] · sidebar rows 5
ok   1440x900 chat/hub-offline: 0 scrolling [] · sidebar rows 5
ok   1440x900 chat/service-down: 0 scrolling [] · sidebar rows 5
ok   1440x900 sessions/ready: 0 scrolling [] · sidebar rows 5
ok   1440x900 sessions/hub-offline: 0 scrolling [] · sidebar rows 5
ok   1440x900 sessions/service-down: 0 scrolling [] · sidebar rows 5
ok   1440x900 home/ready: 0 scrolling [] · sidebar rows 0
ok   1440x900 home/hub-offline: 1 scrolling [nova-page] · sidebar rows 0
ok   1440x900 home/service-down: 1 scrolling [nova-page] · sidebar rows 0
ok   1280x720 chat/ready: 1 scrolling [nova-message-list] · sidebar rows 5
ok   1280x720 chat/hub-offline: 1 scrolling [nova-message-list] · sidebar rows 5
ok   1280x720 chat/service-down: 1 scrolling [nova-message-list] · sidebar rows 5
ok   1280x720 sessions/ready: 0 scrolling [] · sidebar rows 5
ok   1280x720 sessions/hub-offline: 0 scrolling [] · sidebar rows 5
ok   1280x720 sessions/service-down: 0 scrolling [] · sidebar rows 5
ok   1280x720 home/ready: 1 scrolling [nova-page] · sidebar rows 0
ok   1280x720 home/hub-offline: 1 scrolling [nova-page] · sidebar rows 0
ok   1280x720 home/service-down: 1 scrolling [nova-page] · sidebar rows 0
ok   1100x600 chat/ready: 1 scrolling [nova-message-list] · sidebar rows 5
ok   1100x600 chat/hub-offline: 1 scrolling [nova-message-list] · sidebar rows 5
ok   1100x600 chat/service-down: 1 scrolling [nova-message-list] · sidebar rows 5
ok   1100x600 sessions/ready: 0 scrolling [] · sidebar rows 5
ok   1100x600 sessions/hub-offline: 0 scrolling [] · sidebar rows 5
ok   1100x600 sessions/service-down: 0 scrolling [] · sidebar rows 5
ok   1100x600 home/ready: 1 scrolling [nova-page] · sidebar rows 0
ok   1100x600 home/hub-offline: 1 scrolling [nova-page] · sidebar rows 0
ok   1100x600 home/service-down: 1 scrolling [nova-page] · sidebar rows 0
ok   1100x480 chat/ready: 1 scrolling [nova-message-list] · sidebar rows 3
ok   1100x480 chat/hub-offline: 1 scrolling [nova-message-list] · sidebar rows 3
ok   1100x480 chat/service-down: 1 scrolling [nova-message-list] · sidebar rows 3
ok   1100x480 sessions/ready: 1 scrolling [nova-page] · sidebar rows 3
ok   1100x480 sessions/hub-offline: 1 scrolling [nova-page] · sidebar rows 3
ok   1100x480 sessions/service-down: 1 scrolling [nova-page] · sidebar rows 3
ok   1100x480 home/ready: 1 scrolling [nova-page] · sidebar rows 0
ok   1100x480 home/hub-offline: 1 scrolling [nova-page] · sidebar rows 0
ok   1100x480 home/service-down: 1 scrolling [nova-page] · sidebar rows 0
ok   390x844 chat/ready: 1 scrolling [nova-message-list]
ok   390x844 chat/hub-offline: 1 scrolling [nova-message-list]
ok   390x844 chat/service-down: 1 scrolling [nova-message-list]
ok   390x844 sessions/ready: 0 scrolling []
ok   390x844 sessions/hub-offline: 0 scrolling []
ok   390x844 sessions/service-down: 0 scrolling []
ok   390x844 home/ready: 1 scrolling [nova-page]
ok   390x844 home/hub-offline: 1 scrolling [nova-page]
ok   390x844 home/service-down: 1 scrolling [nova-page]
```

Before this fix (commit 2bec51d) the sidebar session list had
`overflow-y: auto`, so at 1100×600 the sidebar and the message list both
scrolled. A first version of the fit logic also failed this check at 1100×480
(5 rows clipped in a box with room for 3) and was fixed before commit.
