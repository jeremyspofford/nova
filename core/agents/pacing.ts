// Background pacing (spec 13, "Approval tiers + budget caps": background work
// paced, $10/day; interactive work never paced). Counts the day's background
// spend in a plain file. The day is the calendar day in the configured time
// zone; a new day starts the count at zero.

import { join } from "node:path";
import type { Clock } from "./clock.ts";
import { readJson, writeJsonAtomic } from "./run-files.ts";

export interface PacingOptions {
  /** Daily background budget in US cents. Default 1000 ($10/day). */
  dailyBackgroundCents?: number;
  /** Past the cap: "defer" (new runs wait, running runs pause until tomorrow) or "refuse" (spawn fails; running runs still pause). Default "defer". */
  overCap?: "defer" | "refuse";
  /** IANA time zone the day is counted in. Default: the hub machine's. */
  timeZone?: string;
}

export const DEFAULT_DAILY_BACKGROUND_CENTS = 1000;

export class PacingLedger {
  readonly capCents: number;
  readonly overCapMode: "defer" | "refuse";
  readonly #file: string;
  readonly #clock: Clock;
  readonly #format: Intl.DateTimeFormat;
  #day: string;
  #spent: number;

  constructor(dir: string, clock: Clock, options: PacingOptions = {}) {
    this.capCents = options.dailyBackgroundCents ?? DEFAULT_DAILY_BACKGROUND_CENTS;
    this.overCapMode = options.overCap ?? "defer";
    this.#file = join(dir, "pacing.json");
    this.#clock = clock;
    this.#format = new Intl.DateTimeFormat("en-CA", {
      year: "numeric", month: "2-digit", day: "2-digit",
      ...(options.timeZone ? { timeZone: options.timeZone } : {}),
    });
    this.#day = this.today();
    this.#spent = 0;
    try {
      const saved = readJson(this.#file) as { day?: unknown; spentCents?: unknown };
      if (saved.day === this.#day && typeof saved.spentCents === "number") this.#spent = saved.spentCents;
    } catch {
      // no ledger yet
    }
  }

  today(): string {
    return this.#format.format(new Date(this.#clock.now()));
  }

  #roll(): void {
    const today = this.today();
    if (today !== this.#day) {
      this.#day = today;
      this.#spent = 0;
    }
  }

  spentToday(): number {
    this.#roll();
    return this.#spent;
  }

  add(cents: number): void {
    if (cents <= 0) return;
    this.#roll();
    this.#spent += cents;
    writeJsonAtomic(this.#file, { day: this.#day, spentCents: this.#spent });
  }

  overCap(): boolean {
    return this.spentToday() >= this.capCents;
  }
}
