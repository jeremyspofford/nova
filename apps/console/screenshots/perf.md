# Console gate measurements

Measured 2026-12-06 for PR #8 review 3, with `scripts/check-gates.js` in
Chromium 1255 (Playwright), headed under Xvfb, against the real console
(`npm run dev -w @nova/console`) and a real dev hub (`hub.dev.json`'s seats
and namespaces, `--dev-auth`, its own data folder), signed in with the hub's
token. Three sessions on two machines; the open one held 11 messages (two
with line breaks), enough to overflow the conversation at every size. Every
message the run sent was deleted again at the end. Main (25578e8, #23 seat
driving hardening) is merged in; on this hub no seat is connected, today's
normal state without a paired machine.

Review 2 added gate 5 (the composer stays whole with every notice
combination, B2) and gate 6 (single line breaks show, B3). Review 3 added
568x320 (an iPhone SE on its side) to gates 1, 4 and 5; gate 4 sends from a
scrolled-up position too (B3); gate 5 checks the status line and the hint
(whole, or the hint hidden because a status line took its row) and adds
"Not confirmed", the hub's long "Not sent" refusal and both with a 12-line
draft at its cap (B4).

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
ok   568x320 sessions: 1 scrolling [nova-page]
ok   568x320 chat: 1 scrolling [nova-message-list]
ok   568x320 seat: 1 scrolling [nova-page]
ok   568x320 new: 1 scrolling [nova-page]
```

Notices now sit inside the conversation's scroll region (after the last
message), so the chat still has exactly one scroll container.

## CLS and INP (gates: CLS <= 0.1, INP <= 200 ms)

```
ok   desktop open session (sidebar rows): CLS 0.0000, INP 16ms (3 interactions over 16ms)
ok   desktop send message: CLS 0.0000, INP 16ms (3 interactions over 16ms)
ok   phone open session (list, back, list): CLS 0.0000, INP 24ms (3 interactions over 16ms)
ok   phone send message: CLS 0.0000, INP 16ms (6 interactions over 16ms)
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

From the bottom, and from scrolled up (a mouse wheel scroll to the top first; review 3, B3).

```
ok   1440x900 from the bottom: 0px from the bottom, last message in view, marked Saved · nothing answered
ok   1440x900 from scrolled up (1139px above the bottom): 0px from the bottom, last message in view, marked Saved · nothing answered
ok   1440x600 from the bottom: 0px from the bottom, last message in view, marked Saved · nothing answered
ok   1440x600 from scrolled up (1472px above the bottom): 0px from the bottom, last message in view, marked Saved · nothing answered
ok   1440x768 from the bottom: 0px from the bottom, last message in view, marked Saved · nothing answered
ok   1440x768 from scrolled up (1304px above the bottom): 0px from the bottom, last message in view, marked Saved · nothing answered
ok   1440x1200 from the bottom: 0px from the bottom, last message in view, marked Saved · nothing answered
ok   1440x1200 from scrolled up (884px above the bottom): 0px from the bottom, last message in view, marked Saved · nothing answered
ok   1100x600 from the bottom: 0px from the bottom, last message in view, marked Saved · nothing answered
ok   1100x600 from scrolled up (1472px above the bottom): 0px from the bottom, last message in view, marked Saved · nothing answered
ok   390x844 from the bottom: 0px from the bottom, last message in view, marked Saved · nothing answered
ok   390x844 from scrolled up (1691px above the bottom): 0px from the bottom, last message in view, marked Saved · nothing answered
ok   360x640 from the bottom: 0px from the bottom, last message in view, marked Saved · nothing answered
ok   360x640 from scrolled up (1963px above the bottom): 0px from the bottom, last message in view, marked Saved · nothing answered
ok   844x390 from the bottom: 0px from the bottom, last message in view, marked Saved · nothing answered
ok   844x390 from scrolled up (1796px above the bottom): 0px from the bottom, last message in view, marked Saved · nothing answered
ok   667x375 from the bottom: 0px from the bottom, last message in view, marked Saved · nothing answered
ok   667x375 from scrolled up (1667px above the bottom): 0px from the bottom, last message in view, marked Saved · nothing answered
ok   568x320 from the bottom: 0px from the bottom, last message in view, marked Saved · nothing answered
ok   568x320 from scrolled up (1798px above the bottom): 0px from the bottom, last message in view, marked Saved · nothing answered
```

