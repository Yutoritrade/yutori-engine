// Loads PricingV2's past hours from Hyperliquid's own hourly candles, then seals it.
//
// For every market listed on the book: the hourly candles of the last HOURS hours (default 1440,
// two months: terms up to about four months quote at once), the open of each hour as that hour's
// price (records are taken in the first minute of the hour), in the oracle's read units. An hour
// with no candle keeps the last price. Hours up to the one before this one; a second run carries on
// where the first stopped, so a top-up just before the seal brings every market up to the last hour.
//
//   NETWORK=testnet|mainnet CORE=contracts/deployments/core-999.json DEPLOYER_KEY_FILE=… \
//     [HOURS=1440] [DRY=1] [SEAL=1] [RPC=…] npx tsx scripts/seed-pricing.ts
//
// DRY=1 reads and checks only. SEAL=1 tops every seeded market up and seals: the deployer's power
// over the module ends there. The key is read from a file or DEPLOYER_PRIVATE_KEY, never printed.

import { readFileSync } from "node:fs";
import * as hl from "@nktkas/hyperliquid";
import { createPublicClient, createWalletClient, decodeAbiParameters, defineChain, encodeAbiParameters, http, parseAbi, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";

const net = process.env.NETWORK === "mainnet" ? "mainnet" : "testnet";
const API = net === "mainnet" ? "https://api.hyperliquid.xyz/info" : "https://api.hyperliquid-testnet.xyz/info";
const RPC = process.env.RPC ?? (net === "mainnet" ? "https://rpc.hyperliquid.xyz/evm" : "https://rpc.hyperliquid-testnet.xyz/evm");
const CHAIN = net === "mainnet" ? 999 : 998;
const HOURS = Number(process.env.HOURS ?? 1440);
const DRY = process.env.DRY === "1";
const SEAL = process.env.SEAL === "1";
const WARMUP = 192;
/** ONLY=0,1,3: these markets only (a rehearsal on a small wallet). */
const ONLY = process.env.ONLY ? new Set(process.env.ONLY.split(",").map(Number)) : undefined;
const core = JSON.parse(readFileSync(process.env.CORE!, "utf8")) as { chainId: number; pricing: `0x${string}`; book: `0x${string}`; pricingKind?: string };
if (core.chainId !== CHAIN) throw new Error(`CORE is for chain ${core.chainId}, not ${CHAIN}`);
const chain = defineChain({ id: CHAIN, name: `hyperevm-${CHAIN}`, nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 }, rpcUrls: { default: { http: [RPC] } } });
const pub = createPublicClient({ chain, transport: http(RPC, { retryCount: 6, retryDelay: 2_000 }) });
const post = async (b: unknown) => {
  for (let i = 0; ; i++) {
    const r = await fetch(API, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(b) });
    if (r.ok) return r.json();
    if (i >= 4) throw new Error(`info ${r.status}`);
    await new Promise((s) => setTimeout(s, 2_000 * (i + 1)));
  }
};

const readSeries = async (id: number) => {
  const [lastPx, lastHour, firstHour, samples] = await pub.readContract({ address: core.pricing, abi: P, functionName: "series", args: [id] });
  return { lastPx, lastHour, firstHour, samples };
};
const P = parseAbi([
  "function book() view returns (address)",
  "function seeder() view returns (address)",
  "function isSealed() view returns (bool)",
  "function series(uint32) view returns (uint64 lastPx, uint32 lastHour, uint32 firstHour, uint32 samples)",
  "function seed(uint32 marketId, uint32 fromHour, uint64[] pxs)",
  "function seal(uint32[] marketIds)",
  "function seal()",
  "function seededMarkets() view returns (uint32[])",
  "function volFor(uint32 marketId, uint64 expiry) view returns (uint256)",
]);
const B = parseAbi(["struct Market { uint32 orderAsset; uint32 readId; uint32 dex; uint8 szDecimals; uint8 maxLeverage; uint8 maxSizeX; bool coverable; bool live; }", "function market(uint256) view returns (Market)"]);
const precompile = (addr: string, readId: number) => pub.call({ to: addr as `0x${string}`, data: encodeAbiParameters([{ type: "uint32" }], [readId]) }).then((r) => r.data!);
const coinOf = async (readId: number) => (decodeAbiParameters([{ type: "tuple", components: [{ type: "string" }, { type: "uint32" }, { type: "uint8" }, { type: "uint8" }, { type: "bool" }] }], await precompile("0x000000000000000000000000000000000000080a", readId))[0] as unknown as readonly [string])[0];
const oracle = async (readId: number) => decodeAbiParameters([{ type: "uint64" }], await precompile("0x0000000000000000000000000000000000000807", readId))[0];

