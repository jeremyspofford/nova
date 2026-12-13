// The restore command in a process of its own, on the engine the test uses
// (the test-only reference one, or restic), so a test can send it a real signal:
//   node restore-child.ts <config.json> restore | remove-replaced | recover | slow-engine | signal-in-swap
//
// slow-engine: prints ENGINE-RESTORING and never finishes reading the backup.
// signal-in-swap: sends itself SIGINT the moment the first live folder has
// been renamed away, and waits there, as an owner's Ctrl-C would find it.

import fs, { readFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import type { BackupPort } from "@nova/contracts/ports/backup.port";
import type { HubConfig } from "@nova/core/hub/composition-root/config";
import { ReferenceBackupRepo } from "../contract/backup/reference-repo.ts";

const config = JSON.parse(readFileSync(process.argv[2]!, "utf8")) as HubConfig;
const mode = process.argv[3]!;

if (mode === "signal-in-swap") {
  const real = fs.renameSync;
  fs.renameSync = (from, to) => {
    real(from, to);
    if (String(to).includes(".replaced-")) {
      process.kill(process.pid, "SIGINT");
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 3000);
    }
  };
  syncBuiltinESMExports();
}

const { installedBackupEngine } = await import("@nova/core/hub/composition-root/backup");
const { processInterrupts, restoreCommand } = await import("@nova/core/hub/composition-root/restore-command");
const { repository, passwordFile } = config.backup!;
let engine: BackupPort = new ReferenceBackupRepo({ repository, passwordFile });
if (process.env["NOVA_TEST_BACKUP_ENGINE"] === "restic") {
  const made = installedBackupEngine(config.backup!);
  if (!made || "problem" in made) throw new Error("no restic");
  engine = made;
}
if (mode === "slow-engine") {
  const real = engine.restore.bind(engine);
  engine.restore = async (req) => {
    if (req.paths) return real(req); // what it looks at before it asks
    fs.mkdirSync(req.target, { recursive: true });
    fs.writeFileSync(`${req.target}/half-read`, "x");
    process.stdout.write("ENGINE-RESTORING\n");
    return new Promise(() => setInterval(() => {}, 1000));
  };
}
process.exit(await restoreCommand({ config, engine: () => engine, removeReplaced: mode === "remove-replaced", recover: mode === "recover", input: process.stdin, output: process.stdout, interrupts: processInterrupts }));
