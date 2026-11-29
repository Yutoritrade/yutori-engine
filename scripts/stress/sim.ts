// One synthetic option run through the engine's own decision code on a price path, with the
// frictions a scenario adds: tick spacing, order latency, engine stalls, spread and depth, the
// 1% IOC limit the engine uses, lot sizes, fees and funding.
import { ewmaVol, intrinsic, type Side } from "../../src/math.js";
import { accrueFunding, applyFill, decide, DEFAULT_RULES, equity, MIN_ORDER_USD, newPosition, targetHeld, type Position } from "../../src/engine/position.js";
import { MAX_SLIPPAGE, roundSize, TAKER_FEE } from "../../src/engine/exchange.js";
import { MAX_ERRORS } from "../../src/engine/runner.js";
import { HARD_FLOOR_MAX_SIZE } from "../../src/engine/tokenomics.js";
import type { Asset, Bar } from "./data.js";
import { gauss, rng, type Path } from "./path.js";

export const BUILDER_FEE = 0.0005;

/** Book depth by market: half the spread, and the order size (USD) that moves the price 10 bp. */
export const DEPTH: Record<Asset["group"], { halfSpread: number; depthUsd: number }> = {
  "crypto-major": { halfSpread: 0.00005, depthUsd: 2_000_000 },
  "crypto-alt": { halfSpread: 0.0001, depthUsd: 400_000 },
  stocks: { halfSpread: 0.0003, depthUsd: 150_000 },
  commodities: { halfSpread: 0.0002, depthUsd: 250_000 },
};

export interface Scenario {
  name: string;
  what: string;
  tickMs: number;
  /** Order latency: median ms, lognormal with sigma 0.8 (p99 ≈ 6.4× the median). */
  execMedianMs: number;
  /** Multiplies spread and impact. */
  costMult: number;
  /** Engine stalls: per day, and how long each lasts. */
  stallsPerDay: number;
  stallMs: number;
  /** One long stall per week of this length (0 = none). */
  weeklyStallMs: number;
  /** Instant jumps between ticks: per day, size range. */
  jumpsPerDay: number;
  jumpMin: number;
  jumpMax: number;
  /** A crash like 10 Oct 2025 once a week: −12% in 90 s, half of it back within 20 min. */
  flashCrash: boolean;
  /** The engine prices with this multiple of the vol it measures (below 1 = options sold too cheap). */
  volMult: number;
  budget: number;
  markup: number;
  /** Shrink instead of closing at these losses (Rules.shrinkAt); none: close at the floor. */
  shrinkAt?: number[];
}

export const BASE: Scenario = {
  name: "",
  what: "",
  tickMs: 5_000,
  execMedianMs: 400,
  costMult: 1,
  stallsPerDay: 0,
  stallMs: 0,
  weeklyStallMs: 0,
  jumpsPerDay: 0,
  jumpMin: 0,
  jumpMax: 0,
  flashCrash: false,
  volMult: 1,
  budget: 1000,
  markup: 1.25,
};

/** Apply a scenario's jumps and crashes to a copy of the path, and mark when the engine is stalled. */
export function stressPath(base: Path, s: Scenario, seed: number) {
  const r = rng(seed);
  const px = Float64Array.from(base.px);
  const n = px.length;
  const days = (n * base.stepMs) / 86_400_000;
  const scale = (from: number, f: (i: number) => number) => {
    for (let i = from; i < n; i++) px[i] = px[i]! * f(i);
  };
  const jumps = Math.round(days * s.jumpsPerDay);
  for (let k = 0; k < jumps; k++) {
    const i = Math.floor(r() * n);
    const size = (s.jumpMin + r() * (s.jumpMax - s.jumpMin)) * (r() < 0.5 ? -1 : 1);
    scale(i, () => 1 + size);
  }
  if (s.flashCrash) {
    const down = Math.round(90_000 / base.stepMs);
    const back = Math.round(1_200_000 / base.stepMs);
    for (let w = 0; w < days / 7; w++) {
      const i = Math.floor((w * 7 + r() * 7) * (86_400_000 / base.stepMs));
      if (i >= n) break;
      scale(i, (j) => {
        const k = j - i;
        if (k < down) return 1 - 0.12 * (k / down);
        if (k < down + back) return 0.88 + 0.06 * ((k - down) / back);
        return 0.94;
      });
    }
  }
  const stalled = new Uint8Array(n);
  const stall = (len: number, count: number) => {
    const m = Math.round(len / base.stepMs);
    for (let k = 0; k < count; k++) {
      const i = Math.floor(r() * n);
      stalled.fill(1, i, Math.min(n, i + m));
    }
  };
  stall(s.stallMs, Math.round(days * s.stallsPerDay));
  if (s.weeklyStallMs) stall(s.weeklyStallMs, Math.round(days / 7));
  return { path: { ...base, px }, stalled };
}

