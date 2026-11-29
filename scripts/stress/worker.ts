// One market, every scenario: builds the path once, then runs all option opens through each scenario.
import { parentPort, workerData } from "node:worker_threads";
import { bars, funding, type Asset } from "./data.js";
import { buildPath } from "./path.js";
import { SCENARIOS } from "./scenarios.js";
import { simulate, stressPath, type Config, type Market } from "./sim.js";
import { rng } from "./path.js";

export interface Job {
  asset: Asset;
  interval: "1h" | "4h";
  scenarios: string[];
  opensPerDay: number;
  seed: number;
}

/** Columns per outcome, in this order. */
export const COLS = ["days", "moneyness", "side", "result", "overshoot", "reason", "floorLatencyMs", "tracking", "sizeX", "hardFloorOk", "closedAt", "fees", "optionWon", "shrinks"] as const;

const job = workerData as Job;
const barMs = job.interval === "1h" ? 3_600_000 : 14_400_000;
const hist = await bars(job.asset.coin, job.interval);
const base = buildPath(hist, barMs, 5_000, job.seed);
// The same request fetch.ts cached: from the start of the 4h history for crypto, of the 1h one otherwise.
const fundFrom = (await bars(job.asset.coin, job.asset.group.startsWith("crypto") ? "4h" : "1h"))[0]!.t;
const f = await funding(job.asset.coin, fundFrom);
const hours = Math.ceil((base.px.length * base.stepMs) / 3_600_000);
const fund = new Float32Array(hours);
for (const x of f) {
  const h = Math.floor((x.t - base.t0) / 3_600_000);
  if (h >= 0 && h < hours) fund[h] = x.rate;
}

const configs: Config[] = [];
for (const days of [1, 3, 7, 14, 30]) for (const moneyness of [0.95, 1, 1.05]) for (const side of ["call", "put"] as const) configs.push({ days, moneyness, side });

// Opens: from 8 days in (the vol window) to the end, at a random time inside each slot.
const r = rng(job.seed * 7 + 1);
const opens: number[] = [];
const slot = 86_400_000 / job.opensPerDay;
for (let t = base.t0 + 8 * 86_400_000; t < base.t0 + base.px.length * base.stepMs; t += slot) opens.push(Math.round(t + r() * slot));

for (const name of job.scenarios) {
  const s = SCENARIOS.find((x) => x.name === name)!;
  const { path, stalled } = stressPath(base, s, job.seed * 31 + name.length);
  const market: Market = { asset: job.asset, path, stalled, funding: fund, volBars: hist, volBarMs: barMs };
  const out: number[] = [];
  let k = 0;
  for (const at of opens) {
    for (const c of configs) {
      const o = simulate(market, s, c, at, job.seed * 1_000_003 + k++);
      if (!o) continue;
      out.push(c.days, c.moneyness, c.side === "call" ? 1 : 0, o.result, o.overshoot, o.reason, o.floorLatencyMs, o.tracking, o.sizeX, o.hardFloorOk ? 1 : 0, o.closedAt, o.fees, o.optionWon ? 1 : 0, o.shrinks);
    }
  }
  const rows = Float64Array.from(out);
  parentPort!.postMessage({ coin: job.asset.coin, group: job.asset.group, interval: job.interval, scenario: name, rows }, [rows.buffer]);
}
parentPort!.postMessage({ done: true });
