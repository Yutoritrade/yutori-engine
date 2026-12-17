// Deploys the Elysium book: calls on KNTQ, MONTRA and YTR, hedged in the token, paid in USDC.
//
//   PoolFeed (routes over the Uniswap V4 pools) → ElyPricing (seeded from data/ely-seed.json,
//   sealed against the live median) → HedgeV1 → ElyBook (fees to the Safe, the Safe as guardian).
//
// Steps, each skipped when deployments/<chainId>-elybook.json already has it (a run can be resumed):
//   1. deploy and wire everything, markets listed but closed;
//   2. warm the feed: a sample a minute for 16 minutes (its median needs 15 spanning 14);
//   3. seed the pricing and seal it (the seed must end within 2 hours: run scripts/ely-seed.ts first);
//   4. open the markets.
// The deployer stays the book's and the feed's owner until the Safe accepts them (printed at the end).
//
//   npx tsx ../scripts/ely-seed.ts
//   DEPLOYER_PRIVATE_KEY=… npx hardhat run scripts/deploy-elysium-book.ts --network elysium
//   npx hardhat run scripts/deploy-elysium-book.ts --network elysiumFork   (a rehearsal: time is moved, nothing sent)

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { network } from "hardhat";
import { formatEther, type Address } from "viem";

const PM = "0xe2e105d3f7209a9da11f83ccf3e7398a753823f1" as Address;
const USDC = "0xb47c4c8f73f009cc0c0d3f92b388d13e293f0b65" as Address;
const WHYPE = "0xba876237b0f021a6c6d852d6c26e107997cc5e81" as Address;
const KNTQ = "0xe45a355d9e9cad2ad85f2d03e3ee3102a036acf0" as Address;
const MONTRA = "0x063f7cc5339f92a5fd7baf3d22233044fda1f327" as Address;
const YTR = "0x5ebd8efb0ff0387702365ec0baccda20621f54eb" as Address;
const NATIVE = "0x0000000000000000000000000000000000000000" as Address;
/** The Safe on Elysium: the fees go there, and it may pause or stop a market at once. */
const SAFE = "0xb67Cc777265C7400f1f490d6733F781921fc0a00" as Address;
const DYN = 8388608;
const MARKUP = 11n * 10n ** 17n;

const key = (currency0: Address, currency1: Address, fee: number, tickSpacing: number, hooks: Address) => ({ currency0, currency1, fee, tickSpacing, hooks });
const KNTQ_WHYPE = key(WHYPE, KNTQ, DYN, 50, "0xd47020285b80bb3f4a4bcbdf4f4d2891ba24bde3");
const WHYPE_USDC = key(USDC, WHYPE, DYN, 10, "0xba9d1f542e82289aa658049aaa8c575340d43de3");
const MONTRA_WHYPE = key(MONTRA, WHYPE, DYN, 100, "0xa2fdd3e86cf9cd9d17d22a5a28a4ef1e4ff87de3");
const YTR_HYPE = key(NATIVE, YTR, DYN, 200, "0x6b1216a40b65c83e9c9e18a562c446697b8cf8ec");
const HYPE_USDC = key(NATIVE, USDC, 3000, 60, NATIVE);

/** Route, size limit, cap (USD notional open at once), slippage (bps), largest single hedge trade (USD). */
const MARKETS = [
  { id: 1, sym: "KNTQ", token: KNTQ, hops: [{ key: KNTQ_WHYPE, zeroForOne: false }, { key: WHYPE_USDC, zeroForOne: false }], sizeX: 10, cap: 50_000, slip: 100, maxTrade: 5_000 },
  { id: 2, sym: "MONTRA", token: MONTRA, hops: [{ key: MONTRA_WHYPE, zeroForOne: true }, { key: WHYPE_USDC, zeroForOne: false }], sizeX: 6, cap: 25_000, slip: 250, maxTrade: 2_000 },
  { id: 3, sym: "YTR", token: YTR, hops: [{ key: YTR_HYPE, zeroForOne: false }, { key: HYPE_USDC, zeroForOne: true }], sizeX: 4, cap: 3_000, slip: 250, maxTrade: 300 },
];

const conn = await network.create();
const { viem } = conn;
const pub = await viem.getPublicClient();
const [deployer] = await viem.getWalletClients();
const chainId = await pub.getChainId();
const fork = conn.networkName !== "elysium";
if (chainId !== 99901) throw new Error(`chain ${chainId}: this is for Elysium (99901)`);
if (fork) await conn.networkHelpers.mine();

const file = `deployments/${chainId}-elybook${fork ? "-fork" : ""}.json`;
type State = { chainId: number; deployer: Address; safe: Address; feed?: Address; pricing?: Address; hedge?: Address; book?: Address; warmedAt?: string; sealedAt?: string; openedAt?: string; markets: typeof MARKETS };
const st: State = fork || !existsSync(file) ? { chainId, deployer: deployer.account.address, safe: SAFE, markets: MARKETS } : JSON.parse(readFileSync(file, "utf8"));
const save = () => writeFileSync(file, JSON.stringify(st, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2));
const mined = async (p: Promise<`0x${string}`>, what: string) => {
  const r = await pub.waitForTransactionReceipt({ hash: await p });
  if (r.status !== "success") throw new Error(`${what}: reverted (${r.transactionHash})`);
  console.log(`  ${what}`);
};

console.log(`${fork ? "REHEARSAL on a fork" : "Elysium mainnet"}; deployer ${deployer.account.address}, ${formatEther(await pub.getBalance({ address: deployer.account.address }))} HYPE`);

