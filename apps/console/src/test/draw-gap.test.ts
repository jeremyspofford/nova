import { describe, expect, it } from "vitest";
import { DRAW_MAX_MS, DRAW_MS, nextDrawGap } from "../chat-sessions.ts";

describe("how often a reply's text is drawn", () => {
  it("every 80 ms while each draw is quick", () => {
    expect(nextDrawGap(DRAW_MS, 0)).toBe(DRAW_MS);
    expect(nextDrawGap(DRAW_MS, 40)).toBe(DRAW_MS);
  });

  it("after a long draw, three times as long as it took (drawing takes at most a quarter of the time); never past a second", () => {
    expect(nextDrawGap(DRAW_MS, 150)).toBe(450);
    expect(nextDrawGap(DRAW_MS, 568)).toBe(DRAW_MAX_MS);
    // One long draw among quicker ones: the wait does not drop at once.
    expect(nextDrawGap(450, 60)).toBe(450);
  });

  it("back to 80 ms a little at a time once draws are quick again", () => {
    let gap = DRAW_MAX_MS;
    const seen = [];
    while (gap > DRAW_MS) seen.push((gap = nextDrawGap(gap, 10)));
    expect(seen.length).toBeGreaterThan(5);
    expect(seen.at(-1)).toBe(DRAW_MS);
  });
});
