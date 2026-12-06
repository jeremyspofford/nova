# @nova/console

Nova's console: chat in sessions grouped machine → agent → project, with the
seat each session runs on and why it was picked. It talks to the hub only over
HTTP (`src/api.ts`; routes in `core/hub/README.md`) and is assembled only from
`@nova/design-system` components (no styles of its own; `src/test/assembly.test.ts`).

## Run it against a local hub

Two terminals, from the repo root:

```sh
npm run hub -- --dev-auth          # the hub on 127.0.0.1:7300; DEV ONLY: this machine is the owner
npm run dev -w @nova/console       # the console on http://127.0.0.1:5200/
```

The console's dev server proxies `/api` and `/health` to the hub
(`vite.config.ts`; `NOVA_HUB=http://host:port` for another hub). It adds no
`X-Forwarded-*` headers, so the hub's loopback-only dev sign-in accepts it.
Without `--dev-auth` the hub refuses every request and the console shows its
signed-out state.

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
- **States**: loading, empty, hub offline (with and without a last known
  list), signed out (401), errors in the hub's words.

## Screenshots and gates

`screenshots/<scene>-<phone|desktop>-<light|dark>.png`, of the real app on a
real dev hub (`scripts/shoot.js` through the Playwright MCP). Gate numbers
(one scroll container, CLS, INP): `screenshots/perf.md`, from
`scripts/check-gates.js`.
