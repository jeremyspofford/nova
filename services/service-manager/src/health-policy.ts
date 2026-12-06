// Health polling policy: when to check a service next, and when a run of
// check results counts as a change of health. Pure functions, so the design
// is testable without timers.
//
// The design:
// - Healthy: check every `interval` (the manifest's health.intervalSeconds,
//   else 10 s).
// - One failed check does not flip a healthy service: a single dropped request
//   is not an outage. It is re-checked quickly (after `retryBaseMs`), and only
//   `failureThreshold` consecutive failures (default 2) flip it to unhealthy.
//   Worst-case detection time is therefore interval + retryBase.
// - Just (re)started (installed, rolled back, hub restarted): a service needs
//   time to come up, so failures during the start-up grace period
//   (`startupGraceMs`, default 30 s) are re-checked quickly and not published.
//   The first healthy answer counts at once and ends the grace period. After
//   it, a service whose status is still unknown flips on its first failure.
// - Unhealthy: back off exponentially (retryBase, 2x, 4x, ... capped at
//   `retryMaxMs`, default 60 s) so a dead service is not hammered, with
//   +/- `jitter` so many dead services do not fire in lockstep.
// - Recovery is immediate: one healthy answer flips it back to healthy and
//   resets the schedule to the normal interval.
// Every flip is a `service.health-changed` event; checks that change nothing
// are silent.

import type { HealthStatus, ServiceHealth } from "@nova/contracts/schemas/common";

export interface HealthPolicy {
  /** Interval while healthy when the manifest sets none. */
  defaultIntervalMs: number;
  /** Overrides every manifest interval (dev and tests). */
  intervalOverrideMs?: number;
  /** Consecutive failed checks before a healthy service is marked unhealthy. */
  failureThreshold: number;
  /** After a (re)start, how long failures are treated as "still starting" rather than unhealthy. */
  startupGraceMs: number;
  /** First re-check delay after a failure; doubles while unhealthy. */
  retryBaseMs: number;
  /** Cap on the backoff while unhealthy. */
  retryMaxMs: number;
  /** Random spread applied to backoff delays, as a fraction (0.2 = +/-20%). */
  jitter: number;
  /** Update gate: consecutive healthy checks needed to promote a staged version. */
  promoteAfter: number;
  /** Update gate: time a staged version has to pass, from start. */
  updateTimeoutMs: number;
  /** Update gate: pause between its checks. */
  gateIntervalMs: number;
}

export const DEFAULT_HEALTH_POLICY: HealthPolicy = {
  defaultIntervalMs: 10_000,
  failureThreshold: 2,
  startupGraceMs: 30_000,
  retryBaseMs: 1_000,
  retryMaxMs: 60_000,
  jitter: 0.2,
  promoteAfter: 2,
  updateTimeoutMs: 30_000,
  gateIntervalMs: 500,
};

export interface HealthTracker {
  /** Status as published (what subscribers last heard). */
  status: HealthStatus;
  /** Consecutive non-healthy check results. */
  failures: number;
  /** After a (re)start: until when (epoch ms) failures mean "still starting". Cleared by the first healthy answer. */
  graceUntilMs?: number;
}

export interface HealthStep {
  tracker: HealthTracker;
  /** The published status changed: emit `service.health-changed`. */
  changed: boolean;
  /** When to check next. */
  delayMs: number;
}

export function intervalFor(policy: HealthPolicy, manifestIntervalSeconds: number | undefined): number {
  return policy.intervalOverrideMs ?? (manifestIntervalSeconds !== undefined ? manifestIntervalSeconds * 1000 : policy.defaultIntervalMs);
}

/** Applies one check result. `random` is injectable for tests (0..1). */
export function nextHealth(
  tracker: HealthTracker,
  result: ServiceHealth,
  policy: HealthPolicy,
  intervalMs: number,
  random: () => number = Math.random,
  nowMs: number = Date.now(),
): HealthStep {
  if (result.status === "healthy") {
    return { tracker: { status: "healthy", failures: 0 }, changed: tracker.status !== "healthy", delayMs: intervalMs };
  }
  const failures = tracker.failures + 1;
  if (tracker.graceUntilMs !== undefined && nowMs < tracker.graceUntilMs) {
    // Still starting: keep quiet, look again soon.
    return { tracker: { ...tracker, failures: 0 }, changed: false, delayMs: Math.min(policy.retryBaseMs, intervalMs) };
  }
  if (tracker.status === "healthy" && failures < policy.failureThreshold) {
    // Suspect, not yet unhealthy: confirm quickly.
    return { tracker: { status: "healthy", failures }, changed: false, delayMs: Math.min(policy.retryBaseMs, intervalMs) };
  }
  const steps = Math.max(0, failures - policy.failureThreshold);
  const raw = Math.min(policy.retryMaxMs, policy.retryBaseMs * 2 ** Math.min(steps, 30));
  const spread = 1 + policy.jitter * (2 * random() - 1);
  return {
    tracker: { status: result.status, failures },
    changed: tracker.status !== result.status,
    delayMs: Math.max(1, Math.round(Math.min(policy.retryMaxMs, raw * spread))),
  };
}
