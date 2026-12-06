# runtime-process

Service runtime that runs each Nova service version as a local child process.

| | |
|---|---|
| Port | `contracts/ports/service-runtime.port.ts` |
| Contract version | 1.0.0 |
| Service wrapped | Node.js `child_process` (no external service) |
| Licence | Nova's own (`LicenseRef-Nova`); no third-party code |
| Contract suite | `tests/contract/service-runtime/` (wired in `runtime-process.test.ts`) |

## How it runs a service

The manifest's `run.process` section names the command, arguments, working
directory and extra (non-secret) environment. On start the runtime picks a free
port on `127.0.0.1`, passes it as `PORT` together with `NOVA_SERVICE_ID` and
`NOVA_SERVICE_VERSION`, and reaches the service at `http://127.0.0.1:<PORT>`.
A health endpoint that is a path (e.g. `/healthz`) is resolved against that
base URL; health is one HTTP GET, healthy on any 2xx.

Only `PATH` is passed through from the hub's environment, so hub secrets never
reach a service through its environment. Each child runs in its own process
group. Stopping a version, by any route (stop, update, rollback, remove,
restarting an exited version, `close()`), sends SIGTERM to the group, waits
for the group to empty or the grace period (default 5 s) to end, then sends
SIGKILL to the group regardless, so helpers that ignore SIGTERM or outlive the
main process do not survive it. A version whose main process exited on its own
keeps its group id until that group is reaped. After `close()` starts, nothing
starts any more. Output goes to `<logDir>/<id>@<version>.log` when a log dir is
configured, and is discarded otherwise.

## Known gaps vs the port

- None against the contract suite.
- Instances are tracked in memory. If the hub is killed without a clean
  shutdown (SIGKILL, power loss), its child processes keep running and are not
  re-adopted on the next start; the Service Manager starts fresh instances on
  new ports. Clean shutdown (SIGINT/SIGTERM) stops every child.
- The free port is found by binding port 0 and releasing it before the child
  binds it, so another process could take it in between; the service then
  fails its health check and the Service Manager treats it as unhealthy.
- No resource limits (CPU/RAM) and no filesystem or network sandboxing; the
  manifest's permissions are not enforced by this runtime. A container runtime
  adapter is the place for that.
