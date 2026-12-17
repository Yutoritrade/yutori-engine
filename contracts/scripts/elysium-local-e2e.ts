// The Elysium book end to end on a local copy of Elysium: the real PoolManager and pools, the real
// pricing (seeded from data/ely-seed.json and sealed), and the engine's own keeper
// (src/engine/elysiumBook.ts) driving the feed, the hedges and the closes, as the engine will.
// The trader's side follows the site's (web/src/views/terminal/elysium.tsx): preview, approve,
// open with the first hedge step in the same transaction, then close or wait for expiry, withdraw.
//
//   npx tsx ../scripts/ely-seed.ts      (fresh seed first: the seal wants it within 2 hours)
//   npx hardhat run scripts/elysium-local-e2e.ts
//
// Nothing is sent anywhere. Prints ok/FAIL per check and USDC in and out.

import { readFileSync } from "node:fs";
import { network } from "hardhat";
import { custom, maxUint256, parseAbi, parseEther, type Address } from "viem";

import { elysiumChain, ElysiumBookKeeper } from "../../src/engine/elysiumBook.ts";

const PM = "0xe2e105d3f7209a9da11f83ccf3e7398a753823f1" as Address;
const USDC = "0xb47c4c8f73f009cc0c0d3f92b388d13e293f0b65" as Address;
const WHYPE = "0xba876237b0f021a6c6d852d6c26e107997cc5e81" as Address;
const KNTQ = "0xe45a355d9e9cad2ad85f2d03e3ee3102a036acf0" as Address;
const MONTRA = "0x063f7cc5339f92a5fd7baf3d22233044fda1f327" as Address;
const YTR = "0x5ebd8efb0ff0387702365ec0baccda20621f54eb" as Address;
const NATIVE = "0x0000000000000000000000000000000000000000" as Address;
const DYN = 8388608;
// Hardhat's well-known test account #2: the keeper's key here (public, test only).
const KEEPER_KEY = "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a" as const;

const key = (currency0: Address, currency1: Address, fee: number, tickSpacing: number, hooks: Address) => ({ currency0, currency1, fee, tickSpacing, hooks });
const KNTQ_WHYPE = key(WHYPE, KNTQ, DYN, 50, "0xd47020285b80bb3f4a4bcbdf4f4d2891ba24bde3");
const WHYPE_USDC = key(USDC, WHYPE, DYN, 10, "0xba9d1f542e82289aa658049aaa8c575340d43de3");
const MONTRA_WHYPE = key(MONTRA, WHYPE, DYN, 100, "0xa2fdd3e86cf9cd9d17d22a5a28a4ef1e4ff87de3");
const YTR_HYPE = key(NATIVE, YTR, DYN, 200, "0x6b1216a40b65c83e9c9e18a562c446697b8cf8ec");
const HYPE_USDC = key(NATIVE, USDC, 3000, 60, NATIVE);

/** The launch listing: route, size limit, cap (USD notional), slippage, largest single hedge trade. */
const MARKETS = [
  { id: 1, sym: "KNTQ", token: KNTQ, hops: [{ key: KNTQ_WHYPE, zeroForOne: false }, { key: WHYPE_USDC, zeroForOne: false }], sizeX: 10, cap: 50_000, slip: 100, maxTrade: 5_000 },
  { id: 2, sym: "MONTRA", token: MONTRA, hops: [{ key: MONTRA_WHYPE, zeroForOne: true }, { key: WHYPE_USDC, zeroForOne: false }], sizeX: 6, cap: 25_000, slip: 250, maxTrade: 2_000 },
  { id: 3, sym: "YTR", token: YTR, hops: [{ key: YTR_HYPE, zeroForOne: false }, { key: HYPE_USDC, zeroForOne: true }], sizeX: 4, cap: 3_000, slip: 250, maxTrade: 300 },
];

const ok = (cond: boolean, what: string) => {
  console.log(`${cond ? "ok  " : "FAIL"} ${what}`);
  if (!cond) process.exitCode = 1;
};
const usd = (x: bigint) => Number(x) / 1e6;
const wad = (x: bigint) => Number(x) / 1e18;
const short = (e: unknown) => (e as Error).message.match(/Error: \w+(\([^)]*\))?/)?.[0] ?? (e as Error).message.split("\n")[0]!.slice(0, 200);

