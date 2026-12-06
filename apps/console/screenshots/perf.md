# Console gate measurements

Measured 2026-12-06 for PR #8 review 2, with `scripts/check-gates.js` in
Chromium 1255 (Playwright), headed under Xvfb, against the real console
(`npm run dev -w @nova/console`) and a real dev hub (`hub.dev.json`'s seats
and namespaces, `--dev-auth`, its own data folder), signed in with the hub's
token. Three sessions on two machines; the open one held 11 messages (two
with line breaks), enough to overflow the conversation at every size. Every
message the run sent was deleted again at the end. Main (4c9f393, #22 seat
driving) is merged in; on this hub no seat is connected, today's normal
state without a paired machine.

Review 2 added gate 5 (the composer stays whole with every notice
combination, B2) and gate 6 (single line breaks show, B3).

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
ok   1440x1200 chat: 1 scrolling [nova-message-list]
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

Notices now sit inside the conversation's scroll region (after the last
message), so the chat still has exactly one scroll container.

## CLS and INP (gates: CLS <= 0.1, INP <= 200 ms)

```
ok   desktop open session (sidebar rows): CLS 0.0000, INP 24ms (3 interactions over 16ms)
ok   desktop send message: CLS 0.0000, INP 16ms (25 interactions over 16ms)
ok   phone open session (list, back, list): CLS 0.0000, INP 24ms (3 interactions over 16ms)
ok   phone send message: CLS 0.0000, INP 16ms (5 interactions over 16ms)
```

### INP on desktop send: headless vs headed (review 2, N1)

Review 2 measured 1128 ms for the desktop send in headless Chromium. Re-run
three times each, same build, same hub, same flow (click the field, type 66
characters at 15 ms, click Send):

```
headless run 1: INP 1128ms (keydown, processing 0ms, input delay 0ms, presentation 1128ms); 136 interactions over 16ms
headless run 2: INP 1128ms (keydown, processing 0ms, input delay 0ms, presentation 1128ms); 136 interactions over 16ms
headless run 3: INP 1128ms (keydown, processing 0ms, input delay 0ms, presentation 1128ms); 138 interactions over 16ms
headed   run 1: INP 16ms (pointerdown, processing 0ms, input delay 1ms, presentation 15ms); 6 interactions over 16ms
headed   run 2: INP 16ms (pointerdown, processing 0ms, input delay 1ms, presentation 15ms); 8 interactions over 16ms
headed   run 3: INP 16ms (pointerdown, processing 0ms, input delay 1ms, presentation 15ms); 6 interactions over 16ms
```

What the headless number is: the first keystrokes in the field, each with
0 ms of event processing and 0 ms of input delay; all of it is
presentation delay, and the durations fall by 16 ms per keystroke (1128,
1104, 1088, 1072 ...), so they all end at the same frame, about 1.1 s after
typing starts. No script runs in that time; headless Chromium does not
produce a frame. The design-system gallery shows the same in headless (Enter
in the desktop composer, 1392-1496 ms, processing 0) and 16 ms headed. In a
headed Chromium the desktop send's slowest interaction is 16 ms. Read as a
headless frame-scheduling artefact, not a console problem; the gate numbers
above are headed. Not measured on a real phone or a real desktop browser
outside Xvfb.

## Text contrast (gate: >= 4.5:1)

Every visible text element against its nearest opaque background, and every
empty field's placeholder against the field, in every view plus the chat
after a send (its notices), light and dark:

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

## The newest message after a send (gate: at the bottom, in view)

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

## The composer stays whole with every notice combination (gate 5, review 2 B2)

At every gated size, with each combination of the chat's notices showing.
"Squeezed" is the composer's content taller than its box; "obscured" means
the element at the field's centre or either end of its middle line is not
the field (the tab bar, a notice). Real: nothing connected, a real send's
failure, the hub offline (its routes aborted, then the console's own
refresh). Simulated with `page.route`: a refused delete (403) and two seat
moves.

