# service-manager

Installs, versions, health-checks, updates and rolls back Nova's services
(spec: "Service Manager" and #42 in `docs/spec/13-build-vs-integrate-map-v3.md`).

| | |
|---|---|
| Port it implements | `contracts/ports/service-manager.port.ts` |
| Ports it uses | `service-runtime` (runs instances), `event-bus` (publishes `service.health-changed`) |
| Licence | Nova's own (`LicenseRef-Nova`) |
| Runs | in-process in the hub, wired by `core/hub/composition-root/` |
| Contract suite | `tests/contract/service-manager/` (wired in `in-process.test.ts`, on the process runtime) |
| Tests | `src/health-policy.test.ts`, `tests/e2e/service-manager.test.ts` (record files, health flips, restart recovery) |

## What it keeps

One JSON file per service: `<dataDir>/services/<serviceId>.json`, shaped as
`contracts/schemas/service-record.schema.json`. The files are the truth: on
start the registry is rebuilt from them and every service is brought back to
its recorded state. Writes are atomic (temp file + rename). A file that does
not parse or validate is reported (Service Manager health goes `degraded`),
left untouched, and blocks changes to that service id until someone fixes it.

## Install, update, rollback

- **Install**: validate the manifest (no manifest, no install), install and
  start it through the runtime. A failed install leaves nothing behind.
- **Update** (#42): the new version is staged (state `updating`, written to
  disk), the runtime swaps it in, then it must pass `promoteAfter` (2) health
  checks in a row within `updateTimeoutMs` (30 s). Pass: promoted, the old
  version becomes `superseded` (a rollback target). Fail, or it does not even
  start: automatic rollback to the old version; the new one is kept in history
  as `failed` with the reason. The API answers `outcome: "promoted"` or
  `"rolled-back"`.
- A version that failed is forgotten by the runtime (kept in history), so the
  same version can be tried again with a corrected manifest. Updating to a
  `superseded` version is a conflict: use rollback.
- **Rollback** (one click): back to the newest `superseded` version.
- One change at a time per service; a second one meanwhile is a conflict.
- Hub restart mid-change: the change ends on the active version and the
  version being tried is recorded as `failed` ("interrupted by a hub restart").
- Shutdown (`close()`, awaited by the hub before it stops the runtime): new
  changes are refused, an update's health gate is cut short and left on disk
  as interrupted (recovered as above at the next start), and every change in
  progress finishes before `close()` resolves.
- **Crash**: when the active version's process stops on its own, the record's
  state becomes `exited` (not `running`), health `unhealthy`, and the event is
  published at once. An update (or a hub restart) brings it back; there is no
  automatic restart yet.

## Health polling

Designed in `src/health-policy.ts`:

- Healthy: check every manifest `health.intervalSeconds` (default 10 s).
- One failed check is not an outage: re-check after 1 s; two failures in a row
  flip it to `unhealthy`.
- After a (re)start, failures within the 30 s start-up grace are not published;
  the first healthy answer counts at once.
- Unhealthy: exponential backoff 1 s, 2 s, 4 s ... capped at 60 s, +/-20% jitter.
- Recovery: one healthy answer flips it back.
- Every flip of the published status is one `service.health-changed` event in
  namespace `system` (configurable). Polling pauses while a service is mid-change.

## Known gaps

- Uptime Kuma (#37) is not consumed yet; health comes from the Service
  Manager's own checks. Kuma lands as an external watchdog of the hub and its
  services when the Docker stack exists.
- No uninstall, stop/start or version pruning API yet; history grows with
  every update.
- Data migrations between versions are the service's own business; a rollback
  never touches service data.
