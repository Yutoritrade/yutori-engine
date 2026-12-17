// Read-only: what the sentinel's fill check sees on a live account over the last day.
//   npx tsx scripts/foreign-check.ts 0xUSER
import { makeExchange } from "../src/engine/exchange.js";
const user = process.argv[2] as `0x${string}`;
const ex = makeExchange("mainnet", null);
const fills = await ex.foreignFills!(user, Date.now() - 4 * 86_400_000, new Set());
console.log(`${fills.length} fills not noted by this process in the last 4 days (all of them are expected here: it sent nothing)`);
for (const f of fills.slice(0, 5)) console.log(f);
