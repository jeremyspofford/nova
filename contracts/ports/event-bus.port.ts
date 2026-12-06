// Event bus port: how services and core publish and receive contract events
// (rule 5, docs/architecture/14-repo-structure-and-contracts.md: services
// talk only through port calls or contract events).
//
// Events are EventEnvelopes (contracts/events/envelope.schema.json); a type
// listed in contracts/events/base-events.schema.json must also carry that
// type's payload.
//
// Delivery guarantees every implementation keeps:
// - publish() checks the envelope (and, for a known type, the payload) and
//   rejects a bad event with NovaInvalidInputError; nothing is delivered.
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
