# core/hub

The hub process: an HTTP API (node:http), the in-process event bus, and the
composition root that wires adapters and services together.

```sh
npm run hub                    # denies every request (no sign-in configured)
npm run hub -- --dev-auth      # DEV ONLY: requests from this machine are the owner
npm run hub -- --config <file> # another config; see composition-root/config.ts
```

Dev config: `composition-root/hub.dev.json` (listens on 127.0.0.1:7300, data
in `.tmp/hub-data/`, service logs in `.tmp/hub-data/logs/`).

## API

| Route | |
|---|---|
| `GET /health` | hub status, version, uptime, components (service manager, runtime, event bus, auth) and every service's version, state and health. 200 while the hub's own parts are up (`degraded` when a service is not healthy), 503 when a hub part is unhealthy. |
| `GET /api/services` | every installed service (`ServiceRecord`) |
| `GET /api/services/:id` | one service |
| `POST /api/services` | install; body: a service manifest (JSON) |
| `POST /api/services/:id/update` | stage, health-check, promote or roll back; body: the new manifest |
| `POST /api/services/:id/rollback` | one-click rollback to the previous version |
| `GET /api/events?types=service.*` | server-sent events, only from namespaces the caller may access |
| `GET /api/seats[?namespace=&task=&machine=&seat=]` | every seat with availability, whether a model provider is connected, and the Default Seat; with `namespace`, the seat Nova would pick, the plain-words reason, every seat considered, and whether an override (`seat=`) was honoured |
| `GET /api/sessions` | chat sessions in the caller's namespaces, newest first |
| `POST /api/sessions` | body `{ namespace, project, machine?, seat?, task? }`; the picker chooses the seat (owner override wins unless it breaks a hard rule) and the session is fixed to that machine/seat/project/namespace; 201 `{ session, pick }` |
| `GET /api/sessions/:id/messages` | the session's messages, oldest first |
| `POST /api/sessions/:id/messages` | body `{ text }`; stores the owner's message, then streams server-sent events: `owner-message`, `seat`, `context` (what went into the model's context and why), `text`..., then `reply` (stored) or `error`. With no model provider connected (none exists in this build yet) the stream ends with the error "No model seat is connected yet ...", never a made-up reply. |
| `DELETE /api/sessions/:id/messages/:mid` | real deletion: the message's file is removed; the journal keeps only its id |

Chat data lives under `<dataDir>/chat/` (`sessions/<id>/session.json`, one
`<message id>.md` per message, `.journal/` with content-free lines; see
`core/chat/store.ts`). Seats and local-only namespaces are configured under
`seats` and `namespaces` in the hub config (`core/seats/config.ts`).

Errors: `{ "error": { code, message, retryable, details? } }` (the shared taxonomy, `contracts/errors/`).

## Sign-in seam

Every request goes through `RequestAuthPort` (`contracts/ports/request-auth.port.ts`)
before routing. Default: `DenyAllRequestAuth`, so a fresh hub serves nothing.
`--dev-auth` switches on `DevLoopbackRequestAuth`: only when the hub listens on
a loopback address, only for requests whose peer is loopback, and never for
proxied requests (any `Forwarded`/`X-Forwarded-*`/`X-Real-IP` header). It is a
command-line flag only, never a config setting.

Web SSO (Authentik, #27) lands as an adapter behind the same port, wired in
`composition-root/build.ts`, with a break-glass local admin. Nothing else in the
hub changes when it does. `/health` is behind sign-in too, for now: an external
watchdog (Uptime Kuma, #37) will need its own credential or a public liveness
route; that is an open owner question.