export interface Config {
  days: number;
  moneyness: number;
  side: Side;
}

export interface Outcome {
  /** Final result over the budget: −1 is the whole budget lost. */
  result: number;
  /** Loss past the budget, over the budget. */
  overshoot: number;
  reason: number; // 0 expiry, 1 floor, 2 error
  /** From the tick that decided to close at the floor to the last fill of the close, ms. */
  floorLatencyMs: number;
  /** Result minus the option's own result at expiry, over the budget (expiry closes only). */
  tracking: number;
  /** Option size over the budget: Hard Floor takes it up to HARD_FLOOR_MAX_SIZE. */
  sizeX: number;
  hardFloorOk: boolean;
  closedAt: number;
  fees: number;
  /** The option held to expiry would have ended with a profit. */
  optionWon: boolean;
  shrinks: number;
}

const REASONS = { expiry: 0, floor: 1, error: 2, stuck: 3 } as Record<string, number>;

export interface Market {
  asset: Asset;
  path: Path;
  stalled: Uint8Array;
  /** Hourly funding rate per hour since path.t0. */
  funding: Float32Array;
  /** Bars the engine measures realized vol from, and their length. */
  volBars: Bar[];
  volBarMs: number;
}

/** Realized vol the way the engine reads it: 8 days of bars, EWMA with a one-day half-life. */
export function volAt(m: Market, t: number): number | null {
  const from = t - 8 * 86_400_000;
  const closes: number[] = [];
  for (const b of m.volBars) {
    if (b.t + m.volBarMs > t) break;
    if (b.t >= from) closes.push(b.c);
  }
  if (closes.length < 24) return null;
  return ewmaVol(closes, Math.round(86_400_000 / m.volBarMs), m.volBarMs);
}

