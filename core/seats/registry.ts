// The seat registry: every seat the owner has, in his order of preference,
// his Default Seat, which namespaces are local-only, and each seat's current
// availability. Availability changes at run time: a provider that answers
// "rate limited / usage limit" marks its seat usage-limited until the time it
// gave, and the seat comes back by itself when that time passes.

import type { Namespace } from "@nova/contracts/schemas/common";
import { pickSeat } from "./picker.ts";
import type { NamespacePolicy, PickRequest, PickResult, Seat, SeatAvailability, SeatViewer } from "./seat.ts";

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
  /** Why a seat is not connected, in plain words (e.g. "its machine is offline"); undefined: the plain "not connected yet". */
  whyNotConnected?: (seat: Seat) => string | undefined;
  /**
   * What the thing serving a seat reports about it now (a driven seat's
   * machine says its CLI is missing: offline with that reason). Checked after
   * the registry's own marks; undefined: nothing to add.
   */
  reportedAvailability?: (seat: Seat) => SeatAvailability | undefined;
  /** Whether the seat is on a turn now, and so takes no other. */
  busy?: (seat: Seat) => boolean;
  now?: () => Date;
}

export interface SeatStatus {
  seat: Seat;
  availability: SeatAvailability;
  isDefault: boolean;
  connected: boolean;
  busy: boolean;
}

export class SeatRegistry {
  readonly #seats: Seat[];
  readonly #default: string | undefined;
  readonly #policies: Record<Namespace, NamespacePolicy>;
  readonly #limited = new Map<string, string>();
  readonly #offline = new Map<string, { reason: string; until?: string }>();
  readonly #now: () => Date;
  readonly #connected: (seat: Seat) => boolean;
  readonly #busy: ((seat: Seat) => boolean) | undefined;
  readonly #why: ((seat: Seat) => string | undefined) | undefined;
  readonly #reported: ((seat: Seat) => SeatAvailability | undefined) | undefined;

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
    this.#busy = options.busy;
    this.#why = options.whyNotConnected;
    this.#reported = options.reportedAvailability;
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

  /** The owner sees every seat; any other viewer only the seats usable in at least one of its namespaces. */
  canSee(viewer: SeatViewer | undefined, seat: Seat): boolean {
    if (viewer === undefined || viewer.owner) return true;
    return viewer.namespaces.some((ns) => seat.location !== "cloud" || !this.isLocalOnly(ns));
  }

  /** The seats the viewer may see, in the owner's order. */
  visibleTo(viewer: SeatViewer | undefined): Seat[] {
    return this.#seats.filter((s) => this.canSee(viewer, s)).map((s) => structuredClone(s));
  }

  /** Why the seat is not connected, in plain words; undefined when it is, or when nothing more is known than "not connected yet". */
  whyNotConnected(id: string): string | undefined {
    const s = this.#seats.find((x) => x.id === id);
    if (s === undefined || this.isConnected(id)) return undefined;
    return this.#why?.(structuredClone(s));
  }

  availability(id: string): SeatAvailability {
    const off = this.#offline.get(id);
    if (off !== undefined) {
      if (off.until === undefined || new Date(off.until).getTime() > this.#now().getTime()) return { state: "offline", reason: off.reason, ...(off.until ? { until: off.until } : {}) };
      this.#offline.delete(id);
    }
    const until = this.#limited.get(id);
    if (until !== undefined) {
      if (new Date(until).getTime() > this.#now().getTime()) return { state: "usage-limited", until };
      this.#limited.delete(id);
    }
    const seat = this.#reported ? this.#seats.find((x) => x.id === id) : undefined;
    const reported = seat ? this.#reported?.(structuredClone(seat)) : undefined;
    return reported ?? { state: "available" };
  }

  /** `until` is clamped to a real date at most MAX_MARK_MS ahead (a provider's retry-after can be anything). */
  markUsageLimited(id: string, until: Date): void {
    this.#limited.set(id, clampDate(until, this.#now()).toISOString());
  }

  /** Offline until marked online, or until `until` when given (clamped like a usage limit). */
  markOffline(id: string, reason: string, until?: Date): void {
    this.#offline.set(id, { reason, ...(until ? { until: clampDate(until, this.#now()).toISOString() } : {}) });
  }

  markOnline(id: string): void {
    this.#offline.delete(id);
  }

  status(): SeatStatus[] {
    return this.#seats.map((s) => ({ seat: structuredClone(s), availability: this.availability(s.id), isDefault: s.id === this.#default, connected: this.isConnected(s.id), busy: this.#busy?.(structuredClone(s)) ?? false }));
  }

  /** The pick in the request's viewer's view: the picker is given only the seats that viewer may see. */
  pick(request: PickRequest): PickResult {
    const seats = this.#seats.filter((s) => this.canSee(request.viewer, s));
    const defaultVisible = this.#default !== undefined && seats.some((s) => s.id === this.#default);
    return pickSeat(
      {
        seats,
        availability: (id) => this.availability(id),
        defaultSeatId: defaultVisible ? this.#default : undefined,
        defaultSeatHidden: this.#default !== undefined && !defaultVisible,
        someHidden: seats.length < this.#seats.length,
        localOnly: (ns) => this.isLocalOnly(ns),
        connected: (s) => this.isConnected(s.id),
        whyNotConnected: (s) => this.whyNotConnected(s.id),
        busy: (s) => this.#busy?.(structuredClone(s)) ?? false,
      },
      request,
    );
  }
}

/** Longest a usage limit or offline mark is kept: 30 days. */
export const MAX_MARK_MS = 30 * 24 * 60 * 60 * 1000;

function clampDate(d: Date, now: Date): Date {
  const t = d.getTime();
  const max = now.getTime() + MAX_MARK_MS;
  return new Date(Number.isFinite(t) ? Math.min(Math.max(t, now.getTime()), max) : max);
}