```
ok   1440x900 not connected: 1 notices, field 50px (min 50), not squeezed, inside the window, unobscured
ok   1440x900 not connected + delete refused: 2 notices, field 50px (min 50), not squeezed, inside the window, unobscured
ok   1440x900 failure: 1 notices, field 50px (min 50), not squeezed, inside the window, unobscured
ok   1440x900 failure + delete refused: 2 notices, field 50px (min 50), not squeezed, inside the window, unobscured
ok   1440x900 failure + offline: 2 notices, field 50px (min 50), not squeezed, inside the window, unobscured
ok   1440x900 delete refused + offline: 2 notices, field 50px (min 50), not squeezed, inside the window, unobscured
ok   1440x900 moves x2 + failure + delete refused + offline: 5 notices, field 50px (min 50), not squeezed, inside the window, unobscured
ok   1440x600 not connected: 1 notices, field 50px (min 50), not squeezed, inside the window, unobscured
ok   1440x600 not connected + delete refused: 2 notices, field 50px (min 50), not squeezed, inside the window, unobscured
ok   1440x600 failure: 1 notices, field 50px (min 50), not squeezed, inside the window, unobscured
ok   1440x600 failure + delete refused: 2 notices, field 50px (min 50), not squeezed, inside the window, unobscured
ok   1440x600 failure + offline: 2 notices, field 50px (min 50), not squeezed, inside the window, unobscured
ok   1440x600 delete refused + offline: 2 notices, field 50px (min 50), not squeezed, inside the window, unobscured
ok   1440x600 moves x2 + failure + delete refused + offline: 5 notices, field 50px (min 50), not squeezed, inside the window, unobscured
ok   1440x768 not connected: 1 notices, field 50px (min 50), not squeezed, inside the window, unobscured
ok   1440x768 not connected + delete refused: 2 notices, field 50px (min 50), not squeezed, inside the window, unobscured
ok   1440x768 failure: 1 notices, field 50px (min 50), not squeezed, inside the window, unobscured
ok   1440x768 failure + delete refused: 2 notices, field 50px (min 50), not squeezed, inside the window, unobscured
ok   1440x768 failure + offline: 2 notices, field 50px (min 50), not squeezed, inside the window, unobscured
ok   1440x768 delete refused + offline: 2 notices, field 50px (min 50), not squeezed, inside the window, unobscured
ok   1440x768 moves x2 + failure + delete refused + offline: 5 notices, field 50px (min 50), not squeezed, inside the window, unobscured
ok   1440x1200 not connected: 1 notices, field 50px (min 50), not squeezed, inside the window, unobscured
ok   1440x1200 not connected + delete refused: 2 notices, field 50px (min 50), not squeezed, inside the window, unobscured
ok   1440x1200 failure: 1 notices, field 50px (min 50), not squeezed, inside the window, unobscured
ok   1440x1200 failure + delete refused: 2 notices, field 50px (min 50), not squeezed, inside the window, unobscured
ok   1440x1200 failure + offline: 2 notices, field 50px (min 50), not squeezed, inside the window, unobscured
ok   1440x1200 delete refused + offline: 2 notices, field 50px (min 50), not squeezed, inside the window, unobscured
ok   1440x1200 moves x2 + failure + delete refused + offline: 5 notices, field 50px (min 50), not squeezed, inside the window, unobscured
ok   1100x600 not connected: 1 notices, field 50px (min 50), not squeezed, inside the window, unobscured
ok   1100x600 not connected + delete refused: 2 notices, field 50px (min 50), not squeezed, inside the window, unobscured
ok   1100x600 failure: 1 notices, field 50px (min 50), not squeezed, inside the window, unobscured
ok   1100x600 failure + delete refused: 2 notices, field 50px (min 50), not squeezed, inside the window, unobscured
ok   1100x600 failure + offline: 2 notices, field 50px (min 50), not squeezed, inside the window, unobscured
ok   1100x600 delete refused + offline: 2 notices, field 50px (min 50), not squeezed, inside the window, unobscured
ok   1100x600 moves x2 + failure + delete refused + offline: 5 notices, field 50px (min 50), not squeezed, inside the window, unobscured
ok   390x844 not connected: 1 notices, field 62px (min 62), not squeezed, inside the window, unobscured
ok   390x844 not connected + delete refused: 2 notices, field 62px (min 62), not squeezed, inside the window, unobscured
ok   390x844 failure: 1 notices, field 62px (min 62), not squeezed, inside the window, unobscured
ok   390x844 failure + delete refused: 2 notices, field 62px (min 62), not squeezed, inside the window, unobscured
ok   390x844 failure + offline: 2 notices, field 62px (min 62), not squeezed, inside the window, unobscured
ok   390x844 delete refused + offline: 2 notices, field 62px (min 62), not squeezed, inside the window, unobscured
ok   390x844 moves x2 + failure + delete refused + offline: 5 notices, field 62px (min 62), not squeezed, inside the window, unobscured
ok   360x640 not connected: 1 notices, field 62px (min 62), not squeezed, inside the window, unobscured
ok   360x640 not connected + delete refused: 2 notices, field 62px (min 62), not squeezed, inside the window, unobscured
ok   360x640 failure: 1 notices, field 62px (min 62), not squeezed, inside the window, unobscured
ok   360x640 failure + delete refused: 2 notices, field 62px (min 62), not squeezed, inside the window, unobscured
ok   360x640 failure + offline: 2 notices, field 62px (min 62), not squeezed, inside the window, unobscured
ok   360x640 delete refused + offline: 2 notices, field 62px (min 62), not squeezed, inside the window, unobscured
ok   360x640 moves x2 + failure + delete refused + offline: 5 notices, field 62px (min 62), not squeezed, inside the window, unobscured
ok   844x390 not connected: 1 notices, field 50px (min 50), not squeezed, inside the window, unobscured
ok   844x390 not connected + delete refused: 2 notices, field 50px (min 50), not squeezed, inside the window, unobscured
ok   844x390 failure: 1 notices, field 50px (min 50), not squeezed, inside the window, unobscured
ok   844x390 failure + delete refused: 2 notices, field 50px (min 50), not squeezed, inside the window, unobscured
ok   844x390 failure + offline: 2 notices, field 50px (min 50), not squeezed, inside the window, unobscured
ok   844x390 delete refused + offline: 2 notices, field 50px (min 50), not squeezed, inside the window, unobscured
ok   844x390 moves x2 + failure + delete refused + offline: 5 notices, field 50px (min 50), not squeezed, inside the window, unobscured
ok   667x375 not connected: 1 notices, field 58px (min 58), not squeezed, inside the window, unobscured
ok   667x375 not connected + delete refused: 2 notices, field 58px (min 58), not squeezed, inside the window, unobscured
ok   667x375 failure: 1 notices, field 58px (min 58), not squeezed, inside the window, unobscured
ok   667x375 failure + delete refused: 2 notices, field 58px (min 58), not squeezed, inside the window, unobscured
ok   667x375 failure + offline: 2 notices, field 58px (min 58), not squeezed, inside the window, unobscured
ok   667x375 delete refused + offline: 2 notices, field 58px (min 58), not squeezed, inside the window, unobscured
ok   667x375 moves x2 + failure + delete refused + offline: 5 notices, field 58px (min 58), not squeezed, inside the window, unobscured
```

