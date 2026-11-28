// Read-only: for each stock, index and commodity market, the live mark and the volatility the
// engine would price a 30-day option at. Catches a market the engine cannot read before it ships.
//   npx tsx scripts/xyz-markets-probe.ts
import { MARKETS } from "../src/engine/symbols.js";
import { volFor } from "../src/engine/vol.js";

const res = await fetch("https://api.hyperliquid.xyz/info", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ type: "allMids", dex: "xyz" }),
});
const mids = (await res.json()) as Record<string, string>;
let bad = 0;
for (const m of MARKETS.filter((x) => x.dex === "xyz")) {
  const v = await volFor(m.coin, 30, Date.now()).catch((e: Error) => ({ error: e.message }));
  const ok = mids[m.coin] && "vol" in v && v.vol > 0.05 && v.vol < 5;
  if (!ok) bad++;
  console.log(`${ok ? "ok  " : "FAIL"} ${m.symbol.padEnd(9)} mark ${mids[m.coin] ?? "none"}  ${"vol" in v ? `${(v.vol * 100).toFixed(0)}% ${v.source}` : v.error}`);
}
console.log(bad ? `${bad} failed` : "all ok");
