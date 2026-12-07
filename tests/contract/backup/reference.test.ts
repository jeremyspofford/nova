// The test-only reference repository (reference-repo.ts) passes the backup
// contract suite: the suite is passable, and the wipe-and-restore proof
// (tests/e2e/backup-restore.test.ts) runs on an engine that keeps the port.

import { referenceFixture } from "./reference-repo.ts";
import { backupContract } from "./suite.ts";

backupContract("test-only reference repository", referenceFixture);