const pricing = core.pricing;
if (!(await pub.readContract({ address: pricing, abi: P, functionName: "book" })).toLowerCase().includes(core.book.toLowerCase().slice(2))) throw new Error("PricingV2 is not on this book");
if (await pub.readContract({ address: pricing, abi: P, functionName: "isSealed" })) throw new Error("already sealed: nothing more can be loaded");

const rawKey = (process.env.DEPLOYER_PRIVATE_KEY ?? (process.env.DEPLOYER_KEY_FILE ? readFileSync(process.env.DEPLOYER_KEY_FILE, "utf8") : "")).trim();
const account = rawKey ? privateKeyToAccount((rawKey.startsWith("0x") ? rawKey : `0x${rawKey}`) as Hex) : undefined;
if (!DRY) {
  if (!account) throw new Error("a deployer key is needed (DEPLOYER_KEY_FILE)");
  const seeder = await pub.readContract({ address: pricing, abi: P, functionName: "seeder" });
  if (seeder.toLowerCase() !== account.address.toLowerCase()) throw new Error("this key is not the seeder");
}
const wallet = account ? createWalletClient({ chain, transport: http(RPC), account }) : undefined;

// ── the markets on the book, their coins and scale ──
type Mk = { id: number; readId: number; szDecimals: number; dex: number; coin: string; scale: number };
const markets: Mk[] = [];
for (let id = 0; ; id++) {
  const m = await pub.readContract({ address: core.book, abi: B, functionName: "market", args: [BigInt(id)] }).catch(() => null);
  if (!m) break;
  const coin = await coinOf(m.readId);
  // the precompile names main perps bare and builder-dex perps with their dex prefix, as the API does
  markets.push({ id, readId: m.readId, szDecimals: m.szDecimals, dex: m.dex, coin, scale: 10 ** (6 - m.szDecimals) });
}
console.log(`${markets.length} markets on the book`);

const hourNow = () => Math.floor(Date.now() / 3_600_000);

/**
 * The hourly prices from `from` to `to` (inclusive), in read units. With `carry` (the series' last
 * price) every hour is filled, a missing candle keeping the last price; without it a market younger
 * than the window starts at its first candle.
 */
async function hours(mk: Mk, from: number, to: number, carry?: bigint) {
  const out: bigint[] = [];
  const byHour = new Map<number, { o: number; c: number }>();
  for (let start = from; start <= to; start += 4_000) {
    const end = Math.min(to, start + 3_999);
    const rows = (await post({ type: "candleSnapshot", req: { coin: mk.coin, interval: "1h", startTime: start * 3_600_000, endTime: end * 3_600_000 + 3_599_999 } })) as { t: number; o: string; c: string }[];
    for (const r of rows) byHour.set(Math.floor(r.t / 3_600_000), { o: Number(r.o), c: Number(r.c) });
  }
  let first = from;
  if (carry === undefined) while (first <= to && !byHour.has(first)) first++;
  let last = carry;
  for (let h = first; h <= to; h++) {
    const c = byHour.get(h);
    const px = c ? BigInt(Math.round(c.o * mk.scale)) : last!;
    if (c) last = BigInt(Math.round(c.c * mk.scale));
    out.push(px);
  }
  return { first, pxs: out };
}

/** The most paid per gas (MAX_GWEI, default 2): a jump in the fee is waited out, not paid and not a crash. */
const MAX_FEE = BigInt(Math.round(Number(process.env.MAX_GWEI ?? 2) * 1e9));
/** HYPE left untouched (KEEP_HYPE). */
const KEEP = BigInt(Math.round(Number(process.env.KEEP_HYPE ?? 0) * 1e18));
async function fees() {
  for (let i = 0; ; i++) {
    const small = await pub.getGasPrice();
    const big = await pub.request({ method: "eth_bigBlockGasPrice" as never }).then((x) => BigInt(x as string), () => small);
    const now = big > small ? big : small;
    // twice the price now: room for a few blocks of rises, and no more of the wallet set aside than that
    if (now * 2n <= MAX_FEE) return { maxFeePerGas: now * 2n, maxPriorityFeePerGas: 0n };
    if (i >= 90) throw new Error(`gas has stayed at ${Number(now) / 1e9} gwei for 45 minutes`);
    if (i % 10 === 0) console.log(`gas is ${Number(now) / 1e9} gwei: waiting for it to come down`);
    await new Promise((s) => setTimeout(s, 30_000));
  }
}

