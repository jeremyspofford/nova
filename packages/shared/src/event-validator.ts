// Event validation for event-bus implementations (contracts/ports/event-bus.port.ts).
//
// Fails closed (ADR 0001, "Unknown event types fail closed"): every event is
// validated against its own type's schema, looked up with eventSchemaRef()
// from contracts/events/known.ts. A core type resolves to its BaseEvent
// member schema; an extension type to the schema registered for it here; any
// other type is refused. Nothing is ever checked against the envelope alone,
// because the envelope's payload is open.
//
// Returns a Result, never throws.

import { Ajv2020, type AnySchema, type ValidateFunction } from "ajv/dist/2020.js";
import addFormatsModule from "ajv-formats";
import { NovaConflictError, NovaInvalidInputError, type InputIssue } from "@nova/contracts/errors/errors";
import { err, ok, type Result } from "@nova/contracts/errors/result";
import { baseEventsSchema, type BaseEvent } from "@nova/contracts/events/base-events";
import { envelopeSchema } from "@nova/contracts/events/envelope";
import { eventSchemaRef, isKnownEventType, KNOWN_EVENT_TYPES } from "@nova/contracts/events/known";
import { commonSchema } from "@nova/contracts/schemas/common";
import { novaErrorSchema } from "@nova/contracts/schemas/nova-error";
import { runSchema } from "@nova/contracts/schemas/run";
import { issuesFrom } from "./manifest-validator.ts";

const addFormats = addFormatsModule.default;

const EVENT_TYPE = new RegExp(commonSchema.$defs.EventType.pattern);
const isEventType = (t: unknown): t is string =>
  typeof t === "string" && t.length <= commonSchema.$defs.EventType.maxLength && EVENT_TYPE.test(t);

/** An event that passed its own type's schema: a core event, or an extension event registered with this validator. */
export type ValidatedEvent = BaseEvent | (Omit<BaseEvent, "type" | "payload"> & { type: string; payload: Record<string, unknown> });

export interface EventValidator {
  /** Validates an event against its type's schema; refuses a type with no schema. */
  validate(input: unknown): Result<ValidatedEvent, NovaInvalidInputError>;
  /**
   * Registers an extension event type (from a manifest's `events`) by its schema's `$id`.
   * Refuses a core type, a type or `$id` already registered, a schema that does not
   * compose the envelope, and a schema whose payload is not closed.
   */
  register(type: string, schema: AnySchema): Result<void, NovaInvalidInputError | NovaConflictError>;
  /** Extension type -> schema `$id`, as registered. */
  readonly registered: ReadonlyMap<string, string>;
}

type JsonObject = Record<string, unknown>;
const isObject = (v: unknown): v is JsonObject => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * Problems that make an extension schema unsafe to register: it must compose the
 * envelope, fix `type` to the declared type, and close its payload and every
 * object inside it (identifiers, never free fields: ADR 0001).
 */
function extensionSchemaIssues(type: string, schema: JsonObject): InputIssue[] {
  const issues: InputIssue[] = [];
  const id = schema["$id"];
  if (typeof id !== "string" || !URL.canParse(id)) {
    issues.push({ path: "/$id", message: "must be an absolute URI" });
    return issues;
  }
  const allOf = schema["allOf"];
  const composesEnvelope =
    Array.isArray(allOf) &&
    allOf.some((m) => isObject(m) && typeof m["$ref"] === "string" && new URL(m["$ref"], id).href === envelopeSchema.$id);
  if (!composesEnvelope) issues.push({ path: "/allOf", message: `must compose the event envelope (${envelopeSchema.$id})` });
  const props = isObject(schema["properties"]) ? schema["properties"] : {};
  const typeProp = props["type"];
  if (!isObject(typeProp) || typeProp["const"] !== type) issues.push({ path: "/properties/type", message: `must be { "const": "${type}" }` });
  const required = Array.isArray(schema["required"]) ? schema["required"] : [];
  if (!required.includes("payload")) issues.push({ path: "/required", message: 'must require "payload"' });
  const payload = resolveLocal(schema, props["payload"]);
  if (payload === undefined) {
    issues.push({ path: "/properties/payload", message: "must be an inline object schema or a local #/$defs ref" });
  } else {
    closedness(schema, payload, "/properties/payload", issues, new Set());
  }
  return issues;
}

/** Follows a local `#/$defs/<name>` ref; external refs cannot be checked for closedness, so they resolve to undefined. */
function resolveLocal(root: JsonObject, node: unknown): JsonObject | undefined {
  if (!isObject(node)) return undefined;
  const ref = node["$ref"];
  if (ref === undefined) return node;
  if (typeof ref !== "string" || !ref.startsWith("#/$defs/")) return undefined;
  const defs = root["$defs"];
  const def = isObject(defs) ? defs[ref.slice("#/$defs/".length)] : undefined;
  return isObject(def) ? def : undefined;
}