// STAND=1: against a running `npx hardhat node --network elysiumFork` (localhost), set up the book
// and keep the keeper running, for the site to use (web/.env.local NEXT_PUBLIC_ELY_*).
const STAND = !!process.env.STAND;
const conn = await network.create(STAND ? "localhost" : "elysiumFork");
const { viem, networkHelpers } = conn;
const { time } = networkHelpers;
const pub = await viem.getPublicClient();
const [me, trader] = await viem.getWalletClients();
const erc = parseAbi(["function balanceOf(address) view returns (uint256)", "function transfer(address,uint256) returns (bool)", "function approve(address,uint256) returns (bool)", "function allowance(address,address) view returns (uint256)"]);
const usdcOf = (a: Address) => pub.readContract({ address: USDC, abi: erc, functionName: "balanceOf", args: [a] });

await networkHelpers.mine();
await networkHelpers.impersonateAccount(PM);
await networkHelpers.setBalance(PM, parseEther("10"));
const pmWallet = await viem.getWalletClient(PM);
await pmWallet.writeContract({ address: USDC, abi: erc, functionName: "transfer", args: [trader.account.address, 5_000_000_000n], chain: null });
const traderStart = await usdcOf(trader.account.address);

// ── deploy, as the mainnet script will ───────────────────────────────────────
const feed = await viem.deployContract("PoolFeed", [PM, USDC, me.account.address]);
for (const m of MARKETS) await feed.write.addRoute([m.id, m.token, m.hops]);
const pricing = await viem.deployContract("ElyPricing", [feed.address, 11n * 10n ** 17n, me.account.address]);
const hedge = await viem.deployContract("HedgeV1", []);
const book = await viem.deployContract("ElyBook", [USDC, PM, feed.address, me.account.address, me.account.address, me.account.address]);
await book.write.setModule([pricing.address, 1, true]);
await book.write.setModule([hedge.address, 2, true]);
for (const m of MARKETS) await book.write.setMarket([m.id, m.sizeX, true, BigInt(m.cap) * 1_000_000n, m.slip, BigInt(m.maxTrade) * 1_000_000n]);

// ── the engine's keeper, on this node ────────────────────────────────────────
const logs: string[] = [];
const alerts: string[] = [];
const chain = elysiumChain(99901, KEEPER_KEY, { book: book.address, feed: feed.address, pricing: pricing.address }, "http://fork.local", custom(conn.provider));
const keeper = new ElysiumBookKeeper({ chain, log: (l) => logs.push(l), alert: (_l, t) => alerts.push(t) });
let sends = 0;
const send0 = chain.send.bind(chain);
chain.send = async (fn, args) => {
  const r = await send0(fn, args);
  if (r.ok) sends++;
  return r;
};
/** `n` keeper passes, a minute apart, as the engine runs them (every 5 s; one a minute is enough here). */
const run = async (n: number, step = 60) => {
  for (let i = 0; i < n; i++) {
    await keeper.tick(Date.now());
    await time.increase(step);
  }
};

await run(16);
for (const m of MARKETS) {
  const px = await feed.read.price([m.id]).catch(() => 0n);
  ok(px > 0n, `${m.sym}: the keeper's samples give a median, $${wad(px).toPrecision(5)}`);
}

// ── seed and seal the pricing ────────────────────────────────────────────────
const seed = JSON.parse(readFileSync(new URL("../../data/ely-seed.json", import.meta.url), "utf8")) as Record<string, { fromHour: number; pxs: string[] }>;
for (const m of MARKETS) {
  const s = seed[m.id]!;
  for (let i = 0; i < s.pxs.length; i += 120) await pricing.write.seed([m.id, s.fromHour + i, s.pxs.slice(i, i + 120).map(BigInt)]);
}
try {
  await pricing.write.seal();
  ok(true, "pricing seeded and sealed against the live median");
} catch (e) {
  ok(false, `seal: ${short(e)} (re-run scripts/ely-seed.ts: the seed must end within 2 hours)`);
  process.exit(1);
}

if (STAND) {
  const stand = { NEXT_PUBLIC_ELY_BOOK: book.address, NEXT_PUBLIC_ELY_PRICING: pricing.address, NEXT_PUBLIC_ELY_HEDGE: hedge.address, NEXT_PUBLIC_ELY_FEED: feed.address, NEXT_PUBLIC_ELY_CHAIN_ID: "99901", NEXT_PUBLIC_ELY_RPC: "http://127.0.0.1:8545", NEXT_PUBLIC_ELY_MARKETS: MARKETS.map((m) => `${m.id}:${m.sym}`).join(",") };
  console.log("STAND READY");
  for (const [k, v] of Object.entries(stand)) console.log(`${k}=${v}`);
  // The engine's keeper, every 5 seconds, as in the trading pass.
  for (;;) {
    await keeper.tick(Date.now()).catch((e) => console.log(`keeper: ${short(e)}`));
    await new Promise((s) => setTimeout(s, 5_000));
  }
}

