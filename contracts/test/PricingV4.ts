// PricingV4: PricingV3 with a cushion by term and quotes held at the market's cap. The loaded history must read exactly as the same
// hours recorded one by one would; only the deployer loads, only before the seal, only past hours;
// the seal refuses a tail that is stale or off the live price; after it nobody holds any power.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { network } from "hardhat";
import { toFunctionSelector } from "viem";

const { viem, networkHelpers } = await network.create();
const { time } = networkHelpers;
const pub = await viem.getPublicClient();

const CORE = "0x000000000000000000000000000000000000c0DE";
const PRECOMPILES = ["0x000000000000000000000000000000000000080a", "0x0000000000000000000000000000000000000801", "0x0000000000000000000000000000000000000806", "0x0000000000000000000000000000000000000807", "0x000000000000000000000000000000000000080F", "0x0000000000000000000000000000000000000813", "0x0000000000000000000000000000000000000810"] as const;
const WRITER = "0x3333333333333333333333333333333333333333";
const BTC = { orderAsset: 3, readId: 3, dex: 0, szDecimals: 5, maxLeverage: 40, maxSizeX: 25, coverable: true, live: true };
const HOUR = 3600;
const BARS = (JSON.parse(readFileSync("test/fixtures/bars-BTC-1h.json", "utf8")) as { c: number }[]).map((b) => b.c);
const px = (usd: number) => BigInt(Math.round(usd * 10)); // read units for szDecimals 5

async function reverts(p: Promise<unknown>, name: string) {
  const bare = name.split("(")[0]!;
  const selector = toFunctionSelector(name.includes("(") ? name : `${name}()`);
  await assert.rejects(p, (e: Error) => {
    const text = `${e.message} ${(e as { details?: string }).details ?? ""}`;
    assert.ok(text.includes(bare) || text.includes(selector), `expected ${bare}, got: ${text.slice(0, 300)}`);
    return true;
  });
}

async function place(name: string, at: string) {
  const c = await viem.deployContract(name as never, []);
  await networkHelpers.setCode(at, (await pub.getCode({ address: c.address }))!);
}

async function setup() {
  const [owner, deployer, keeper, stranger] = await viem.getWalletClients();
  await place("MockHyperCore", CORE);
  for (const a of PRECOMPILES) await place("PrecompileStub", a);
  await place("CoreWriterStub", WRITER);
  const core = await viem.getContractAt("MockHyperCore", CORE);
  await core.write.setMarket([BTC.orderAsset, BTC.readId, BTC.dex, BTC.szDecimals, BTC.maxLeverage, false]);
  await core.write.setDead([BTC.readId, false]);
  const ops = await viem.deployContract("BookOps", []);
  const book = await viem.deployContract("YutoriBook", [owner.account.address, owner.account.address], { libraries: { BookOps: ops.address } });
  await core.write.setPx([BTC.readId, px(60_000), px(60_000)]);
  await book.write.setMarket([0n, BTC]);
  const markup = 10n ** 18n; // V1 bare: V4 sets its own cushion by the term
  const v1 = await viem.deployContract("PricingV1", [book.address, markup]);
  const v2 = await viem.deployContract("PricingV4", [book.address, deployer.account.address]);
  const asDeployer = await viem.getContractAt("PricingV4", v2.address, { client: { wallet: deployer } });
  const asStranger = await viem.getContractAt("PricingV4", v2.address, { client: { wallet: stranger } });
  const v1Keeper = await viem.getContractAt("PricingV1", v1.address, { client: { wallet: keeper } });
  const v2Keeper = await viem.getContractAt("PricingV4", v2.address, { client: { wallet: keeper } });
  const now = async () => Number((await pub.getBlock()).timestamp);
  const hourNow = async () => Math.floor((await now()) / HOUR);
  const nextHour = async (into = 5) => {
    const t = await now();
    await time.increaseTo(Math.floor(t / HOUR) * HOUR + HOUR + into);
  };
  return { core, book, v1, v2, asDeployer, asStranger, v1Keeper, v2Keeper, now, hourNow, nextHour };
}

