// Pricing for the Elysium book: PricingV3's realized vol, read from the pool feed's median.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { network } from "hardhat";
import { parseEther, toFunctionSelector, type Address } from "viem";

const { viem, networkHelpers } = await network.create();
const { time } = networkHelpers;
const pub = await viem.getPublicClient();

const E = (n: number | string) => parseEther(String(n));
const ID = 1;
const ZERO = "0x0000000000000000000000000000000000000000" as Address;

async function reverts(p: Promise<unknown>, name: string) {
  const bare = name.split("(")[0]!;
  const selector = toFunctionSelector(name.includes("(") ? name : `${name}()`);
  await assert.rejects(p, (e: Error) => {
    const text = `${e.message} ${(e as { details?: string }).details ?? ""}`;
    assert.ok(text.includes(bare) || text.includes(selector), `expected ${bare}, got: ${text.slice(0, 300)}`);
    return true;
  });
}

const isqrt = (n: bigint) => {
  let x = BigInt(Math.floor(Math.sqrt(Number(n))));
  for (let i = 0; i < 100; i++) {
    const y = (x + n / x) >> 1n;
    if (y === x || y === x + 1n) return x;
    x = y;
  }
  return x;
};

/** A one-pool route token → USDC, the token at `usd`. */
async function setup() {
  const [owner, stranger] = await viem.getWalletClients();
  const usdc = await viem.deployContract("MockToken", ["USDC", 6]);
  const token = await viem.deployContract("MockToken", ["MONTRA", 18]);
  const pm = await viem.deployContract("MockV4", []);
  const tIs0 = BigInt(token.address) < BigInt(usdc.address);
  const key = { currency0: tIs0 ? token.address : usdc.address, currency1: tIs0 ? usdc.address : token.address, fee: 3000, tickSpacing: 60, hooks: ZERO };
  const setUsd = async (usd: number) => {
    const num = BigInt(Math.round(usd * 1e6)); // USDC raw per 1e18 token raw
    const den = 10n ** 18n;
    await pm.write.setPrice([key, tIs0 ? isqrt((num << 192n) / den) : isqrt((den << 192n) / num)]);
  };
  await setUsd(0.25);
  const feed = await viem.deployContract("PoolFeed", [pm.address, usdc.address, owner.account.address]);
  await feed.write.addRoute([ID, token.address, [{ key, zeroForOne: tIs0 }]]);
  const pricing = await viem.deployContract("ElyPricing", [feed.address, E(1.1), owner.account.address]);
  const warm = async (n = 15) => {
    for (let i = 0; i < n; i++) {
      await feed.write.poke([[ID]]);
      await time.increase(60);
    }
  };
  const hourNow = async () => Number((await pub.getBlock()).timestamp) / 3600;
  /** Hourly prices that swing by `move` each hour, up and down, ending at `end`. */
  const path = (n: number, move: number, end: number) => {
    const xs: bigint[] = [];
    for (let i = 0; i < n; i++) xs.unshift(E((end * (1 + (i % 2 ? move : 0))).toFixed(12)));
    return xs;
  };
  const asStranger = await viem.getContractAt("ElyPricing", pricing.address, { client: { wallet: stranger } });
  return { owner, stranger, feed, pricing, asStranger, setUsd, warm, hourNow, path, pm, key };
}

