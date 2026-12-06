# Console gate measurements

Measured 2026-12-06 (after the dev sign-in token and browser guards landed)
with `scripts/check-gates.js` through the Playwright MCP (Chromium), against
the real console (`npm run dev -w @nova/console`) and a real dev hub
(`npm run hub -- --dev-auth`, `core/hub/composition-root/hub.dev.json`),
signed in through the console's sign-in screen. Two sessions; the open one
held about 12 messages, enough to overflow the conversation at every size.

## One scroll container per view (gate: at most 1)

```
ok   1440x900 sessions: 0 scrolling []
ok   1440x900 chat: 1 scrolling [nova-message-list]
ok   1440x900 seat: 0 scrolling []
ok   1440x900 new: 0 scrolling []
ok   1100x600 sessions: 0 scrolling []
ok   1100x600 chat: 1 scrolling [nova-message-list]
ok   1100x600 seat: 1 scrolling [nova-page]
ok   1100x600 new: 0 scrolling []
ok   390x844 sessions: 0 scrolling []
ok   390x844 chat: 1 scrolling [nova-message-list]
ok   390x844 seat: 1 scrolling [nova-page]
ok   390x844 new: 0 scrolling []
```

The desktop sidebar was never clipped. The open conversation overflowed at
every size, and the message list was the only thing scrolling.

## CLS and INP (gates: CLS <= 0.1, INP <= 200 ms)

```
ok   desktop open session (sidebar rows): CLS 0.0000, INP 24ms (3 interactions over 16ms)
ok   desktop send message: CLS 0.0000, INP 16ms (2 interactions over 16ms)
ok   phone open session (list, back, list): CLS 0.0000, INP 48ms (3 interactions over 16ms)
ok   phone send message: CLS 0.0000, INP 16ms (17 interactions over 16ms)
```

"Send message" types a real message and sends it; the hub stores it and
answers that no seat is connected, which the console shows as a notice.
Caveats, read before trusting the zeros:

- CLS leaves out shifts within 500 ms of an input (the standard's
  `hadRecentInput`). On a local hub the whole reply (store, error) lands
  inside that window, so the notice appearing above the conversation is not
  counted. On a slow hub it would be.
- No model provider exists in this build, so a reply that actually streams
  text was not measured live. The MessageList keeps itself at the bottom as
  content grows (design system change, this branch); a streaming measurement
  is owed once the first provider adapter lands.