export function simulate(m: Market, s: Scenario, cfg: Config, openAt: number, seed: number): Outcome | null {
  const r = rng(seed);
  const { path, stalled } = m;
  const idx = (t: number) => Math.min(path.px.length - 1, Math.max(0, Math.floor((t - path.t0) / path.stepMs)));
  const px = (t: number) => path.px[idx(t)]!;
  const measured = volAt(m, openAt);
  if (!measured) return null;
  const vol = measured * s.markup * s.volMult;
  const mark0 = px(openAt);
  let pos: Position;
  try {
    pos = newPosition("s", { user: "0x0", symbol: m.asset.coin, coin: m.asset.coin, margin: "isolated", leverage: 10, side: cfg.side, moneyness: cfg.moneyness, days: cfg.days, budget: s.budget }, mark0, vol, "realized", openAt);
  } catch {
    return null;
  }
  if (pos.expiry > path.t0 + path.px.length * path.stepMs) return null;
  const sizeX = (pos.units * mark0) / s.budget;
  const unitsAtOpen = pos.units;
  if (s.shrinkAt?.length) pos.shrinkAt = [...s.shrinkAt];
  const depth = DEPTH[m.asset.group];
  const cost = (notional: number) => s.costMult * (depth.halfSpread + 0.001 * Math.sqrt(notional / depth.depthUsd));
  const latency = () => s.execMedianMs * Math.exp(0.8 * gauss(r));

  let lastFill = 0;
  /** One IOC order, as the engine sends it: limit 1% through the tick's mark, whole lots only. */
  const order = (size: number, tickMark: number, t: number): number | null => {
    const lots = Math.sign(size) * roundSize(Math.abs(size), m.asset.szDecimals);
    if (lots === 0) return 0;
    const at = t + latency();
    const fillMark = px(at);
    const limit = tickMark * (1 + Math.sign(lots) * MAX_SLIPPAGE);
    // How far the book may be walked: the room between the market and the order's limit.
    const room = (Math.sign(lots) * (limit - fillMark)) / fillMark / s.costMult - depth.halfSpread;
    if (room <= 0) return null; // the market already moved past the limit: nothing fills
    const maxNotional = depth.depthUsd * (room / 0.001) ** 2;
    const fillLots = Math.sign(lots) * Math.min(Math.abs(lots), roundSize(maxNotional / fillMark, m.asset.szDecimals));
    if (fillLots === 0) return null;
    const notional = Math.abs(fillLots) * fillMark;
    const fillPx = fillMark * (1 + Math.sign(fillLots) * cost(notional));
    applyFill(pos, fillLots, fillPx, notional * (TAKER_FEE + BUILDER_FEE));
    pos.held = Math.round(pos.held * 1e9) / 1e9;
    lastFill = at;
    return fillLots;
  };

  const rules = { ...DEFAULT_RULES, shrinkAt: s.shrinkAt };
  let floorAt = 0;
  let closing: string | null = null;
  let closedAt = 0;
  // The first tick lands somewhere inside the engine's 5 s cycle.
  let t = openAt;
  let last = openAt;
  for (;;) {
    t += s.tickMs;
    // A close that cannot finish days after expiry: count it as stuck rather than loop forever.
    if (t > pos.expiry + 3 * 86_400_000) {
      closing = "stuck";
      closedAt = t;
      break;
    }
    const i = idx(t);
    if (stalled[i]) continue;
    const mark = path.px[i]!;
    const hour = Math.floor((t - path.t0) / 3_600_000);
    accrueFunding(pos, mark, m.funding[hour] ?? 0, (t - last) / 3_600_000);
    last = t;
    if (!closing) {
      const d = decide(pos, mark, t, rules);
      if (d.kind === "shrink") {
        pos.units = d.units;
        pos.shrinks = (pos.shrinks ?? 0) + 1;
        const target = targetHeld(pos, mark, t);
        if (Math.abs(target - pos.held) * mark >= MIN_ORDER_USD) order(target - pos.held, mark, t);
        continue;
      }
      if (d.kind === "close") {
        closing = d.reason;
        if (d.reason === "floor") floorAt = t;
      } else if (d.kind === "resize") {
        if (Math.abs(d.target - pos.held) * mark < MIN_ORDER_USD) continue;
        const f = order(d.target - pos.held, mark, t);
        if (f === null) {
          pos.errors += 1;
          if (pos.errors >= MAX_ERRORS) closing = "error";
        } else pos.errors = 0;
        continue;
      } else continue;
    }
    // Closing: reduce-only for everything held, retried every tick until it is all gone.
    if (pos.held !== 0) {
      const f = order(-pos.held, mark, t);
      if (f === 0) {
        // Less than one lot: no order can carry it.
        pos.cash += pos.held * mark;
        pos.held = 0;
      }
    }
    if (Math.abs(pos.held) < 1e-12) {
      closedAt = Math.max(lastFill, t);
      break;
    }
  }
  const res = equity(pos, px(closedAt));
  const payoff = pos.units * intrinsic(cfg.side, px(pos.expiry), pos.strike) - s.budget;
  const payoffFull = unitsAtOpen * intrinsic(cfg.side, px(pos.expiry), pos.strike) - s.budget;
  return {
    result: res / s.budget,
    overshoot: Math.max(0, -res - s.budget) / s.budget,
    reason: REASONS[closing!] ?? 2,
    floorLatencyMs: floorAt ? closedAt - floorAt : -1,
    tracking: closing === "expiry" && !pos.shrinks ? (res - payoff) / s.budget : Number.NaN,
    sizeX,
    hardFloorOk: sizeX <= HARD_FLOOR_MAX_SIZE,
    closedAt,
    fees: pos.fees / s.budget,
    optionWon: payoffFull > 0,
    shrinks: pos.shrinks ?? 0,
  };
}
