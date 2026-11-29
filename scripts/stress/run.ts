// Stress test of the synthetic option engine on market history.
//   npx tsx scripts/stress/fetch.ts      (once: downloads and caches the data)
//   npx tsx scripts/stress/run.ts [--quick] [--scenarios=a,b] [--coins=BTC,ETH]
// Writes data/stress/results.json and prints the tables the report is built from.
import { cpus } from "node:os";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { Worker } from "node:worker_threads";
import { assets, type Asset } from "./data.js";
import { SCENARIOS } from "./scenarios.js";

const COLS = ["days", "moneyness", "side", "result", "overshoot", "reason", "floorLatencyMs", "tracking", "sizeX", "hardFloorOk", "closedAt", "fees", "optionWon", "shrinks"] as const;
const C = Object.fromEntries(COLS.map((c, i) => [c, i])) as Record<(typeof COLS)[number], number>;
const W = COLS.length;
/** What runs on the 2.3-year crypto history as well. */
const LONG = ["baseline", "shrink-70-90", "worst", "worst-shrink"];

const arg = (k: string) => process.argv.find((a) => a.startsWith(`--${k}=`))?.split("=")[1];
const quick = process.argv.includes("--quick");
const scenarios = arg("scenarios")?.split(",") ?? SCENARIOS.map((s) => s.name);
const only = arg("coins")?.split(",");
const list = (await assets()).filter((a) => !only || only.includes(a.coin));

interface Job {
  asset: Asset;
  interval: "1h" | "4h";
  scenarios: string[];
  opensPerDay: number;
  seed: number;
}
// One job per market and scenario, so the slow ones spread over all cores.
const jobs: Job[] = [];
list.forEach((asset, i) => {
  for (const sc of scenarios) jobs.push({ asset, interval: "1h", scenarios: [sc], opensPerDay: quick ? 0.25 : 1, seed: 1000 + i });
});
// 2.3 years of crypto, through the crash of 10 Oct 2025.
if (!quick)
  list
    .filter((a) => a.group.startsWith("crypto") && a.coin !== "DOGE")
    .forEach((asset, i) => {
      for (const sc of LONG) if (scenarios.includes(sc)) jobs.push({ asset, interval: "4h", scenarios: [sc], opensPerDay: 0.5, seed: 5000 + i });
    });

type Part = { coin: string; group: string; interval: string; scenario: string; rows: Float64Array };
const parts: Part[] = [];
const started = Date.now();
// Every finished part is kept on disk: a crash or a restart picks up where it stopped (--fresh starts over).
const PARTS = `data/stress/parts${quick ? "-quick" : ""}`;
await mkdir(PARTS, { recursive: true });
const partFile = (j: { asset: Asset; interval: string; scenarios: string[] }) => `${PARTS}/${j.interval}-${j.asset.coin.replace(":", "_")}-${j.scenarios[0]}.bin`;
const todo: Job[] = [];
for (const j of jobs) {
  if (!process.argv.includes("--fresh") && existsSync(partFile(j))) {
    const buf = await readFile(partFile(j));
    parts.push({ coin: j.asset.coin, group: j.asset.group, interval: j.interval, scenario: j.scenarios[0]!, rows: new Float64Array(buf.buffer, buf.byteOffset, buf.byteLength / 8) });
  } else todo.push(j);
}
console.log(`${jobs.length} parts: ${jobs.length - todo.length} from disk, ${todo.length} to run`);
const failed: string[] = [];
await new Promise<void>((resolve) => {
  let next = 0;
  let running = 0;
  const pool = Math.max(1, Math.min(cpus().length - 2, 10));
  const launch = () => {
    if (next >= todo.length) return running === 0 && resolve();
    const job = todo[next++]!;
    running++;
    const w = new Worker(new URL("./worker.ts", import.meta.url), { workerData: job, execArgv: ["--import", "tsx"], resourceLimits: { maxOldGenerationSizeMb: 1500 } });
    w.on("message", (m: Part | { done: true }) => {
      if ("done" in m) return;
      parts.push(m);
      void writeFile(partFile(job), Buffer.from(m.rows.buffer, m.rows.byteOffset, m.rows.byteLength));
      console.log(`${((Date.now() - started) / 1000).toFixed(0).padStart(5)}s  ${m.coin} ${m.interval} ${m.scenario}: ${m.rows.length / W} options`);
    });
    w.on("error", (e) => {
      failed.push(`${job.asset.coin} ${job.interval} ${job.scenarios[0]}: ${e.message}`);
      console.error(`FAILED ${failed.at(-1)}`);
    });
    w.on("exit", () => {
      running--;
      launch();
    });
  };
  for (let i = 0; i < pool; i++) launch();
});
if (failed.length) console.error(`${failed.length} parts failed; run again to retry them`);

