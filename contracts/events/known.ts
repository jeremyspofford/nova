// The event types the bus may publish without registration, and the rule
// every event validator follows: an event whose type has no registered
// schema is refused (ADR 0001, "Applies to events too"). The envelope alone
// is never enough, because its payload is open.
//
// Hand-written, but derived from the generated BaseEvent schema: adding an
// event to base-events.schema.json adds it here.

import { baseEventsSchema, type BaseEvent } from "./base-events.ts";

/** A core event type: one of the generated BaseEvent union. */
export type KnownEventType = BaseEvent["type"];

type DefName<R> = R extends `#/$defs/${infer N}` ? N : never;
type EventDefName = DefName<(typeof baseEventsSchema.oneOf)[number]["$ref"]>;

const entries = baseEventsSchema.oneOf.map(({ $ref }) => {
  const name = $ref.slice("#/$defs/".length) as EventDefName;
  return [baseEventsSchema.$defs[name].properties.type.const, `${baseEventsSchema.$id}#/$defs/${name}`] as const;
});

/** Every core event type, in schema order. */
export const KNOWN_EVENT_TYPES: readonly KnownEventType[] = Object.freeze(entries.map(([type]) => type));

/**
 * The schema of each core event type, as an Ajv-resolvable ref (`<$id>#/$defs/<Name>`)
 * into `baseEventsSchema`: a validator compiles the event against its own type's schema.
 */
export const KNOWN_EVENT_SCHEMA_REFS: Readonly<Record<KnownEventType, string>> = Object.freeze(
  Object.fromEntries(entries) as Record<KnownEventType, string>,
);

/** True for a core event type (own keys only: "__proto__" or "toString" are not types). */
export function isKnownEventType(type: unknown): type is KnownEventType {
  return typeof type === "string" && Object.hasOwn(KNOWN_EVENT_SCHEMA_REFS, type);
}

/**
 * The schema an event of `type` must be validated against, or `undefined`,
 * which means the bus must refuse the event. A core type always resolves to
 * its own schema; `registered` (extension types from manifests' `events`,
 * type -> schema $id, filled at install) can add types but never replace a
 * core one.
 */
export function eventSchemaRef(type: unknown, registered?: ReadonlyMap<string, string>): string | undefined {
  if (typeof type !== "string") return undefined;
  if (isKnownEventType(type)) return KNOWN_EVENT_SCHEMA_REFS[type];
  return registered?.get(type);
}
