import { describe, expect, it } from "vitest";
import { decide, DEFAULT_RULES, equity, newPosition, SHRINK_MAX, type Rules } from "../src/engine/position.js";

const user = "0x000000000000000000000000000000000000dEaD" as const;
const rules: Rules = { ...DEFAULT_RULES, shrinkAt: [0.7, 0.9] };
const now = Date.UTC(2026, 10, 1);

function lossOf(share: number, shrinkOn = true) {
  const p = newPosition("x", { user, symbol: "ETH", coin: "ETH", margin: "cross", leverage: 5, side: "call", moneyness: 1, days: 7, budget: 100 }, 2000, 0.6, "realized", now);
  p.held = p.units * 0.5;
  p.cash = -p.held * 2000;
  // Book the loss in cash so equity at mark 2000 is exactly −share × budget.
  p.cash -= share * p.budget;
  p.shrinkAt = shrinkOn ? [0.7, 0.9] : undefined;
  return p;
}

describe("shrink instead of closing", () => {
  it("is off for a position opened without it: the floor closes as before", () => {
    expect(decide(lossOf(0.98, false), 2000, now + 3_600_000).kind).toBe("close");
    expect(decide(lossOf(0.8, false), 2000, now + 3_600_000, rules).kind).not.toBe("shrink");
  });

  it("shrinks at the first level, to at most half the option, spending only what is left before the floor", () => {
    const p = lossOf(0.75);
    expect(equity(p, 2000)).toBeCloseTo(-75);
    const d = decide(p, 2000, now + 3_600_000, rules);
    expect(d.kind).toBe("shrink");
    if (d.kind !== "shrink") return;
    expect(d.units).toBeGreaterThan(0);
    expect(d.units).toBeLessThanOrEqual(p.units * SHRINK_MAX);
  });

  it("waits for the next level after a shrink, and still closes at the floor", () => {
    const p = lossOf(0.75);
    p.shrinks = 1;
    expect(decide(p, 2000, now + 3_600_000, rules).kind).not.toBe("shrink");
    const q = lossOf(0.92);
    q.shrinks = 1;
    expect(decide(q, 2000, now + 3_600_000, rules).kind).toBe("shrink");
    const r = lossOf(0.98);
    r.shrinks = 2;
    expect(decide(r, 2000, now + 3_600_000, rules)).toEqual({ kind: "close", reason: "floor" });
    // Past the floor already: close, never shrink.
    expect(decide(lossOf(0.99), 2000, now + 3_600_000, rules)).toEqual({ kind: "close", reason: "floor" });
  });

  it("does not shrink in the last hour", () => {
    const p = lossOf(0.75);
    expect(decide(p, 2000, p.expiry - 1_800_000, rules).kind).not.toBe("shrink");
  });
});
