# Console gate measurements

Measured 2026-12-06 for PR #8 review 1, with `scripts/check-gates.js`
through the Playwright MCP (Chromium), against the real console
(`npm run dev -w @nova/console`) and a real dev hub (`hub.dev.json`'s seats
and namespaces, `--dev-auth`, its own data folder), signed in with the hub's
token. Three sessions on two machines; the open one held 11 messages, enough
to overflow the conversation at every size. Every message the run sent was
deleted again at the end.

Review 1 widened the sizes (desktop heights 600/768/900/1200, a 360x640
phone, landscape phones 844x390 and 667x375), added placeholder contrast,
and added gate 4: the newest message stays in view after a send (B1).

## One scroll container per view (gate: at most 1)

```
ok   1440x900 sessions: 0 scrolling []
ok   1440x900 chat: 1 scrolling [nova-message-list]
ok   1440x900 seat: 1 scrolling [nova-page]
ok   1440x900 new: 1 scrolling [nova-page]
ok   1440x600 sessions: 0 scrolling []
ok   1440x600 chat: 1 scrolling [nova-message-list]
ok   1440x600 seat: 1 scrolling [nova-page]
ok   1440x600 new: 1 scrolling [nova-page]
ok   1440x768 sessions: 0 scrolling []
ok   1440x768 chat: 1 scrolling [nova-message-list]
ok   1440x768 seat: 1 scrolling [nova-page]
ok   1440x768 new: 1 scrolling [nova-page]
ok   1440x1200 sessions: 0 scrolling []
ok   1440x1200 chat: 0 scrolling []
ok   1440x1200 seat: 0 scrolling []
ok   1440x1200 new: 0 scrolling []
ok   1100x600 sessions: 0 scrolling []
ok   1100x600 chat: 1 scrolling [nova-message-list]
ok   1100x600 seat: 1 scrolling [nova-page]
ok   1100x600 new: 1 scrolling [nova-page]
ok   390x844 sessions: 0 scrolling []
ok   390x844 chat: 1 scrolling [nova-message-list]
ok   390x844 seat: 1 scrolling [nova-page]
ok   390x844 new: 1 scrolling [nova-page]
ok   360x640 sessions: 0 scrolling []
ok   360x640 chat: 1 scrolling [nova-message-list]
ok   360x640 seat: 1 scrolling [nova-page]
ok   360x640 new: 1 scrolling [nova-page]
ok   844x390 sessions: 0 scrolling []
ok   844x390 chat: 1 scrolling [nova-message-list]
ok   844x390 seat: 1 scrolling [nova-page]
ok   844x390 new: 1 scrolling [nova-page]
ok   667x375 sessions: 1 scrolling [nova-page]
ok   667x375 chat: 1 scrolling [nova-message-list]
ok   667x375 seat: 1 scrolling [nova-page]
ok   667x375 new: 1 scrolling [nova-page]
```

The desktop sidebar was never clipped. At 667x375 the session list (two
machines) scrolls in the page. Start a session now scrolls at most
sizes: it lists every seat with its status and reason (the seat override);
the page is the only thing scrolling. At 1440x1200 nothing needs to scroll.

## CLS and INP (gates: CLS <= 0.1, INP <= 200 ms)

```
ok   desktop open session (sidebar rows): CLS 0.0000, INP 24ms (3 interactions over 16ms)
ok   desktop send message: CLS 0.0000, INP 16ms (3 interactions over 16ms)
ok   phone open session (list, back, list): CLS 0.0000, INP 24ms (3 interactions over 16ms)
ok   phone send message: CLS 0.0000, INP 16ms (15 interactions over 16ms)
```

(The run before it, with two sessions: 24/16/24/16 ms, CLS 0 throughout.)

## Text contrast (gate: >= 4.5:1)

Every visible text element against its nearest opaque background, and every
empty field's placeholder against the field, in every view above plus the
chat after a send (with its notices), light and dark. The lowest ratio per
view:

```
ok   light 1440x900 sessions: lowest 6.28:1 ("No seat connected")
ok   light 1440x900 chat: lowest 5.48:1 ("console")
ok   light 1440x900 seat: lowest 5.48:1 ("console")
ok   light 1440x900 new: lowest 6.28:1 ("No seat connected")
ok   light 1440x900 chat after send: lowest 5.48:1 ("console")
ok   light 390x844 sessions: lowest 6.14:1 ("Chat")
ok   light 390x844 chat: lowest 6.14:1 ("Chat")
ok   light 390x844 seat: lowest 6.14:1 ("Chat")
ok   light 390x844 new: lowest 6.14:1 ("Chat")
ok   light 390x844 chat after send: lowest 6.14:1 ("Chat")
ok   light 844x390 sessions: lowest 6.28:1 ("No seat connected")
ok   light 844x390 chat: lowest 5.48:1 ("console")
ok   light 844x390 seat: lowest 5.48:1 ("console")
ok   light 844x390 new: lowest 6.28:1 ("No seat connected")
ok   light 844x390 chat after send: lowest 5.48:1 ("console")
ok   light 667x375 sessions: lowest 6.14:1 ("Chat")
ok   light 667x375 chat: lowest 6.14:1 ("Chat")
ok   light 667x375 seat: lowest 6.14:1 ("Chat")
ok   light 667x375 new: lowest 6.14:1 ("Chat")
ok   light 667x375 chat after send: lowest 6.14:1 ("Chat")
ok   dark 1440x900 sessions: lowest 7.65:1 ("3 sessions on 2 machines")
ok   dark 1440x900 chat: lowest 5.80:1 ("console")
ok   dark 1440x900 seat: lowest 5.80:1 ("console")
ok   dark 1440x900 new: lowest 7.65:1 ("Nova picks the seat and says why, or you")
ok   dark 1440x900 chat after send: lowest 5.80:1 ("console")
ok   dark 390x844 sessions: lowest 7.65:1 ("3 sessions on 2 machines")
ok   dark 390x844 chat: lowest 7.65:1 ("beelink → Claude (subscription) → consol")
ok   dark 390x844 seat: lowest 7.65:1 ("The seat for console · personal")
ok   dark 390x844 new: lowest 7.65:1 ("Nova picks the seat and says why, or you")
ok   dark 390x844 chat after send: lowest 7.65:1 ("beelink → Claude (subscription) → consol")
ok   dark 844x390 sessions: lowest 7.65:1 ("3 sessions on 2 machines")
ok   dark 844x390 chat: lowest 5.80:1 ("console")
ok   dark 844x390 seat: lowest 5.80:1 ("console")
ok   dark 844x390 new: lowest 7.65:1 ("Nova picks the seat and says why, or you")
ok   dark 844x390 chat after send: lowest 5.80:1 ("console")
ok   dark 667x375 sessions: lowest 7.65:1 ("3 sessions on 2 machines")
ok   dark 667x375 chat: lowest 7.65:1 ("beelink → Claude (subscription) → consol")
ok   dark 667x375 seat: lowest 7.65:1 ("The seat for console · personal")
ok   dark 667x375 new: lowest 7.65:1 ("Nova picks the seat and says why, or you")
ok   dark 667x375 chat after send: lowest 7.65:1 ("beelink → Claude (subscription) → consol")
```

