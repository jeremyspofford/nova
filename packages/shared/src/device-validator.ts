// Validates what crosses the device boundary: a pairing claim and a
// heartbeat report from novad, and device records read back from disk
// (contracts/schemas/device.schema.json, pairing.schema.json). The hub's
// composition root hands these to the device registry (core imports
// contracts only). Returns a Result, never throws.
//
// An issue never quotes the value it is about: a claim carries a pairing
// code, and the code must not reach an error or a log line.

import { Ajv2020 } from "ajv/dist/2020.js";
import addFormatsModule from "ajv-formats";
import { NovaInvalidInputError } from "@nova/contracts/errors/errors";
import { err, ok, type Result } from "@nova/contracts/errors/result";
import { commonSchema } from "@nova/contracts/schemas/common";
import { deviceSchema, type DeviceRecord, type DeviceReport } from "@nova/contracts/schemas/device";
import { pairingSchema, type PairingClaimRequest } from "@nova/contracts/schemas/pairing";
import { issuesFrom } from "./manifest-validator.ts";

const addFormats = addFormatsModule.default;
const ajv = new Ajv2020({ allErrors: true, strict: true, strictTypes: false, strictRequired: false });
addFormats(ajv);
for (const s of [commonSchema, deviceSchema, pairingSchema]) ajv.addSchema(s);

const compiled = {
  claim: ajv.getSchema(`${pairingSchema.$id}#/$defs/PairingClaimRequest`)!,
  report: ajv.getSchema(`${deviceSchema.$id}#/$defs/DeviceReport`)!,
  record: ajv.getSchema(deviceSchema.$id)!,
};

function check<T>(what: string, v: (typeof compiled)[keyof typeof compiled], input: unknown): Result<T, NovaInvalidInputError> {
  if (!v(input)) {
    // Paths and rule names only (issuesFrom never includes the value).
    return err(new NovaInvalidInputError(`${what} does not match its schema`, issuesFrom(v.errors)));
  }
  return ok(input as T);
}

export const validateClaimRequest = (input: unknown) => check<PairingClaimRequest>("pairing claim", compiled.claim, input);
export const validateDeviceReport = (input: unknown) => check<DeviceReport>("device report", compiled.report, input);
export const validateDeviceRecord = (input: unknown) => check<DeviceRecord>("device record", compiled.record, input);

/** The three validators in the shape the device registry takes. */
export const deviceValidators = { claim: validateClaimRequest, report: validateDeviceReport, record: validateDeviceRecord };