The same gate on the pre-fix code (8a5d30c) fails every scrolled-up send
(10/20): the list stayed where the reader had scrolled and the saved message
was out of view:

```
FAIL 1440x900 from scrolled up (1139px above the bottom): 1239px from the bottom, last message 1133px under the list, marked Saved · nothing answered
FAIL 1440x600 from scrolled up (1472px above the bottom): 1572px from the bottom, last message 1433px under the list, marked Saved · nothing answered
FAIL 1440x768 from scrolled up (1304px above the bottom): 1404px from the bottom, last message 1265px under the list, marked Saved · nothing answered
FAIL 1440x1200 from scrolled up (884px above the bottom): 984px from the bottom, last message 833px under the list, marked Saved · nothing answered
FAIL 1100x600 from scrolled up (1472px above the bottom): 1572px from the bottom, last message 1433px under the list, marked Saved · nothing answered
FAIL 390x844 from scrolled up (1691px above the bottom): 1833px from the bottom, last message 1641px under the list, marked Saved · nothing answered
FAIL 360x640 from scrolled up (1963px above the bottom): 2105px from the bottom, last message 1913px under the list, marked Saved · nothing answered
FAIL 844x390 from scrolled up (1796px above the bottom): 1896px from the bottom, last message 1715px under the list, marked Saved · nothing answered
FAIL 667x375 from scrolled up (1667px above the bottom): 1758px from the bottom, last message 1623px under the list, marked Saved · nothing answered
FAIL 568x320 from scrolled up (1798px above the bottom): 1897px from the bottom, last message 1728px under the list, marked Saved · nothing answered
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
ok   1440x900 not connected: 1 notices, field 50px (min 50), not squeezed, inside the window, unobscured, status line none, hint whole
ok   1440x900 not connected + delete refused: 2 notices, field 50px (min 50), not squeezed, inside the window, unobscured, status line none, hint whole
ok   1440x900 failure: 1 notices, field 50px (min 50), not squeezed, inside the window, unobscured, status line none, hint whole
ok   1440x900 failure + delete refused: 2 notices, field 50px (min 50), not squeezed, inside the window, unobscured, status line none, hint whole
ok   1440x900 failure + offline: 2 notices, field 50px (min 50), not squeezed, inside the window, unobscured, status line none, hint whole
ok   1440x900 delete refused + offline: 2 notices, field 50px (min 50), not squeezed, inside the window, unobscured, status line none, hint whole
ok   1440x900 moves x2 + failure + delete refused + offline: 5 notices, field 50px (min 50), not squeezed, inside the window, unobscured, status line none, hint whole
ok   1440x900 offline + Not confirmed: 2 notices, field 50px (min 50), not squeezed, inside the window, unobscured, status line whole, hint whole
ok   1440x900 failure + delete refused + offline + Not confirmed: 4 notices, field 50px (min 50), not squeezed, inside the window, unobscured, status line whole, hint whole
ok   1440x900 Not sent (the hub's long refusal): 1 notices, field 50px (min 50), not squeezed, inside the window, unobscured, status line whole, hint whole
ok   1440x900 long draft + offline + Not confirmed: 2 notices, field 218px (min 50), not squeezed, inside the window, unobscured, status line whole, hint whole
ok   1440x900 long draft + Not sent (the hub's long refusal): 1 notices, field 218px (min 50), not squeezed, inside the window, unobscured, status line whole, hint whole
ok   1440x600 not connected: 1 notices, field 198px (min 50), not squeezed, inside the window, unobscured, status line none, hint whole
ok   1440x600 not connected + delete refused: 2 notices, field 198px (min 50), not squeezed, inside the window, unobscured, status line none, hint whole
ok   1440x600 failure: 1 notices, field 50px (min 50), not squeezed, inside the window, unobscured, status line none, hint whole
ok   1440x600 failure + delete refused: 2 notices, field 50px (min 50), not squeezed, inside the window, unobscured, status line none, hint whole
ok   1440x600 failure + offline: 2 notices, field 50px (min 50), not squeezed, inside the window, unobscured, status line none, hint whole
ok   1440x600 delete refused + offline: 2 notices, field 50px (min 50), not squeezed, inside the window, unobscured, status line none, hint whole
ok   1440x600 moves x2 + failure + delete refused + offline: 5 notices, field 50px (min 50), not squeezed, inside the window, unobscured, status line none, hint whole
ok   1440x600 offline + Not confirmed: 2 notices, field 50px (min 50), not squeezed, inside the window, unobscured, status line whole, hint whole
ok   1440x600 failure + delete refused + offline + Not confirmed: 4 notices, field 50px (min 50), not squeezed, inside the window, unobscured, status line whole, hint whole
ok   1440x600 Not sent (the hub's long refusal): 1 notices, field 50px (min 50), not squeezed, inside the window, unobscured, status line whole, hint whole
ok   1440x600 long draft + offline + Not confirmed: 2 notices, field 198px (min 50), not squeezed, inside the window, unobscured, status line whole, hint whole
ok   1440x600 long draft + Not sent (the hub's long refusal): 1 notices, field 198px (min 50), not squeezed, inside the window, unobscured, status line whole, hint whole
ok   1440x768 not connected: 1 notices, field 218px (min 50), not squeezed, inside the window, unobscured, status line none, hint whole
ok   1440x768 not connected + delete refused: 2 notices, field 218px (min 50), not squeezed, inside the window, unobscured, status line none, hint whole
ok   1440x768 failure: 1 notices, field 50px (min 50), not squeezed, inside the window, unobscured, status line none, hint whole
ok   1440x768 failure + delete refused: 2 notices, field 50px (min 50), not squeezed, inside the window, unobscured, status line none, hint whole
ok   1440x768 failure + offline: 2 notices, field 50px (min 50), not squeezed, inside the window, unobscured, status line none, hint whole
ok   1440x768 delete refused + offline: 2 notices, field 50px (min 50), not squeezed, inside the window, unobscured, status line none, hint whole
ok   1440x768 moves x2 + failure + delete refused + offline: 5 notices, field 50px (min 50), not squeezed, inside the window, unobscured, status line none, hint whole
ok   1440x768 offline + Not confirmed: 2 notices, field 50px (min 50), not squeezed, inside the window, unobscured, status line whole, hint whole
ok   1440x768 failure + delete refused + offline + Not confirmed: 4 notices, field 50px (min 50), not squeezed, inside the window, unobscured, status line whole, hint whole
ok   1440x768 Not sent (the hub's long refusal): 1 notices, field 50px (min 50), not squeezed, inside the window, unobscured, status line whole, hint whole
ok   1440x768 long draft + offline + Not confirmed: 2 notices, field 218px (min 50), not squeezed, inside the window, unobscured, status line whole, hint whole
ok   1440x768 long draft + Not sent (the hub's long refusal): 1 notices, field 218px (min 50), not squeezed, inside the window, unobscured, status line whole, hint whole
ok   1440x1200 not connected: 1 notices, field 218px (min 50), not squeezed, inside the window, unobscured, status line none, hint whole
ok   1440x1200 not connected + delete refused: 2 notices, field 218px (min 50), not squeezed, inside the window, unobscured, status line none, hint whole
ok   1440x1200 failure: 1 notices, field 50px (min 50), not squeezed, inside the window, unobscured, status line none, hint whole
ok   1440x1200 failure + delete refused: 2 notices, field 50px (min 50), not squeezed, inside the window, unobscured, status line none, hint whole
ok   1440x1200 failure + offline: 2 notices, field 50px (min 50), not squeezed, inside the window, unobscured, status line none, hint whole
ok   1440x1200 delete refused + offline: 2 notices, field 50px (min 50), not squeezed, inside the window, unobscured, status line none, hint whole
ok   1440x1200 moves x2 + failure + delete refused + offline: 5 notices, field 50px (min 50), not squeezed, inside the window, unobscured, status line none, hint whole
ok   1440x1200 offline + Not confirmed: 2 notices, field 50px (min 50), not squeezed, inside the window, unobscured, status line whole, hint whole
ok   1440x1200 failure + delete refused + offline + Not confirmed: 4 notices, field 50px (min 50), not squeezed, inside the window, unobscured, status line whole, hint whole
ok   1440x1200 Not sent (the hub's long refusal): 1 notices, field 50px (min 50), not squeezed, inside the window, unobscured, status line whole, hint whole
ok   1440x1200 long draft + offline + Not confirmed: 2 notices, field 218px (min 50), not squeezed, inside the window, unobscured, status line whole, hint whole
ok   1440x1200 long draft + Not sent (the hub's long refusal): 1 notices, field 218px (min 50), not squeezed, inside the window, unobscured, status line whole, hint whole
ok   1100x600 not connected: 1 notices, field 198px (min 50), not squeezed, inside the window, unobscured, status line none, hint whole
ok   1100x600 not connected + delete refused: 2 notices, field 198px (min 50), not squeezed, inside the window, unobscured, status line none, hint whole
ok   1100x600 failure: 1 notices, field 50px (min 50), not squeezed, inside the window, unobscured, status line none, hint whole
ok   1100x600 failure + delete refused: 2 notices, field 50px (min 50), not squeezed, inside the window, unobscured, status line none, hint whole
ok   1100x600 failure + offline: 2 notices, field 50px (min 50), not squeezed, inside the window, unobscured, status line none, hint whole
ok   1100x600 delete refused + offline: 2 notices, field 50px (min 50), not squeezed, inside the window, unobscured, status line none, hint whole
ok   1100x600 moves x2 + failure + delete refused + offline: 5 notices, field 50px (min 50), not squeezed, inside the window, unobscured, status line none, hint whole
ok   1100x600 offline + Not confirmed: 2 notices, field 50px (min 50), not squeezed, inside the window, unobscured, status line whole, hint whole
ok   1100x600 failure + delete refused + offline + Not confirmed: 4 notices, field 50px (min 50), not squeezed, inside the window, unobscured, status line whole, hint whole
ok   1100x600 Not sent (the hub's long refusal): 1 notices, field 50px (min 50), not squeezed, inside the window, unobscured, status line whole, hint whole
ok   1100x600 long draft + offline + Not confirmed: 2 notices, field 198px (min 50), not squeezed, inside the window, unobscured, status line whole, hint whole
ok   1100x600 long draft + Not sent (the hub's long refusal): 1 notices, field 198px (min 50), not squeezed, inside the window, unobscured, status line whole, hint whole
ok   390x844 not connected: 1 notices, field 218px (min 62), not squeezed, inside the window, unobscured, status line none, hint whole
ok   390x844 not connected + delete refused: 2 notices, field 218px (min 62), not squeezed, inside the window, unobscured, status line none, hint whole
ok   390x844 failure: 1 notices, field 62px (min 62), not squeezed, inside the window, unobscured, status line none, hint whole
ok   390x844 failure + delete refused: 2 notices, field 62px (min 62), not squeezed, inside the window, unobscured, status line none, hint whole
ok   390x844 failure + offline: 2 notices, field 62px (min 62), not squeezed, inside the window, unobscured, status line none, hint whole
ok   390x844 delete refused + offline: 2 notices, field 62px (min 62), not squeezed, inside the window, unobscured, status line none, hint whole
ok   390x844 moves x2 + failure + delete refused + offline: 5 notices, field 62px (min 62), not squeezed, inside the window, unobscured, status line none, hint whole
ok   390x844 offline + Not confirmed: 2 notices, field 62px (min 62), not squeezed, inside the window, unobscured, status line whole, hint hidden
ok   390x844 failure + delete refused + offline + Not confirmed: 4 notices, field 87px (min 62), not squeezed, inside the window, unobscured, status line whole, hint hidden
ok   390x844 Not sent (the hub's long refusal): 1 notices, field 62px (min 62), not squeezed, inside the window, unobscured, status line whole, hint hidden
ok   390x844 long draft + offline + Not confirmed: 2 notices, field 218px (min 62), not squeezed, inside the window, unobscured, status line whole, hint hidden
ok   390x844 long draft + Not sent (the hub's long refusal): 1 notices, field 218px (min 62), not squeezed, inside the window, unobscured, status line whole, hint hidden
ok   360x640 not connected: 1 notices, field 193px (min 62), not squeezed, inside the window, unobscured, status line none, hint whole
ok   360x640 not connected + delete refused: 2 notices, field 193px (min 62), not squeezed, inside the window, unobscured, status line none, hint whole
ok   360x640 failure: 1 notices, field 62px (min 62), not squeezed, inside the window, unobscured, status line none, hint whole
ok   360x640 failure + delete refused: 2 notices, field 62px (min 62), not squeezed, inside the window, unobscured, status line none, hint whole
ok   360x640 failure + offline: 2 notices, field 62px (min 62), not squeezed, inside the window, unobscured, status line none, hint whole
ok   360x640 delete refused + offline: 2 notices, field 62px (min 62), not squeezed, inside the window, unobscured, status line none, hint whole
ok   360x640 moves x2 + failure + delete refused + offline: 5 notices, field 62px (min 62), not squeezed, inside the window, unobscured, status line none, hint whole
ok   360x640 offline + Not confirmed: 2 notices, field 62px (min 62), not squeezed, inside the window, unobscured, status line whole, hint hidden
ok   360x640 failure + delete refused + offline + Not confirmed: 4 notices, field 87px (min 62), not squeezed, inside the window, unobscured, status line whole, hint hidden
ok   360x640 Not sent (the hub's long refusal): 1 notices, field 62px (min 62), not squeezed, inside the window, unobscured, status line whole, hint hidden
ok   360x640 long draft + offline + Not confirmed: 2 notices, field 193px (min 62), not squeezed, inside the window, unobscured, status line whole, hint hidden
ok   360x640 long draft + Not sent (the hub's long refusal): 1 notices, field 193px (min 62), not squeezed, inside the window, unobscured, status line whole, hint hidden
ok   844x390 not connected: 1 notices, field 135px (min 50), not squeezed, inside the window, unobscured, status line none, hint whole
ok   844x390 not connected + delete refused: 2 notices, field 135px (min 50), not squeezed, inside the window, unobscured, status line none, hint whole
ok   844x390 failure: 1 notices, field 50px (min 50), not squeezed, inside the window, unobscured, status line none, hint whole
ok   844x390 failure + delete refused: 2 notices, field 50px (min 50), not squeezed, inside the window, unobscured, status line none, hint whole
ok   844x390 failure + offline: 2 notices, field 50px (min 50), not squeezed, inside the window, unobscured, status line none, hint whole
ok   844x390 delete refused + offline: 2 notices, field 50px (min 50), not squeezed, inside the window, unobscured, status line none, hint whole
ok   844x390 moves x2 + failure + delete refused + offline: 5 notices, field 50px (min 50), not squeezed, inside the window, unobscured, status line none, hint whole
ok   844x390 offline + Not confirmed: 2 notices, field 50px (min 50), not squeezed, inside the window, unobscured, status line whole, hint whole
ok   844x390 failure + delete refused + offline + Not confirmed: 4 notices, field 50px (min 50), not squeezed, inside the window, unobscured, status line whole, hint whole
ok   844x390 Not sent (the hub's long refusal): 1 notices, field 50px (min 50), not squeezed, inside the window, unobscured, status line whole, hint whole
ok   844x390 long draft + offline + Not confirmed: 2 notices, field 135px (min 50), not squeezed, inside the window, unobscured, status line whole, hint whole
ok   844x390 long draft + Not sent (the hub's long refusal): 1 notices, field 135px (min 50), not squeezed, inside the window, unobscured, status line whole, hint whole
ok   667x375 not connected: 1 notices, field 113px (min 58), not squeezed, inside the window, unobscured, status line none, hint whole
ok   667x375 not connected + delete refused: 2 notices, field 113px (min 58), not squeezed, inside the window, unobscured, status line none, hint whole
ok   667x375 failure: 1 notices, field 58px (min 58), not squeezed, inside the window, unobscured, status line none, hint whole
ok   667x375 failure + delete refused: 2 notices, field 58px (min 58), not squeezed, inside the window, unobscured, status line none, hint whole
ok   667x375 failure + offline: 2 notices, field 58px (min 58), not squeezed, inside the window, unobscured, status line none, hint whole
ok   667x375 delete refused + offline: 2 notices, field 58px (min 58), not squeezed, inside the window, unobscured, status line none, hint whole
ok   667x375 moves x2 + failure + delete refused + offline: 5 notices, field 58px (min 58), not squeezed, inside the window, unobscured, status line none, hint whole
ok   667x375 offline + Not confirmed: 2 notices, field 58px (min 58), not squeezed, inside the window, unobscured, status line whole, hint hidden
ok   667x375 failure + delete refused + offline + Not confirmed: 4 notices, field 58px (min 58), not squeezed, inside the window, unobscured, status line whole, hint hidden
ok   667x375 Not sent (the hub's long refusal): 1 notices, field 58px (min 58), not squeezed, inside the window, unobscured, status line whole, hint hidden
ok   667x375 long draft + offline + Not confirmed: 2 notices, field 113px (min 58), not squeezed, inside the window, unobscured, status line whole, hint hidden
ok   667x375 long draft + Not sent (the hub's long refusal): 1 notices, field 113px (min 58), not squeezed, inside the window, unobscured, status line whole, hint hidden
ok   568x320 not connected: 1 notices, field 97px (min 58), not squeezed, inside the window, unobscured, status line none, hint whole
ok   568x320 not connected + delete refused: 2 notices, field 97px (min 58), not squeezed, inside the window, unobscured, status line none, hint whole
ok   568x320 failure: 1 notices, field 58px (min 58), not squeezed, inside the window, unobscured, status line none, hint whole
ok   568x320 failure + delete refused: 2 notices, field 58px (min 58), not squeezed, inside the window, unobscured, status line none, hint whole
ok   568x320 failure + offline: 2 notices, field 58px (min 58), not squeezed, inside the window, unobscured, status line none, hint whole
ok   568x320 delete refused + offline: 2 notices, field 58px (min 58), not squeezed, inside the window, unobscured, status line none, hint whole
ok   568x320 moves x2 + failure + delete refused + offline: 5 notices, field 58px (min 58), not squeezed, inside the window, unobscured, status line none, hint whole
ok   568x320 offline + Not confirmed: 2 notices, field 58px (min 58), not squeezed, inside the window, unobscured, status line whole, hint hidden
ok   568x320 failure + delete refused + offline + Not confirmed: 4 notices, field 58px (min 58), not squeezed, inside the window, unobscured, status line whole, hint hidden
ok   568x320 Not sent (the hub's long refusal): 1 notices, field 58px (min 58), not squeezed, inside the window, unobscured, status line whole, hint hidden
ok   568x320 long draft + offline + Not confirmed: 2 notices, field 97px (min 58), not squeezed, inside the window, unobscured, status line whole, hint hidden
ok   568x320 long draft + Not sent (the hub's long refusal): 1 notices, field 97px (min 58), not squeezed, inside the window, unobscured, status line whole, hint hidden
```

