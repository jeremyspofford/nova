# Console gate measurements

Measured 2026-12-06, after main (672094a: #5, #6, #7 chat core) was merged
in and the console adapted to the merged chat API, with
`scripts/check-gates.js` through the Playwright MCP (Chromium), against the
real console (`npm run dev -w @nova/console`) and a real dev hub
(`npm run hub -- --dev-auth`, `hub.dev.json`'s seats and namespaces, its own
data folder), signed in with the hub's token. Three sessions; the open one
held 12+ messages, enough to overflow the conversation at every size.

## One scroll container per view (gate: at most 1)

```
ok   1440x900 sessions: 0 scrolling []
ok   1440x900 chat: 1 scrolling [nova-message-list]
ok   1440x900 seat: 1 scrolling [nova-page]
ok   1440x900 new: 0 scrolling []
ok   1100x600 sessions: 0 scrolling []
ok   1100x600 chat: 1 scrolling [nova-message-list]
ok   1100x600 seat: 1 scrolling [nova-page]
ok   1100x600 new: 1 scrolling [nova-page]
ok   390x844 sessions: 0 scrolling []
ok   390x844 chat: 1 scrolling [nova-message-list]
ok   390x844 seat: 1 scrolling [nova-page]
ok   390x844 new: 0 scrolling []
```

The desktop sidebar was never clipped. The seat page now scrolls at
1440x900 too (the picker's reason lists every seat it skipped), and Start a
session at 1100x600 (the no-seat notice and the reason); in both the page is
the only thing scrolling.

## CLS and INP (gates: CLS <= 0.1, INP <= 200 ms)

```
ok   desktop open session (sidebar rows): CLS 0.0000, INP 24ms (3 interactions over 16ms)
ok   desktop send message: CLS 0.0000, INP 16ms (3 interactions over 16ms)
ok   phone open session (list, back, list): CLS 0.0000, INP 16ms (3 interactions over 16ms)
ok   phone send message: CLS 0.0000, INP 16ms (16 interactions over 16ms)
```

(A first run the same afternoon: 24/16/24/16 ms, CLS 0 throughout.)

## Text contrast (gate: >= 4.5:1)

Every visible text element against its nearest opaque background, in every
view above plus the chat after a send (with its notices), light and dark.
The lowest ratio per view:

```
ok   light 1440x900 sessions: lowest 6.28:1 ("No seat connected")
ok   light 1440x900 chat: lowest 5.48:1 ("general")
ok   light 1440x900 seat: lowest 5.48:1 ("general")
ok   light 1440x900 new: lowest 6.28:1 ("No seat connected")
ok   light 1440x900 chat after send: lowest 5.48:1 ("general")
ok   light 390x844 sessions: lowest 6.14:1 ("Chat")
ok   light 390x844 chat: lowest 6.14:1 ("Chat")
ok   light 390x844 seat: lowest 6.14:1 ("Chat")
ok   light 390x844 new: lowest 6.14:1 ("Chat")
ok   light 390x844 chat after send: lowest 6.14:1 ("Chat")
ok   dark 1440x900 sessions: lowest 7.65:1 ("3 sessions on 2 machines")
ok   dark 1440x900 chat: lowest 5.80:1 ("general")
ok   dark 1440x900 seat: lowest 5.80:1 ("general")
ok   dark 1440x900 new: lowest 7.65:1 ("Nova picks the seat and says why")
ok   dark 1440x900 chat after send: lowest 5.80:1 ("general")
ok   dark 390x844 sessions: lowest 7.65:1 ("3 sessions on 2 machines")
ok   dark 390x844 chat: lowest 7.65:1 ("beelink → Claude (subscription) → genera")
ok   dark 390x844 seat: lowest 7.65:1 ("The seat for general · personal")
ok   dark 390x844 new: lowest 7.65:1 ("Nova picks the seat and says why")
ok   dark 390x844 chat after send: lowest 7.65:1 ("beelink → Claude (subscription) → genera")
```

Disabled controls are left out (WCAG exempts them).

## Caveats, read before trusting the zeros

- "Send message" types a real message and sends it; the hub stores it and
  answers that no seat is connected (today's normal state), which the
  console shows as a notice. CLS leaves out shifts within 500 ms of an input
  (`hadRecentInput`). On a local hub the whole reply lands inside that
  window, so the notice appearing above the conversation is not counted. On
  a slow hub it would be.
- No model provider exists in this build, so a reply that actually streams
  text was not measured live. A streaming measurement is owed once the first
  provider adapter lands.

## How the screenshots were taken

Phone 390x844 and desktop 1440x900, light and dark, `scripts/shoot.js`.

Real hub, nothing simulated:
- sign-in, sign-in-wrong-token, sign-in-token-expired (the hub was
  restarted; the tab's old token was refused);
- sessions, sessions-unreadable (a session.json written before the chat
  core's review rounds, which the hub now refuses and counts), seat,
  new-session (no seat connected: the picker's real reason);
- chat-no-seat (a real send; the hub stored it and answered no seat);
- chat-location-changed (a session whose recorded seat location differs from
  its seat's; a real send gets the hub's conflict);
- chat-messages-unreadable (one message file made unreadable: the hub's 503);
- empty (a dev hub on an empty data folder: no seat connected, so the empty
  state says a session can't start yet);
- loading (the real `/api/sessions` answer held back 3 s);
- hub-offline-cold, -sessions, -chat, -send: a TCP relay between the dev
  proxy and the hub was cut after the page loaded (cold: before). The
  browser sees what a stopped hub gives through the dev proxy (a 502 with no
  hub error); the send scene shows "Not sent" with the text kept;
- delete-confirm (desktop light).

Simulated with Playwright `page.route`, because today's hub cannot produce
them for the owner (shapes as in `core/chat/service.ts`):
- sessions-hidden-seat, chat-hidden-seat, seat-hidden: a session as the hub
  presents it to a principal who cannot see its seat (`seatHidden`, no seat
  fields, a `hidden-seat` author). Dev sign-in is the owner, who sees every
  seat. The seat page's "If you started a session now" is the real hub's pick.
- chat-seat-moved: a reply stream with `seat-changed` (from, to, reason) and a
  reply from the seat it moved to, and the session and seat lists as the hub
  would then show them. A move needs a connected seat to move to; none
  exists yet.
