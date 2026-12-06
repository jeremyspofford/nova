// Event bus port: how services and core publish and receive contract events
// (rule 5, docs/architecture/14-repo-structure-and-contracts.md: services
// talk only through port calls or contract events).
//
// What can be published is a BaseEvent (contracts/events/base-events.schema.json):
// a known type with its own closed payload. A raw EventEnvelope is not
// publishable: its payload is open (ADR 0001, "Unknown event types fail closed").
//
// Delivery guarantees every implementation keeps:
// - publish() validates the event against its type's own schema, looked up
//   with eventSchemaRef() (contracts/events/known.ts), and rejects with
//   NovaInvalidInputError an event whose type has no schema or that fails
//   it; it never checks an event against the envelope alone. Nothing is
//   delivered.
// - Extension event types (a manifest's `events`) are registered with the
//   bus's validator at install and can never replace a core type. This port
//   version publishes core types only; a typed publish for extension events
//   is an additive change made with the first one.
// - A subscriber only receives events whose namespace it may access: the
//   event's namespace equals one of the subscription's namespaces or lies
//   below one (subscribing to "client" also receives "client/acme").
// - Per subscriber, events arrive in publish order, one at a time: the next
//   event is handed over after the handler's promise settles.
// - Delivery is asynchronous: publish() resolves once the event is accepted,
//   not after handlers run. A slow handler never blocks the publisher.
// - A handler that throws or rejects does not affect the publisher or other
//   subscribers, and does not stop its own subscription.
// - At-most-once: an event that is accepted is delivered at most once per
//   subscriber. There is no replay; a subscriber that needs history reads it
//   from the owning service.
//
// Contract suite: tests/contract/event-bus/.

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