Review 3 (B4): the same gate on the pre-fix code (8a5d30c) fails 4/120,
the reviewer's case: a long draft at its cap with a status line under it,
and the hint pushed under the tab bar (360x640, 568x320). Fixed by a short
"Not confirmed" line (details in a notice in the conversation) and, on a
phone, the status line taking the hint's row:

```
FAIL 360x640 long draft + offline + Not confirmed: 1 notices, field 193px (min 62), not squeezed, inside the window, unobscured, status line whole, hint OBSCURED (WRONG)
FAIL 360x640 long draft + Not sent (the hub's long refusal): 1 notices, field 193px (min 62), not squeezed, inside the window, unobscured, status line whole, hint OBSCURED (WRONG)
FAIL 568x320 long draft + offline + Not confirmed: 1 notices, field 97px (min 58), not squeezed, inside the window, unobscured, status line whole, hint OBSCURED (WRONG)
FAIL 568x320 long draft + Not sent (the hub's long refusal): 1 notices, field 97px (min 58), not squeezed, inside the window, unobscured, status line whole, hint OBSCURED (WRONG)
```

(Review 2's pre-fix run, 8f03ac6, failed 5/63 on the notices themselves.)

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

### Review 3 (new and regenerated scenes)

Two dev hubs, each on its own data folder. Hub A: no seat connected; three
sessions (personal/console on claude-sub, personal/general on local-qwen,
personal/health on claude-sub), the session files written in the hub's own
format because no session can be started without a connected seat;
`personal/health` was made local-only in the hub's config after its session
existed. Its dev proxy reaches it through a TCP relay that can be cut. Hub
B: a paired novad named beelink drives claude-sub through the fake Claude
Code CLI with `FAKE_CLAUDE_NAME=limited` (a message holding
`[[usage-limit]]` gets Claude Code's plan usage limit; the reset 8 s later
so the next shot starts clean), served by a second console dev server.

Real hub:
- chat-local-only-refused: a real send in the personal/health session; the
  hub stores it and refuses the cloud seat (permission-denied), "Start a new
  session".
- chat-usage-limited (hub B): the fake CLI reports the usage limit; the hub
  marks the seat, finds no other seat for the session (Codex limited, Qwen
  not connected) and says so; the seat reads "At its usage limit".
- chat-delete-refused: the session's folder made read-only for the shot, so
  the hub's own delete fails: "Not deleted: chat store failed: EACCES".
- new-session-field-errors (hub B): a project the form refuses ("my
  project!") and a namespace the hub refuses (403, outside what you may
  reach).
- hub-offline-send (regenerated; also at 568x320, `se`): the relay cut while
  the chat was open; the short "Not confirmed" line, the details in a notice.
- chat-not-sent-refused (regenerated: on a phone the status line now takes
  the hint's row).

Simulated with `page.route` (the hub and the message it stores are real;
the connection dropping after the request went out is simulated: the
response is thrown away and the browser sees a reset, and every other hub
request is aborted until "the hub is back"):
- chat-unconfirmed-simulated: "Not confirmed — it may already be saved",
  the text in the field, the details in the conversation.
- chat-unconfirmed-settled-simulated: the routes removed and the browser's
  online event: the console asks again, shows the message as saved ("Saved ·
  no reply yet"), takes it out of the field ("Saved — the hub had stored it
  before the connection broke").

Gallery (design system): `states/chat-jump-latest-*` (phone 390x844 and a
1440x600 desktop, where the gallery's conversation scrolls): scrolled up
while a reply arrives, "Jump to latest" at the conversation's foot.

## Review 4 (re-run and new scenes)

All gates re-run on the production build (`vite build`) in headed Chromium
1255 under Xvfb, on a real dev hub whose paired novad had been stopped (no
seat connected): 229 ok, 0 failed; INP 16 ms and CLS 0 for every interaction.
New gate 7, Start a session with the hub's long 503 (simulated):

```
ok   844x390: the form has 325px (325px without the notice), notice 114px, inside the scroll region, in view
ok   667x375: the form has 278px (278px without the notice), notice 108px, inside the scroll region, in view
ok   568x320: the form has 223px (223px without the notice), notice 126px, inside the scroll region, in view
```

Regenerated (the notices moved into the page): new-session, new-session-503
(also at 844x390, `landscape`), new-session-seat-unavailable,
new-session-offline. New: chat-earlier-saved, a Send edited while the first
was unconfirmed. Hub, novad, fake Claude Code CLI and the stored message are
real; a proxy in front of the hub reset the connection after the hub stored
it.

## Review 5 (re-run and new scenes)

All gates re-run on the production build, in headed Chromium 1255 under Xvfb,
on a real dev hub whose paired novad had been stopped: 229 ok, 0 failed; CLS 0
and INP at most 24 ms.

Regenerated on one hub (a paired novad and the fake Claude Code CLI; the novad
stopped for the scenes without a seat) behind a fault-injecting proxy: every
chat scene with unanswered messages, which now say so ("Saved · no reply"):
chat-not-connected, chat-no-seat, delete-confirm, hub-offline-chat,
hub-offline-send, chat-not-sent-refused, chat-unconfirmed,
chat-unconfirmed-settled; and chat-delete-refused. New (hub, novad and stored
messages real; the proxy drops the connection):
- chat-reply-cut: the connection cut mid-reply, the hub's grace over, then a
  newer message answered. The part that came stays under its own message.
- chat-replying-elsewhere: the tab reloaded while the hub writes the reply.
- chat-delete-unsure: the delete's answer lost and the messages not to be had.
- new-session-lost-unsure, new-session-lost-started: Start's answer lost, the
  hub gone; or there, with the session in its list.
- sign-out-unsent: signing out with a draft in the tab.

## Review 6

All gates re-run the same way: 229 ok, 0 failed. Regenerated, because why a
message got no answer is now a quiet notice about then, with the seat's state
now beside it: chat-no-seat, chat-local-only-refused, chat-location-changed,
chat-usage-limited, chat-unconfirmed-settled; because the notices moved into
the scroll region: sessions-unreadable, hub-offline-sessions, sign-out-unsent;
and, with real words from the fake CLI ($FAKE_CLAUDE_REPLY): chat-reply-cut,
chat-replying-elsewhere, chat-delete-refused, chat-delete-unsure. New:
chat-failed-ready, a message sent while the seat was busy, the seat free again.

## Follow-ups (#32)

Gates re-run the same way: 229 ok, 0 failed; CLS 0, INP 16 ms.

Regenerated on a real hub and novad with the fake Claude Code CLI: chat-earlier-saved,
chat-driven-streaming and chat-driven-replied, with real words; because the
hub being down makes the seat's state unknown: hub-offline-chat,
hub-offline-send, chat-unconfirmed, new-session-offline,
new-session-lost-unsure; because times are local: chat-usage-limited; and chat-replying-elsewhere, whose
seat is busy. New: chat-busy, seat-busy and new-session-busy (the seat on
another session's message), and chat-reply-deleted.

## Activity (2026-12-06, after review 4)

All gates on the production build in headed Chromium, against real hubs.
Gates 1-7 (chat): 229 ok, 0 failed, with a paired novad stopped (no seat
connected); CLS 0 and INP 16 ms. Gates 8-11, against an agent runtime with
scripted workers: 550 ok, 0 failed.
- 8 layout: six views at ten sizes, 1440x1200 to 568x320: at most one scroll
  region, nothing past the edge, the answer field whole. 44px targets wherever
  the phone layout shows. A phone on its side (844x390) gets the desktop
  layout; there Pause, Resume, Stop and the stop question are 44px on a touch
  screen. The answer field's Send, shared with chat, and the navigation are
  not, and neither is checked.
- 9 contrast, light and dark, phone and desktop: lowest 5.55:1 (the badge).
- 10 CLS 0 and INP at most 16 ms: live updates, a run paused and a family
  stopped from elsewhere, the hub going away, the owner's own pause and stop,
  an answer typed. Before rows held their place, a stopped family of three
  measured CLS 0.354 on a phone.
- 10, a run's page while the run changes: 17 cases at 390x844, 375x667,
  1440x900 and 568x320. The run asks (also at its usage limit, also at
  length), is answered here or elsewhere, asks something else, finishes, fails,
  is paused, preempted, refused a pause, waits for its seat, is stopped with
  the stop question open; the hub goes away. CLS 0 in every case, and Stop
  keeps its place. Before review 2, up to 0.547 on a phone.
- 10, the list: a stop question whose run ends, and a pause refused late, move
  no row.
- 11 reach: 21 cases of a run's page (long questions, progress, results, drafts
  and refusals) at 14 sizes, two of them as small as with a keyboard open: Stop
  and Pause can be brought whole into view, and the first and last lines of the
  text read, and Stop is in view on opening, however long the goal. With review
  2's dock, 82 of 266 failed.
- 11, a stop, pause or resume that failed, or may have, at the same sizes: the
  header says so, whole, nothing moves, and "Why" goes to the reason.
- The event stream stayed open through 75 quiet seconds (the hub's
  keep-alives), against the client's 50 s limit. Dev build, before review 1.

Screenshots (`shoot-activity.js`). Real hub and runtime, scripted workers (the
runs are made up for the pictures; their states are the runtime's own):
activity, activity-finished, activity-stop-confirm, activity-paced,
activity-empty (hub:agents-demo), activity-signed-out, and every `run-*` not
named `simulated`: running, coordinator, question, usage limit, paused by the
owner, preempted, seat resting, succeeded, failed at its budget, stopped.

Simulated with `page.route` (`*-simulated-*`): loading, runtime absent (404),
error (503), hub away (cold and with a last known list), not the owner (403),
a pause, a stop and an answer whose outcome is unknown, a stop that failed, a lost answer that most likely
arrived, an answer refused, a run that stopped waiting or asked something else
while an answer was typed, a run that ended (Sort) or started (New) while the
list was open.

Every chat scene above, review 6's and the follow-ups' included, was retaken with the Activity destination showing, on
the production build: the same states, on new hubs through a proxy that drops
connections. In hub-offline-*, chat-unconfirmed-* and seat-hub-unreachable the
hub runs and the proxy (or, for hub-offline-cold, the browser) refuses to reach
it.