/** Every object schema in the payload must be `type: "object"` with `additionalProperties: false`. */
function closedness(root: JsonObject, node: JsonObject, path: string, issues: InputIssue[], seen: Set<JsonObject>): void {
  if (seen.has(node)) return;
  seen.add(node);
  const isObjectSchema = node["type"] === "object" || "properties" in node || "additionalProperties" in node;
  if (isObjectSchema) {
    if (node["type"] !== "object" || node["additionalProperties"] !== false) {
      issues.push({ path, message: 'must be closed ("type": "object", "additionalProperties": false)' });
    }
    if ("patternProperties" in node || "unevaluatedProperties" in node) {
      issues.push({ path, message: "must not allow extra properties (patternProperties / unevaluatedProperties)" });
    }
  }
  const visit = (child: unknown, at: string): void => {
    if (!isObject(child)) return;
    if (typeof child["$ref"] === "string" && child["$ref"].startsWith("#/")) {
      const target = resolveLocal(root, child);
      if (target === undefined) issues.push({ path: at, message: "local $ref must point into #/$defs" });
      else closedness(root, target, at, issues, seen);
      return;
    }
    closedness(root, child, at, issues, seen);
  };
  if (isObject(node["properties"])) for (const [k, v] of Object.entries(node["properties"])) visit(v, `${path}/properties/${k}`);
  if (isObject(node["items"])) visit(node["items"], `${path}/items`);
  for (const key of ["oneOf", "anyOf", "allOf"] as const) {
    const list = node[key];
    if (Array.isArray(list)) list.forEach((m, i) => visit(m, `${path}/${key}/${i}`));
  }
}

/** A validator with the core event schemas loaded and its own extension registry. */
export function createEventValidator(): EventValidator {
  const ajv = new Ajv2020({ allErrors: true, strict: true, strictTypes: false, strictRequired: false });
  addFormats(ajv);
  for (const s of [commonSchema, novaErrorSchema, runSchema, envelopeSchema, baseEventsSchema]) ajv.addSchema(s);

  const registered = new Map<string, string>();
  const compiled = new Map<string, ValidateFunction>();
  const compile = (ref: string): ValidateFunction => {
    let fn = compiled.get(ref);
    if (fn === undefined) {
      fn = ajv.getSchema(ref);
      if (fn === undefined) throw new Error(`event schema ${ref} is not loaded`);
      compiled.set(ref, fn);
    }
    return fn;
  };
  // Every core type must resolve now, not on its first event.
  for (const t of KNOWN_EVENT_TYPES) compile(eventSchemaRef(t)!);

  return {
    registered,

    validate(input) {
      const type = isObject(input) ? input["type"] : undefined;
      const ref = eventSchemaRef(type, registered);
      if (ref === undefined) {
        // Never fall back to the envelope: its payload is open (ADR 0001).
        return err(
          new NovaInvalidInputError("event type has no registered schema; refused", [
            { path: "/type", message: isEventType(type) ? `"${type}" is not a known or registered event type` : "is not an event type" },
          ]),
        );
      }
      const check = compile(ref);
      if (!check(input)) {
        return err(new NovaInvalidInputError(`"${String(type)}" event does not match its schema`, issuesFrom(check.errors)));
      }
      return ok(input as ValidatedEvent);
    },

    register(type, schema) {
      if (!isEventType(type)) {
        return err(new NovaInvalidInputError("not an event type", [{ path: "/type", message: "is not an event type" }]));
      }
      if (isKnownEventType(type)) {
        return err(new NovaConflictError(`"${type}" is a core event type and cannot be replaced`));
      }
      if (registered.has(type)) {
        return err(new NovaConflictError(`"${type}" is already registered`));
      }
      if (!isObject(schema)) {
        return err(new NovaInvalidInputError("extension event schema must be an object", [{ path: "", message: "is not a schema object" }]));
      }
      const issues = extensionSchemaIssues(type, schema);
      if (issues.length > 0) return err(new NovaInvalidInputError(`extension event schema for "${type}" is refused`, issues));
      const id = schema["$id"] as string;
      if (ajv.getSchema(id) !== undefined) {
        return err(new NovaConflictError(`schema ${id} is already registered`));
      }
      try {
        ajv.addSchema(schema);
        compile(id);
      } catch (e) {
        ajv.removeSchema(id);
        compiled.delete(id);
        return err(
          new NovaInvalidInputError(`extension event schema for "${type}" does not compile`, [
            { path: "", message: e instanceof Error ? e.message : "does not compile" },
          ]),
        );
      }
      registered.set(type, id);
      return ok(undefined);
    },
  };
}

/** Validates core events only (no extension types registered). */
export const validateEvent: EventValidator["validate"] = createEventValidator().validate;
