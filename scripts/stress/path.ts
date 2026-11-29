// A price path every `stepMs` built from OHLC bars, so the engine's 5-second loop can run on history.
// Inside each bar the path starts at the open, touches the high and the low (in a random order that
// leans with the bar's direction) and ends at the close; between those points it is a Brownian
// bridge kept inside the bar's range. Every bar's real extremes are therefore hit, which is what
// matters for floors: the worst price an hour saw is always in the path.
import type { Bar } from "./data.js";

/** Small fast seeded generator (mulberry32), so every run of a scenario sees the same paths. */
export function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function gauss(r: () => number) {
  const u = Math.max(r(), 1e-12);
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * r());
}

export interface Path {
  t0: number;
  stepMs: number;
  px: Float64Array;
}

export function buildPath(bars: Bar[], barMs: number, stepMs: number, seed: number): Path {
  const r = rng(seed);
  const n = Math.round(barMs / stepMs);
  const t0 = bars[0]!.t;
  const total = Math.round((bars.at(-1)!.t + barMs - t0) / stepMs);
  const lx = new Float64Array(total);
  let filled = 0;
  for (let b = 0; b < bars.length; b++) {
    const bar = bars[b]!;
    const start = Math.round((bar.t - t0) / stepMs);
    // A missing bar (market shut): the price waits at the last close until trading resumes.
    for (let i = filled; i < start; i++) lx[i] = lx[Math.max(0, filled - 1)]!;
    const o = Math.log(bar.o);
    const c = Math.log(bar.c);
    const hi = Math.max(Math.log(bar.h), o, c);
    const lo = Math.min(Math.log(bar.l), o, c);
    const highFirst = r() < (c >= o ? 0.35 : 0.65);
    let t1 = 1 + Math.floor(r() * (n - 2));
    let t2 = 1 + Math.floor(r() * (n - 2));
    if (t1 === t2) t2 = Math.min(n - 1, t1 + 1);
    if (t1 > t2) [t1, t2] = [t2, t1];
    const e1 = highFirst ? hi : lo;
    const e2 = highFirst ? lo : hi;
    const sd = (hi - lo) / (2 * Math.sqrt(Math.LN2)) / Math.sqrt(n);
    const seg = (from: number, to: number, a: number, z: number) => {
      const m = to - from;
      if (m <= 0) return;
      const w = new Float64Array(m + 1);
      for (let k = 1; k <= m; k++) w[k] = w[k - 1]! + sd * gauss(r);
      for (let k = 0; k <= m; k++) {
        const f = k / m;
        const x = a + (z - a) * f + (w[k]! - f * w[m]!);
        lx[start + from + k] = Math.min(hi, Math.max(lo, x));
      }
    };
    seg(0, t1, o, e1);
    seg(t1, t2, e1, e2);
    seg(t2, n - 1, e2, c);
    filled = start + n;
  }
  for (let i = filled; i < total; i++) lx[i] = lx[filled - 1]!;
  const px = new Float64Array(total);
  for (let i = 0; i < total; i++) px[i] = Math.exp(lx[i]!);
  return { t0, stepMs, px };
}

/** Price at time `t` on the path (the step at or before it). */
export const at = (p: Path, t: number) => p.px[Math.min(p.px.length - 1, Math.max(0, Math.floor((t - p.t0) / p.stepMs)))]!;
