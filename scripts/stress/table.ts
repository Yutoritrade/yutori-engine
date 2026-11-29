// Tables for the report from the saved parts, for options within the 50× size cap (what the live
// engine now opens). npx tsx scripts/stress/table.ts
import { readdir, readFile } from "node:fs/promises";
import { BASKET } from "./data.js";

const COLS = ["days", "moneyness", "side", "result", "overshoot", "reason", "floorLatencyMs", "tracking", "sizeX", "hardFloorOk", "closedAt", "fees", "optionWon", "shrinks"] as const;
const C = Object.fromEntries(COLS.map((c, i) => [c, i])) as Record<(typeof COLS)[number], number>;
const W = COLS.length;
const DIR = "data/stress/parts";

type Row = Float64Array;
const files = await readdir(DIR);
const load = async (f: string) => {
  const b = await readFile(`${DIR}/${f}`);
  return new Float64Array(b.buffer, b.byteOffset, b.byteLength / 8);
};
const groupOf = (coin: string) => BASKET.find((a) => a.coin.replace(":", "_") === coin)!.group;

const q = (xs: number[], p: number) => xs[Math.min(xs.length - 1, Math.floor(p * xs.length))] ?? Number.NaN;
function stats(rows: Row[], keep: (r: Row, i: number) => boolean) {
  const loss: number[] = [];
  const lat: number[] = [];
  let n = 0;
  let floors = 0;
  let over = 0;
  let covers = 0;
  let winners = 0;
  let stopped = 0;
  for (const r of rows)
    for (let i = 0; i < r.length; i += W) {
      if (r[i + C.sizeX]! > 50 || !keep(r, i)) continue;
      n++;
      loss.push(-r[i + C.result]!);
      if (r[i + C.reason] === 1) floors++;
      if (r[i + C.overshoot]! > 0) over++;
      covers += Math.min(r[i + C.overshoot]!, 1);
      if (r[i + C.floorLatencyMs]! >= 0) lat.push(r[i + C.floorLatencyMs]!);
      if (r[i + C.optionWon] === 1) {
        winners++;
        if (r[i + C.result]! <= -0.9) stopped++;
      }
    }
  loss.sort((a, b) => a - b);
  lat.sort((a, b) => a - b);
  return {
    n,
    floor: floors / n,
    p50: q(loss, 0.5),
    p99: q(loss, 0.99),
    p999: q(loss, 0.999),
    max: loss.at(-1)!,
    past: over / n,
    latP99: q(lat, 0.99) / 1000,
    latMax: (lat.at(-1) ?? NaN) / 1000,
    pool: 1 - covers / n / 0.02,
    cut: winners ? stopped / winners : 0,
  };
}

const pc = (x: number) => `${(x * 100).toFixed(1)}%`;
const f3 = (x: number) => x.toFixed(3);
const line = (k: string, s: ReturnType<typeof stats>) =>
  `| ${k} | ${s.n} | ${pc(s.floor)} | ${f3(s.p99)} | ${f3(s.p999)} | ${f3(s.max)} | ${pc(s.past)} | ${s.latP99.toFixed(1)} s | ${pc(s.pool)} | ${pc(s.cut)} |`;
const head = "| | options | hit floor | loss p99 | loss p99.9 | loss max | past budget | floor→closed p99 | Hard Floor pool margin | winners cut |\n|---|---|---|---|---|---|---|---|---|---|";

const scen = [...new Set(files.map((f) => f.replace(/\.bin$/, "").split("-").slice(2).join("-")))];
const parts = async (interval: string, sc: string) => Promise.all(files.filter((f) => f.startsWith(`${interval}-`) && f.endsWith(`-${sc}.bin`)).map(async (f) => ({ coin: f.split("-")[1]!, rows: await load(f) })));

console.log("## All scenarios, 1h history (May–Nov 2026), 10 markets, options ≤ 50× budget\n");
console.log(head);
for (const sc of scen) {
  const p = await parts("1h", sc);
  if (p.length) console.log(line(sc, stats(p.map((x) => x.rows), () => true)));
}
console.log("\n## 2.3 years of crypto (Aug 2024 – Nov 2026, through 10 Oct 2025), options ≤ 50× budget\n");
console.log(head);
for (const sc of ["baseline", "shrink-70-90", "worst", "worst-shrink"]) {
  const p = await parts("4h", sc);
  if (p.length) console.log(line(sc, stats(p.map((x) => x.rows), () => true)));
}
for (const sc of ["baseline", "shrink-70-90"]) {
  console.log(`\n## ${sc}: by market group and by expiry\n`);
  console.log(head);
  const p = await parts("1h", sc);
  for (const g of ["crypto-major", "crypto-alt", "stocks", "commodities"]) console.log(line(g, stats(p.filter((x) => groupOf(x.coin) === g).map((x) => x.rows), () => true)));
  for (const d of [1, 3, 7, 14, 30]) console.log(line(`${d}d`, stats(p.map((x) => x.rows), (r, i) => r[i + C.days] === d)));
}
