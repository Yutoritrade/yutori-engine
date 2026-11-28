// Backtest: open a synthetic option every few hours over the history
// Hyperliquid serves, and compare the replica with a real option.
//
//   npm run backtest -- HYPE 15m
import { mkdir, writeFile } from "node:fs/promises";
import { cached, candles, fundingHistory, intervalMs } from "./hl.js";
import { ewmaVol, type Side } from "./math.js";
import { replicate, summarize, type Result } from "./replicate.js";

const coin = process.argv[2] ?? "HYPE";
const interval = process.argv[3] ?? "15m";
const barMs = intervalMs(interval);
const DAY = 86_400_000;

const now = Date.now();
const startTime = now - 5000 * barMs;
const tag = `${coin}-${interval}-${new Date(now).toISOString().slice(0, 10)}`;
const bars = await cached(`bars-${tag}`, () => candles(coin, interval, startTime, now));
const funding = await cached(`funding-${tag}`, () => fundingHistory(coin, startTime, now));
console.log(
  `${coin} ${interval}: ${bars.length} bars, ${new Date(bars[0]!.t).toISOString().slice(0, 10)} .. ${new Date(bars[bars.length - 1]!.t).toISOString().slice(0, 10)}, ${funding.length} funding points`,
);

const BUDGET = 100;
const warm = Math.round((4 * DAY) / barMs);
const every = Math.round((6 * 3600_000) / barMs);
const closes = bars.map((b) => b.c);

// Vol for pricing: the larger of a fast and a slow EWMA, times a markup.
const volAt = (i: number) => {
  const w = closes.slice(i - warm, i + 1);
  return Math.max(ewmaVol(w, (4 * 3600_000) / barMs, barMs), ewmaVol(w, DAY / barMs, barMs));
};

const rows: Record<string, unknown>[] = [];
const all: Record<string, Result[]> = {};
for (const side of ["call", "put"] as Side[]) {
  for (const days of [3, 7]) {
    for (const markup of [1, 1.25, 1.5]) {
      const tenorMs = days * DAY;
      const results: Result[] = [];
      for (let i = warm; i + tenorMs / barMs < bars.length; i += every) {
        results.push(
          replicate(bars, funding, i, {
            side,
            budget: BUDGET,
            moneyness: 1,
            tenorMs,
            volUsed: volAt(i) * markup,
            band: 0.05,
            feeRate: 0.00045,
            slippage: 0.0005,
          }),
        );
      }
      const s = summarize(results, BUDGET);
      all[`${side}-${days}d-x${markup}`] = results;
      rows.push({
        option: `${side} ${days}d`,
        markup,
        runs: s.runs,
        "stopped %": s.killedPct.toFixed(0),
        "replica avg": s.meanPnl.toFixed(2),
        "real opt avg": s.meanIdeal.toFixed(2),
        "median gap": s.medianGap.toFixed(2),
        worst: s.worstPnl.toFixed(2),
        best: s.bestPnl.toFixed(2),
        fees: s.meanFees.toFixed(2),
        funding: s.meanFunding.toFixed(2),
        trades: s.meanTrades.toFixed(0),
      });
    }
  }
}
console.log("All P&L figures are in budgets (1.00 = the whole budget, -1.00 = budget lost).");
console.table(rows);
await mkdir("out", { recursive: true });
await writeFile(`out/backtest-${tag}.json`, JSON.stringify({ rows, all }, null, 1));
