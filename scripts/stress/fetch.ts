// Download and cache everything the stress test reads. Run once: npx tsx scripts/stress/fetch.ts
import { assets, bars, BASKET, funding } from "./data.js";

const list = await assets();
for (const a of BASKET) {
  const h1 = await bars(a.coin, "1h");
  const m1 = await bars(a.coin, "1m");
  const h4 = a.group.startsWith("crypto") ? await bars(a.coin, "4h") : [];
  const f = await funding(a.coin, h4[0]?.t ?? h1[0]!.t);
  const d = (t: number) => new Date(t).toISOString().slice(0, 10);
  console.log(
    a.coin.padEnd(10),
    `1h ${h1.length} (${d(h1[0]!.t)}→${d(h1.at(-1)!.t)})`,
    `1m ${m1.length}`,
    h4.length ? `4h ${h4.length} (${d(h4[0]!.t)}→)` : "",
    `funding ${f.length}`,
    `lots 10^-${list.find((x) => x.coin === a.coin)!.szDecimals}`,
  );
}
