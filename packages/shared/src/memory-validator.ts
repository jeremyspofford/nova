// Schema validation for the memory store (core/memory/): live records,
// deletion tombstones and journal entries, against
// contracts/schemas/memory-record.schema.json and journal-entry.schema.json.
// Core cannot import this package; the hub's composition root injects these
// functions into the store. Each returns a Result, never throws.

import { Ajv2020, type ValidateFunction } from "ajv/dist/2020.js";
import addFormatsModule from "ajv-formats";
import { NovaInvalidInputError } from "@nova/contracts/errors/errors";
import { err, ok, type Result } from "@nova/contracts/errors/result";
import { commonSchema } from "@nova/contracts/schemas/common";
import { journalEntrySchema, type JournalEntry } from "@nova/contracts/schemas/journal-entry";
import { memoryRecordSchema, type DeletedMemoryRecord, type LiveMemoryRecord } from "@nova/contracts/schemas/memory-record";
import { issuesFrom } from "./manifest-validator.ts";

const addFormats = addFormatsModule.default;
const ajv = new Ajv2020({ allErrors: true, strict: true, strictTypes: false, strictRequired: false });
addFormats(ajv);
ajv.addSchema(commonSchema);
ajv.addSchema(memoryRecordSchema);
const live = ajv.getSchema(`${memoryRecordSchema.$id}#/$defs/LiveMemoryRecord`)!;
const deleted = ajv.getSchema(`${memoryRecordSchema.$id}#/$defs/DeletedMemoryRecord`)!;
const journal = ajv.compile(journalEntrySchema);

function check<T>(fn: ValidateFunction, what: string, input: unknown): Result<T, NovaInvalidInputError> {
  if (!fn(input)) return err(new NovaInvalidInputError(`${what} does not match its schema`, issuesFrom(fn.errors)));
  return ok(input as T);
}

export const validateLiveMemoryRecord = (input: unknown) => check<LiveMemoryRecord>(live, "memory record", input);
export const validateDeletedMemoryRecord = (input: unknown) => check<DeletedMemoryRecord>(deleted, "memory tombstone", input);
export const validateJournalEntry = (input: unknown) => check<JournalEntry>(journal, "journal entry", input);

/** The bundle core/memory's store takes. */
export const memoryValidators = {
  record: validateLiveMemoryRecord,
  tombstone: validateDeletedMemoryRecord,
  journal: validateJournalEntry,
};
