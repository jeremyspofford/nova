// Validates a ServiceRecord (contracts/schemas/service-record.schema.json),
// e.g. one read back from the Service Manager's files on disk. Returns a
// Result, never throws.

import { Ajv2020 } from "ajv/dist/2020.js";
import addFormatsModule from "ajv-formats";
import { NovaInvalidInputError } from "@nova/contracts/errors/errors";
import { err, ok, type Result } from "@nova/contracts/errors/result";
import { commonSchema } from "@nova/contracts/schemas/common";
import { serviceManifestSchema } from "@nova/contracts/schemas/service-manifest";
import { serviceRecordSchema, type ServiceRecord } from "@nova/contracts/schemas/service-record";
import { issuesFrom } from "./manifest-validator.ts";

const addFormats = addFormatsModule.default;
const ajv = new Ajv2020({ allErrors: true, strict: true, strictTypes: false, strictRequired: false });
addFormats(ajv);
ajv.addSchema(commonSchema);
ajv.addSchema(serviceManifestSchema);
const validate = ajv.compile(serviceRecordSchema);

export function validateServiceRecord(input: unknown): Result<ServiceRecord, NovaInvalidInputError> {
  if (!validate(input)) {
    return err(new NovaInvalidInputError("service record does not match its schema", issuesFrom(validate.errors)));
  }
  return ok(input as ServiceRecord);
}
