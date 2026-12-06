// Validates a Run (contracts/schemas/run.schema.json), e.g. one read back from
// the background-agent runtime's files on disk. Returns a Result, never throws.
// Core cannot import this (core imports contracts only); the composition root
// injects it into core/agents.

import { Ajv2020 } from "ajv/dist/2020.js";
import addFormatsModule from "ajv-formats";
import { NovaInvalidInputError } from "@nova/contracts/errors/errors";
import { err, ok, type Result } from "@nova/contracts/errors/result";
import { commonSchema } from "@nova/contracts/schemas/common";
import { novaErrorSchema } from "@nova/contracts/schemas/nova-error";
import { runSchema, type Run } from "@nova/contracts/schemas/run";
import { issuesFrom } from "./manifest-validator.ts";

const addFormats = addFormatsModule.default;
const ajv = new Ajv2020({ allErrors: true, strict: true, strictTypes: false, strictRequired: false });
addFormats(ajv);
ajv.addSchema(commonSchema);
ajv.addSchema(novaErrorSchema);
const validate = ajv.compile(runSchema);

export function validateRun(input: unknown): Result<Run, NovaInvalidInputError> {
  if (!validate(input)) {
    return err(new NovaInvalidInputError("run does not match its schema", issuesFrom(validate.errors)));
  }
  return ok(input as Run);
}
