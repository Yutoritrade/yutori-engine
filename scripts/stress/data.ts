// Market history for the stress test, from Hyperliquid's public API, cached under data/stress/.
// Hyperliquid serves the last 5000 bars of each interval: 1h ≈ 208 days, 4h ≈ 2.3 years, 1m ≈ 3.5 days.
import { mkdir, readFile, writeFile } from "node:fs/promises";

const INFO = "https://api.hyperliquid.xyz/info";
const DIR = "data/stress";

export interface Bar {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
}

export interface Asset {
  coin: string;
  group: "crypto-major" | "crypto-alt" | "stocks" | "commodities";
  szDecimals: number;
}

/** The basket: majors, alts, stocks, an index and commodities. */
export const BASKET: Omit<Asset, "szDecimals">[] = [
  { coin: "BTC", group: "crypto-major" },
  { coin: "ETH", group: "crypto-major" },
  { coin: "SOL", group: "crypto-alt" },
  { coin: "HYPE", group: "crypto-alt" },
  { coin: "DOGE", group: "crypto-alt" },
  { coin: "xyz:NVDA", group: "stocks" },
  { coin: "xyz:TSLA", group: "stocks" },
  { coin: "xyz:SP500", group: "stocks" },
  { coin: "xyz:GOLD", group: "commodities" },
  { coin: "xyz:CL", group: "commodities" },
];

async function post<T>(body: unknown): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(INFO, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(30_000) });
    if (res.ok) return (await res.json()) as T;
    if (attempt >= 4) throw new Error(`hyperliquid info ${res.status}`);
    await new Promise((r) => setTimeout(r, 2000 * (attempt + 1)));
  }
}

async function cached<T>(name: string, load: () => Promise<T>): Promise<T> {
  const path = `${DIR}/${name.replace(/[:/]/g, "_")}.json`;
  try {
    return JSON.parse(await readFile(path, "utf8")) as T;
  } catch {
    const v = await load();
    await mkdir(DIR, { recursive: true });
    await writeFile(path, JSON.stringify(v));
    return v;
  }
}

export function bars(coin: string, interval: "1m" | "1h" | "4h"): Promise<Bar[]> {
  return cached(`bars-${coin}-${interval}`, async () => {
    type Raw = { t: number; o: string; h: string; l: string; c: string };
    const rows = await post<Raw[]>({ type: "candleSnapshot", req: { coin, interval, startTime: 0, endTime: Date.now() } });
    return rows.map((r) => ({ t: r.t, o: +r.o, h: +r.h, l: +r.l, c: +r.c })).sort((a, b) => a.t - b.t);
  });
}

/** Hourly funding rates (paid by longs when positive). Empty when the venue has none. */
export function funding(coin: string, from: number): Promise<{ t: number; rate: number }[]> {
  return cached(`funding-${coin}-${from}`, async () => {
    const out = new Map<number, number>();
    let start = from;
    for (;;) {
      type Raw = { time: number; fundingRate: string };
      const rows = await post<Raw[]>({ type: "fundingHistory", coin, startTime: start, endTime: Date.now() }).catch(() => [] as Raw[]);
      for (const r of rows) out.set(r.time, +r.fundingRate);
      if (rows.length < 500) break;
      start = rows[rows.length - 1]!.time + 1;
    }
    return [...out.entries()].map(([t, rate]) => ({ t, rate })).sort((a, b) => a.t - b.t);
  });
}

/** Lot sizes for the basket, from both dexes' metadata. */
export async function assets(): Promise<Asset[]> {
  const meta = await cached("meta", async () => {
    const main = await post<{ universe: { name: string; szDecimals: number }[] }>({ type: "meta" });
    const xyz = await post<{ universe: { name: string; szDecimals: number }[] }>({ type: "meta", dex: "xyz" });
    return [...main.universe, ...xyz.universe].map((u) => ({ name: u.name, szDecimals: u.szDecimals }));
  });
  return BASKET.map((a) => {
    const m = meta.find((x) => x.name === a.coin);
    if (!m) throw new Error(`no metadata for ${a.coin}`);
    return { ...a, szDecimals: m.szDecimals };
  });
}