// ── the trader, as the site does it ──────────────────────────────────────────
const asTrader = await viem.getContractAt("ElyBook", book.address, { client: { wallet: trader } });
const opened: { id: bigint; sym: string; hedgeNow: boolean }[] = [];
for (const m of MARKETS) {
  const now = BigInt((await pub.getBlock()).timestamp);
  const base = { marketId: m.id, moneyness: parseEther("1"), expiry: now + 7n * 86400n + 600n, budget: 50_000_000n, pricing: pricing.address, hedge: hedge.address, minUnits: 0n, maxPay: maxUint256, hedgeNow: false };
  try {
    const [strike, units, vol, need, fee] = await book.read.preview([base]);
    const pay = need + fee;
    console.log(`     ${m.sym}: $50 7-day call at $${wad(strike).toPrecision(5)}, vol ${(wad(vol) * 100).toFixed(0)}%, size ${(wad(units) * wad(strike)).toFixed(0)} USD, deposit ${usd(pay).toFixed(2)}`);
    const maxPay = pay + pay / 100n;
    const allowed = await pub.readContract({ address: USDC, abi: erc, functionName: "allowance", args: [trader.account.address, book.address] });
    if (allowed < maxPay) {
      const h = await trader.writeContract({ address: USDC, abi: erc, functionName: "approve", args: [book.address, maxPay], chain: null });
      await pub.waitForTransactionReceipt({ hash: h });
    }
    const args = { ...base, minUnits: (units * 98n) / 100n, maxPay, hedgeNow: true };
    let hedgeNow = true;
    try {
      // As the site does: simulated from the trader's own address.
      await pub.simulateContract({ address: book.address, abi: book.abi, functionName: "open", args: [args], account: trader.account.address });
    } catch (e) {
      hedgeNow = false;
      console.log(`     ${m.sym}: an open with its first hedge step would revert (${(e as Error).message.split("\n").slice(0, 6).join(" / ")}): it opens alone`);
    }
    await asTrader.write.open([{ ...args, hedgeNow }]);
    const id = (await book.read.optionCount()) - 1n;
    const o = await book.read.option([id]);
    ok(o.status === 1, `${m.sym}: opened${hedgeNow ? `, ${((Number(o.held) / Number((o.units * 10n ** BigInt(await feed.read.decimalsOf([m.id]))) / 10n ** 18n)) * 100).toFixed(0)}% of its size bought in the same transaction` : " (the first hedge step left to the keeper)"}`);
    opened.push({ id, sym: m.sym, hedgeNow });
  } catch (e) {
    ok(false, `${m.sym}: open: ${short(e)}`);
  }
}

// ── the keeper hedges the rest ───────────────────────────────────────────────
const before = sends;
await run(10);
for (const o of opened) {
  const x = await book.read.option([o.id]);
  const left = await book.simulate.rebalance([o.id]).then((r) => r.result, () => "reverts");
  ok(x.held > 0n && left !== true, `${o.sym}: hedged; nothing more for the keeper to do now (${left === "reverts" ? "the pool still settling" : "within the band"})`);
}
console.log(`     the keeper sent ${sends - before} transactions over 10 minutes (feed samples and hedge steps)`);

// ── one closed early by its owner, the rest at expiry by the keeper ──────────
const first = opened[0];
if (first) {
  await asTrader.write.close([first.id]);
  const x = await book.read.option([first.id]);
  ok(x.status === 2 && x.early, `${first.sym}: closed early by its owner, result ${usd(x.result).toFixed(2)} USD`);
}
await time.increase(7 * 86400 + 900);
await run(5);
for (const o of opened.slice(1)) {
  const x = await book.read.option([o.id]);
  ok(x.status === 2, `${o.sym}: closed at expiry by the keeper, result ${usd(x.result).toFixed(2)} USD (the budget was 50)`);
}
for (const o of opened) {
  const x = await book.read.option([o.id]);
  if (x.status !== 2) continue;
  await asTrader.write.withdraw([o.id, trader.account.address]);
}
const traderEnd = await usdcOf(trader.account.address);
const treasury = await usdcOf(me.account.address);
console.log(`     trader: ${usd(traderStart).toFixed(2)} USDC in, ${usd(traderEnd).toFixed(2)} after (${usd(traderEnd - traderStart).toFixed(2)}); fees to the treasury ${usd(treasury).toFixed(2)}`);
ok(traderStart - traderEnd <= BigInt(opened.length) * 51_000_000n, "the trader lost no more than the budgets and fees");
ok((await usdcOf(book.address)) === 0n, "the book holds no USDC once all is paid out");
ok(alerts.length === 0, `no keeper alerts${alerts.length ? `: ${alerts.join(" | ")}` : ""}`);
if (logs.length) console.log(`     keeper log:\n       ${logs.slice(-8).join("\n       ")}`);
