// Rehearses the Elysium book on a local copy of Elysium: the real PoolManager and the live pools of
// KNTQ, MONTRA and YTR, their hooks and dynamic fees included. Nothing is sent anywhere.
//
//   npx hardhat run scripts/rehearse-elysium-book.ts
//
// For each route: the feed's price against the pools, an option opened, hedged with real swaps and
// closed (what each trade gave against the median), and a big trade pushing the pools: the feed's
// median must not follow it at once, and the book must neither open nor trade while the spot is off.

import { network } from "hardhat";
import { parseAbi, parseEther, type Address } from "viem";

const PM = "0xe2e105d3f7209a9da11f83ccf3e7398a753823f1" as Address;
const USDC = "0xb47c4c8f73f009cc0c0d3f92b388d13e293f0b65" as Address;
const WHYPE = "0xba876237b0f021a6c6d852d6c26e107997cc5e81" as Address;
const KNTQ = "0xe45a355d9e9cad2ad85f2d03e3ee3102a036acf0" as Address;
const MONTRA = "0x063f7cc5339f92a5fd7baf3d22233044fda1f327" as Address;
const YTR = "0x5ebd8efb0ff0387702365ec0baccda20621f54eb" as Address;
const NATIVE = "0x0000000000000000000000000000000000000000" as Address;
const DYN = 8388608;

const key = (currency0: Address, currency1: Address, fee: number, tickSpacing: number, hooks: Address) => ({ currency0, currency1, fee, tickSpacing, hooks });
// The pools (ids checked against their Initialize events on chain).
const KNTQ_WHYPE = key(WHYPE, KNTQ, DYN, 50, "0xd47020285b80bb3f4a4bcbdf4f4d2891ba24bde3");
const WHYPE_USDC = key(USDC, WHYPE, DYN, 10, "0xba9d1f542e82289aa658049aaa8c575340d43de3");
const MONTRA_WHYPE = key(MONTRA, WHYPE, DYN, 100, "0xa2fdd3e86cf9cd9d17d22a5a28a4ef1e4ff87de3");
const MONTRA_KNTQ = key(MONTRA, KNTQ, DYN, 200, "0x6b1216a40b65c83e9c9e18a562c446697b8cf8ec");
const YTR_HYPE = key(NATIVE, YTR, DYN, 200, "0x6b1216a40b65c83e9c9e18a562c446697b8cf8ec");
const HYPE_USDC = key(NATIVE, USDC, 3000, 60, NATIVE);

const ROUTES: { id: number; name: string; token: Address; hops: { key: ReturnType<typeof key>; zeroForOne: boolean }[] }[] = [
  { id: 1, name: "KNTQ via WHYPE", token: KNTQ, hops: [{ key: KNTQ_WHYPE, zeroForOne: false }, { key: WHYPE_USDC, zeroForOne: false }] },
  { id: 2, name: "MONTRA via WHYPE", token: MONTRA, hops: [{ key: MONTRA_WHYPE, zeroForOne: true }, { key: WHYPE_USDC, zeroForOne: false }] },
  { id: 12, name: "MONTRA via KNTQ", token: MONTRA, hops: [{ key: MONTRA_KNTQ, zeroForOne: true }, { key: KNTQ_WHYPE, zeroForOne: false }, { key: WHYPE_USDC, zeroForOne: false }] },
  { id: 3, name: "YTR via HYPE", token: YTR, hops: [{ key: YTR_HYPE, zeroForOne: false }, { key: HYPE_USDC, zeroForOne: true }] },
];

const ok = (cond: boolean, what: string) => {
  console.log(`${cond ? "ok  " : "FAIL"} ${what}`);
  if (!cond) process.exitCode = 1;
};
const usd = (x: bigint) => Number(x) / 1e6;
const wad = (x: bigint) => Number(x) / 1e18;

const { viem, networkHelpers } = await network.create("elysiumFork");
const { time } = networkHelpers;
const pub = await viem.getPublicClient();
const [me, trader] = await viem.getWalletClients();
const erc = parseAbi(["function balanceOf(address) view returns (uint256)", "function transfer(address,uint256) returns (bool)", "function approve(address,uint256) returns (bool)"]);

