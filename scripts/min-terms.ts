// The shortest term each market can sell under the core's size cap (option notional ≤ maxSizeX
// budgets), at the vol the on-chain pricing module would quote now, for a strike at, below and
// above the price. Vol from the stored hourly history (data/stress), as in scripts/pricing-parity.ts.
//
//   npx tsx scripts/min-terms.ts

import { readFileSync } from "node:fs";
import { price } from "../src/math.js";

const HL = [24, 48, 96, 168, 336, 720, 1440, 4392];
const MARKUP = 1.1;
// Hyperliquid's max leverage per market (testnet meta, 30 Nov 2026).
const MARKETS: [string, number][] = [["BTC", 40], ["ETH", 25], ["SOL", 20], ["HYPE", 10], ["DOGE", 10], ["xyz_NVDA", 20], ["xyz_TSLA", 20], ["xyz_GOLD", 25]];

/** The core's size cap for a market (BookOps.checkMarket / scripts setup): Hyperliquid's own liquidation within ~2 budgets. */
const capFor = (maxLev: number) => {
  const lev = Math.min(maxLev, 20);
  return Math.min(25, Math.floor(0.95 / (1 / lev - 1 / (2 * maxLev))));
};

function volNow(closes: number[], termHours: number): number {
  const v = HL.map(() => 0);
  const w = HL.map(() => 0);
  for (let i = 1; i < closes.length; i++) {
    const r = Math.log(closes[i]! / closes[i - 1]!);
    for (let j = 0; j < HL.length; j++) {
      const keep = Math.pow(0.5, 1 / HL[j]!);
      v[j] = v[j]! * keep + r * r * (1 - keep);
      w[j] = w[j]! * keep + (1 - keep);
    }
  }
  const at = (j: number) => v[j]! / w[j]!;
  const want = Math.max(24, termHours / 2);
  if (want <= HL[0]!) return Math.sqrt(at(0) * 8760) * MARKUP;
  if (want >= HL.at(-1)!) return Math.sqrt(at(HL.length - 1) * 8760) * MARKUP;
  let i = 1;
  while (HL[i]! < want) i++;
  const t = Math.log(want / HL[i - 1]!) / Math.log(HL[i]! / HL[i - 1]!);
  return Math.sqrt((at(i - 1) * (1 - t) + at(i) * t) * 8760) * MARKUP;
}

console.log("market     cap   vol(7d)   shortest term:  5% in the money / at the money / 5% out");
for (const [name, maxLev] of MARKETS) {
  const closes = (JSON.parse(readFileSync(`data/stress/bars-${name}-1h.json`, "utf8")) as { c: number }[]).map((b) => b.c);
  const s = closes.at(-1)!;
  const cap = name.startsWith("xyz_") ? Math.min(10, capFor(maxLev)) : capFor(maxLev); // HIP-3: at most 10
  const shortest = (m: number) => {
    for (let d = 1; d <= 366; d++) {
      const vol = volNow(closes, d * 24);
      const p = price("call", s, s * m, d / 365, vol);
      if (p > 0 && s / p <= cap) return `${d}d`;
    }
    return "none";
  };
  console.log(`${name.padEnd(10)} ${String(cap).padStart(3)}×   ${(volNow(closes, 168) * 100).toFixed(0).padStart(4)}%      ${shortest(0.95).padStart(6)} / ${shortest(1).padStart(6)} / ${shortest(1.05).padStart(6)}`);
}