/* ── aggregation ─────────────────────────────────────────────────────────── */

const q = (xs: number[], p: number) => (xs.length ? xs[Math.min(xs.length - 1, Math.floor(p * xs.length))]! : Number.NaN);
const sorted = (xs: number[]) => xs.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);

function summary(rows: Float64Array[]) {
  const loss: number[] = [];
  const over: number[] = [];
  const lat: number[] = [];
  const track: number[] = [];
  const hfOver: number[] = [];
  const day = new Map<number, number>();
  let n = 0;
  let floors = 0;
  let errors = 0;
  let overN = 0;
  let hfN = 0;
  let covers = 0;
  let sum = 0;
  let wins = 0;
  let winners = 0;
  let winnersStopped = 0;
  let winnersSum = 0;
  let shrunk = 0;
  let stuck = 0;
  for (const r of rows)
    for (let i = 0; i < r.length; i += W) {
      n++;
      const res = r[i + C.result]!;
      sum += res;
      if (res > 0) wins++;
      if (r[i + C.shrinks]! > 0) shrunk++;
      if (r[i + C.reason] === 3) stuck++;
      if (r[i + C.optionWon] === 1) {
        winners++;
        winnersSum += res;
        if (res <= -0.9) winnersStopped++;
      }
      const o = r[i + C.overshoot]!;
      loss.push(-r[i + C.result]!);
      over.push(o);
      if (o > 0) overN++;
      if (r[i + C.reason] === 1) floors++;
      if (r[i + C.reason] === 2) errors++;
      if (r[i + C.floorLatencyMs]! >= 0) lat.push(r[i + C.floorLatencyMs]!);
      track.push(r[i + C.tracking]!);
      if (r[i + C.hardFloorOk] === 1) {
        hfN++;
        const cover = Math.min(o, 1); // the pool pays the overshoot, at most one budget
        covers += cover;
        hfOver.push(cover);
        const d = Math.floor(r[i + C.closedAt]! / 86_400_000);
        day.set(d, (day.get(d) ?? 0) + cover);
      }
    }
  const L = sorted(loss);
  const O = sorted(over);
  const T = sorted(lat);
  const K = sorted(track.map(Math.abs));
  const H = sorted(hfOver);
  const D = sorted([...day.values()]);
  return {
    options: n,
    meanResult: sum / n,
    profitShare: wins / n,
    /** Options that would have ended in profit if held to expiry, and how the engine did on them. */
    wouldWinShare: winners / n,
    wouldWinButStopped: winners ? winnersStopped / winners : 0,
    wouldWinMeanResult: winners ? winnersSum / winners : 0,
    shrunkShare: shrunk / n,
    stuckShare: stuck / n,
    floorShare: floors / n,
    errorShare: errors / n,
    lossP50: q(L, 0.5),
    lossP99: q(L, 0.99),
    lossP999: q(L, 0.999),
    lossMax: L.at(-1)!,
    overshootShare: overN / n,
    overshootP99: q(O, 0.99),
    overshootP999: q(O, 0.999),
    overshootMax: O.at(-1)!,
    floorLatencyP50s: q(T, 0.5) / 1000,
    floorLatencyP99s: q(T, 0.99) / 1000,
    floorLatencyMaxs: (T.at(-1) ?? Number.NaN) / 1000,
    trackingP50: q(K, 0.5),
    trackingP99: q(K, 0.99),
    hardFloor: {
      eligibleShare: hfN / n,
      premiumPerOption: 0.02,
      coverPerOption: hfN ? covers / hfN : 0,
      poolMargin: hfN ? 1 - covers / hfN / 0.02 : Number.NaN,
      coverP99: q(H, 0.99),
      coverMax: H.at(-1) ?? 0,
      worstDayCoverBudgets: D.at(-1) ?? 0,
      p99DayCoverBudgets: q(D, 0.99),
    },
  };
}