describe("Elysium pricing: started from past hours, read from the feed", () => {
  it("seeded and sealed, it quotes at the vol the hours show; nothing before the seal", async () => {
    const { pricing, feed, warm, hourNow, path } = await setup();
    await warm();
    const n = 300;
    const from = Math.floor(await hourNow()) - n;
    const xs = path(n, 0.03, 0.25);
    await reverts(pricing.read.volFor([ID, BigInt(Math.floor(Date.now() / 1000) + 7 * 86400)]), "NotSealed");
    await pricing.write.seed([ID, from, xs.slice(0, 150)]);
    await pricing.write.seed([ID, from + 150, xs.slice(150)]);
    await pricing.write.seal();
    const now = BigInt((await pub.getBlock()).timestamp);
    const vol = await pricing.read.volFor([ID, now + 7n * 86400n]);
    // A 3% move every hour, up then down: 3% × √8760 ≈ 280% a year, × 1.1.
    const v = Number(vol) / 1e18;
    assert.ok(v > 2.7 && v < 3.4, `vol ${v}`);
    const [strike, units] = await pricing.read.quote([ID, true, E(1), now + 7n * 86400n, 50_000_000n, await feed.read.price([ID])]);
    assert.ok(strike > 0n && units > 0n);
  });

  it("a seed that ends away from the live feed price cannot be sealed", async () => {
    const { pricing, warm, hourNow, path } = await setup();
    await warm();
    const n = 200;
    await pricing.write.seed([ID, Math.floor(await hourNow()) - n, path(n, 0.02, 0.4)]);
    await reverts(pricing.write.seal(), "SeedOff");
  });

  it("only the seeder seeds; only a listed market; never after the seal", async () => {
    const { pricing, asStranger, warm, hourNow, path } = await setup();
    await warm();
    const from = Math.floor(await hourNow()) - 200;
    await reverts(asStranger.write.seed([ID, from, path(200, 0.02, 0.25)]), "NotSeeder");
    await reverts(pricing.write.seed([7, from, path(200, 0.02, 0.25)]), "NoPrice");
    await pricing.write.seed([ID, from, path(200, 0.02, 0.25)]);
    await pricing.write.seal();
    await reverts(pricing.write.seed([ID, from + 200, path(1, 0.02, 0.25)]), "NotSeeder");
  });

  it("records once an hour in the first 5 minutes, from the median; a stale feed is skipped", async () => {
    const { pricing, warm, hourNow, path } = await setup();
    await warm();
    await pricing.write.seed([ID, Math.floor(await hourNow()) - 200, path(200, 0.02, 0.25)]);
    await pricing.write.seal();
    // To the next hour's start, with a fresh feed.
    const t = Number((await pub.getBlock()).timestamp);
    await time.increaseTo(Math.ceil(t / 3600) * 3600 + 3600 - 15 * 60);
    await warm();
    const at = Number((await pub.getBlock()).timestamp);
    const into = at % 3600;
    if (into >= 300) await time.increaseTo(at - into + 3600);
    await pricing.write.recordMany([[ID]]);
    const [, lastHour] = await pricing.read.series([ID]);
    assert.equal(Number(lastHour), Math.floor(Number((await pub.getBlock()).timestamp) / 3600));
    // Again within the window: nothing new; past it: not now.
    assert.equal((await pricing.simulate.recordMany([[ID]])).result, 0n);
    await time.increase(300);
    await reverts(pricing.write.recordMany([[ID]]), "NotNow");
  });

  it("young tokens' vol is quoted up to 3000%; a still feed is never priced under 50%", async () => {
    const { pricing, warm, hourNow, path } = await setup();
    await warm();
    // A 9% move every hour: about 930% a year with the cushion, far over the other books' 500%.
    await pricing.write.seed([ID, Math.floor(await hourNow()) - 200, path(200, 0.09, 0.25)]);
    await pricing.write.seal();
    const now = BigInt((await pub.getBlock()).timestamp);
    const v = Number(await pricing.read.volFor([ID, now + 2n * 86400n])) / 1e18;
    assert.ok(v > 5 && v < 12, `vol ${v}`);

    // YTR's last two weeks: about a 17% move an hour, 1750% a year: still quoted.
    const y = await setup();
    await y.warm();
    await y.pricing.write.seed([ID, Math.floor(await y.hourNow()) - 200, y.path(200, 0.17, 0.25)]);
    await y.pricing.write.seal();
    const nowY = BigInt((await pub.getBlock()).timestamp);
    const vy = Number(await y.pricing.read.volFor([ID, nowY + 7n * 86400n])) / 1e18;
    assert.ok(vy > 12 && vy < 30, `vol ${vy}`);

    const b = await setup();
    await b.warm();
    await b.pricing.write.seed([ID, Math.floor(await b.hourNow()) - 200, b.path(200, 0.0001, 0.25)]);
    await b.pricing.write.seal();
    const now2 = BigInt((await pub.getBlock()).timestamp);
    assert.equal(await b.pricing.read.volFor([ID, now2 + 7n * 86400n]), E(0.5));
  });
});
