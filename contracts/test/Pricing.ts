// PricingV1: realized vol from Hyperliquid's oracle, recorded on chain every hour. Checked against
// the same EWMA computed here in plain numbers, on real BTC hours (test/fixtures/bars-BTC-1h.json),
// and inside the book: its quotes must pass the book's own checks.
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
const E18 = 10n ** 18n;
const HL = [24, 48, 96, 168, 336, 720, 1440, 4392];
const BARS = (JSON.parse(readFileSync("test/fixtures/bars-BTC-1h.json", "utf8")) as { c: number }[]).map((b) => b.c);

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

async function setup(markup = 11n * 10n ** 17n) {
  const [owner, trader, keeper] = await viem.getWalletClients();
  await place("MockHyperCore", CORE);
  for (const a of PRECOMPILES) await place("PrecompileStub", a);
  await place("CoreWriterStub", WRITER);
  const core = await viem.getContractAt("MockHyperCore", CORE);
  await core.write.setMarket([BTC.orderAsset, BTC.readId, BTC.dex, BTC.szDecimals, BTC.maxLeverage, false]);
  await core.write.setDead([BTC.readId, false]);
  const ops = await viem.deployContract("BookOps", []);
  const book = await viem.deployContract("YutoriBook", [owner.account.address, owner.account.address], { libraries: { BookOps: ops.address } });
  await core.write.setPx([BTC.readId, 600_000n, 600_000n]);
  await book.write.setMarket([0n, BTC]);
  const pricing = await viem.deployContract("PricingV1", [book.address, markup]);
  const hedge = await viem.deployContract("HedgeV1", []);
  await book.write.setModule([pricing.address, 1, true, 10n ** 12n]);
  await book.write.setModule([hedge.address, 2, true, 10n ** 12n]);
  const asKeeper = await viem.getContractAt("PricingV1", pricing.address, { client: { wallet: keeper } });
  const now = async () => Number((await pub.getBlock()).timestamp);
  /** To the start of the next hour (plus `into` seconds). */
  const nextHour = async (into = 5) => {
    const t = await now();
    await time.increaseTo(Math.floor(t / HOUR) * HOUR + HOUR + into);
  };
  const px = (usd: number) => BigInt(Math.round(usd * 10)); // read units for szDecimals 5
  const feed = async (closes: number[], skip: Set<number> = new Set()) => {
    for (let i = 0; i < closes.length; i++) {
      await nextHour();
      if (skip.has(i)) continue;
      await core.write.setPx([BTC.readId, px(closes[i]!), px(closes[i]!)]);
      await asKeeper.write.record([0]);
    }
  };
  return { owner, trader, keeper, core, book, pricing, asKeeper, now, nextHour, px, feed };
}

/**
 * The same EWMA in plain numbers: hourly squared log returns, a gap of k hours as k hours of r²/k,
 * and the move since the last record folded in as a record now would count it (at least an hour).
 */
function model(points: { hour: number; px: number }[], termHours: number, markup = 1.1, pending = { r: 0, hours: 60 / 3600 }) {
  const v = HL.map(() => 0);
  const w = HL.map(() => 0);
  for (let i = 1; i < points.length; i++) {
    const k = points[i]!.hour - points[i - 1]!.hour;
    const r = Math.log(points[i]!.px / points[i - 1]!.px);
    for (let j = 0; j < HL.length; j++) {
      const keep = Math.pow(0.5, k / HL[j]!);
      v[j] = v[j]! * keep + ((r * r) / k) * (1 - keep);
      w[j] = w[j]! * keep + (1 - keep);
    }
  }
  const k = Math.max(60 / 3600, pending.hours); // as the contract: the real time since the record, at least a minute
  const at = (j: number) => {
    const keep = Math.pow(0.5, k / HL[j]!);
    return (v[j]! * keep + ((pending.r * pending.r) / k) * (1 - keep)) / (w[j]! * keep + (1 - keep));
  };
  const stored = (j: number) => v[j]! / w[j]!;
  const want = Math.max(24, Math.floor(termHours / 2));
  const blend = (f: (j: number) => number) => {
    if (want <= HL[0]!) return f(0);
    if (want >= HL.at(-1)!) return f(HL.length - 1);
    let i = 1;
    while (HL[i]! < want) i++;
    const t = Math.log(want / HL[i - 1]!) / Math.log(HL[i]! / HL[i - 1]!);
    return f(i - 1) * (1 - t) + f(i) * t;
  };
  // as the contract: the pending move only ever raises the read
  const varH = Math.max(blend(at), blend(stored));
  return Math.sqrt(varH * 8760) * markup;
}

