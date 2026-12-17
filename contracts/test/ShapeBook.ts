// The shapes book (spreads, straddles, strangles) against the same small HyperCore as test/Book.ts.
// It is YutoriBook line for line except the quote, the hedge's bounds and the module interface, so
// these tests cover what differs; the rest is Book.ts's ground.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { network } from "hardhat";
import { parseAbiItem, toFunctionSelector, type Address } from "viem";

const { viem, networkHelpers } = await network.create();
const { time } = networkHelpers;
const pub = await viem.getPublicClient();

const CORE = "0x000000000000000000000000000000000000c0DE";
const PRECOMPILES = ["0x000000000000000000000000000000000000080a", "0x0000000000000000000000000000000000000801", "0x0000000000000000000000000000000000000806", "0x0000000000000000000000000000000000000807", "0x000000000000000000000000000000000000080F", "0x0000000000000000000000000000000000000813", "0x0000000000000000000000000000000000000810"] as const;
const WRITER = "0x3333333333333333333333333333333333333333";
const E18 = 10n ** 18n;
const USD = (n: number) => BigInt(Math.round(n * 1e6));
const DAY = 86_400;
const BTC = { orderAsset: 3, readId: 3, dex: 0, szDecimals: 5, maxLeverage: 40, maxSizeX: 25, coverable: true, live: true };
const btcPx = (usd: number) => BigInt(Math.round(usd * 10));
const ST = { Funding: 1, Active: 2, Closing: 3, Closed: 4, Void: 5 };
const SHAPE = { CallSpread: 1, PutSpread: 2, Straddle: 3, Strangle: 4 };
const VOL = 0.6;
const wad = (x: number) => BigInt(Math.round(x * 1e6)) * 10n ** 12n;

// Black–Scholes at zero rates, as src/math.ts.
const cdf = (x: number) => {
  const z = Math.abs(x) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * z);
  const erf = 1 - t * (0.254829592 + t * (-0.284496736 + t * (1.421413741 + t * (-1.453152027 + t * 1.061405429)))) * Math.exp(-z * z);
  return x >= 0 ? 0.5 * (1 + erf) : 0.5 * (1 - erf);
};
const bs = (call: boolean, s: number, k: number, t: number, v: number) => {
  const d1 = (Math.log(s / k) + 0.5 * v * v * t) / (v * Math.sqrt(t));
  const d2 = d1 - v * Math.sqrt(t);
  return call ? s * cdf(d1) - k * cdf(d2) : k * cdf(-d2) - s * cdf(-d1);
};
const shapeAt = (shape: number, s: number, k1: number, k2: number, t: number, v: number) =>
  shape === SHAPE.CallSpread ? bs(true, s, k1, t, v) - bs(true, s, k2, t, v)
  : shape === SHAPE.PutSpread ? bs(false, s, k1, t, v) - bs(false, s, k2, t, v)
  : bs(false, s, k1, t, v) + bs(true, s, k2, t, v);
/** What the book charges: a spread at the dearer of the vol and the vol without the 10% cushion. */
const shapePx = (shape: number, s: number, k1: number, k2: number, t: number) =>
  shape === SHAPE.CallSpread || shape === SHAPE.PutSpread ? Math.max(shapeAt(shape, s, k1, k2, t, VOL), shapeAt(shape, s, k1, k2, t, VOL / 1.1)) : shapeAt(shape, s, k1, k2, t, VOL);

async function reverts(p: Promise<unknown>, name: string) {
  const selector = toFunctionSelector(`${name}()`);
  await assert.rejects(p, (e: Error) => {
    const text = `${e.message} ${(e as { details?: string }).details ?? ""}`;
    assert.ok(text.includes(name) || text.includes(selector), `expected ${name}, got: ${text.slice(0, 300)}`);
    return true;
  });
}

async function place(name: string, at: string) {
  const c = await viem.deployContract(name as never, []);
  await networkHelpers.setCode(at, (await pub.getCode({ address: c.address }))!);
}

