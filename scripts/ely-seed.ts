// Past hourly prices for the Elysium book's pricing (ElyPricing.seed), from GeckoTerminal's hourly
// candles of each token's deepest pool, in USD. An hour with no trade takes the hour before's
// close (the seed allows no gaps). Prints each market's realized vol, the way the pricing reads it
// for a 7-day term (EWMA, half-life 3.5 days … here a plain stdev of hourly log returns over the last
// two weeks, to compare), and writes data/ely-seed.json.
//
//   npx tsx scripts/ely-seed.ts
//
// Reads only.

import { writeFileSync } from "node:fs";

/** Market id → the pool its history is read from (GeckoTerminal ids on network "elysium"). */
const MARKETS: { id: number; symbol: string; pool: string }[] = [
  { id: 1, symbol: "KNTQ", pool: "0xa3f234a829d1c4a980e9776ccddf4b0c12070e03a0558d1eed2e9c0090d3cd7a" },
  { id: 2, symbol: "MONTRA", pool: "0x3e373dfe40db272433dca58527abac38dbd7acb0b6c92090c202a1eac7272a1d" },
  { id: 3, symbol: "YTR", pool: "0xee608adaff92fff7334dcdabbcfbd0218f617b6a84046f7f48ca6ce2fce385d5" },
];
const HOURS = Number(process.env.HOURS ?? 480);

const get = async (url: string) => {
  for (let i = 0; i < 7; i++) {
    const r = await fetch(url, { headers: { accept: "application/json" } });
    if (r.ok) return r.json();
    await new Promise((s) => setTimeout(s, 10_000 * (i + 1))); // GeckoTerminal allows about 30 calls a minute
  }
  throw new Error(`GeckoTerminal failed: ${url}`);
};

/** Hourly closes (USD) for the last `hours` whole hours, oldest first, gaps filled forward. */
async function hourly(pool: string, hours: number, token: "base" | "quote") {
  const nowHour = Math.floor(Date.now() / 3_600_000);
  const byHour = new Map<number, number>();
  let before = nowHour * 3600;
  while (byHour.size < hours) {
    const j = await get(`https://api.geckoterminal.com/api/v2/networks/elysium/pools/${pool}/ohlcv/hour?aggregate=1&limit=1000&currency=usd&token=${token}&before_timestamp=${before}`);
    const list = (j.data?.attributes?.ohlcv_list ?? []) as number[][];
    if (list.length === 0) break;
    for (const [t, , , , c] of list) if (c! > 0) byHour.set(Math.floor(t! / 3600), c!);
    const oldest = Math.min(...list.map((x) => x[0]!));
    if (oldest >= before || list.length < 1000) break; // no older candles: the pool starts here
    before = oldest;
    await new Promise((s) => setTimeout(s, 2500));
  }
  // Never before the pool's first trade: a price held flat before it would read as calm.
  const firstTrade = Math.min(...byHour.keys());
  const first = Math.max(nowHour - hours, firstTrade);
  const keys = [...byHour.keys()].sort((a, b) => a - b);
  let last = keys.filter((h) => h <= first).map((h) => byHour.get(h)!).pop() ?? byHour.get(keys.find((h) => h >= first)!)!;
  const out: number[] = [];
  let filled = 0;
  for (let h = first; h < nowHour; h++) {
    if (byHour.has(h)) last = byHour.get(h)!;
    else filled++;
    out.push(last);
  }
  // The seal checks the last seeded price against the live median within 10%: the last hour takes
  // the open hour's latest close, so a token that moved since the hour turned still seals.
  if (byHour.has(nowHour) && out.length) out[out.length - 1] = byHour.get(nowHour)!;
  return { fromHour: first, pxs: out, filled, firstSeen: keys[0] };
}

const seed: Record<string, { symbol: string; fromHour: number; pxs: string[] }> = {};
for (const m of MARKETS) {
  // The token's side of the pool: GeckoTerminal names it base or quote by its own order.
  const info = await get(`https://api.geckoterminal.com/api/v2/networks/elysium/pools/${m.pool}`);
  const baseSym = String(info.data.attributes.name).split(" / ")[0]!.trim().toUpperCase();
  const side = baseSym === m.symbol ? "base" : "quote";
  const h = await hourly(m.pool, HOURS, side);
  const lr = h.pxs.slice(1).map((p, i) => Math.log(p / h.pxs[i]!));
  const recent = lr.slice(-336);
  const sd = Math.sqrt(recent.reduce((s, x) => s + x * x, 0) / recent.length);
  const hoursSince = Math.floor(Date.now() / 3_600_000) - (h.firstSeen ?? 0);
  console.log(
    `${m.symbol.padEnd(7)} ${h.pxs.length} hours from ${new Date(h.fromHour * 3_600_000).toISOString().slice(0, 13)}h, ${h.filled} filled forward, trading for ${hoursSince} h; ` +
      `last $${h.pxs.at(-1)!.toPrecision(5)}; realized vol (2 weeks) ${(sd * Math.sqrt(8760) * 100).toFixed(0)}%`,
  );
  if (h.pxs.length < 192) console.log(`        note: under 192 hours of history: the pricing will not quote this market yet`);
  seed[m.id] = { symbol: m.symbol, fromHour: h.fromHour, pxs: h.pxs.map((p) => BigInt(Math.round(p * 1e12)).toString() + "000000") };
  await new Promise((s) => setTimeout(s, 2500));
}
writeFileSync(new URL("../data/ely-seed.json", import.meta.url), JSON.stringify(seed, null, 1));
console.log("wrote data/ely-seed.json");
