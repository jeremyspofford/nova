import { type BaseEvent } from "./base-events.ts";
/** A core event type: one of the generated BaseEvent union. */
export type KnownEventType = BaseEvent["type"];
/** Every core event type, in schema order. */
export declare const KNOWN_EVENT_TYPES: readonly KnownEventType[];
/**
 * The schema of each core event type, as an Ajv-resolvable ref (`<$id>#/$defs/<Name>`)
 * into `baseEventsSchema`: a validator compiles the event against its own type's schema.
 */
export declare const KNOWN_EVENT_SCHEMA_REFS: Readonly<Record<KnownEventType, string>>;
/** True for a core event type (own keys only: "__proto__" or "toString" are not types). */
export declare function isKnownEventType(type: unknown): type is KnownEventType;
/**
 * The schema an event of `type` must be validated against, or `undefined`,
 * which means the bus must refuse the event. A core type always resolves to
 * its own schema; `registered` (extension types from manifests' `events`,
 * type -> schema $id, filled at install) can add types but never replace a
 * core one.
 */
export declare function eventSchemaRef(type: unknown, registered?: ReadonlyMap<string, string>): string | undefined;
