// Does a path built from hourly bars move like the real market minute by minute? Compares the
// tails of 1-minute returns: real 1m candles vs the same window rebuilt from 1h bars.
// npx tsx scripts/stress/calibrate.ts
import { bars, BASKET } from "./data.js";
import { buildPath } from "./path.js";

const q = (xs: number[], p: number) => xs[Math.min(xs.length - 1, Math.floor(p * xs.length))]!;
const pct = (x: number) => `${(x * 100).toFixed(3)}%`;

console.log("coin        |1m return|   p50 real/model     p99 real/model     p99.9 real/model    max real/model");
for (const a of BASKET) {
  const m1 = await bars(a.coin, "1m");
  const h1 = (await bars(a.coin, "1h")).filter((b) => b.t >= m1[0]!.t && b.t + 3_600_000 <= m1.at(-1)!.t);
  const real: number[] = [];
  for (let i = 1; i < m1.length; i++) if (m1[i]!.t >= h1[0]!.t && m1[i]!.t < h1.at(-1)!.t + 3_600_000) real.push(Math.abs(Math.log(m1[i]!.c / m1[i - 1]!.c)));
  const model: number[] = [];
  for (let s = 1; s <= 5; s++) {
    const p = buildPath(h1, 3_600_000, 60_000, s);
    for (let i = 1; i < p.px.length; i++) model.push(Math.abs(Math.log(p.px[i]! / p.px[i - 1]!)));
  }
  real.sort((x, y) => x - y);
  model.sort((x, y) => x - y);
  console.log(
    a.coin.padEnd(11),
    "",
    `${pct(q(real, 0.5))}/${pct(q(model, 0.5))}`.padEnd(19),
    `${pct(q(real, 0.99))}/${pct(q(model, 0.99))}`.padEnd(19),
    `${pct(q(real, 0.999))}/${pct(q(model, 0.999))}`.padEnd(20),
    `${pct(real.at(-1)!)}/${pct(model.at(-1)!)}`,
  );
}
