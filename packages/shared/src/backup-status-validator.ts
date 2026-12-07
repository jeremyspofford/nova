// Validates the backup status file (contracts/schemas/backup-status.schema.json)
// before the hub writes it and when it reads it back. The composition root
// hands it to core/backup (core imports contracts only). Returns a Result,
// never throws.

import { Ajv2020 } from "ajv/dist/2020.js";
import addFormatsModule from "ajv-formats";
import { NovaInvalidInputError } from "@nova/contracts/errors/errors";
import { err, ok, type Result } from "@nova/contracts/errors/result";
import { commonSchema } from "@nova/contracts/schemas/common";
import { backupStatusSchema, type BackupStatus } from "@nova/contracts/schemas/backup-status";
import { issuesFrom } from "./manifest-validator.ts";

const addFormats = addFormatsModule.default;
const ajv = new Ajv2020({ allErrors: true, strict: true, strictTypes: false, strictRequired: false });
addFormats(ajv);
ajv.addSchema(commonSchema);
const validate = ajv.compile(backupStatusSchema);

export function validateBackupStatus(input: unknown): Result<BackupStatus, NovaInvalidInputError> {
  if (!validate(input)) return err(new NovaInvalidInputError("backup status does not match its schema", issuesFrom(validate.errors)));
  return ok(input as BackupStatus);
}
