// The seat registry: every seat the owner has, in his order of preference,
// his Default Seat, which namespaces are local-only, and each seat's current
// availability. Availability changes at run time: a provider that answers
// "rate limited / usage limit" marks its seat usage-limited until the time it
// gave, and the seat comes back by itself when that time passes.

import type { Namespace } from "@nova/contracts/schemas/common";
import { pickSeat } from "./picker.ts";
import type { NamespacePolicy, PickRequest, PickResult, Seat, SeatAvailability } from "./seat.ts";

export interface SeatRegistryOptions {
  seats: Seat[];
  /** The owner's Default Seat (spec: the Claude subscription, his pick). */
  defaultSeatId?: string;
  /** Policy per namespace; a namespace inherits a local-only setting from any namespace above it. */
  namespaces?: Record<Namespace, NamespacePolicy>;
  /** Limits known at start, by seat id (ISO time it lifts). */
  usageLimitedUntil?: Record<string, string>;
  /**
   * Whether something actually serves the seat now (a provider is connected).
   * Required: the picker never picks a seat nothing can reach. A seat with no
   * connection is "not connected yet", a hard block with its own reason.
   */
  connected: (seat: Seat) => boolean;
  now?: () => Date;
}

export interface SeatStatus {
  seat: Seat;
  availability: SeatAvailability;
  isDefault: boolean;
  connected: boolean;
}

export class SeatRegistry {
  readonly #seats: Seat[];
  readonly #default: string | undefined;
  readonly #policies: Record<Namespace, NamespacePolicy>;
  readonly #limited = new Map<string, string>();
  readonly #offline = new Map<string, string>();
  readonly #now: () => Date;
  readonly #connected: (seat: Seat) => boolean;

  constructor(options: SeatRegistryOptions) {
    const ids = new Set<string>();
    for (const s of options.seats) {
      if (ids.has(s.id)) throw new Error(`seat "${s.id}" is registered twice`);
      ids.add(s.id);
    }
    if (options.defaultSeatId !== undefined && !ids.has(options.defaultSeatId)) throw new Error(`the Default Seat "${options.defaultSeatId}" is not a registered seat`);
    this.#seats = options.seats.map((s) => structuredClone(s));
    this.#default = options.defaultSeatId;
    this.#policies = { ...options.namespaces };
    for (const [id, until] of Object.entries(options.usageLimitedUntil ?? {})) this.#limited.set(id, until);
    this.#now = options.now ?? (() => new Date());
    this.#connected = options.connected;
  }

  get defaultSeatId(): string | undefined {
    return this.#default;
  }

  list(): Seat[] {
    return this.#seats.map((s) => structuredClone(s));
  }

  get(id: string): Seat | undefined {
    const s = this.#seats.find((x) => x.id === id);
    return s ? structuredClone(s) : undefined;
  }

  /** A namespace is local-only if it, or any namespace above it, is set so. */
  isLocalOnly(namespace: Namespace): boolean {
    return Object.entries(this.#policies).some(([ns, p]) => p.localOnly && (namespace === ns || namespace.startsWith(`${ns}/`)));
  }

  /**
   * The local-only namespaces at or below `namespace`: what a cloud seat
   * working in `namespace` must never be given (#12), even though a scope of
   * `namespace` reaches them.
   */
  localOnlyWithin(namespace: Namespace): Namespace[] {
    if (this.isLocalOnly(namespace)) return [namespace];
    return Object.entries(this.#policies)
      .filter(([ns, p]) => p.localOnly && ns.startsWith(`${namespace}/`))
      .map(([ns]) => ns)
      .sort();
  }

  /** Whether something actually serves the seat now. An unknown seat is not connected. */
  isConnected(id: string): boolean {
    const s = this.#seats.find((x) => x.id === id);
    return s !== undefined && this.#connected(structuredClone(s));
  }

  availability(id: string): SeatAvailability {
    const off = this.#offline.get(id);
    if (off !== undefined) return { state: "offline", reason: off };
    const until = this.#limited.get(id);
    if (until !== undefined) {
      if (new Date(until).getTime() > this.#now().getTime()) return { state: "usage-limited", until };
      this.#limited.delete(id);
    }
    return { state: "available" };
  }

  markUsageLimited(id: string, until: Date): void {
    this.#limited.set(id, until.toISOString());
  }

  markOffline(id: string, reason: string): void {
    this.#offline.set(id, reason);
  }

  markOnline(id: string): void {
    this.#offline.delete(id);
  }

  status(): SeatStatus[] {
    return this.#seats.map((s) => ({ seat: structuredClone(s), availability: this.availability(s.id), isDefault: s.id === this.#default, connected: this.isConnected(s.id) }));
  }

  pick(request: PickRequest): PickResult {
    return pickSeat(
      {
        seats: this.#seats,
        availability: (id) => this.availability(id),
        defaultSeatId: this.#default,
        localOnly: (ns) => this.isLocalOnly(ns),
        connected: (s) => this.isConnected(s.id),
      },
      request,
    );
  }
}
