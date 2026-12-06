// Restores the hub's data from a backup:  npm run hub:restore -- --config <file> [--snapshot <id>] [--list]
//
// Run it on the hub machine with the hub stopped. See restore-command.ts and
// docs/plans/phase1-backup-restore.md.

import { join } from "node:path";
import { parseArgs } from "node:util";
import { loadHubConfig } from "./config.ts";
import { restoreCommand } from "./restore-command.ts";

const { values } = parseArgs({
  options: {
    config: { type: "string", default: join(import.meta.dirname, "hub.dev.json") },
    snapshot: { type: "string" },
    list: { type: "boolean", default: false },
  },
});

const code = await restoreCommand({
  config: loadHubConfig(values.config),
  ...(values.snapshot ? { snapshotId: values.snapshot } : {}),
  list: values.list,
  input: process.stdin,
  output: process.stdout,
});
process.exit(code);
