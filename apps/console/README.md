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

## What it shows

- **Sessions**: grouped by machine, newest first; each row is the seat, the
  project and the namespace, with a status dot in plain words (seat not
  connected, at its usage limit until 14:00, replying). Refreshed every 10 s.
- **Chat**: messages with a time on every one, no avatars. Sending posts to
  the hub and reads the reply's server-sent events (`src/sse.ts`). The owner's
  message shows once the hub has stored it and stays whatever happens to the
  reply. A failure (no seat connected, usage limit, connection cut) is shown
  in the hub's own words as a notice, with "Why this seat".
- **Seat page** (one tap from the chat, a page, never a popover): why the seat
  was picked, what the seat is, and what Nova would pick now.
- **Start a session**: namespace and project; the picker's seat and reason
  are shown before starting.
- **Delete** a message: asks in place ("Delete for good?"), then removes the
  message's file on the hub.
- **Sending**: a message is sent once the hub has stored it. The console
  does not queue: if the hub is not answering or refuses, the message field
  says "Not sent" with the reason and keeps the text. Each session keeps its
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
- **The text survives every failure** (`src/send.ts`): refused before the hub
  stored it (401, 403, 409, 429, 503, offline, the stream cut): "Not sent"
  with the text kept in the field. Stored, then no reply: the text is the
  saved message, marked "Saved · nothing answered".

## Screenshots and gates

`screenshots/<scene>-<phone|desktop>-<light|dark>.png`, of the real app on a
real dev hub (`scripts/shoot.js` through the Playwright MCP). Gate numbers
(one scroll container, CLS, INP, text contrast): `screenshots/perf.md`, from
`scripts/check-gates.js`.
