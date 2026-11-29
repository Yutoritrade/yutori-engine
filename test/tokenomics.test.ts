import { describe, expect, it } from "vitest";
import { fuelTokens, overshootUsd, premiumTokens, tierFor } from "../src/engine/tokenomics.js";

describe("tokenomics", () => {
  it("prices fuel at 0.02% of notional per day, in tokens", () => {
    // $10,000 of option for one day at $0.50 a token: $2 → 4 tokens.
    expect(fuelTokens(10_000, 24, 0.5)).toBeCloseTo(4, 9);
    expect(fuelTokens(10_000, 1, 0.5)).toBeCloseTo(4 / 24, 9);
  });

  it("prices Hard Floor at 2% of the budget", () => {
    expect(premiumTokens(150, 0.5)).toBeCloseTo(6, 9);
  });

  it("only pays cover past the floor", () => {
    expect(overshootUsd(-90, 100)).toBe(0);
    expect(overshootUsd(-100, 100)).toBe(0);
    expect(overshootUsd(-103.5, 100)).toBeCloseTo(3.5, 9);
  });

  it("raises the tier with the stake", () => {
    expect(tierFor(0).name).toBe("open");
    expect(tierFor(0).allMarkets).toBe(true); // every market is open to everyone
    expect(tierFor(9).name).toBe("open");
    expect(tierFor(10).name).toBe("staker");
    expect(tierFor(99).realizedMarkup).toBe(1.15);
    expect(tierFor(100).name).toBe("core");
    expect(tierFor(5000).budgetMultiplier).toBe(5);
  });

  it("refuses a non-positive token price", () => {
    expect(() => fuelTokens(1, 1, 0)).toThrow();
  });
});
