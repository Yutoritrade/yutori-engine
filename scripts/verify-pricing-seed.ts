// Checks a sealed PricingV2 against Hyperliquid: every price loaded before the seal (read from the
// `seed` transactions' calldata) against the open of the same hour in Hyperliquid's hourly candles.
// Anyone can run it; it needs no key.
//
//   NETWORK=testnet|mainnet PRICING=0x… [FROM_BLOCK=…] [TOLERANCE=0.005] [RPC=…] npx tsx scripts/verify-pricing-seed.ts

import { createPublicClient, decodeAbiParameters, decodeFunctionData, defineChain, encodeAbiParameters, http, parseAbi, parseAbiItem } from "viem";

const net = process.env.NETWORK === "mainnet" ? "mainnet" : "testnet";
const API = net === "mainnet" ? "https://api.hyperliquid.xyz/info" : "https://api.hyperliquid-testnet.xyz/info";
const RPC = process.env.RPC ?? (net === "mainnet" ? "https://rpc.hyperliquid.xyz/evm" : "https://rpc.hyperliquid-testnet.xyz/evm");
const CHAIN = net === "mainnet" ? 999 : 998;
const PRICING = process.env.PRICING as `0x${string}`;
const TOL = Number(process.env.TOLERANCE ?? 0.005);
const chain = defineChain({ id: CHAIN, name: `hyperevm-${CHAIN}`, nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 }, rpcUrls: { default: { http: [RPC] } } });
const pub = createPublicClient({ chain, transport: http(RPC, { retryCount: 6, retryDelay: 2_000 }) });
const post = (b: unknown) => fetch(API, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(b) }).then((r) => r.json());

const P = parseAbi([
  "function book() view returns (address)",
  "function isSealed() view returns (bool)",
  "function seeder() view returns (address)",
  "function seed(uint32 marketId, uint32 fromHour, uint64[] pxs)",
]);
const B = parseAbi(["struct Market { uint32 orderAsset; uint32 readId; uint32 dex; uint8 szDecimals; uint8 maxLeverage; uint8 maxSizeX; bool coverable; bool live; }", "function market(uint256) view returns (Market)"]);
const book = await pub.readContract({ address: PRICING, abi: P, functionName: "book" });
console.log(`PricingV2 ${PRICING} on book ${book}: sealed ${await pub.readContract({ address: PRICING, abi: P, functionName: "isSealed" })}, seeder ${await pub.readContract({ address: PRICING, abi: P, functionName: "seeder" })}`);

// The Seeded events, in ranges the RPC accepts
const latest = await pub.getBlockNumber();
// FROM_BLOCK: the block PricingV2 was deployed in (core-<chain>.json has it as pricingBlock); by
// default the last 50,000 blocks.
const from = process.env.FROM_BLOCK ? BigInt(process.env.FROM_BLOCK) : latest - 50_000n;
const event = parseAbiItem("event Seeded(uint32 indexed marketId, uint32 fromHour, uint32 count)");
const logs = [];
for (let b = from; b <= latest; b += 1_000n) {
  const to = b + 999n > latest ? latest : b + 999n;
  logs.push(...(await pub.getLogs({ address: PRICING, event, fromBlock: b, toBlock: to })));
  await new Promise((r) => setTimeout(r, 300)); // public RPCs limit log queries
}
console.log(`${logs.length} seed transactions`);

let bad = 0;
let checked = 0;
for (const log of logs) {
  const tx = await pub.getTransaction({ hash: log.transactionHash! });
  const { args } = decodeFunctionData({ abi: P, data: tx.input });
  const [marketId, fromHour, pxs] = args as [number, number, readonly bigint[]];
  const m = await pub.readContract({ address: book, abi: B, functionName: "market", args: [BigInt(marketId)] });
  const info = await pub.call({ to: "0x000000000000000000000000000000000000080a", data: encodeAbiParameters([{ type: "uint32" }], [m.readId]) });
  const coin = (decodeAbiParameters([{ type: "tuple", components: [{ type: "string" }, { type: "uint32" }, { type: "uint8" }, { type: "uint8" }, { type: "bool" }] }], info.data!)[0] as unknown as readonly [string])[0];
  const scale = 10 ** (6 - m.szDecimals);
  const rows = (await post({ type: "candleSnapshot", req: { coin, interval: "1h", startTime: fromHour * 3_600_000, endTime: (fromHour + pxs.length) * 3_600_000 - 1 } })) as { t: number; o: string; c: string }[];
  const open = new Map(rows.map((r) => [Math.floor(r.t / 3_600_000), Number(r.o) * scale]));
  let worst = 0;
  let missing = 0;
  for (let i = 0; i < pxs.length; i++) {
    const want = open.get(fromHour + i);
    if (want === undefined) {
      missing++; // no trade that hour: the script kept the last price
      continue;
    }
    const off = Math.abs(Number(pxs[i]) / want - 1);
    worst = Math.max(worst, off);
    checked++;
  }
  const ok = worst <= TOL;
  if (!ok) bad++;
  console.log(`${ok ? "ok " : "BAD"} ${String(marketId).padStart(2)} ${coin.padEnd(14)} ${pxs.length} hours from ${new Date(fromHour * 3_600_000).toISOString().slice(0, 13)}  worst ${(worst * 100).toFixed(3)}%${missing ? `  (${missing} hours with no candle)` : ""}`);
}
console.log(bad ? `${bad} loads do not match Hyperliquid` : `all ${checked} hourly prices match Hyperliquid's candles within ${TOL * 100}%`);
process.exit(bad ? 1 : 0);
