// Which of the engine's markets the on-chain core can list, checked against Hyperliquid itself the
// way the core checks them (BookOps.checkMarket), and the Market each would get. With LIST=1 and an
// owner key it lists the ones that pass and are not on the book yet.
//
//   NETWORK=testnet|mainnet [BOOK=0x… LIST=1 OWNER_KEY_FILE=…] npx tsx scripts/onchain-markets.ts
//
// LIKE=0x… names the book before this one: its markets come first, under the same ids (the site reads
// both books by one list), and nothing is listed if one of them no longer passes.
//
// Reads only, unless LIST=1. The key is read from a file and never printed.

import { readFileSync } from "node:fs";
import { createPublicClient, createWalletClient, decodeAbiParameters, defineChain, encodeAbiParameters, http, parseAbi, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { MARKETS } from "../src/engine/symbols.js";

const net = process.env.NETWORK === "mainnet" ? "mainnet" : "testnet";
const API = net === "mainnet" ? "https://api.hyperliquid.xyz/info" : "https://api.hyperliquid-testnet.xyz/info";
const RPC = process.env.RPC ?? (net === "mainnet" ? "https://rpc.hyperliquid.xyz/evm" : "https://rpc.hyperliquid-testnet.xyz/evm");
const CHAIN = net === "mainnet" ? 999 : 998;
const chain = defineChain({ id: CHAIN, name: `hyperevm-${CHAIN}`, nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 }, rpcUrls: { default: { http: [RPC] } } });
const pub = createPublicClient({ chain, transport: http(RPC, { batch: { batchSize: 20 } }) });
const post = (b: unknown) => fetch(API, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(b) }).then((r) => r.json());

// The core's rules (BookOps.sol): MAX_SIZE_X, DEFAULT_LEVERAGE, LIQUIDATION_REACH.
const MAX_SIZE_X = 25;
/** HIP-3 markets stay within 10 budgets (BookOps.HIP3_MAX_SIZE_X): a deployer can move their price. */
const HIP3_MAX_SIZE_X = 10;
/** A price of fewer than five digits (BookOps.COARSE_PX, MIN_PX): up to 10 budgets, never covered. */
const COARSE_PX = 10_000n;
const MIN_PX = 1_000n;
const COARSE_MAX_SIZE_X = 10;
/** The only builder dexes listed: one whose deployer and oracle the team has looked at. */
const HIP3_DEXES = new Set((process.env.HIP3_DEXES ?? "xyz").split(",").map((d) => d.trim()).filter(Boolean));
const capFor = (maxLev: number) => {
  const lev = Math.min(maxLev, 20);
  return Math.min(MAX_SIZE_X, Math.floor(0.95 / (1 / lev - 1 / (2 * maxLev)) + 1e-9));
};
const precompile = async (addr: string, readId: number) =>
  pub.call({ to: addr as `0x${string}`, data: encodeAbiParameters([{ type: "uint32" }], [readId]) }).then((r) => r.data);
const assetInfo = async (readId: number) => {
  const data = await precompile("0x000000000000000000000000000000000000080a", readId);
  const [d] = decodeAbiParameters([{ type: "tuple", components: [{ type: "string" }, { type: "uint32" }, { type: "uint8" }, { type: "uint8" }, { type: "bool" }] }], data!);
  return { coin: d[0] as string, szDecimals: d[2] as number, maxLeverage: d[3] as number, onlyIsolated: d[4] as boolean };
};
const oracle = async (readId: number) => decodeAbiParameters([{ type: "uint64" }], (await precompile("0x0000000000000000000000000000000000000807", readId))!)[0];

const dexs = (await post({ type: "perpDexs" })) as ({ name: string } | null)[];
const metas = new Map<string, { universe: { name: string; isDelisted?: boolean }[] }>();
const metaFor = async (dex: string) => {
  if (!metas.has(dex)) metas.set(dex, await post(dex ? { type: "meta", dex } : { type: "meta" }));
  return metas.get(dex)!;
};

