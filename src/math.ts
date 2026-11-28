// Option math used by the engine. Rates are zero: a perp has no carry
// except funding, which the backtest charges separately.

export type Side = "call" | "put";

export const YEAR_MS = 365 * 24 * 3600 * 1000;

// Standard normal CDF (Abramowitz-Stegun 7.1.26 via erf, error < 1.5e-7).
export function normCdf(x: number): number {
  const z = Math.abs(x) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * z);
  const poly =
    t * (0.254829592 + t * (-0.284496736 + t * (1.421413741 + t * (-1.453152027 + t * 1.061405429))));
  const erf = 1 - poly * Math.exp(-z * z);
  return x >= 0 ? 0.5 * (1 + erf) : 0.5 * (1 - erf);
}

function d1(s: number, k: number, t: number, vol: number): number {
  return (Math.log(s / k) + 0.5 * vol * vol * t) / (vol * Math.sqrt(t));
}

// Price of one option on one unit of the asset. t is in years.
export function price(side: Side, s: number, k: number, t: number, vol: number): number {
  if (t <= 0 || vol <= 0) return intrinsic(side, s, k);
  const a = d1(s, k, t, vol);
  const b = a - vol * Math.sqrt(t);
  return side === "call" ? s * normCdf(a) - k * normCdf(b) : k * normCdf(-b) - s * normCdf(-a);
}

// Delta per unit: call in [0, 1], put in [-1, 0].
export function delta(side: Side, s: number, k: number, t: number, vol: number): number {
  if (t <= 0 || vol <= 0) {
    if (side === "call") return s > k ? 1 : 0;
    return s < k ? -1 : 0;
  }
  const n = normCdf(d1(s, k, t, vol));
  return side === "call" ? n : n - 1;
}

export function intrinsic(side: Side, s: number, k: number): number {
  return side === "call" ? Math.max(s - k, 0) : Math.max(k - s, 0);
}

// Annualized volatility from closes, EWMA of log returns with the given
// half-life in bars. barMs is the bar length.
export function ewmaVol(closes: number[], halfLifeBars: number, barMs: number): number {
  if (closes.length < 2) throw new Error("need at least two closes");
  const lambda = Math.pow(0.5, 1 / halfLifeBars);
  let v = 0;
  let w = 0;
  for (let i = 1; i < closes.length; i++) {
    const r = Math.log(closes[i]! / closes[i - 1]!);
    v = lambda * v + (1 - lambda) * r * r;
    w = lambda * w + (1 - lambda);
  }
  return Math.sqrt((v / w) * (YEAR_MS / barMs));
}
