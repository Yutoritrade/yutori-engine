// Read-only: for a $10, 30-day at-the-money option, the margin each crypto market needs
// at its maximum leverage, using the engine's own volatility source.
//   npx tsx scripts/budget-fit.ts
import { MARKETS } from "../src/engine/symbols.js";
import { volFor } from "../src/engine/vol.js";

const info = async (body: unknown) =>
  (await fetch("https://api.hyperliquid.xyz/info", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })).json();
const [meta, ctx] = (await info({ type: "metaAndAssetCtxs" })) as [{ universe: { name: string; maxLeverage: number }[] }, { markPx: string }[]];

function erf(x: number) {
  const t = 1 / (1 + 0.3275911 * Math.abs(x));
  const y = 1 - ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x);
  return x >= 0 ? y : -y;
}
const N = (x: number) => 0.5 * (1 + erf(x / Math.SQRT2));
const T = 30 / 365;

for (const m of MARKETS.filter((x) => x.group === "crypto")) {
  const i = meta.universe.findIndex((u) => u.name === m.coin);
  const S = Number(ctx[i]!.markPx);
  const lev = meta.universe[i]!.maxLeverage;
  const { vol, source } = await volFor(m.coin, 30, Date.now());
  const d1 = (vol * vol * T) / 2 / (vol * Math.sqrt(T));
  const premium = S * N(d1) - S * N(d1 - vol * Math.sqrt(T));
  const notional = (10 / premium) * S;
  console.log(
    `${m.symbol.padEnd(5)} vol ${(vol * 100).toFixed(0).padStart(3)}% ${source.padEnd(8)} lev ${String(lev).padStart(2)}x  notional $${notional.toFixed(0).padStart(4)}  margin $${(notional / lev).toFixed(2)}`,
  );
}
