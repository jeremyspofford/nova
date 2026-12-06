// Event validation for event-bus implementations (contracts/ports/event-bus.port.ts):
// every published event must be a valid EventEnvelope, and an event whose
// type is one of the base events (contracts/events/base-events.schema.json)
// must also carry that type's payload. Returns a Result, never throws.

import { Ajv2020, type ValidateFunction } from "ajv/dist/2020.js";
import addFormatsModule from "ajv-formats";
import { NovaInvalidInputError } from "@nova/contracts/errors/errors";
import { err, ok, type Result } from "@nova/contracts/errors/result";
import { baseEventsSchema } from "@nova/contracts/events/base-events";
import { envelopeSchema, type EventEnvelope } from "@nova/contracts/events/envelope";
import { commonSchema } from "@nova/contracts/schemas/common";
import { novaErrorSchema } from "@nova/contracts/schemas/nova-error";
import { runSchema } from "@nova/contracts/schemas/run";
import { issuesFrom } from "./manifest-validator.ts";

const addFormats = addFormatsModule.default;

const ajv = new Ajv2020({ allErrors: true, strict: true, strictTypes: false, strictRequired: false });
addFormats(ajv);
ajv.addSchema(commonSchema);
ajv.addSchema(novaErrorSchema);
ajv.addSchema(runSchema);
ajv.addSchema(envelopeSchema);
ajv.addSchema(baseEventsSchema);

const validateEnvelope = ajv.getSchema(envelopeSchema.$id)!;

/** Event type -> validator of the full event, for every base event. */
const byType = new Map<string, ValidateFunction>();
for (const [name, def] of Object.entries(baseEventsSchema.$defs)) {
  const type = (def as { properties?: { type?: { const?: unknown } } }).properties?.type?.const;
  if (typeof type === "string") byType.set(type, ajv.getSchema(`${baseEventsSchema.$id}#/$defs/${name}`)!);
}

/** The base event types this validator knows payloads for. */
export const knownEventTypes: readonly string[] = [...byType.keys()];

export function validateEvent(input: unknown): Result<EventEnvelope, NovaInvalidInputError> {
  if (!validateEnvelope(input)) {
    return err(new NovaInvalidInputError("event does not match the envelope schema", issuesFrom(validateEnvelope.errors)));
  }
  const event = input as EventEnvelope;
  const typed = byType.get(event.type);
  if (typed && !typed(input)) {
    return err(new NovaInvalidInputError(`"${event.type}" event does not match its schema`, issuesFrom(typed.errors)));
  }
  return ok(event);
}
