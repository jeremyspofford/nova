// In-process event bus: the hub's implementation of contracts/ports/event-bus.port.ts.
// Guarantees are documented on the port; this file keeps them with one
// queue per subscriber, drained one event at a time.

import { NovaInvalidInputError, type InputIssue } from "@nova/contracts/errors/errors";
import { err, ok, type Result } from "@nova/contracts/errors/result";
import type { BaseEvent } from "@nova/contracts/events/base-events";
import type { EventBusPort, EventFilter, EventHandler, Subscription } from "@nova/contracts/ports/event-bus.port";
import type { ServiceHealth } from "@nova/contracts/schemas/common";

const NAMESPACE = /^[a-z0-9]+(-[a-z0-9]+)*(\/[a-z0-9]+(-[a-z0-9]+)*)*$/;
const TYPE = /^[a-z]+(-[a-z]+)*(\.[a-z]+(-[a-z]+)*)+$/;
const FAMILY = /^[a-z]+(-[a-z]+)*\.\*$/;

/**
 * Checks an event against its type's own schema before it is delivered, and
 * refuses a type that has none (ADR 0001: never the envelope alone). The
 * composition root wires in packages/shared/src/event-validator.ts.
 */
export type EventValidator = (event: unknown) => Result<unknown>;

/** Logs a handler failure. Never given the event payload, only ids. */
export type HandlerErrorReporter = (info: { eventId: string; eventType: string; error: unknown }) => void;

interface Subscriber {
  filter: EventFilter;
  handler: EventHandler;
  queue: BaseEvent[];
  draining: boolean;
  active: boolean;
}

export function namespaceMatches(eventNs: string, allowed: readonly string[]): boolean {
  return allowed.some((ns) => eventNs === ns || eventNs.startsWith(`${ns}/`));
}

export function typeMatches(type: string, patterns: readonly string[] | undefined): boolean {
  if (patterns === undefined) return true;
  return patterns.some((p) => (p.endsWith(".*") ? type.startsWith(p.slice(0, -1)) : type === p));
}

export class InProcessEventBus implements EventBusPort {
  readonly #subscribers = new Set<Subscriber>();
  readonly #onHandlerError: HandlerErrorReporter;
  readonly #validate: EventValidator;

  // The validator is injected by the composition root (core imports contracts
  // only, so the schema validator in packages/shared is wired in, not imported).
  // It is required: there is no way to build a bus that skips validation.
  constructor(options: { validate: EventValidator; onHandlerError?: HandlerErrorReporter }) {
    this.#validate = options.validate;
    this.#onHandlerError =
      options.onHandlerError ??
      ((i) => console.error(`event bus: handler for ${i.eventType} (${i.eventId}) failed: ${String(i.error)}`));
  }

  async publish(event: BaseEvent): Promise<Result<void>> {
    const valid = this.#validate(event);
    if (!valid.ok) return err(valid.error);
    // Each subscriber gets its own frozen copy, so one handler cannot change what another sees.
    for (const sub of this.#subscribers) {
      if (!namespaceMatches(event.namespace, sub.filter.namespaces) || !typeMatches(event.type, sub.filter.types)) continue;
      sub.queue.push(structuredClone(event));
      if (!sub.draining) void this.#drain(sub);
    }
    return ok(undefined);
  }

  subscribe(filter: EventFilter, handler: EventHandler): Result<Subscription> {
    const issues: InputIssue[] = [];
    filter.namespaces.forEach((ns, i) => {
      if (!NAMESPACE.test(ns)) issues.push({ path: `/namespaces/${i}`, message: "is not a namespace" });
    });
    filter.types?.forEach((t, i) => {
      if (!TYPE.test(t) && !FAMILY.test(t)) issues.push({ path: `/types/${i}`, message: "is not an event type or '<family>.*'" });
    });
    if (issues.length > 0) return err(new NovaInvalidInputError("invalid event filter", issues));
    const sub: Subscriber = {
      filter: { namespaces: [...filter.namespaces], ...(filter.types ? { types: [...filter.types] } : {}) },
      handler,
      queue: [],
      draining: false,
      active: true,
    };
    this.#subscribers.add(sub);
    return ok({
      unsubscribe: () => {
        sub.active = false;
        sub.queue.length = 0;
        this.#subscribers.delete(sub);
      },
    });
  }

  async health(): Promise<ServiceHealth> {
    return { status: "healthy", checkedAt: new Date().toISOString() };
  }

  /** Number of live subscriptions (for the hub's /health). */
  get subscriberCount(): number {
    return this.#subscribers.size;
  }

  async #drain(sub: Subscriber): Promise<void> {
    sub.draining = true;
    // Hand over asynchronously: publish() has already resolved by the time a handler runs.
    await new Promise<void>((resolve) => setImmediate(resolve));
    try {
      while (sub.active && sub.queue.length > 0) {
        const event = sub.queue.shift()!;
        try {
          await sub.handler(event);
        } catch (error) {
          this.#onHandlerError({ eventId: event.id, eventType: event.type, error });
        }
      }
    } finally {
      sub.draining = false;
    }
  }
}