async function send(fn: "seed" | "seal", args: readonly unknown[]) {
  const fee = await fees();
  // A roomy limit over the estimate (the seal reads the oracle precompile, which costs more when it
  // runs than in the estimate), never a flat one: the wallet must hold limit × fee, not what is used.
  const est = await pub.estimateContractGas({ address: pricing, abi: P, functionName: fn, args: args as never, account: account!, ...fee });
  const gas = (est * 3n) / 2n + 300_000n;
  // Stop before the wallet runs dry: what is loaded stays, and a rerun goes on from here.
  if ((await pub.getBalance({ address: account!.address })) < gas * fee.maxFeePerGas + KEEP) throw new Error("the deployer is low on HYPE: top it up and run this again");
  const hash = await wallet!.writeContract({ address: pricing, abi: P, functionName: fn, args: args as never, gas, chain, ...fee });
  const r = await pub.waitForTransactionReceipt({ hash, timeout: 600_000 });
  if (r.status !== "success") throw new Error(`${fn} reverted (${hash})`);
  return r;
}

const ex = !DRY && account ? new hl.ExchangeClient({ transport: new hl.HttpTransport({ isTestnet: net === "testnet" }), wallet: account }) : undefined;
if (ex) await ex.evmUserModify({ usingBigBlocks: true }); // a load is ~14M gas: big blocks only
const seeded: number[] = [];
try {
  for (const mk of markets) {
    if (ONLY && !ONLY.has(mk.id)) continue;
    const s = await readSeries(mk.id);
    const to = hourNow() - 1;
    const from = s.samples > 0 ? s.lastHour + 1 : to - HOURS + 1;
    if (from > to) {
      seeded.push(mk.id);
      continue;
    }
    // Loaded by an earlier run: the seal below brings it up to the hour, on fast blocks.
    if (SEAL && !DRY && s.samples >= WARMUP) {
      seeded.push(mk.id);
      continue;
    }
    const { first, pxs } = await hours(mk, from, to, s.samples > 0 ? s.lastPx : undefined);
    const total = s.samples + pxs.length;
    // the units against the live oracle: a slip here would stop the seal anyway; stop it here first
    const live = Number(await oracle(mk.readId));
    const tail = Number(pxs.at(-1) ?? s.lastPx);
    const off = live > 0 ? Math.abs(tail / live - 1) : 1;
    const line = `${String(mk.id).padStart(2)} ${mk.coin.padEnd(14)} hours ${String(pxs.length).padStart(4)} from ${new Date(first * 3_600_000).toISOString().slice(0, 13)} total ${total} off-oracle ${(off * 100).toFixed(2)}%`;
    if (off > 0.03) {
      console.log(`${line}  SKIP: the candles do not match the oracle`);
      continue;
    }
    if (s.samples === 0 && total < WARMUP) {
      console.log(`${line}  SKIP: under ${WARMUP} hours, it warms up from records`);
      continue;
    }
    if (pxs.length === 0) {
      seeded.push(mk.id);
      continue;
    }
    if (DRY) {
      console.log(`${line}  ok (dry)`);
      seeded.push(mk.id);
      continue;
    }
    for (let i = 0; i < pxs.length; i += HOURS) {
      const r = await send("seed", [mk.id, first + i, pxs.slice(i, i + HOURS)]);
      console.log(`${line}  seeded (gas ${r.gasUsed})`);
    }
    seeded.push(mk.id);
  }
  if (SEAL && !DRY) {
    // The top-ups are small: back to fast blocks for them (big blocks come once a minute).
    if (ex) await ex.evmUserModify({ usingBigBlocks: false });
    // every seeded market carried up to the last full hour, then sealed at once
    for (const id of seeded) {
      const s = await readSeries(id);
      const to = hourNow() - 1;
      if (s.lastHour >= to) continue;
      const mk = markets.find((m) => m.id === id)!;
      const { first, pxs } = await hours(mk, s.lastHour + 1, to, s.lastPx);
      await send("seed", [id, first, pxs]);
    }
    // PricingV3 seals every market it loaded by itself; V2 takes the list.
    const v3 = await pub.readContract({ address: pricing, abi: P, functionName: "seededMarkets" }).then(() => true, () => false);
    const r = await send("seal", v3 ? [] : [seeded]);
    console.log(`sealed with ${seeded.length} markets (gas ${r.gasUsed}); the deployer holds nothing over pricing now`);
    const e = BigInt(Math.floor(Date.now() / 1000) + 7 * 86_400);
    for (const id of seeded.slice(0, 3)) console.log(`  vol ${markets[id]!.coin} 7d: ${(Number(await pub.readContract({ address: pricing, abi: P, functionName: "volFor", args: [id, e] })) / 1e16).toFixed(1)}%`);
  }
} finally {
  if (ex) await ex.evmUserModify({ usingBigBlocks: false });
}
console.log(`seeded or ready: ${seeded.join(",")}`);