// Reads at the fork block itself fail (no hardfork history for chain 99901): start one block on.
await networkHelpers.mine();

// USDC for the trader and the pusher, from the PoolManager's own balance (a copy only).
await networkHelpers.impersonateAccount(PM);
await networkHelpers.setBalance(PM, parseEther("10"));
const pmWallet = await viem.getWalletClient(PM);
const pmUsdc = await pub.readContract({ address: USDC, abi: erc, functionName: "balanceOf", args: [PM] });
console.log(`     PoolManager holds ${usd(pmUsdc).toFixed(0)} USDC`);
for (const w of [trader.account.address, me.account.address]) await pmWallet.writeContract({ address: USDC, abi: erc, functionName: "transfer", args: [w, 40_000_000_000n], chain: null });

const feed = await viem.deployContract("PoolFeed", [PM, USDC, me.account.address]);
for (const r of ROUTES) {
  try {
    await feed.write.addRoute([r.id, r.token, r.hops]);
    ok(true, `route ${r.name} added`);
  } catch (e) {
    ok(false, `route ${r.name}: ${(e as Error).message.split("\n")[0]}`);
  }
}
const ids = ROUTES.map((r) => r.id);
const warm = async (n = 15) => {
  for (let i = 0; i < n; i++) {
    await feed.write.poke([ids]);
    await time.increase(60);
  }
};
await warm();
for (const r of ROUTES) console.log(`     ${r.name}: $${wad(await feed.read.price([r.id])).toPrecision(5)} (spot $${wad(await feed.read.spot([r.id])).toPrecision(5)})`);

const pricing = await viem.deployContract("FixedVolPricing", [parseEther("2")]);
const hedge = await viem.deployContract("HedgeV1", []);
const book = await viem.deployContract("ElyBook", [USDC, PM, feed.address, me.account.address, me.account.address, me.account.address]);
await book.write.setModule([pricing.address, 1, true]);
await book.write.setModule([hedge.address, 2, true]);
// KNTQ's pools take about 0.4%; the launchpad pools 1.2-1.4%.
// YTR's pool is about $86K: it gets small budgets only (at the fixed vol 2 here, $150 is about $1.3K of notional).
// One hedge trade at most $5K, YTR's $300 (its pool takes about 2% at that size).
for (const r of ROUTES) await book.write.setMarket([r.id, 25, true, 1_000_000_000_000n, r.token === KNTQ ? 100 : 250, r.token === YTR ? 300_000_000n : 5_000_000_000n]);
const asTrader = await viem.getContractAt("ElyBook", book.address, { client: { wallet: trader } });
await trader.writeContract({ address: USDC, abi: erc, functionName: "approve", args: [book.address, 2n ** 255n], chain: null });

const swapper = await viem.deployContract("RouteSwapper", [PM, feed.address]);
await me.writeContract({ address: USDC, abi: erc, functionName: "approve", args: [swapper.address, 2n ** 255n], chain: null });

