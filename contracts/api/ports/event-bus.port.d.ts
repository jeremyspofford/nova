import type { AgentEvent } from "../events/agent-events.ts";
import type { BaseEvent } from "../events/base-events.ts";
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
/**
 * What publish() takes and handlers receive: a contract event with its own
 * closed payload (BaseEvent or AgentEvent, built as e.g. `AgentSpawnedEvent`
 * so an extra payload field fails the type check), or an envelope of a type
 * that is not one of them. Either way publish() validates it against the schemas.
 */
export type BusEvent = BaseEvent | AgentEvent | EventEnvelope;
export type EventHandler = (event: BusEvent) => void | Promise<void>;
export interface Subscription {
    /** Stops delivery. Events already handed to the handler still finish. Idempotent. */
    unsubscribe(): void;
}
export interface EventBusPort {
    publish(event: BusEvent): Promise<Result<void>>;
    /** Registers a handler. NovaInvalidInputError for a malformed filter (e.g. a bad namespace or type pattern). */
    subscribe(filter: EventFilter, handler: EventHandler): Result<Subscription>;
    health(): Promise<ServiceHealth>;
}
