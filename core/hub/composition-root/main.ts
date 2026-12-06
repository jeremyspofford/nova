// Starts the hub:  npm run hub [-- --config <file>] [-- --dev-auth]
//
//   --config <file>  hub config (JSON); default core/hub/composition-root/hub.dev.json
//   --dev-auth       DEVELOPMENT ONLY: the hub makes a random sign-in token, prints it
//                    once and writes it to <dataDir>/dev-auth-token (0600). Requests
//                    from this machine with "Authorization: Bearer <token>" are the
//                    owner. Without it the hub denies every request (no SSO yet, #27).

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { buildHub } from "./build.ts";
import { loadHubConfig } from "./config.ts";

const { values } = parseArgs({
  options: {
    config: { type: "string", default: join(import.meta.dirname, "hub.dev.json") },
    "dev-auth": { type: "boolean", default: false },
  },
});

const version = (JSON.parse(readFileSync(join(import.meta.dirname, "../../package.json"), "utf8")) as { version: string }).version;
const log = (line: string) => console.log(`${new Date().toISOString()} ${line}`);

const config = loadHubConfig(values.config);
const hub = await buildHub(config, {
  devAuth: values["dev-auth"],
  version,
  log,
  onDevToken: (token, file) => {
    // Printed once, straight to the terminal, never through the log.
    process.stdout.write(
      `\n  DEV sign-in token (also in ${file}):\n\n    ${token}\n\n` +
        `  curl -H "Authorization: Bearer $(cat ${file})" http://${config.listen.host}:${config.listen.port}/health\n\n`,
    );
  },
});
await hub.listen();
log(`hub ${version} listening on ${hub.url()} (data: ${config.dataDir}; sign-in: ${values["dev-auth"] ? "DEV token" : "deny all"})`);

let stopping = false;
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    if (stopping) return;
    stopping = true;
    log(`hub: ${signal}, stopping services and shutting down`);
    hub.close().then(
      () => process.exit(0),
      (e: unknown) => {
        log(`hub: shutdown failed: ${String(e)}`);
        process.exit(1);
      },
    );
  });
}
