// The on-chain pricing module (contracts/onchain/PricingV1.sol) against the setting it implements,
// on the stored hourly history of 10 markets (data/stress/bars-*-1h.json).
//
//   npx tsx scripts/pricing-parity.ts
//
// For an open every day at a random hour, every term, it compares:
//   - chain: eight EWMA accumulators (half-lives 1–183 days), read between the two around the
//     half-life the term needs, exactly as the contract does;
//   - study: the setting from the vol study, EWMA over the last max(8, 2 × term) days with
//     half-life max(24 h, 12 h × term days), as src/math.ts ewmaVol reads it;
// both × 1.10, and the vol the market then really showed over the option's life.

import { readFileSync } from "node:fs";
import { ewmaVol } from "../src/math.js";

const MARKETS = ["BTC", "ETH", "SOL", "HYPE", "DOGE", "xyz_NVDA", "xyz_TSLA", "xyz_SP500", "xyz_GOLD", "xyz_CL"];
const TERMS = [1, 3, 7, 14, 30];
const HL = [24, 48, 96, 168, 336, 720, 1440, 4392];
const MARKUP = 1.1;

function chainVol(closes: number[], end: number, termHours: number): number | null {
  if (end < 192) return null;
  const v = HL.map(() => 0);
  const w = HL.map(() => 0);
  for (let i = 1; i <= end; i++) {
    const r = Math.log(closes[i]! / closes[i - 1]!);
    for (let j = 0; j < HL.length; j++) {
      const keep = Math.pow(0.5, 1 / HL[j]!);
      v[j] = v[j]! * keep + r * r * (1 - keep);
      w[j] = w[j]! * keep + (1 - keep);
    }
  }
  // A quote at the hour folds in one more hour with no move yet, as the contract does.
  const at = (j: number) => {
    const keep = Math.pow(0.5, 1 / HL[j]!);
    return (v[j]! * keep) / (w[j]! * keep + (1 - keep));
  };
  const want = Math.max(24, Math.floor(termHours / 2));
  let varH: number;
  if (want <= HL[0]!) varH = at(0);
  else if (want >= HL.at(-1)!) varH = at(HL.length - 1);
  else {
    let i = 1;
    while (HL[i]! < want) i++;
    const t = Math.log(want / HL[i - 1]!) / Math.log(HL[i]! / HL[i - 1]!);
    varH = at(i - 1) * (1 - t) + at(i) * t;
  }
  return Math.sqrt(varH * 8760) * MARKUP;
}

function studyVol(closes: number[], end: number, days: number): number | null {
  const look = Math.max(8, 2 * days) * 24;
  const hl = Math.max(24, 12 * days);
  const from = Math.max(0, end - look);
  const slice = closes.slice(from, end + 1);
  if (slice.length < 24) return null;
  return ewmaVol(slice, hl, 3_600_000) * MARKUP;
}

function realized(closes: number[], from: number, hours: number): number | null {
  if (from + hours >= closes.length) return null;
  let s = 0;
  for (let i = from + 1; i <= from + hours; i++) s += Math.log(closes[i]! / closes[i - 1]!) ** 2;
  return Math.sqrt((s / hours) * 8760);
}

const q = (xs: number[], p: number) => {
  const a = [...xs].sort((x, y) => x - y);
  return a[Math.min(a.length - 1, Math.floor(p * a.length))]!;
};

let seed = 7;
const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);

console.log("market    term   n    chain/study p1 / p50 / p99    under-priced: chain / study");
const all: number[] = [];
for (const name of MARKETS) {
  const closes = (JSON.parse(readFileSync(`data/stress/bars-${name}-1h.json`, "utf8")) as { c: number }[]).map((b) => b.c);
  // The chain module needs its warm-up; the study looks back up to 60 days. Start after both.
  for (const days of TERMS) {
    const ratios: number[] = [];
    let underChain = 0;
    let underStudy = 0;
    let n = 0;
    for (let start = 60 * 24; start < closes.length - days * 24; start += 24) {
      const t = start + Math.floor(rnd() * 24);
      const c = chainVol(closes, t, days * 24);
      const s = studyVol(closes, t, days);
      const r = realized(closes, t, days * 24);
      if (!c || !s || !r) continue;
      ratios.push(c / s);
      all.push(c / s);
      if (r > c) underChain++;
      if (r > s) underStudy++;
      n++;
    }
    if (!n) continue;
    console.log(
      `${name.padEnd(9)} ${String(days).padStart(3)}d ${String(n).padStart(4)}    ${q(ratios, 0.01).toFixed(3)} / ${q(ratios, 0.5).toFixed(3)} / ${q(ratios, 0.99).toFixed(3)}        ${((underChain / n) * 100).toFixed(1)}% / ${((underStudy / n) * 100).toFixed(1)}%`,
    );
  }
}
console.log(`\nall: chain/study p1 ${q(all, 0.01).toFixed(3)}, p50 ${q(all, 0.5).toFixed(3)}, p99 ${q(all, 0.99).toFixed(3)} (n=${all.length})`);