type Over = Partial<{ shape: number; m1: number; m2: number; days: number; budget: bigint; hedge: Address; minUnits: bigint }>;

async function setup() {
  const [owner, guardian, trader, keeper, stranger] = await viem.getWalletClients();
  await place("MockHyperCore", CORE);
  for (const a of PRECOMPILES) await place("PrecompileStub", a);
  await place("CoreWriterStub", WRITER);
  const core = await viem.getContractAt("MockHyperCore", CORE);
  await core.write.setMarket([BTC.orderAsset, BTC.readId, BTC.dex, BTC.szDecimals, BTC.maxLeverage, false]);
  await core.write.setPx([BTC.readId, btcPx(60_000), btcPx(60_000)]);
  await core.write.setDead([BTC.readId, false]);

  const ops = await viem.deployContract("BookOps", []);
  const shapeOps = await viem.deployContract("ShapeOps", []);
  const book = await viem.deployContract("YutoriShapeBook", [owner.account.address, guardian.account.address], { libraries: { BookOps: ops.address, ShapeOps: shapeOps.address } });
  await book.write.setMarket([0n, BTC]);
  const pricing = await viem.deployContract("FixedVolPricing", [wad(VOL)]);
  const hedge = await viem.deployContract("HedgeShapesV1", []);
  const rogue = await viem.deployContract("RogueShapeHedge", []);
  await book.write.setModule([pricing.address, 1, true, USD(1_000_000)]);
  await book.write.setModule([hedge.address, 2, true, USD(1_000_000)]);
  await book.write.setModule([rogue.address, 2, true, USD(1_000_000)]);

  const asTrader = await viem.getContractAt("YutoriShapeBook", book.address, { client: { wallet: trader } });
  const asKeeper = await viem.getContractAt("YutoriShapeBook", book.address, { client: { wallet: keeper } });
  const asStranger = await viem.getContractAt("YutoriShapeBook", book.address, { client: { wallet: stranger } });

  const newAccount = async (fund = 2_000) => {
    const { result } = await asTrader.simulate.newAccount({ account: trader.account });
    await asTrader.write.newAccount();
    await core.write.fund([result, 0, USD(fund)]);
    return result as Address;
  };
  const args = async (account: Address, o: Over = {}) => {
    const now = Number((await pub.getBlock()).timestamp);
    const shape = o.shape ?? SHAPE.Straddle;
    const m1 = o.m1 ?? 1;
    return {
      account,
      marketId: 0,
      shape,
      moneyness: wad(m1),
      moneyness2: wad(o.m2 ?? (shape === SHAPE.Straddle ? m1 : shape === SHAPE.PutSpread ? m1 - 0.2 : m1 + 0.2)),
      expiry: BigInt(now + (o.days ?? 14) * DAY),
      budget: o.budget ?? USD(100),
      pricing: pricing.address,
      hedge: o.hedge ?? hedge.address,
      needCover: false,
      minUnits: o.minUnits ?? 0n,
    };
  };
  const open = async (account: Address, o: Over = {}) => {
    const a = await args(account, o);
    const { result } = await asTrader.simulate.open([a], { account: trader.account });
    await asTrader.write.open([a]);
    return result as bigint;
  };
  const openFunded = async (account: Address, o: Over = {}) => {
    const id = await open(account, o);
    await core.write.process();
    return id;
  };
  const step = async (id: bigint) => {
    await asKeeper.write.rebalance([id]);
    await core.write.process();
    await time.increase(31);
  };
  const lastOrder = async () => (await book.getEvents.Order({}, { fromBlock: 0n })).at(-1)?.args;
  const orders = async () => (await book.getEvents.Order({}, { fromBlock: 0n })).length;
  const opt = (id: bigint) => book.read.option([id]);
  const setBtc = (mark: number, oracle = mark) => core.write.setPx([BTC.readId, btcPx(mark), btcPx(oracle)]);
  const held = async (account: Address) => Number(await core.read.szi([account, BTC.readId]));
  return { core, book, asTrader, asKeeper, asStranger, rogue, newAccount, args, open, openFunded, step, lastOrder, orders, opt, setBtc, held };
}

