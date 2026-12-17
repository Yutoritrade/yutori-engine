// Run the engine's keeper (src/engine/keeper.ts) on its own against a book on HyperEVM, for a while.
//
//   KEEPER_KEY_FILE=… BOOK=0x… [PRICING=0xmodule] [CHAIN_ID=998] [MINUTES=40] [OUT=keeper-live.log] npx tsx scripts/keeper-live.ts
//
// The key is read from the file and never printed.

import { appendFileSync, readFileSync } from "node:fs";
import { hyperEvmKeeper, OnchainKeeper } from "../src/engine/keeper.js";

const key = readFileSync(process.env.KEEPER_KEY_FILE!, "utf8").trim() as `0x${string}`;
const book = process.env.BOOK as `0x${string}`;
const pricing = process.env.PRICING as `0x${string}` | undefined;
const out = process.env.OUT ?? "keeper-live.log";
const log = (l: string) => {
  const line = `${new Date().toISOString()} ${l}`;
  console.log(line);
  appendFileSync(out, line + "\n");
};
const chain = hyperEvmKeeper(Number(process.env.CHAIN_ID ?? 998), key);
const k = new OnchainKeeper({ books: [book], pricing: pricing ? [{ module: pricing, book }] : [], chain, file: process.env.STATE, log, alert: (t) => log(`ALERT ${t}`) });
log(`keeper ${chain.address} on ${book}`);
const until = Date.now() + Number(process.env.MINUTES ?? 40) * 60_000;
const records = setInterval(() => void k.recordTick(), 3_000);
let last = "";
while (Date.now() < until) {
  await k.tick();
  const s = `${JSON.stringify(k.summary())} sent ${k.stats.sent} failed ${k.stats.failed}`;
  if (s !== last) log(`tick ${s}${k.stats.lastError ? ` last error: ${k.stats.lastError}` : ""}`);
  last = s;
  await new Promise((r) => setTimeout(r, 10_000));
}
clearInterval(records);
