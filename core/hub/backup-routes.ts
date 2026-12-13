// Backup routes (docs/plans/phase1-backup-restore.md), the signed-in owner only:
//
//   GET  /api/backup          { status: BackupStatus, health: { status, message? } as /health says it, snapshots: [{ id, time, sources, tags, files, bytes }] }
//   POST /api/backup/run      back up now: 201 BackupRun; 409 while a backup or proof runs; 503 when it
//                             cannot be made (a wrong backup key too: it is not the caller's sign-in)
//   POST /api/backup/proof    run the restore-proof now: 200 ProofRun (passed or failed); 409 while busy
//
// There is no restore route: a restore replaces the hub's data, so it runs
// with the hub stopped (npm run hub:restore, on the hub machine). The
// recovery page (novad) shows how.

import type { IncomingMessage, ServerResponse } from "node:http";
import { NovaPermissionDeniedError, type NovaError } from "@nova/contracts/errors/errors";
import type { Principal } from "@nova/contracts/ports/request-auth.port";
import type { BackupService } from "../backup/service.ts";
import { HttpError, readBody, send, sendError } from "./http.ts";

/** A backup key that does not open the repository is the hub's trouble, not the caller's sign-in: never 401, which signs the console out. */
const engineStatus = (e: NovaError): number | undefined => (e.code === "permission-denied" ? 503 : undefined);

export async function backupRoute(
  req: IncomingMessage,
  res: ServerResponse,
  rest: string[],
  method: string,
  principal: Principal,
  backup: BackupService,
  maxBodyBytes: number,
): Promise<boolean> {
  if (principal.kind !== "owner") throw new HttpError(403, new NovaPermissionDeniedError("only the owner can see or run backups", { reason: "permission" }));
  if (rest.length === 0 && method === "GET") {
    const list = await backup.snapshots();
    send(res, 200, { status: backup.status(), health: await backup.health(), snapshots: list.ok ? list.value : [] });
    return true;
  }
  if (rest.length === 1 && rest[0] === "run" && method === "POST") {
    await readBody(req, maxBodyBytes, false);
    const r = await backup.backupNow("manual");
    if (r.ok) send(res, 201, r.value);
    else sendError(res, r.error, engineStatus(r.error));
    return true;
  }
  if (rest.length === 1 && rest[0] === "proof" && method === "POST") {
    await readBody(req, maxBodyBytes, false);
    const r = await backup.proofNow();
    if (r.ok) send(res, 200, r.value);
    else sendError(res, r.error);
    return true;
  }
  return false;
}
