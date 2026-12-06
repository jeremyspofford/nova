// Time for the background-agent runtime, injected so tests control it.
// now() feeds timestamps, elapsed time, the pacing day and seat cooldowns;
// setTimer drives the runtime's housekeeping tick.

export interface Clock {
  now(): number;
  setTimer(fn: () => void, ms: number): unknown;
  clearTimer(handle: unknown): void;
}

export const systemClock: Clock = {
  now: () => Date.now(),
  setTimer: (fn, ms) => {
    const t = setTimeout(fn, ms);
    t.unref();
    return t;
  },
  clearTimer: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};
