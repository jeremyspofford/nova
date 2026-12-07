// Every test of backup-restore.test.ts on the real engine: wipe and restore,
// deletions, interrupted restores, a missing repository.

process.env["NOVA_TEST_BACKUP_ENGINE"] = "restic";
await import("./backup-restore.test.ts");
