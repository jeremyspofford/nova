import type { BaseEvent } from "../events/base-events.ts";
import type { Namespace, Result, ServiceHealth } from "./primitives.ts";
export interface EventFilter {
    /** Namespaces the subscriber may access. Required: no namespaces means no events. */
    namespaces: Namespace[];
    /**
     * Event types to receive: exact ("service.health-changed") or a whole family
     * ("service.*"). Absent means every type.
     */
    types?: string[];
}
/**
 * What a handler receives: a core event with its own closed payload. Narrow
 * on `type` to read the payload.
 */
export type EventHandler = (event: BaseEvent) => void | Promise<void>;
export interface Subscription {
    /** Stops delivery. Events already handed to the handler still finish. Idempotent. */
    unsubscribe(): void;
}
export interface EventBusPort {
    /**
     * Validates the event against its type's schema and accepts it for delivery.
     * Takes BaseEvent, never a raw EventEnvelope; build it as its own type (e.g.
     * `AgentSpawnedEvent`) so an extra payload field fails the type check. The
     * schema check at runtime is the enforcement.
     */
    publish(event: BaseEvent): Promise<Result<void>>;
    /** Registers a handler. NovaInvalidInputError for a malformed filter (e.g. a bad namespace or type pattern). */
    subscribe(filter: EventFilter, handler: EventHandler): Result<Subscription>;
    health(): Promise<ServiceHealth>;
}
