// A tiny real HTTP service for runtime and Service Manager tests.
//
//   node tests/fixtures/services/http-service.ts [--unhealthy] [--exit-after-ms N] [--helper]
//
// --helper starts a helper process (same process group, not detached) that
// ignores SIGTERM and answers GET / with "helper <its pid>" on its own
// loopback port; /info reports it as helperUrl and helperPid. The helper's
// port is one the kernel picked, so once the helper is gone another process
// may get it: "the helper answers" means that exact reply, not any answer. Runtimes must not leave it behind when they stop the
// service (contract suite, tests/contract/service-runtime/).
//
// Listens on 127.0.0.1:$PORT (as the process runtime passes it).
//   GET  /healthz      200 when healthy, 503 when unhealthy
//   GET  /info         { serviceId, version, pid, healthy, helperUrl, helperPid, ... }
//   POST /healthy      become healthy
//   POST /unhealthy    become unhealthy (process keeps running)
//   POST /exit         exit with code 3 (a crash, as far as the runtime knows)
import { spawn } from "node:child_process";
import { createServer } from "node:http";

const args = process.argv.slice(2);
let healthy = !args.includes("--unhealthy");
const exitAfter = args.indexOf("--exit-after-ms");
const wantsHelper = args.includes("--helper");
let helperUrl: string | null = null;
let helperPid: number | null = null;
const port = Number(process.env["PORT"]);
if (!Number.isInteger(port) || port <= 0) {
  console.error("http-service: PORT is not set");
  process.exit(2);
}

const server = createServer((req, res) => {
  const send = (status: number, body: unknown) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
  const route = `${req.method} ${req.url}`;
  switch (route) {
    case "GET /healthz":
      return send(healthy ? 200 : 503, { healthy });
    case "GET /info":
      return send(200, {
        serviceId: process.env["NOVA_SERVICE_ID"],
        version: process.env["NOVA_SERVICE_VERSION"],
        greeting: process.env["GREETING"],
        pid: process.pid,
        healthy,
        inheritedSecret: process.env["NOVA_TEST_SECRET"] ?? null,
        helperUrl,
        helperPid,
      });
    case "POST /healthy":
      healthy = true;
      return send(200, { healthy });
    case "POST /unhealthy":
      healthy = false;
      return send(200, { healthy });
    case "POST /exit":
      send(200, { exiting: true });
      setTimeout(() => process.exit(3), 10);
      return;
    default:
      return send(404, { error: "not found" });
  }
});

const HELPER = `
  process.on("SIGTERM", () => {});
  const srv = require("node:http").createServer((q, r) => r.end("helper " + process.pid));
  srv.listen(0, "127.0.0.1", () => process.stdout.write(String(srv.address().port) + "\\n"));
`;

function startHelper(): Promise<void> {
  return new Promise((done) => {
    const helper = spawn(process.execPath, ["-e", HELPER], { stdio: ["ignore", "pipe", "ignore"] });
    helper.stdout.once("data", (chunk: Buffer) => {
      helperUrl = `http://127.0.0.1:${chunk.toString().trim()}`;
      helperPid = helper.pid ?? null;
      helper.stdout.destroy();
      done();
    });
    helper.once("error", () => done());
  });
}

if (wantsHelper) await startHelper();
server.listen(port, "127.0.0.1");
if (exitAfter >= 0) setTimeout(() => process.exit(4), Number(args[exitAfter + 1]));
process.on("SIGTERM", () => server.close(() => process.exit(0)));