const pick = (f: (p: Part) => boolean) => parts.filter(f).map((p) => p.rows);
const results: Record<string, unknown> = {};
for (const sc of scenarios) {
  const s1h = (p: Part) => p.interval === "1h" && p.scenario === sc;
  results[sc] = {
    all: summary(pick(s1h)),
    byGroup: Object.fromEntries(["crypto-major", "crypto-alt", "stocks", "commodities"].map((g) => [g, summary(pick((p) => s1h(p) && p.group === g))])),
    byDays: Object.fromEntries(
      [1, 3, 7, 14, 30].map((d) => [d, summary(pick(s1h).map((r) => Float64Array.from(rowsWhere(r, (i) => r[i + C.days] === d))))]),
    ),
    // Option size over budget: the tail lives in the huge sizes of cheap, short, far strikes.
    bySize: Object.fromEntries(
      (
        [
          ["≤10×", 0, 10],
          ["10–50×", 10, 50],
          ["50–200×", 50, 200],
          ["200–1000×", 200, 1000],
          [">1000×", 1000, Infinity],
        ] as const
      ).map(([k, lo, hi]) => [k, summary(pick(s1h).map((r) => Float64Array.from(rowsWhere(r, (i) => r[i + C.sizeX]! > lo && r[i + C.sizeX]! <= hi))))]),
    ),
    /** Only options up to 50× their budget in size: what a size cap for every option would leave. */
    capped50: summary(pick(s1h).map((r) => Float64Array.from(rowsWhere(r, (i) => r[i + C.sizeX]! <= 50)))),
  };
}
for (const sc of LONG) {
  const long = pick((p) => p.interval === "4h" && p.scenario === sc);
  if (long.length) results[`long-${sc}`] = { all: summary(long) };
}

function rowsWhere(r: Float64Array, keep: (i: number) => boolean): number[] {
  const out: number[] = [];
  for (let i = 0; i < r.length; i += W) if (keep(i)) for (let k = 0; k < W; k++) out.push(r[i + k]!);
  return out;
}

await writeFile("data/stress/results.json", JSON.stringify({ at: new Date().toISOString(), quick, scenarios: SCENARIOS, results }, null, 1));

const pc = (x: number) => (Number.isFinite(x) ? `${(x * 100).toFixed(1)}%` : "–");
const b = (x: number) => (Number.isFinite(x) ? x.toFixed(3) : "–");
console.log("\nscenario      options  floor  loss p99  loss p99.9  loss max   past floor  over p99  over p99.9  over max  floor→closed p99 s  max s   HF pool margin  worst day (budgets)");
for (const [name, v] of Object.entries(results)) {
  const a = (v as { all: ReturnType<typeof summary> }).all;
  console.log(
    name.padEnd(13),
    String(a.options).padStart(7),
    pc(a.floorShare).padStart(6),
    b(a.lossP99).padStart(9),
    b(a.lossP999).padStart(11),
    b(a.lossMax).padStart(9),
    pc(a.overshootShare).padStart(11),
    b(a.overshootP99).padStart(9),
    b(a.overshootP999).padStart(11),
    b(a.overshootMax).padStart(9),
    a.floorLatencyP99s.toFixed(1).padStart(19),
    a.floorLatencyMaxs.toFixed(0).padStart(6),
    pc(a.hardFloor.poolMargin).padStart(15),
    a.hardFloor.worstDayCoverBudgets.toFixed(2).padStart(20),
  );
}
console.log("\nOutcomes:      mean result  in profit  would win  winners stopped  winners' mean  shrunk   stuck");
for (const [name, v] of Object.entries(results)) {
  const a = (v as { all: ReturnType<typeof summary> }).all;
  console.log(name.padEnd(13), b(a.meanResult).padStart(12), pc(a.profitShare).padStart(10), pc(a.wouldWinShare).padStart(10), pc(a.wouldWinButStopped).padStart(16), b(a.wouldWinMeanResult).padStart(14), pc(a.shrunkShare).padStart(7), pc(a.stuckShare).padStart(7));
}
console.log("\nWith a 50× size cap for every option:");
for (const [name, v] of Object.entries(results)) {
  const a = (v as { capped50?: ReturnType<typeof summary> }).capped50;
  if (!a) continue;
  console.log(name.padEnd(13), String(a.options).padStart(7), pc(a.floorShare).padStart(6), b(a.lossP99).padStart(9), b(a.lossP999).padStart(11), b(a.lossMax).padStart(9), pc(a.overshootShare).padStart(11), b(a.overshootP99).padStart(9), b(a.overshootP999).padStart(11), b(a.overshootMax).padStart(9));
}
console.log(`\n${((Date.now() - started) / 1000).toFixed(0)}s, results in data/stress/results.json`);
