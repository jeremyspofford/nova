import type { EventEnvelope } from "../events/envelope.ts";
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
export type EventHandler = (event: EventEnvelope) => void | Promise<void>;
export interface Subscription {
    /** Stops delivery. Events already handed to the handler still finish. Idempotent. */
    unsubscribe(): void;
}
export interface EventBusPort {
    publish(event: EventEnvelope): Promise<Result<void>>;
    /** Registers a handler. NovaInvalidInputError for a malformed filter (e.g. a bad namespace or type pattern). */
    subscribe(filter: EventFilter, handler: EventHandler): Result<Subscription>;
    health(): Promise<ServiceHealth>;
}