// 1. deploy and wire
if (!st.book) {
  const feed = await viem.deployContract("PoolFeed", [PM, USDC, deployer.account.address]);
  st.feed = feed.address;
  save();
  for (const m of MARKETS) await mined(feed.write.addRoute([m.id, m.token, m.hops]), `route ${m.sym}`);
  const pricing = await viem.deployContract("ElyPricing", [feed.address, MARKUP, deployer.account.address]);
  st.pricing = pricing.address;
  const hedge = await viem.deployContract("HedgeV1", []);
  st.hedge = hedge.address;
  const book = await viem.deployContract("ElyBook", [USDC, PM, feed.address, SAFE, deployer.account.address, SAFE]);
  st.book = book.address;
  save();
  await mined(book.write.setModule([pricing.address, 1, true]), "pricing module");
  await mined(book.write.setModule([hedge.address, 2, true]), "hedge module");
  for (const m of MARKETS) await mined(book.write.setMarket([m.id, m.sizeX, false, BigInt(m.cap) * 1_000_000n, m.slip, BigInt(m.maxTrade) * 1_000_000n]), `market ${m.sym} listed (closed)`);
  console.log(`deployed: feed ${st.feed}, pricing ${st.pricing}, hedge ${st.hedge}, book ${st.book}`);
}
const feed = await viem.getContractAt("PoolFeed", st.feed!);
const pricing = await viem.getContractAt("ElyPricing", st.pricing!);
const book = await viem.getContractAt("ElyBook", st.book!);
const ids = MARKETS.map((m) => m.id);

// 2. warm the feed
if (!st.warmedAt) {
  console.log("warming the feed: a sample a minute, 16 minutes");
  for (let i = 0; i < 16; i++) {
    await mined(feed.write.poke([ids]), `sample ${i + 1}/16`);
    if (fork) await conn.networkHelpers.time.increase(61);
    else await new Promise((s) => setTimeout(s, 61_000));
  }
  for (const m of MARKETS) console.log(`  ${m.sym}: median $${(Number(await feed.read.price([m.id])) / 1e18).toPrecision(5)}`);
  st.warmedAt = new Date().toISOString();
  save();
}

// 3. seed and seal (the feed must still be fresh: one more sample first)
if (!st.sealedAt) {
  await mined(feed.write.poke([ids]), "fresh sample");
  const seed = JSON.parse(readFileSync(new URL("../../data/ely-seed.json", import.meta.url), "utf8")) as Record<string, { fromHour: number; pxs: string[] }>;
  for (const m of MARKETS) {
    const s = seed[m.id]!;
    const [, lastHour] = await pricing.read.series([m.id]);
    const from = lastHour === 0 ? 0 : lastHour - s.fromHour + 1; // resumed: carry on where it stopped
    for (let i = from; i < s.pxs.length; i += 120) await mined(pricing.write.seed([m.id, s.fromHour + i, s.pxs.slice(i, i + 120).map(BigInt)]), `${m.sym} seed ${i}-${Math.min(i + 120, s.pxs.length)}/${s.pxs.length}`);
  }
  await mined(pricing.write.seal(), "pricing sealed against the live median");
  st.sealedAt = new Date().toISOString();
  save();
}

// 4. open the markets (only if each one quotes)
if (!st.openedAt) {
  const now = BigInt((await pub.getBlock()).timestamp);
  for (const m of MARKETS) {
    const vol = await pricing.read.volFor([m.id, now + 7n * 86400n]);
    console.log(`  ${m.sym}: 7-day vol ${(Number(vol) / 1e16).toFixed(0)}%`);
    await mined(book.write.setMarket([m.id, m.sizeX, true, BigInt(m.cap) * 1_000_000n, m.slip, BigInt(m.maxTrade) * 1_000_000n]), `market ${m.sym} open`);
  }
  st.openedAt = new Date().toISOString();
  save();
}

// Checks
const ok = (c: boolean, what: string) => {
  console.log(`${c ? "ok  " : "FAIL"} ${what}`);
  if (!c) process.exitCode = 1;
};
ok((await book.read.treasury()).toLowerCase() === SAFE.toLowerCase(), "fees go to the Safe");
ok((await book.read.guardian()).toLowerCase() === SAFE.toLowerCase(), "the Safe is the guardian");
ok(await pricing.read.isSealed(), "pricing sealed");
ok(!(await book.read.paused()), "book not paused");
for (const m of MARKETS) ok((await book.read.markets([m.id]))[1], `${m.sym} open`);

console.log(`
web (Railway, service web):
  NEXT_PUBLIC_ELY_BOOK=${st.book}
  NEXT_PUBLIC_ELY_PRICING=${st.pricing}
  NEXT_PUBLIC_ELY_HEDGE=${st.hedge}
  NEXT_PUBLIC_ELY_FEED=${st.feed}
  NEXT_PUBLIC_ELY_MARKETS=${MARKETS.map((m) => `${m.id}:${m.sym}`).join(",")}
engine (Railway, service engine):
  ELY_BOOK=${st.book}
  ELY_FEED=${st.feed}
  ELY_PRICING=${st.pricing}
  ELYSIUM_KEEPER_KEY=<a new key, funded with ~0.2 HYPE on Elysium>
then, from the Safe: book.acceptOwnership() and feed.acceptOwnership() once the deployer offers them
(transferOwnership to ${SAFE}), after the first trades.
wrote ${file}`);