const lotsOf = (units: bigint) => Number(units / 10n ** 13n); // WAD units → BTC lots (1e-5)

describe("YutoriShapeBook: open", () => {
  it("sizes every shape so it costs its budget, and keeps both strikes", async () => {
    const { book, newAccount, open, opt } = await setup();
    const cases = [
      { shape: SHAPE.CallSpread, m1: 1, m2: 1.2 },
      { shape: SHAPE.PutSpread, m1: 1, m2: 0.8 },
      { shape: SHAPE.Straddle, m1: 1, m2: 1 },
      { shape: SHAPE.Strangle, m1: 0.95, m2: 1.05 },
    ];
    for (const c of cases) {
      const id = await open(await newAccount(), c);
      const o = await opt(id);
      assert.equal(o.shape, c.shape);
      assert.equal(o.strike, wad(60_000 * c.m1));
      assert.equal(o.strike2, wad(60_000 * c.m2));
      const t = Number(o.expiry - o.openedAt) / (365 * DAY);
      const want = 100 / shapePx(c.shape, 60_000, 60_000 * c.m1, 60_000 * c.m2, t);
      const got = Number(o.units) / 1e18;
      assert.ok(Math.abs(got / want - 1) < 1e-4, `shape ${c.shape}: ${got} units vs ${want}`);
      const ev = (await book.getEvents.ShapeOpened({ id }, { fromBlock: 0n })).at(-1)!.args;
      assert.equal(ev.shape, c.shape);
      assert.equal(ev.strike2, o.strike2);
      assert.equal(o.isCall, c.shape !== SHAPE.PutSpread);
    }
  });

  it("reads as a YutoriBook option to YutoriBook's own readers (the same fields first)", async () => {
    const { book, newAccount, open, opt } = await setup();
    const id = await open(await newAccount(), { shape: SHAPE.PutSpread, m1: 1, m2: 0.8 });
    const asOld = await viem.getContractAt("YutoriBook", book.address);
    const old = await asOld.read.option([id]);
    const o = await opt(id);
    for (const k of ["owner", "account", "marketId", "isCall", "status", "expiry", "strike", "units", "vol", "budget", "need", "pricing", "hedge"] as const) assert.deepEqual(old[k], o[k], k);
    assert.deepEqual(old.m, o.m);
    const ev = (await asOld.getEvents.Opened({ id }, { fromBlock: 0n })).at(-1)!.args;
    assert.equal(ev.units, o.units);
    assert.equal(ev.isCall, false);
  });

  it("a spread costs less than its long leg, so the same budget buys more of it", async () => {
    const { newAccount, open, opt } = await setup();
    const spread = await opt(await open(await newAccount(), { shape: SHAPE.CallSpread, m1: 1, m2: 1.2 }));
    const t = 14 / 365;
    const callUnits = 100 / bs(true, 60_000, 60_000, t, VOL);
    assert.ok(Number(spread.units) / 1e18 > callUnits * 1.03);
  });

  it("refuses strikes out of order, an unknown shape, and a size over the market's cap", async () => {
    const { newAccount, open } = await setup();
    const account = await newAccount();
    await reverts(open(account, { shape: SHAPE.Straddle, m1: 1, m2: 1.05 }), "BadQuote");
    await reverts(open(account, { shape: SHAPE.CallSpread, m1: 1, m2: 0.95 }), "BadQuote");
    await reverts(open(account, { shape: SHAPE.CallSpread, m1: 1, m2: 1.005 }), "BadQuote"); // legs under 1% apart
    await reverts(open(account, { shape: SHAPE.PutSpread, m1: 1, m2: 1.1 }), "BadQuote");
    await reverts(open(account, { shape: SHAPE.Strangle, m1: 1.05, m2: 0.95 }), "BadQuote");
    await reverts(open(account, { shape: 0, m1: 1, m2: 1 }), "BadQuote");
    await reverts(open(account, { shape: 5, m1: 1, m2: 1.1 }), "BadQuote");
    await reverts(open(account, { shape: SHAPE.CallSpread, m1: 0.4, m2: 1 }), "BadQuote");
    // a 1%-wide spread for one day is worth a fraction of a percent: far more than 25 budgets
    await reverts(open(account, { shape: SHAPE.CallSpread, m1: 1, m2: 1.01, days: 1 }), "TooLarge");
  });

  it("an in-the-money spread is priced without the vol cushion when that is dearer: the cushion never works for the trader", async () => {
    const { newAccount, open, opt } = await setup();
    const o = await opt(await open(await newAccount(), { shape: SHAPE.CallSpread, m1: 0.8, m2: 1 }));
    const t = Number(o.expiry - o.openedAt) / (365 * DAY);
    const atVol = shapeAt(SHAPE.CallSpread, 60_000, 48_000, 60_000, t, VOL);
    const bare = shapeAt(SHAPE.CallSpread, 60_000, 48_000, 60_000, t, VOL / 1.1);
    assert.ok(bare > atVol, "deep in the money the cushion makes the spread cheaper");
    const got = Number(o.units) / 1e18;
    assert.ok(Math.abs(got / (100 / bare) - 1) < 1e-4, `${got} units vs ${100 / bare} at the bare vol`);
  });

  it("charges the 0.05% fee on every option in the shape: both legs of a straddle or a strangle, one of a spread", async () => {
    const { book, newAccount, open, opt } = await setup();
    const FEE_PAID = parseAbiItem("event FeePaid(address indexed account, uint256 fee)");
    const cases = [
      { shape: SHAPE.CallSpread, m1: 1, m2: 1.2, legs: 1n },
      { shape: SHAPE.PutSpread, m1: 1, m2: 0.8, legs: 1n },
      { shape: SHAPE.Straddle, m1: 1, m2: 1, legs: 2n },
      { shape: SHAPE.Strangle, m1: 0.95, m2: 1.05, legs: 2n },
    ];
    for (const c of cases) {
      const account = await newAccount();
      const id = await open(account, c);
      const units = (await opt(id)).units;
      const fee = (await pub.getLogs({ address: book.address, event: FEE_PAID, args: { account }, fromBlock: 0n })).at(-1)!.args.fee!;
      // BookOps.feeFor at 60,000 (px a WAD): USD·1e6
      const want = (((units * c.legs * 60_000n * E18) / 10n ** 30n) * 5n) / 10_000n;
      assert.equal(fee, want, `shape ${c.shape}: fee ${fee} vs ${want}`);
    }
  });

  it("refuses less than the size the trader was quoted", async () => {
    const { newAccount, open } = await setup();
    await reverts(open(await newAccount(), { minUnits: 10n ** 24n }), "BadQuote");
  });
});