The same gate against the code before the fix (8f03ac6, notices stacked
above the conversation, the composer allowed to shrink) fails 5 of 63:

```
FAIL 390x844 moves x2 + failure + delete refused + offline: 5 notices, field 62px (min 62), SQUEEZED by 43px, inside the window, unobscured
FAIL 360x640 failure + delete refused: 2 notices, field 62px (min 62), SQUEEZED by 21px, inside the window, unobscured
FAIL 360x640 moves x2 + failure + delete refused + offline: 5 notices, field 62px (min 62), SQUEEZED by 92px, OUTSIDE the window, OBSCURED at XXX
FAIL 844x390 moves x2 + failure + delete refused + offline: 5 notices, field 50px (min 50), SQUEEZED by 56px, OUTSIDE the window, OBSCURED at XXX
FAIL 667x375 moves x2 + failure + delete refused + offline: 5 notices, field 58px (min 58), SQUEEZED by 74px, OUTSIDE the window, OBSCURED at XXX
```

## Single line breaks (gate 6, review 2 B3)

```
ok   1440x900: list 4 lines (4 written), code 3 lines (3 written), second code line indented 6 spaces (6 written)
ok   390x844: list 4 lines (4 written), code 3 lines (3 written), second code line indented 6 spaces (6 written)
```

