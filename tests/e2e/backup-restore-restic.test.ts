// backup-restore.test.ts on the real engine: the tests it names in ON_RESTIC
// (the whole wipe and restore, a new machine, a repository that is gone).

process.env["NOVA_TEST_BACKUP_ENGINE"] = "restic";
await import("./backup-restore.test.ts");