/** V4's vol is the bare read (V1 with no cushion) times the term's cushion. */
async function sameVol(s: Awaited<ReturnType<typeof setup>>, expiry: bigint, label: string) {
  const bare = await s.v1.read.volFor([0, expiry]);
  const cushion = await s.v2.read.markupFor([expiry - BigInt(await s.now()), false]);
  assert.equal(await s.v2.read.volFor([0, expiry]), (bare * cushion) / 10n ** 18n, label);
}

describe("PricingV4", () => {
  it("the cushion falls with the term, with no step, and never under 1.10 on a HIP-3 market", async () => {
    const { v2 } = await setup();
    const at = async (days: number, hip3 = false) => Number(await v2.read.markupFor([BigInt(Math.round(days * 86_400)), hip3])) / 1e18;
    for (const [days, want] of [[0.1, 1.2], [1, 1.2], [4, 1.15], [7, 1.1], [18.5, 1.075], [30, 1.05], [60, 1.025], [90, 1], [365, 1]] as const) assert.ok(Math.abs((await at(days)) - want) < 1e-9, `${days}d`);
    let last = 2;
    for (let d = 0.5; d < 100; d += 1.5) {
      const m = await at(d);
      assert.ok(m <= last && last - m < (d < 1 ? 1 : 0.03), `${d}d`);
      last = m;
      assert.equal(await at(d, true), Math.max(m, 1.1), `${d}d HIP-3`);
    }
  });

  it("an option larger than the market's cap is quoted at the cap, a smaller one at its full budget", async () => {
    const s = await setup();
    const h = await s.hourNow();
    const wob = (i: number) => px(60_000 * (1 + 0.002 * Math.sin(i)));
    await s.asDeployer.write.seed([0, h - 800, Array.from({ length: 800 }, (_, i) => wob(i))]);
    await s.asDeployer.write.seal();
    const t = await s.now();
    const p = 60_000n * 10n ** 18n;
    const sizeX = async (days: number, m = 10n ** 18n) => Number(((await s.v2.read.quote([0, true, m, BigInt(t + days * 86_400), 100_000_000n, p]))[1] * 60_000n) / 10n ** 14n) / 1e6;
    assert.ok(Math.abs((await sizeX(1)) - 25) < 1e-3, "a day, at the money: at the cap");
    assert.ok((await sizeX(1)) <= 25);
    assert.ok((await sizeX(30, 8n * 10n ** 17n)) < 6, "deep in the money: what the budget buys");
  });

  it("loaded hours read exactly as the same hours recorded one by one, for every term, and the series carries on", async () => {
    const s = await setup();
    const closes = BARS.slice(0, 24 * 10);
    // V1 records them live, an hour at a time
    for (const c of closes) {
      await s.nextHour();
      await s.core.write.setPx([BTC.readId, px(c), px(c)]);
      await s.v1Keeper.write.record([0]);
    }
    const [, last1, first1, n1] = await s.v1.read.series([0]);
    await s.nextHour(30); // only hours already past can be loaded
    await time.increase(60); // past the record window: nothing new goes into V1 meanwhile
    // V2 gets the same hours at once, in three chunks, then is sealed
    const pxs = closes.map(px).map((x) => BigInt(x));
    await s.asDeployer.write.seed([0, first1, pxs.slice(0, 1)]);
    await s.asDeployer.write.seed([0, first1 + 1, pxs.slice(1, 100)]);
    await s.asDeployer.write.seed([0, first1 + 100, pxs.slice(100)]);
    const [lastPx2, last2, first2, n2] = await s.v2.read.series([0]);
    assert.deepEqual([last2, first2, n2, lastPx2], [last1, first1, n1, pxs.at(-1)]);
    await s.asDeployer.write.seal();
    const t = await s.now();
    for (const days of [1, 3, 7]) {
      const expiry = BigInt(t + days * 86_400);
      await sameVol(s, expiry, `${days}d`);
    }
    // the next hour both record the same price and still agree
    await s.nextHour();
    await s.core.write.setPx([BTC.readId, px(BARS[240]!), px(BARS[240]!)]);
    await s.v1Keeper.write.record([0]);
    await s.v2Keeper.write.recordMany([[0]]);
    const e = BigInt((await s.now()) + 5 * 86_400);
    await sameVol(s, e, "5d");
    // and a quote through the book's pricing interface works
    const q = await s.v2.read.quote([0, true, 10n ** 18n, e, 100_000_000n, px(BARS[240]!) * 10n ** 13n]);
    assert.ok(q[1] > 0n);
  });

  it("nothing is recorded or quoted before the seal", async () => {
    const s = await setup();
    await s.nextHour();
    await reverts(s.v2Keeper.write.record([0]), "NotSealed");
    await reverts(s.v2Keeper.write.recordMany([[0]]), "NotSealed");
    await reverts(s.v2.read.volFor([0, BigInt((await s.now()) + 7 * 86_400)]), "NotSealed");
  });

  it("only the deployer loads, only past hours, with no gap, no zero price, only listed markets", async () => {
    const s = await setup();
    const h = await s.hourNow();
    const pxs = BARS.slice(0, 10).map((c) => px(c));
    await reverts(s.asStranger.write.seed([0, h - 20, pxs]), "NotSeeder");
    await reverts(s.asDeployer.write.seed([0, h - 9, pxs]), "BadSeed"); // its last hour is this hour
    await reverts(s.asDeployer.write.seed([0, h - 20, []]), "BadSeed");
    await reverts(s.asDeployer.write.seed([0, h - 20, [...pxs.slice(0, 5), 0n, ...pxs.slice(6)]]), "BadSeed");
    await reverts(s.asDeployer.write.seed([0, h - 20, [0n, ...pxs.slice(1)]]), "BadSeed");
    await assert.rejects(s.asDeployer.write.seed([7, h - 20, pxs])); // not listed
    await s.asDeployer.write.seed([0, h - 30, pxs]);
    await reverts(s.asDeployer.write.seed([0, h - 30 + 11, pxs]), "BadSeed"); // a gap
    await reverts(s.asDeployer.write.seed([0, h - 30 + 9, pxs]), "BadSeed"); // an overlap
    await s.asDeployer.write.seed([0, h - 30 + 10, pxs]);
    assert.equal((await s.v2.read.series([0]))[3], 20);
  });

  it("the seal refuses a short, stale or mispriced history; after it the deployer holds nothing", async () => {
    const s = await setup();
    const h = await s.hourNow();
    const flat = (n: number, usd: number) => Array.from({ length: n }, (_, i) => px(usd * (1 + 0.001 * Math.sin(i))));
    // too short
    await s.asDeployer.write.seed([0, h - 100, flat(100, 60_000)]);
    await reverts(s.asDeployer.write.seed([0, h - 100, flat(1, 60_000)]), "BadSeed");
    await reverts(s.asDeployer.write.seal(), "SeedOff");
    // long enough but off the live price by 20% (units slip)
    const s2 = await setup();
    const h2 = await s2.hourNow();
    await s2.asDeployer.write.seed([0, h2 - 300, flat(300, 72_000)]);
    await reverts(s2.asDeployer.write.seal(), "SeedOff");
    // right price but its tail is three hours old
    const s3 = await setup();
    const h3 = await s3.hourNow();
    await s3.asDeployer.write.seed([0, h3 - 303, flat(300, 60_000)]);
    await reverts(s3.asDeployer.write.seal(), "SeedOff");
    // a good one: sealed, and the deployer's powers are gone
    const s4 = await setup();
    const h4 = await s4.hourNow();
    await s4.asDeployer.write.seed([0, h4 - 300, flat(300, 60_000)]);
    await reverts(s4.asStranger.write.seal(), "NotSeeder");
    await s4.asDeployer.write.seal();
    assert.equal(await s4.v2.read.isSealed(), true);
    assert.equal(await s4.v2.read.seeder(), "0x0000000000000000000000000000000000000000");
    await reverts(s4.asDeployer.write.seed([0, h4, flat(1, 60_000)]), "NotSeeder");
    await reverts(s4.asDeployer.write.seal(), "NotSeeder");
    assert.ok((await s4.v2.read.volFor([0, BigInt((await s4.now()) + 7 * 86_400)])) > 0n);
  });

  it("two months of hours load in one transaction well inside a big block", async () => {
    const s = await setup();
    const h = await s.hourNow();
    const pxs = BARS.slice(0, 1440).map((c) => px(c));
    const hash = await s.asDeployer.write.seed([0, h - 1440, pxs]);
    const r = await pub.waitForTransactionReceipt({ hash });
    console.log(`      1440 hours: gas ${r.gasUsed}`);
    assert.ok(r.gasUsed < 25_000_000n);
  });

  it("records only in the first 20 seconds of an hour", async () => {
    const s = await setup();
    const h = await s.hourNow();
    await s.asDeployer.write.seed([0, h - 300, Array.from({ length: 300 }, (_, i) => px(60_000 * (1 + 0.001 * Math.sin(i))))]);
    await s.asDeployer.write.seal();
    await s.nextHour(25);
    await reverts(s.v2Keeper.write.recordMany([[0]]), "NotNow");
    await s.nextHour(10);
    await s.v2Keeper.write.recordMany([[0]]);
  });

  it("a market whose oracle has not moved for six records in a row is not quoted until it moves", async () => {
    const s = await setup();
    const h = await s.hourNow();
    await s.asDeployer.write.seed([0, h - 300, Array.from({ length: 300 }, (_, i) => px(60_000 * (1 + 0.002 * Math.sin(i))))]);
    await s.asDeployer.write.seal();
    const expiry = async () => BigInt((await s.now()) + 7 * 86_400);
    await s.core.write.setPx([BTC.readId, px(61_000), px(61_000)]);
    for (let i = 0; i < 6; i++) {
      await s.nextHour();
      await s.v2Keeper.write.recordMany([[0]]);
    }
    // the first of these moved from the seeded tail; five more at the same price: not yet six
    assert.ok((await s.v2.read.volFor([0, await expiry()])) > 0n);
    await s.nextHour();
    await s.v2Keeper.write.recordMany([[0]]);
    await reverts(s.v2.read.volFor([0, await expiry()]), "Frozen");
    await s.nextHour();
    await s.core.write.setPx([BTC.readId, px(61_100), px(61_100)]);
    await s.v2Keeper.write.recordMany([[0]]);
    assert.ok((await s.v2.read.volFor([0, await expiry()])) > 0n);
  });

  it("the seal checks every market that was loaded: one left stale stops it", async () => {
    const s = await setup();
    const ETH = { ...BTC, orderAsset: 4, readId: 4, szDecimals: 4 };
    await s.core.write.setMarket([ETH.orderAsset, ETH.readId, ETH.dex, ETH.szDecimals, ETH.maxLeverage, false]);
    await s.core.write.setDead([ETH.readId, false]);
    await s.core.write.setPx([ETH.readId, 30_000n, 30_000n]);
    await s.book.write.setMarket([1n, ETH]);
    const h = await s.hourNow();
    const flat = (n: number, v: bigint) => Array.from({ length: n }, (_, i) => v + BigInt(i % 3));
    await s.asDeployer.write.seed([0, h - 300, flat(300, px(60_000))]);
    await s.asDeployer.write.seed([1, h - 305, flat(300, 30_000n)]); // its tail five hours old
    assert.deepEqual([...(await s.v2.read.seededMarkets())], [0, 1]);
    await reverts(s.asDeployer.write.seal(), "SeedOff");
    await s.asDeployer.write.seed([1, h - 5, flat(5, 30_000n)]);
    await s.asDeployer.write.seal();
  });
});