describe("YutoriShapeBook: hedge", () => {
  it("a straddle goes long as the price rises and short as it falls", async () => {
    const { newAccount, openFunded, step, held, setBtc } = await setup();
    const account = await newAccount();
    const id = await openFunded(account, { shape: SHAPE.Straddle });
    await step(id);
    const atm = await held(account);
    await setBtc(63_000);
    await step(id);
    const up = await held(account);
    assert.ok(up > atm && up > 0, `up ${up} vs ${atm}`);
    await setBtc(57_000);
    await step(id);
    assert.ok((await held(account)) < 0, `short below the strike: ${await held(account)}`);
  });

  it("a strangle is flat between its strikes and leans the way the price goes", async () => {
    const { newAccount, openFunded, step, held, setBtc, opt } = await setup();
    const account = await newAccount();
    const id = await openFunded(account, { shape: SHAPE.Strangle, m1: 0.95, m2: 1.05 });
    await step(id);
    const units = lotsOf((await opt(id)).units);
    assert.ok(Math.abs(await held(account)) < units * 0.15, `near flat: ${await held(account)} of ${units}`);
    await setBtc(54_000);
    await step(id);
    assert.ok((await held(account)) < -units * 0.3);
  });

  it("a call spread holds less than a call of its size and never goes short; a put spread never goes long", async () => {
    const { newAccount, openFunded, step, held, setBtc, opt } = await setup();
    const a = await newAccount();
    const cs = await openFunded(a, { shape: SHAPE.CallSpread, m1: 1, m2: 1.2 });
    await step(cs);
    const units = lotsOf((await opt(cs)).units);
    const h = await held(a);
    assert.ok(h > 0 && h < units * 0.6, `call spread delta ${h} of ${units}`);
    await setBtc(45_000);
    await step(cs).catch(() => {});
    assert.ok((await held(a)) >= 0);

    const b = await newAccount();
    await setBtc(60_000);
    const ps = await openFunded(b, { shape: SHAPE.PutSpread, m1: 1, m2: 0.8 });
    await step(ps);
    assert.ok((await held(b)) < 0);
    await setBtc(75_000);
    await step(ps).catch(() => {});
    assert.ok((await held(b)) <= 0);
  });

  it("whatever the hedge module asks, a shape holds only within its own bounds", async () => {
    const { rogue, newAccount, openFunded, asKeeper, lastOrder, orders, opt } = await setup();
    // A call spread asked to go 10x long buys its size; asked to go short, nothing.
    const a = await newAccount(5_000);
    const cs = await openFunded(a, { shape: SHAPE.CallSpread, hedge: rogue.address });
    await asKeeper.write.rebalance([cs]);
    let ord = (await lastOrder())!;
    assert.equal(ord.isBuy, true);
    assert.equal(ord.lots, BigInt(lotsOf((await opt(cs)).units)));
    await rogue.write.setSign([-1n]);
    const b = await newAccount(5_000);
    const cs2 = await openFunded(b, { shape: SHAPE.CallSpread, hedge: rogue.address });
    const before = await orders();
    await asKeeper.write.rebalance([cs2]); // starts it; nothing to trade
    assert.equal(await orders(), before);
    // A straddle may go short, to its size and no further.
    const c = await newAccount(5_000);
    const st = await openFunded(c, { shape: SHAPE.Straddle, hedge: rogue.address });
    await asKeeper.write.rebalance([st]);
    ord = (await lastOrder())!;
    assert.equal(ord.isBuy, false);
    assert.equal(ord.lots, BigInt(lotsOf((await opt(st)).units)));
  });
});

describe("YutoriShapeBook: floor", () => {
  it("closes once the loss reaches the budget, like a single option", async () => {
    const { newAccount, openFunded, step, held, setBtc, opt, asStranger } = await setup();
    const account = await newAccount();
    const id = await openFunded(account, { shape: SHAPE.CallSpread, m1: 1, m2: 1.2 });
    await step(id);
    const h = (await held(account)) / 1e5;
    await setBtc(60_000 - 120 / h);
    await time.increase(31);
    await asStranger.write.rebalance([id]);
    assert.equal((await opt(id)).status, ST.Closing);
  });

  it("shrinks near the floor with the shape's own price", async () => {
    const { newAccount, openFunded, step, held, setBtc, opt, asKeeper } = await setup();
    const account = await newAccount();
    const id = await openFunded(account, { shape: SHAPE.CallSpread, m1: 1, m2: 1.2 });
    await step(id);
    const before = (await opt(id)).units;
    const h = (await held(account)) / 1e5;
    await setBtc(60_000 - 75 / h);
    await time.increase(31);
    await asKeeper.write.rebalance([id]);
    const o = await opt(id);
    assert.equal(o.shrinks, 1);
    assert.ok(o.units <= before / 2n);
  });
});
