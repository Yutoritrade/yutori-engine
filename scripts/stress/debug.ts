// Prints the worst options of one market and scenario, to see what drives the tail.
// npx tsx scripts/stress/debug.ts ETH baseline
import { assets, bars } from "./data.js";
import { buildPath, rng } from "./path.js";
import { SCENARIOS } from "./scenarios.js";
import { simulate, stressPath, type Config } from "./sim.js";

const [coin = "ETH", name = "baseline"] = process.argv.slice(2);
const asset = (await assets()).find((a) => a.coin === coin)!;
const hist = await bars(coin, "1h");
const base = buildPath(hist, 3_600_000, 5_000, 1000 + (await assets()).findIndex((a) => a.coin === coin));
const s = SCENARIOS.find((x) => x.name === name)!;
const { path, stalled } = stressPath(base, s, 7);
const market = { asset, path, stalled, funding: new Float32Array(10_000), volBars: hist, volBarMs: 3_600_000 };
const r = rng(3);
const out: { at: number; c: Config; o: NonNullable<ReturnType<typeof simulate>> }[] = [];
for (let t = base.t0 + 8 * 86_400_000; t < base.t0 + base.px.length * 5000; t += 4 * 86_400_000) {
  const at = Math.round(t + r() * 86_400_000);
  for (const days of [1, 3, 7, 14, 30])
    for (const moneyness of [0.95, 1, 1.05])
      for (const side of ["call", "put"] as const) {
        const o = simulate(market, s, { days, moneyness, side }, at, at + days);
        if (o) out.push({ at, c: { days, moneyness, side }, o });
      }
}
out.sort((a, b) => a.o.result - b.o.result);
for (const x of out.slice(0, 12))
  console.log(
    new Date(x.at).toISOString().slice(0, 16),
    `${x.c.days}d ${x.c.side} ${x.c.moneyness}`,
    `result ${x.o.result.toFixed(2)}`,
    `reason ${x.o.reason}`,
    `size ${x.o.sizeX.toFixed(0)}×`,
    `latency ${(x.o.floorLatencyMs / 1000).toFixed(1)}s`,
    `fees ${x.o.fees.toFixed(3)}`,
    `closed ${new Date(x.o.closedAt).toISOString().slice(0, 16)}`,
  );