for (const r of ROUTES) {
  console.log(`\n── ${r.name}`);
  for (const budget of r.token === YTR ? [50_000_000n, 150_000_000n] : [50_000_000n, 500_000_000n]) {
    const now = BigInt((await pub.getBlock()).timestamp);
    const args = { marketId: r.id, moneyness: parseEther("1"), expiry: now + 7n * 86400n, budget, pricing: pricing.address, hedge: hedge.address, minUnits: 0n, maxPay: 10n ** 12n, hedgeNow: true };
    try {
      await asTrader.write.open([args]);
    } catch (e) {
      ok(false, `open $${usd(budget)}: ${(e as Error).message.split("\n").find((l) => l.includes("Error")) ?? (e as Error).message.slice(0, 200)}`);
      continue;
    }
    const id = (await book.read.optionCount()) - 1n;
    const o0 = await book.read.option([id]);
    const px = await feed.read.price([r.id]);
    try {
      // The open took the first step (hedgeNow); a market with a small largest trade takes the rest
      // in steps, as the keeper would.
      let steps = 1;
      try {
        while (steps < 12 && (await book.simulate.rebalance([id])).result) {
          await book.write.rebalance([id]);
          steps++;
        }
      } catch (e) {
        const oo = await book.read.option([id]);
        const sp = await feed.read.spot([r.id]);
        console.log(`     step ${steps + 1} refused (${(e as Error).message.match(/Error: \w+/)?.[0]}); spot ${((wad(sp) / wad(px) - 1) * 100).toFixed(2)}% over the median; held ${(Number(oo.held) / Number(oo.units) * 100).toFixed(0)}% of its size`);
      }
      if (steps > 1) console.log(`     the hedge went in ${steps} steps`);
      const o = await book.read.option([id]);
      const spent = o0.deposit - o.cash;
      const worth = usd(spent) / wad(px); // tokens the USDC was worth at the median
      const got = Number(o.held) / 1e18;
      ok(o.held > 0n, `$${usd(budget)} option: hedge bought ${got.toPrecision(5)} for $${usd(spent).toFixed(2)}: ${((1 - got / worth) * 100).toFixed(2)}% under the median`);
      const c = await asTrader.write.close([id]);
      await pub.waitForTransactionReceipt({ hash: c });
      const oc = await book.read.option([id]);
      ok(oc.status === 2, `closed early: round trip cost $${(-usd(oc.result)).toFixed(2)} on $${usd(spent).toFixed(2)} traded (${((-usd(oc.result) / usd(spent)) * 100).toFixed(2)}%)`);
      await asTrader.write.withdraw([id, trader.account.address]);
    } catch (e) {
      ok(false, `hedge or close: ${(e as Error).message.split("\n").slice(0, 3).join(" | ").slice(0, 400)}`);
      // Still close it, so the final balance check stays meaningful.
      try {
        if ((await book.read.option([id])).status === 1) await asTrader.write.close([id]);
        await asTrader.write.withdraw([id, trader.account.address]);
      } catch {}
    }
  }

  // A push: buy the token with a lot of USDC in one go.
  const before = await feed.read.price([r.id]);
  const push = r.token === YTR ? 3_000_000_000n : 30_000_000_000n;
  try {
    await swapper.write.swap([r.id, true, push]);
    const spot = await feed.read.spot([r.id]);
    console.log(`     a $${usd(push)} buy moved the spot ${((wad(spot) / wad(before) - 1) * 100).toFixed(1)}%`);
    await feed.write.poke([ids]);
    const after = await feed.read.price([r.id]);
    ok(after === before, "the median did not follow it");
    ok(!(await feed.read.spotNear([r.id, after])) || wad(spot) / wad(before) < 1.02, "the spot is off the median: the book will not trade");
    const now = BigInt((await pub.getBlock()).timestamp);
    const args = { marketId: r.id, moneyness: parseEther("1"), expiry: now + 7n * 86400n, budget: 50_000_000n, pricing: pricing.address, hedge: hedge.address, minUnits: 0n, maxPay: 10n ** 12n, hedgeNow: false };
    if (wad(spot) / wad(before) >= 1.02) {
      let refused = false;
      try {
        await asTrader.simulate.open([args]);
      } catch {
        refused = true;
      }
      ok(refused, "an open is refused while the spot is off");
    }
    // Sell it back, so the next route starts from where it was.
    const bal = await pub.readContract({ address: r.token, abi: erc, functionName: "balanceOf", args: [me.account.address] });
    await me.writeContract({ address: r.token, abi: erc, functionName: "approve", args: [swapper.address, bal], chain: null });
    await swapper.write.swap([r.id, false, bal]);
  } catch (e) {
    ok(false, `push: ${(e as Error).message.split("\n").slice(0, 3).join(" | ").slice(0, 300)}`);
  }
  await warm();
}

ok((await pub.readContract({ address: USDC, abi: erc, functionName: "balanceOf", args: [book.address] })) === 0n, "the book holds no USDC once everything is paid out");
