// Validates what novad sends on the seat-driving routes (a poll, posted turn
// events) against contracts/schemas/seat-drive.schema.json. The hub's
// composition root hands these to the seat relay (core imports contracts
// only). Returns a Result, never throws. An issue never quotes the value it is
// about: an event carries the owner's reply text.

import { Ajv2020 } from "ajv/dist/2020.js";
import addFormatsModule from "ajv-formats";
import { NovaInvalidInputError } from "@nova/contracts/errors/errors";
import { err, ok, type Result } from "@nova/contracts/errors/result";
import { commonSchema } from "@nova/contracts/schemas/common";
import { seatDriveSchema, type SeatEventsRequest, type SeatPollRequest } from "@nova/contracts/schemas/seat-drive";
import { issuesFrom } from "./manifest-validator.ts";

const addFormats = addFormatsModule.default;
const ajv = new Ajv2020({ allErrors: true, strict: true, strictTypes: false, strictRequired: false });
addFormats(ajv);
for (const s of [commonSchema, seatDriveSchema]) ajv.addSchema(s);

const compiled = {
  poll: ajv.getSchema(`${seatDriveSchema.$id}#/$defs/SeatPollRequest`)!,
  events: ajv.getSchema(`${seatDriveSchema.$id}#/$defs/SeatEventsRequest`)!,
};

function check<T>(what: string, v: (typeof compiled)[keyof typeof compiled], input: unknown): Result<T, NovaInvalidInputError> {
  if (!v(input)) return err(new NovaInvalidInputError(`${what} does not match its schema`, issuesFrom(v.errors)));
  return ok(input as T);
}

export const validateSeatPoll = (input: unknown) => check<SeatPollRequest>("seat poll", compiled.poll, input);
export const validateSeatEvents = (input: unknown) => check<SeatEventsRequest>("seat events", compiled.events, input);

/** The two validators in the shape the seat relay takes. */
export const seatDriveValidators = { poll: validateSeatPoll, events: validateSeatEvents };
