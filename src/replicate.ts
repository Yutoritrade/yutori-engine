// Replicates one bought option with a perp position and a hard loss budget.
//
// The user names a budget B (the most they can lose), a side, a strike and a
// tenor. The engine prices the option at vol `volUsed` and sizes it so the
// premium equals B: q = B / price. It then holds q * delta units of the perp,
// trading only when the gap to the target exceeds `band * q`. If the running
// loss reaches B, everything is closed and the option is over.

import { delta, intrinsic, price, YEAR_MS, type Side } from "./math.js";
import type { Bar, Funding } from "./hl.js";

export interface Params {
  side: Side;
  budget: number; // USD, the most the user can lose
  moneyness: number; // strike / spot at start, 1 = at the money
  tenorMs: number;
  volUsed: number; // annualized vol used for price and delta
  band: number; // rebalance when |target - held| > band * q
  feeRate: number; // taker fee per traded notional
  slippage: number; // extra cost per traded notional on a forced exit
}

export interface Result {
  start: number;
  s0: number;
  strike: number;
  units: number; // q, option size in asset units
  sEnd: number;
  pnl: number; // what the user got, after fees and funding
  ideal: number; // a real option bought for B: q * payoff - B
  fees: number;
  funding: number;
  trades: number;
  killed: boolean;
  killedAt?: number;
  maxNotional: number;
}

export function replicate(bars: Bar[], funding: Funding[], from: number, p: Params): Result {
  const first = bars[from];
  if (!first) throw new Error("start bar out of range");
  const t0 = first.t;
  const s0 = first.c;
  const k = s0 * p.moneyness;
  const tYears = p.tenorMs / YEAR_MS;
  const q = p.budget / price(p.side, s0, k, tYears, p.volUsed);

  let held = 0;
  let prevS = s0;
  let pnl = 0; // mark-to-market trading P&L before costs
  let fees = 0;
  let paid = 0; // funding paid (negative = received)
  let trades = 0;
  let maxNotional = 0;
  let fi = funding.findIndex((f) => f.t > t0);
  if (fi < 0) fi = funding.length;

  const trade = (to: number, s: number, extra = 0) => {
    const size = Math.abs(to - held);
    if (size === 0) return;
    fees += size * s * (p.feeRate + extra);
    held = to;
    trades++;
    maxNotional = Math.max(maxNotional, Math.abs(held) * s);
  };
  const equity = () => pnl - fees - paid;

  const end = t0 + p.tenorMs;
  // A real option is held to expiry even when the replica was stopped early.
  const expiryS = (bars.find((b) => b.t >= end) ?? bars[bars.length - 1]!).c;
  const done = (sEnd: number, killed: boolean, killedAt?: number): Result => ({
    start: t0,
    s0,
    strike: k,
    units: q,
    sEnd,
    pnl: equity(),
    ideal: q * intrinsic(p.side, expiryS, k) - p.budget,
    fees,
    funding: paid,
    trades,
    killed,
    killedAt,
    maxNotional,
  });

  trade(q * delta(p.side, s0, k, tYears, p.volUsed), s0);

  for (let i = from + 1; i < bars.length; i++) {
    const bar = bars[i]!;
    // Funding settles hourly on the position held over that hour.
    while (fi < funding.length && funding[fi]!.t <= bar.t) {
      paid += held * prevS * funding[fi]!.rate;
      fi++;
    }

    // Worst price inside the bar for the current position: the open (a gap),
    // then the low for a long or the high for a short.
    const worst = held >= 0 ? Math.min(bar.o, bar.l) : Math.max(bar.o, bar.h);
    if (equity() + held * (worst - prevS) <= -p.budget) {
      // Exit where the loss reaches the budget, or at the open if it gapped past.
      const lossLeft = p.budget + equity();
      let exit = held === 0 ? bar.o : prevS - lossLeft / held;
      const gappedPast = held >= 0 ? bar.o <= exit : bar.o >= exit;
      if (gappedPast) exit = bar.o;
      pnl += held * (exit - prevS);
      trade(0, exit, p.slippage);
      return done(exit, true, bar.t);
    }

    pnl += held * (bar.c - prevS);
    prevS = bar.c;

    const left = end - bar.t;
    if (left <= 0 || i === bars.length - 1) {
      trade(0, bar.c);
      return done(bar.c, false);
    }
    const target = q * delta(p.side, bar.c, k, left / YEAR_MS, p.volUsed);
    if (Math.abs(target - held) > p.band * q) trade(target, bar.c);
  }
  return done(prevS, false);
}

export interface Summary {
  runs: number;
  killedPct: number;
  meanPnl: number; // in budgets
  meanIdeal: number; // in budgets
  medianGap: number; // pnl - ideal, in budgets
  worstPnl: number; // in budgets, below -1 means the budget was overshot
  bestPnl: number;
  meanFees: number;
  meanFunding: number;
  meanTrades: number;
}

export function summarize(results: Result[], budget: number): Summary {
  const n = results.length;
  if (n === 0) throw new Error("no runs");
  const avg = (f: (r: Result) => number) => results.reduce((a, r) => a + f(r), 0) / n / budget;
  const gaps = results.map((r) => (r.pnl - r.ideal) / budget).sort((a, b) => a - b);
  const pnls = results.map((r) => r.pnl / budget);
  return {
    runs: n,
    killedPct: (100 * results.filter((r) => r.killed).length) / n,
    meanPnl: avg((r) => r.pnl),
    meanIdeal: avg((r) => r.ideal),
    medianGap: gaps[Math.floor(n / 2)]!,
    worstPnl: Math.min(...pnls),
    bestPnl: Math.max(...pnls),
    meanFees: avg((r) => r.fees),
    meanFunding: avg((r) => r.funding),
    meanTrades: results.reduce((a, r) => a + r.trades, 0) / n,
  };
}
