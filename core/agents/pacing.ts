// Background pacing (spec 13, "Approval tiers + budget caps": background work
// paced, $10/day; interactive work never paced). Counts the day's background
// spend. The day is the calendar day in the configured time zone; a new day
// starts the count at zero.
//
// The count is not a file of its own: every run record carries what that run
// spent today (RunRecordFile.spendDay, written in the same atomic write as
// the run's spend), and the runtime rebuilds the count from the run records
// when it opens. So a crash can never leave the count and the runs apart.

import type { Clock } from "./clock.ts";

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
  readonly #clock: Clock;
  readonly #format: Intl.DateTimeFormat;
  #day: string;
  #spent: number;

  /** spentToday: what the run records say was spent today (rebuilt at open). */
  constructor(clock: Clock, options: PacingOptions = {}, spentToday = 0) {
    this.capCents = options.dailyBackgroundCents ?? DEFAULT_DAILY_BACKGROUND_CENTS;
    this.overCapMode = options.overCap ?? "defer";
    this.#clock = clock;
    this.#format = new Intl.DateTimeFormat("en-CA", {
      year: "numeric", month: "2-digit", day: "2-digit",
      ...(options.timeZone ? { timeZone: options.timeZone } : {}),
    });
    this.#day = this.today();
    this.#spent = spentToday;
  }

  /** The pacing day, YYYY-MM-DD in the configured time zone. */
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

  /** Counts spend the caller has already written to its run record. */
  add(cents: number): void {
    if (cents <= 0) return;
    this.#roll();
    this.#spent += cents;
  }

  overCap(): boolean {
    return this.spentToday() >= this.capCents;
  }
}
