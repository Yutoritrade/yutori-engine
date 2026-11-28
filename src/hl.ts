// Public Hyperliquid market data (no keys). Cached on disk under data/.
import { mkdir, readFile, writeFile } from "node:fs/promises";

const INFO = "https://api.hyperliquid.xyz/info";

export interface Bar {
  t: number; // open time, ms
  o: number;
  h: number;
  l: number;
  c: number;
}

export interface Funding {
  t: number; // ms
  rate: number; // per hour, paid by longs to shorts when positive
}

async function post<T>(body: unknown): Promise<T> {
  const res = await fetch(INFO, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`hyperliquid info ${res.status}`);
  return (await res.json()) as T;
}

const INTERVAL_MS: Record<string, number> = { "5m": 3e5, "15m": 9e5, "1h": 3.6e6 };

export function intervalMs(interval: string): number {
  const ms = INTERVAL_MS[interval];
  if (!ms) throw new Error(`unsupported interval ${interval}`);
  return ms;
}

// Hyperliquid serves about the last 5000 bars per interval.
export async function candles(coin: string, interval: string, startTime: number, endTime: number): Promise<Bar[]> {
  const step = intervalMs(interval) * 4000;
  const out = new Map<number, Bar>();
  for (let from = startTime; from < endTime; from += step) {
    type Raw = { t: number; o: string; h: string; l: string; c: string };
    const rows = await post<Raw[]>({
      type: "candleSnapshot",
      req: { coin, interval, startTime: from, endTime: Math.min(from + step, endTime) },
    });
    for (const r of rows) out.set(r.t, { t: r.t, o: +r.o, h: +r.h, l: +r.l, c: +r.c });
  }
  return [...out.values()].sort((a, b) => a.t - b.t);
}

export async function fundingHistory(coin: string, startTime: number, endTime: number): Promise<Funding[]> {
  const out = new Map<number, Funding>();
  let from = startTime;
  for (;;) {
    type Raw = { time: number; fundingRate: string };
    const rows = await post<Raw[]>({ type: "fundingHistory", coin, startTime: from, endTime });
    for (const r of rows) out.set(r.time, { t: r.time, rate: +r.fundingRate });
    if (rows.length < 500) break;
    from = rows[rows.length - 1]!.time + 1;
  }
  return [...out.values()].sort((a, b) => a.t - b.t);
}

export async function cached<T>(name: string, load: () => Promise<T>): Promise<T> {
  const path = `data/${name}.json`;
  try {
    return JSON.parse(await readFile(path, "utf8")) as T;
  } catch {
    const value = await load();
    await mkdir("data", { recursive: true });
    await writeFile(path, JSON.stringify(value));
    return value;
  }
}
