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
The port comes from the runtime's own range (`portRange`, default
20000-29999), never from the kernel's ephemeral range (on Linux,
`/proc/sys/net/ipv4/ip_local_port_range`; ports inside it are skipped). The
runtime has to release the port before the service can bind it; a port the
kernel hands out by itself could, in that gap, go to any other process's
`listen(0)` or outgoing connection, leaving the service unable to bind and its
base URL pointing at someone else's server.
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
- The free port is checked by binding it and releasing it before the child
  binds it. Only a process that asks for that exact port number can take it in
  between (another Nova runtime on the same machine picking the same random
  port, or software with a fixed port in the range); the service then fails
  its health check and the Service Manager treats it as unhealthy. If the
  whole range lies inside the kernel's ephemeral range, it is used anyway and
  the wider race described above is back: move `portRange` out of it.
- No resource limits (CPU/RAM) and no filesystem or network sandboxing; the
  manifest's permissions are not enforced by this runtime. A container runtime
  adapter is the place for that.
