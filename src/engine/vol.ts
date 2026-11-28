// The volatility a new option is priced at: Derive's at-the-money implied vol
// for the tenor when Derive lists options on the coin, otherwise realized vol
// from Hyperliquid's hourly candles with a cushion. Always from mainnet data:
// testnet prices are too thin to price anything with.

import { ewmaVol, YEAR_MS } from "../math.js";

const DERIVE = "https://api.derive.xyz/v3/public";
const HL_INFO = "https://api.hyperliquid.xyz/info";
/** Hyperliquid coin → Derive currency with listed options (forwards checked against Hyperliquid marks). */
const DERIVE_CURRENCY: Record<string, string> = {
  BTC: "BTC",
  ETH: "ETH",
  HYPE: "HYPE",
  SOL: "SOL",
  "xyz:NVDA": "NVDA",
  "xyz:SP500": "US500",
  "xyz:XYZ100": "US100",
  "xyz:GOLD": "XAUT",
  "xyz:CL": "WTI",
};
export const REALIZED_MARKUP = 1.25;

async function post<T>(url: string, body: unknown): Promise<T> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(8_000),
  });
  if (!res.ok) throw new Error(`${url} ${res.status}`);
  return (await res.json()) as T;
}

/** Implied vol at `targetMs`: linear in total variance between listed expiries. */
export function interpolate(points: { expiry: number; iv: number }[], targetMs: number, now: number): number | null {
  const pts = [...points].sort((a, b) => a.expiry - b.expiry);
  if (pts.length === 0) return null;
  if (targetMs <= pts[0]!.expiry) return pts[0]!.iv;
  const last = pts[pts.length - 1]!;
  if (targetMs >= last.expiry) return last.iv;
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1]!;
    const b = pts[i]!;
    if (targetMs > b.expiry) continue;
    const ta = (a.expiry - now) / YEAR_MS;
    const tb = (b.expiry - now) / YEAR_MS;
    const t = (targetMs - now) / YEAR_MS;
    const v = a.iv * a.iv * ta + ((b.iv * b.iv * tb - a.iv * a.iv * ta) * (t - ta)) / (tb - ta);
    return Math.sqrt(Math.max(v, 0) / t);
  }
  return last.iv;
}

async function deriveVol(coin: string, days: number, now: number): Promise<number | null> {
  const currency = DERIVE_CURRENCY[coin];
  if (!currency) return null;
  type Inst = { result: { instruments: { is_active: boolean; option_details: { expiry: number } | null }[] } };
  const inst = await post<Inst>(`${DERIVE}/get_all_instruments`, {
    currency,
    instrument_type: "option",
    expired: false,
    page: 1,
    page_size: 1000,
  });
  const expiries = [
    ...new Set(inst.result.instruments.filter((i) => i.is_active && i.option_details).map((i) => i.option_details!.expiry * 1000)),
  ]
    .filter((t) => t > now + 3_600_000)
    .sort((a, b) => a - b)
    .slice(0, 8);
  type Tick = { result: { tickers: Record<string, { option_pricing?: { i: string; f: string } | null }> } };
  const points: { expiry: number; iv: number }[] = [];
  for (const expiry of expiries) {
    const d = new Date(expiry);
    const date = `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, "0")}${String(d.getUTCDate()).padStart(2, "0")}`;
    const t = await post<Tick>(`${DERIVE}/get_tickers`, { currency, instrument_type: "option", expiry_date: date }).catch(() => null);
    if (!t) continue;
    let best: { gap: number; iv: number } | null = null;
    for (const [name, tk] of Object.entries(t.result.tickers)) {
      const p = tk.option_pricing;
      if (!p) continue;
      const gap = Math.abs(Number(name.split("-")[2]?.replace("_", ".")) - Number(p.f));
      if (Number(p.i) > 0 && (!best || gap < best.gap)) best = { gap, iv: Number(p.i) };
    }
    if (best) points.push({ expiry, iv: best.iv });
  }
  return interpolate(points, now + days * 86_400_000, now);
}

async function realizedVol(coin: string, now: number): Promise<number> {
  const bars = await post<{ c: string }[]>(HL_INFO, {
    type: "candleSnapshot",
    req: { coin, interval: "1h", startTime: now - 8 * 86_400_000, endTime: now },
  });
  if (bars.length < 24) throw new Error(`not enough history for ${coin}`);
  return ewmaVol(bars.map((b) => Number(b.c)), 24, 3_600_000);
}

/** `markup` is the cushion over realized vol; staked $YTR lowers it (tokenomics.ts). */
export async function volFor(
  coin: string,
  days: number,
  now = Date.now(),
  markup = REALIZED_MARKUP,
): Promise<{ vol: number; source: "derive" | "realized" }> {
  const implied = await deriveVol(coin, days, now).catch(() => null);
  if (implied && implied > 0.05 && implied < 5) return { vol: implied, source: "derive" };
  return { vol: (await realizedVol(coin, now)) * markup, source: "realized" };
}