No placeholder was the lowest anywhere; measured
on their own, the composer's placeholder is 6.73:1 (light) and 7.65:1
(dark). Disabled controls are left out (WCAG exempts them).

## The newest message after a send (gate: at the bottom, in view)

Before the fix, the first send in a session whose seat is not connected left
the list 99px short at 390x844, 117px at 360x640 and 59px at 667x375: the
saved message and its "Saved · nothing answered" mark sat under the composer
(a scroll event, read after the next layout change, stopped the following).
After:

```
ok   1440x900: 0px from the bottom, last message in view, marked Saved · nothing answered
ok   1440x600: 0px from the bottom, last message in view, marked Saved · nothing answered
ok   1440x768: 0px from the bottom, last message in view, marked Saved · nothing answered
ok   1440x1200: 0px from the bottom, last message in view, marked Saved · nothing answered
ok   1100x600: 0px from the bottom, last message in view, marked Saved · nothing answered
ok   390x844: 0px from the bottom, last message in view, marked Saved · nothing answered
ok   360x640: 0px from the bottom, last message in view, marked Saved · nothing answered
ok   844x390: 0px from the bottom, last message in view, marked Saved · nothing answered
ok   667x375: 0px from the bottom, last message in view, marked Saved · nothing answered
```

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

Phone 390x844 and desktop 1440x900, light and dark, `scripts/shoot.js`
(104 files; chat-no-seat also at 360x640, `small`, and 844x390,
`landscape`). Three dev hubs, each on its own data folder: the main one
(three sessions on beelink and dell), one adding an old-format session file,
a session whose recorded seat location differs from its seat's and a session
with an unreadable message file, and one on an empty folder.

Real hub, nothing simulated:
- sign-in, sign-in-wrong-token, sign-in-token-expired (the token of an
  earlier run of the hub, which it now refuses);
- sessions, sessions-unreadable (an old-format session.json the hub refuses
  and counts), seat, empty (no sessions, no seat connected);
- new-session: Let Nova pick, no seat connected (the picker's real reason);
- new-session-seat-unavailable: Codex picked; the hub refuses the override
  (`/api/seats?seat=codex-sub`) and its reason is shown; Start is disabled;
- chat-not-connected: the pre-send "No model is connected to … yet" notice;
- chat-no-seat (a real send; the hub stored it and answered no seat; the
  list follows the bottom, B1), also 360x640 and 844x390;
- delete-confirm (all four);
- chat-not-sent-refused: the hub's real 403 ("requests from that origin are
  refused"): the send's Origin header was changed to one the hub doesn't
  allow (Playwright `route.fetch`), so the hub refused before storing;
  "Not sent", the text kept. Today's hub sends no 409/429 before the stream;
- chat-location-changed (the hub's conflict on a real send);
- chat-messages-unreadable (one message file unreadable: the hub's 503);
- loading (the real `/api/sessions` answer held back 3 s);
- hub-offline-cold, -sessions, -chat, -send: a TCP relay between the dev
  proxy and the hub was cut (cold: before the page loaded; the others after,
  waiting for the 10 s refresh). The browser sees what a stopped hub gives
  through the dev proxy.

Simulated with Playwright `page.route`, because today's hub cannot produce
them for the owner (shapes as in `core/chat/service.ts`, `core/seats/picker.ts`):
- sessions-hidden-seat, chat-hidden-seat, seat-hidden: a session as the hub
  presents it to a principal who cannot see its seat (`seatHidden`, no seat
  fields, a `hidden-seat` author). Dev sign-in is the owner, who sees every
  seat.
- chat-seat-moved: a reply stream with `seat-changed` (from, to, reason) and a
  reply from the seat it moved to, and the session and seat lists as the hub
  would then show them. A move needs a connected seat; none exists yet.
- new-session-seat-picked: Qwen (local) shown as connected, and the picker's
  answers for it (Let Nova pick chooses it; picking it is honoured, "you
  chose it"), in the picker's own wording. A pick the hub honours needs a
  connected seat.