## Content Security Policy (review 2, N5)

`csp.ts`, as a meta tag in `index.html`. Loaded in Chromium on the dev server
(its policy adds `'unsafe-inline'` to style-src only, for Vite's CSS hot
reload) and on a production build (`vite build`, served by `vite preview`):
no `securitypolicyviolation` events, styles and the mark image load.

## How the screenshots were taken

Phone 390x844 and desktop 1440x900, light and dark, `scripts/shoot.js` (136
files; chat-no-seat also at 360x640, `small`, and 844x390, `landscape`).
The console's dev server reaches the hubs through a TCP relay, which can be
cut (what a stopped hub gives the dev proxy) and pointed at another hub.
Four dev hubs, each on its own data folder: the main one (three sessions on
beelink and dell); one with an old-format session file, a session whose
recorded seat location differs from its seat's and a session with an
unreadable message file; one on an empty folder; and one with a paired
novad named beelink driving claude-sub (#22) through a fake Claude Code CLI
(`tests/fixtures/fake-cli/fake-claude.mjs`, with 350 ms between pieces so the
stream can be seen), served by a second console dev server.

Real hub, nothing simulated:
- sign-in, sign-in-wrong-token, sign-in-token-expired (a kept token the hub
  refuses);
- sessions, sessions-unreadable (an old-format session.json the hub refuses
  and counts), seat, empty (no sessions, no seat connected);
- seat-loading (the hub's pick held back 4 s: "Asking the hub"),
  seat-hub-unreachable (the relay cut after the page loaded: "Couldn't ask
  the hub");
- new-session (Let Nova pick, no seat connected: the picker's real reasons,
  now naming why each seat is not connected), new-session-seat-unavailable
  (Codex chosen; the hub refuses the override and says why);
- new-session-offline: Start a session with the hub stopped;
- new-session-503: on the driving hub, the form filled while the seat was
  connected, then novad stopped and the hub marked the seat offline; Start
  got the hub's real 503, the fields kept;
- new-session-seat-picked, new-session-driven: the driving hub; claude-sub
  connected ("Ready"), Let Nova pick chooses it, choosing it is honoured;
- chat-not-connected: the pre-send notice, in the conversation;
- chat-no-seat (a real send; stored, the hub answered no seat), also 360x640
  and 844x390;
- delete-confirm (opened from the keyboard: focus on the confirming Delete);
- chat-not-sent-refused: the hub's real 403 (the send's Origin changed with
  Playwright `route.fetch`, so the hub refused before storing): "Not sent";
- chat-location-changed (the hub's conflict on a real send);
- chat-messages-unreadable (one message file unreadable: the hub's 503);
- loading (the real `/api/sessions` answer held back 3 s);
- hub-offline-cold, -sessions, -chat (the relay cut before or after load);
- hub-offline-send: a send with the hub stopped. The dev proxy answers 500
  with no hub body, and the messages can't be asked for, so the field says
  "Not confirmed — ... It may have been saved" and keeps the text (B1);
- chat-driven-streaming, chat-driven-replied, seat-driven: a reply from the
  driven seat streaming in ("Replying"), then stored.

Simulated with Playwright `page.route` (file names `*-simulated-*`, and a
"Simulated" caption on the image), because today's dev hub cannot produce
them for the owner:
- sessions-hidden-seat, chat-hidden-seat, seat-hidden: a session as the hub
  presents it to a principal who cannot see its seat. Dev sign-in is the
  owner, who sees every seat.
- chat-seat-moved: a reply stream with `seat-changed` and a reply from the
  seat it moved to, and the session and seat lists as the hub would then
  show them. A move needs two connected seats able to take the session;
  novad drives Claude Code seats only so far.
