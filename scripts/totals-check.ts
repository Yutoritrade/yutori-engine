// Read-only: the live $YTR totals through the engine's own reader (multicall on Elysium).
import { generatePrivateKey } from "viem/accounts";
import { TokenChain } from "../src/engine/token.js";
const h = (await (await fetch("https://engine-production-d9a23d08.up.railway.app/health")).json()) as { data: { token: { addresses: never } } };
const t = new TokenChain(h.data.token.addresses, generatePrivateKey(), 0);
const t0 = Date.now();
for (let i = 0; i < 3; i++) {
  const r = await t.totals();
  console.log(`run ${i + 1}: ${Date.now() - t0} ms, symbol ${r.symbol}, supply ${r.supply}, pool ${r.pool.assets}, reserve ${r.stream?.reserve}`);
}
