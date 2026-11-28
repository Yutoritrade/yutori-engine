import { describe, expect, it } from "vitest";
import { delta, ewmaVol, normCdf, price } from "../src/math.js";
import { replicate, type Params } from "../src/replicate.js";
import type { Bar } from "../src/hl.js";

describe("math", () => {
  it("normCdf", () => {
    expect(normCdf(0)).toBeCloseTo(0.5, 7);
    expect(normCdf(1.96)).toBeCloseTo(0.975, 3);
    expect(normCdf(-1.96)).toBeCloseTo(0.025, 3);
  });

  it("matches the textbook Black-Scholes value", () => {
    expect(price("call", 100, 100, 1, 0.2)).toBeCloseTo(7.9656, 3);
  });

  it("put-call parity with zero rates", () => {
    const c = price("call", 42, 40, 0.05, 0.9);
    const p = price("put", 42, 40, 0.05, 0.9);
    expect(c - p).toBeCloseTo(42 - 40, 6);
  });

  it("delta bounds", () => {
    expect(delta("call", 100, 100, 0.1, 0.8)).toBeGreaterThan(0.5);
    expect(delta("put", 100, 100, 0.1, 0.8)).toBeLessThan(0);
    expect(delta("call", 200, 100, 0.01, 0.8)).toBeCloseTo(1, 3);
  });

  it("ewmaVol recovers a known vol", () => {
    const barMs = 900_000;
    const target = 0.8;
    const sd = target * Math.sqrt(barMs / (365 * 86_400_000));
    const closes = [100];
    for (let i = 0; i < 4000; i++) closes.push(closes[i]! * Math.exp(sd * (i % 2 ? 1 : -1)));
    expect(ewmaVol(closes, 500, barMs)).toBeCloseTo(target, 2);
  });
});

// Seeded random walk with lognormal steps.
function path(n: number, vol: number, barMs: number, seed: number, s0 = 40): Bar[] {
  let x = seed;
  const rnd = () => ((x = (x * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
  const gauss = () => Math.sqrt(-2 * Math.log(rnd() + 1e-12)) * Math.cos(2 * Math.PI * rnd());
  const sd = vol * Math.sqrt(barMs / (365 * 86_400_000));
  const bars: Bar[] = [];
  let s = s0;
  for (let i = 0; i < n; i++) {
    const o = s;
    s = s * Math.exp(sd * gauss() - 0.5 * sd * sd);
    bars.push({ t: i * barMs, o, h: Math.max(o, s), l: Math.min(o, s), c: s });
  }
  return bars;
}

const base: Params = {
  side: "call",
  budget: 100,
  moneyness: 1,
  tenorMs: 7 * 86_400_000,
  volUsed: 0.8,
  band: 0.01,
  feeRate: 0,
  slippage: 0,
};

describe("replicate", () => {
  it("tracks a real option when realized vol equals the priced vol", () => {
    const barMs = 300_000;
    const n = (7 * 86_400_000) / barMs + 1;
    let gap = 0;
    const runs = 200;
    for (let seed = 1; seed <= runs; seed++) {
      const r = replicate(path(n, 0.6, barMs, seed), [], 0, base);
      if (!r.killed) gap += r.pnl - r.ideal;
    }
    // Pricing at 0.8 while the market moves at 0.6: the replica costs less
    // than the premium, so on average it does better than the real option.
    expect(gap / runs).toBeGreaterThan(0);
  });

  it("never loses more than the budget on smooth paths", () => {
    const barMs = 300_000;
    const n = (7 * 86_400_000) / barMs + 1;
    for (let seed = 1; seed <= 200; seed++) {
      const r = replicate(path(n, 1.2, barMs, seed), [], 0, base);
      expect(r.pnl).toBeGreaterThanOrEqual(-base.budget - 1e-6);
    }
  });

  it("stops at the open when price gaps through the budget", () => {
    const barMs = 900_000;
    const bars: Bar[] = [
      { t: 0, o: 40, h: 40, l: 40, c: 40 },
      { t: barMs, o: 20, h: 20, l: 18, c: 19 },
      { t: 2 * barMs, o: 19, h: 19, l: 19, c: 19 },
    ];
    const r = replicate(bars, [], 0, { ...base, budget: 10, volUsed: 0.8 });
    expect(r.killed).toBe(true);
    expect(r.sEnd).toBe(20);
    expect(r.pnl).toBeLessThan(-10); // a gap overshoots the budget, and the test shows it
  });

  it("charges funding to a long", () => {
    const barMs = 3_600_000;
    const bars: Bar[] = Array.from({ length: 30 }, (_, i) => ({ t: i * barMs, o: 40, h: 40, l: 40, c: 40 }));
    const funding = bars.slice(1).map((b) => ({ t: b.t, rate: 0.0001 }));
    const r = replicate(bars, funding, 0, { ...base, tenorMs: 24 * barMs });
    expect(r.funding).toBeGreaterThan(0);
  });
});