describe("PricingV1", () => {
  it("matches the same EWMA computed off chain, on a month of real BTC hours, for every term", async () => {
    const { pricing, feed, now } = await setup();
    const closes = BARS.slice(0, 24 * 30);
    await feed(closes);
    const t = await now();
    const points = closes.map((c, i) => ({ hour: i, px: Math.round(c * 10) / 10 }));
    for (const days of [1, 3, 7, 14, 30]) {
      const expiry = BigInt(t + days * 86_400);
      const got = Number(await pricing.read.volFor([0, expiry])) / 1e18;
      const want = model(points, (Number(expiry) - t) / HOUR);
      assert.ok(Math.abs(got / want - 1) < 1e-6, `${days}d: chain ${got}, model ${want}`);
    }
  });

  it("a missed hour counts as two hours of the same variance; a long gap starts over", async () => {
    const { pricing, feed, now, nextHour, core, asKeeper, px } = await setup();
    const closes = BARS.slice(100, 100 + 24 * 10);
    const skip = new Set([30, 31, 32, 150]);
    await feed(closes, skip);
    const t = await now();
    const points = closes.map((c, i) => ({ hour: i, px: Math.round(c * 10) / 10 })).filter((_, i) => !skip.has(i));
    const got = Number(await pricing.read.volFor([0, BigInt(t + 7 * 86_400)])) / 1e18;
    const want = model(points, (7 * 86_400) / HOUR);
    assert.ok(Math.abs(got / want - 1) < 1e-6, `chain ${got}, model ${want}`);
    // 49 hours with no record: the history is too old to price anything with
    for (let i = 0; i < 49; i++) await nextHour();
    await core.write.setPx([BTC.readId, px(60_000), px(60_000)]);
    await asKeeper.write.record([0]);
    await reverts(pricing.read.volFor([0, BigInt((await now()) + 7 * 86_400)]), "NotWarm");
    const [, , , samples] = await pricing.read.series([0]);
    assert.equal(samples, 1);
  });

  it("records only in the first minute of an hour, once", async () => {
    const { asKeeper, nextHour, time: _t } = { ...(await setup()), time };
    await nextHour(5);
    await asKeeper.write.record([0]);
    await reverts(asKeeper.write.record([0]), "Done");
    await nextHour(61); // past the first minute: too late to choose a moment
    await reverts(asKeeper.write.record([0]), "NotNow");
    await nextHour(50); // the block lands a second or two later: still inside the minute
    await asKeeper.write.record([0]);
    void _t;
  });

  it("one transaction records many markets: what cannot go in is skipped, never holds up the rest", async () => {
    const { pricing, book, core, asKeeper, nextHour, px } = await setup();
    const ETH = { ...BTC, orderAsset: 4, readId: 4, szDecimals: 4 };
    const SOL = { ...BTC, orderAsset: 5, readId: 5, szDecimals: 2 };
    for (const [i, m] of [[1n, ETH], [2n, SOL]] as const) {
      await core.write.setMarket([m.orderAsset, m.readId, m.dex, m.szDecimals, m.maxLeverage, false]);
      await core.write.setDead([m.readId, false]);
      await core.write.setPx([m.readId, 30_000n, 30_000n]);
      await book.write.setMarket([i, m]);
    }
    await nextHour(5);
    await core.write.setPx([BTC.readId, px(60_000), px(60_000)]);
    await core.write.setOracleDown([SOL.readId, true]); // its price read fails this hour
    await asKeeper.write.record([1]); // someone recorded ETH already
    const hour = Math.floor(Number((await pub.getBlock()).timestamp) / HOUR);
    // BTC goes in; ETH is done, SOL's read fails, 9 is not listed, BTC twice is done the second time.
    const sim = await pricing.simulate.recordMany([[0, 1, 2, 9, 0]]);
    assert.equal(sim.result, 1n);
    await asKeeper.write.recordMany([[0, 1, 2, 9, 0]]);
    const got = await pricing.read.lastHours([[0, 1, 2, 9]]);
    assert.deepEqual([...got], [hour, hour, 0, 0]);
    // the next hour SOL reads again and goes in with the rest
    await nextHour(5);
    await core.write.setOracleDown([SOL.readId, false]);
    await asKeeper.write.recordMany([[0, 1, 2]]);
    const h2 = await pricing.read.lastHours([[0, 1, 2]]);
    assert.deepEqual([...h2], [hour + 1, hour + 1, hour + 1]);
    // the same one-minute window as a single record
    await nextHour(61);
    await reverts(asKeeper.write.recordMany([[0]]), "NotNow");
  });

  it("a batch counts a market exactly as a single record does", async () => {
    const a = await setup();
    const b = await setup();
    for (const c of BARS.slice(0, 30)) {
      for (const x of [a, b]) {
        await x.nextHour();
        await x.core.write.setPx([BTC.readId, x.px(c), x.px(c)]);
      }
      // two setups share one chain: each hour both are written within the same minute
      await a.asKeeper.write.record([0]);
      await b.asKeeper.write.recordMany([[0]]);
    }
    assert.deepEqual(await a.pricing.read.series([0]), await b.pricing.read.series([0]));
  });

  it("a quiet moment since the last record never lowers the vol: opening when the price is back gains nothing", async () => {
    const { pricing, core, feed, now, px } = await setup();
    await feed(BARS.slice(0, 200));
    const last = BARS[199]!;
    await time.increase(2 * HOUR + 50 * 60); // 2 h 50 m after the last record: as far as the stale gate allows
    await core.write.setPx([BTC.readId, px(last), px(last)]); // the price is back where it was recorded
    const quiet = await pricing.read.volFor([0, BigInt((await now()) + 7 * 86_400)]);
    // the read with nothing pending is the recorded one: the same as a quote right at the record
    const points = BARS.slice(0, 200).map((c, i) => ({ hour: i, px: Math.round(c * 10) / 10 }));
    const recorded = model(points, (7 * 86_400) / HOUR, 1.1, { r: 0, hours: 0 });
    assert.ok(Math.abs(Number(quiet) / 1e18 / recorded - 1) < 1e-4, `quiet ${Number(quiet) / 1e18}, recorded ${recorded}`);
    // a real move since still raises it
    await core.write.setPx([BTC.readId, px(last * 1.03), px(last * 1.03)]);
    assert.ok((await pricing.read.volFor([0, BigInt((await now()) + 7 * 86_400)])) > quiet);
  });

  it("a HIP-3 market is never priced below 25% vol: a deployer holding its oracle still at records gains nothing", async () => {
    const { pricing, book, core, asKeeper, nextHour, now } = await setup();
    const SILVER = { orderAsset: 110026, readId: 10026, dex: 1, szDecimals: 2, maxLeverage: 25, maxSizeX: 10, coverable: false, live: true };
    await core.write.setMarket([SILVER.orderAsset, SILVER.readId, SILVER.dex, SILVER.szDecimals, SILVER.maxLeverage, false]);
    await core.write.setDead([SILVER.readId, false]);
    await core.write.setPx([SILVER.readId, 500_000n, 500_000n]); // $50, the same at every record
    await book.write.setMarket([1n, SILVER]);
    for (let i = 0; i < 200; i++) {
      await nextHour();
      await asKeeper.write.recordMany([[0, 1]]);
    }
    const vol = await pricing.read.volFor([1, BigInt((await now()) + 7 * 86_400)]);
    assert.equal(vol, 25n * 10n ** 16n);
    // the main perps keep the plain rule: a flat history is no vol to sell at
    await reverts(pricing.read.volFor([0, BigInt((await now()) + 7 * 86_400)]), "VolOutOfRange");
  });

  it("no quote before 8 days of history, nor when the last record is over 2 hours old", async () => {
    const { pricing, feed, now, nextHour } = await setup();
    await feed(BARS.slice(0, 191));
    await reverts(pricing.read.volFor([0, BigInt((await now()) + 7 * 86_400)]), "NotWarm");
    await feed(BARS.slice(191, 200));
    await pricing.read.volFor([0, BigInt((await now()) + 7 * 86_400)]);
    for (let i = 0; i < 3; i++) await nextHour();
    await reverts(pricing.read.volFor([0, BigInt((await now()) + 7 * 86_400)]), "Stale");
  });

  it("no price, no record; a flat price is no vol to sell at", async () => {
    const { pricing, core, asKeeper, nextHour, feed, now } = await setup();
    await nextHour();
    await core.write.setPx([BTC.readId, 0n, 0n]);
    await reverts(asKeeper.write.record([0]), "NoPrice");
    await feed(Array(200).fill(60_000));
    await reverts(pricing.read.volFor([0, BigInt((await now()) + 7 * 86_400)]), "VolOutOfRange");
  });

  it("its quotes pass the book's own checks: a real option opens on it", async () => {
    const { book, core, feed, now, trader, pricing, px } = await setup();
    const closes = BARS.slice(0, 220);
    await feed(closes);
    const last = closes.at(-1)!;
    await core.write.setPx([BTC.readId, px(last), px(last)]);
    const asTrader = await viem.getContractAt("YutoriBook", book.address, { client: { wallet: trader } });
    const { result: account } = await asTrader.simulate.newAccount({ account: trader.account });
    await asTrader.write.newAccount();
    await core.write.fund([account, 0, 1_000_000_000n]);
    const hedge = (await book.getEvents.ModuleSet({}, { fromBlock: 0n })).find((e) => e.args.kind === 2)!.args.module!;
    // Sizes within the market's cap (25 budgets): strikes in the money; terms the 9 days of history can price.
    for (const [days, m, call] of [[14, 9n * 10n ** 17n, true], [10, 11n * 10n ** 17n, false], [7, 85n * 10n ** 16n, true]] as const) {
      const args = { account, marketId: 0, isCall: call, moneyness: m, expiry: BigInt((await now()) + days * 86_400), budget: 50_000_000n, pricing: pricing.address, hedge, needCover: false, minUnits: 0n };
      const { result: id } = await asTrader.simulate.open([args], { account: trader.account });
      await asTrader.write.open([args]);
      const o = await book.read.option([id]);
      assert.equal(o.vol, await pricing.read.volFor([0, args.expiry]));
      await asTrader.write.close([id]); // still funding: called off, so the next one can open
      await core.write.process();
      await time.increase(700);
    }
  });

  it("the cushion is part of the module: 1.25 prices 1.25/1.10 higher vol than 1.10", async () => {
    const a = await setup(11n * 10n ** 17n);
    await a.feed(BARS.slice(0, 200));
    const t = await a.now();
    const va = Number(await a.pricing.read.volFor([0, BigInt(t + 7 * 86_400)]));
    const b = await setup(125n * 10n ** 16n);
    await b.feed(BARS.slice(0, 200));
    const vb = Number(await b.pricing.read.volFor([0, BigInt((await b.now()) + 7 * 86_400)]));
    assert.ok(Math.abs(vb / va - 1.25 / 1.1) < 1e-9);
    await reverts(viem.deployContract("PricingV1", [a.book.address, 3n * E18]), "BadTerm");
  });

  it("a jump not yet recorded still prices the option: the move since the last record counts", async () => {
    const { pricing, feed, now, core, px } = await setup();
    const closes = BARS.slice(0, 200);
    await feed(closes);
    const t = await now();
    const calm = Number(await pricing.read.volFor([0, BigInt(t + 7 * 86_400)])) / 1e18;
    const last = closes.at(-1)!;
    await time.increase(15 * 60);
    await core.write.setPx([BTC.readId, px(last * 0.8), px(last * 0.8)]); // a 20% crash at :15, not recorded
    const t2 = await now();
    const after = Number(await pricing.read.volFor([0, BigInt(t2 + 7 * 86_400)])) / 1e18;
    const points = closes.map((c, i) => ({ hour: i, px: Math.round(c * 10) / 10 }));
    const since = (t2 - Math.floor((t2 - 15 * 60) / HOUR) * HOUR) / HOUR;
    const want = model(points, (7 * 86_400) / HOUR, 1.1, { r: Math.log(Math.round(last * 8) / 10 / (Math.round(last * 10) / 10)), hours: since });
    assert.ok(after > calm * 2, `calm ${calm}, after the crash ${after}`);
    assert.ok(Math.abs(after / want - 1) < 1e-4, `chain ${after}, model ${want}`);
  });

  it("a term is quoted only once the history is as old as its half-life: no year-long option on a week of data", async () => {
    const { pricing, feed, now } = await setup();
    await feed(BARS.slice(0, 24 * 10)); // ten days
    const t = await now();
    await pricing.read.volFor([0, BigInt(t + 14 * 86_400)]); // needs 7 days of history
    await reverts(pricing.read.volFor([0, BigInt(t + 30 * 86_400)]), "NotWarm"); // needs 15
    await reverts(pricing.read.volFor([0, BigInt(t + 365 * 86_400)]), "NotWarm"); // needs 183
  });

  it("a move not yet recorded is spread over the hours since the last record, as a record would", async () => {
    const { pricing, feed, now, core, px } = await setup();
    const closes = BARS.slice(0, 200);
    await feed(closes);
    const last = closes.at(-1)!;
    await time.increase(90 * 60); // the next hour's record was missed; 1.5 h on
    await core.write.setPx([BTC.readId, px(last * 0.9), px(last * 0.9)]);
    const t = await now();
    const lastHourStart = Math.floor((t - 90 * 60) / HOUR) * HOUR;
    const hours = (t - lastHourStart) / HOUR;
    const got = Number(await pricing.read.volFor([0, BigInt(t + 7 * 86_400)])) / 1e18;
    const points = closes.map((c, i) => ({ hour: i, px: Math.round(c * 10) / 10 }));
    const want = model(points, (7 * 86_400) / HOUR, 1.1, { r: Math.log(Math.round(last * 9) / 10 / (Math.round(last * 10) / 10)), hours });
    assert.ok(Math.abs(got / want - 1) < 1e-4, `chain ${got}, model ${want} (${hours.toFixed(3)} h)`);
  });
});