type Row = { symbol: string; ok: boolean; why?: string; market?: Record<string, unknown> };
const rows: Row[] = [];
for (const m of MARKETS) {
  const dexIdx = m.dex ? dexs.findIndex((d) => d?.name === m.dex) : 0;
  const meta = await metaFor(m.dex);
  const i = meta.universe.findIndex((u) => u.name === m.coin);
  if (i < 0 || dexIdx < 0) {
    rows.push({ symbol: m.symbol, ok: false, why: `not on ${net}` });
    continue;
  }
  if (m.dex && !HIP3_DEXES.has(m.dex)) {
    rows.push({ symbol: m.symbol, ok: false, why: `dex ${m.dex} not allowed (HIP3_DEXES)` });
    continue;
  }
  if (meta.universe[i]!.isDelisted) {
    rows.push({ symbol: m.symbol, ok: false, why: "delisted" });
    continue;
  }
  const readId = dexIdx * 10_000 + i;
  try {
    const info = await assetInfo(readId);
    const px = await oracle(readId);
    // The precompile's coin must be the one the meta named: an index off by one would list the wrong contract.
    const want = m.dex ? `${m.dex}:${m.coin}` : m.coin;
    const why = info.coin !== want && info.coin !== m.coin ? `the precompile reads ${info.coin}, not ${want}` : info.onlyIsolated ? "isolated margin only" : px < MIN_PX ? "price too coarse for slippage limits" : info.szDecimals > 6 ? "size decimals" : "";
    const coarse = px < COARSE_PX;
    const cap = Math.min(capFor(info.maxLeverage), dexIdx === 0 ? MAX_SIZE_X : HIP3_MAX_SIZE_X, coarse ? COARSE_MAX_SIZE_X : MAX_SIZE_X);
    const market = {
      orderAsset: dexIdx === 0 ? readId : 100_000 + readId,
      readId,
      dex: dexIdx,
      szDecimals: info.szDecimals,
      maxLeverage: info.maxLeverage,
      maxSizeX: cap,
      coverable: dexIdx === 0 && !coarse, // the pool covers main perps only, at a price fine enough
      live: true,
    };
    rows.push({ symbol: m.symbol, ok: !why, why: why || undefined, market });
  } catch (e) {
    rows.push({ symbol: m.symbol, ok: false, why: `read failed: ${(e as Error).message.split("\n")[0]}` });
  }
}

const ok = rows.filter((r) => r.ok);
const MARKET_ABI = parseAbi(["struct Market { uint32 orderAsset; uint32 readId; uint32 dex; uint8 szDecimals; uint8 maxLeverage; uint8 maxSizeX; bool coverable; bool live; }", "function market(uint256) view returns (Market)"]);
if (process.env.LIKE) {
  const before: number[] = [];
  for (let n = 0; n < 256; n++) {
    const m = await pub.readContract({ address: process.env.LIKE as `0x${string}`, abi: MARKET_ABI, functionName: "market", args: [BigInt(n)] }).catch(() => null);
    if (!m) break;
    before.push(m.readId);
  }
  const readOf = (r: Row) => (r.market as { readId: number }).readId;
  const gone = before.filter((id) => !ok.some((r) => readOf(r) === id));
  if (before.length === 0) throw new Error("LIKE: no market could be read from that book");
  if (gone.length) throw new Error(`LIKE: its markets with read ids ${gone.join(", ")} do not pass now: the ids would shift`);
  const rank = (r: Row) => (before.indexOf(readOf(r)) + before.length + 1) % (before.length + 1);
  ok.sort((a, b) => rank(a) - rank(b));
  console.log(`the first ${before.length} as on ${process.env.LIKE}; then ${ok.slice(before.length).map((r) => r.symbol).join(", ")}`);
  console.log(`site list: ${ok.map((r, i) => `${i}:${r.symbol}`).join(",")}\n`);
}
console.log(`${net}: ${ok.length} of ${rows.length} markets pass the core's checks\n`);
for (const r of rows) {
  const mk = r.market as { maxLeverage?: number; maxSizeX?: number; coverable?: boolean } | undefined;
  console.log(`${r.ok ? "✓" : "✗"} ${r.symbol.padEnd(9)} ${r.ok ? `cap ${String(mk!.maxSizeX).padStart(2)}× (lev ${mk!.maxLeverage})${mk!.coverable ? ", Hard Floor" : ""}` : r.why}`);
}

if (process.env.LIST === "1") {
  const book = process.env.BOOK as `0x${string}`;
  // The key from a file (OWNER_KEY_FILE) or the environment (OWNER_PRIVATE_KEY); never printed.
  const raw = (process.env.OWNER_PRIVATE_KEY ?? readFileSync(process.env.OWNER_KEY_FILE!, "utf8")).trim();
  const owner = privateKeyToAccount((raw.startsWith("0x") ? raw : `0x${raw}`) as Hex);
  const wal = createWalletClient({ chain, transport: http(RPC), account: owner });
  const BOOK = parseAbi([
    "struct Market { uint32 orderAsset; uint32 readId; uint32 dex; uint8 szDecimals; uint8 maxLeverage; uint8 maxSizeX; bool coverable; bool live; }",
    "function market(uint256) view returns (Market)",
    "function setMarket(uint256 marketId, Market m)",
  ]);
  const listed: number[] = [];
  let n = 0;
  for (; n < 256; n++) {
    const m = await pub.readContract({ address: book, abi: BOOK, functionName: "market", args: [BigInt(n)] }).catch(() => null);
    if (!m) break;
    listed.push(m.readId);
  }
  for (const r of ok) {
    const m = r.market as { readId: number };
    if (listed.includes(m.readId)) continue;
    // A fixed, roomy gas limit: the listing reads Hyperliquid's precompiles, which cost more when the
    // transaction runs than the estimate saw (a tight estimate leaves the read short: ReadFailed).
    const hash = await wal.writeContract({ address: book, abi: BOOK, functionName: "setMarket", args: [BigInt(n), r.market as never], gas: 1_000_000n });
    const rc = await pub.waitForTransactionReceipt({ hash });
    console.log(`listed ${r.symbol} as ${n}: ${rc.status}`);
    if (rc.status === "success") n++;
  }
}
