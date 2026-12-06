// Restores the hub's data from a backup:
//   npm run hub:restore -- --config <file> [--snapshot <id>] [--list] [--accept-unverified] [--accept-unread-newer]
//   npm run hub:restore -- --config <file> --recover          put back what an interrupted restore moved (asks first when its lock cannot be checked)
//   npm run hub:restore -- --config <file> --clear-lock       remove a data lock whose holder is not running
//   npm run hub:restore -- --config <file> --remove-replaced  remove the folders restores replaced
//   npm run hub:restore -- --config <file> --use-repository   back up to a new repository, or the one there now, when the one used is gone
//
// Run it on the hub machine with the hub stopped. See restore-command.ts and
// docs/plans/phase1-backup-restore.md.

import { join } from "node:path";
import { parseArgs } from "node:util";
import { loadHubConfig } from "./config.ts";
import { processInterrupts, restoreCommand } from "./restore-command.ts";

const { values } = parseArgs({
  options: {
    config: { type: "string", default: join(import.meta.dirname, "hub.dev.json") },
    snapshot: { type: "string" },
    list: { type: "boolean", default: false },
    "accept-unverified": { type: "boolean", default: false },
    "accept-unread-newer": { type: "boolean", default: false },
    recover: { type: "boolean", default: false },
    "clear-lock": { type: "boolean", default: false },
    "use-repository": { type: "boolean", default: false },
    "remove-replaced": { type: "boolean", default: false },
  },
});

const code = await restoreCommand({
  config: loadHubConfig(values.config),
  ...(values.snapshot ? { snapshotId: values.snapshot } : {}),
  list: values.list,
  acceptUnverified: values["accept-unverified"],
  acceptUnreadNewer: values["accept-unread-newer"],
  recover: values.recover,
  clearLock: values["clear-lock"],
  removeReplaced: values["remove-replaced"],
  useRepository: values["use-repository"],
  input: process.stdin,
  output: process.stdout,
  interrupts: processInterrupts,
});
process.exit(code);
