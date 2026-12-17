// The Elysium book: calls on tokens hedged in v4 pools, priced by the pool feed's median.
// The PoolManager is a stand-in (mocks/ElyMocks.sol: pools at a set price, v4's flash accounting);
// the real pools are rehearsed on a fork (test/ElyFork.ts).
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { network } from "hardhat";
import { parseEther, toFunctionSelector, type Address } from "viem";

const { viem, networkHelpers } = await network.create();
const { time } = networkHelpers;
const pub = await viem.getPublicClient();

const USDC = (n: number) => BigInt(Math.round(n * 1e6));
const E = (n: number | string) => parseEther(String(n));
const DAY = 86_400;
const ID = 1;

async function reverts(p: Promise<unknown>, name: string) {
  const bare = name.split("(")[0]!;
  const selector = toFunctionSelector(name.includes("(") ? name : `${name}()`);
  await assert.rejects(p, (e: Error) => {
    const text = `${e.message} ${(e as { details?: string }).details ?? ""}`;
    assert.ok(text.includes(bare) || text.includes(selector), `expected ${bare}, got: ${text.slice(0, 400)}`);
    return true;
  });
}

const isqrt = (n: bigint) => {
  if (n < 2n) return n;
  let x = BigInt(Math.floor(Math.sqrt(Number(n))));
  for (;;) {
    const y = (x + n / x) >> 1n;
    if (y >= x && y - x <= 1n) return x * x <= n ? (y * y <= n ? y : x) : x - 1n;
    x = y;
  }
};
/** sqrtPriceX96 for `num/den` raw units of currency1 per raw unit of currency0. */
const sqrtX96 = (num: bigint, den: bigint) => isqrt((num << 192n) / den);
const near = (a: bigint, b: bigint, rel = 0.001) => {
  const d = Number(a > b ? a - b : b - a);
  assert.ok(d <= Math.abs(Number(b)) * rel + 2, `${a} not within ${rel} of ${b}`);
};

type Key = { currency0: Address; currency1: Address; fee: number; tickSpacing: number; hooks: Address };
const ZERO = "0x0000000000000000000000000000000000000000" as Address;
const keyOf = (a: Address, b: Address, fee = 3000): { key: Key; aIs0: boolean } => {
  const aIs0 = BigInt(a) < BigInt(b);
  return { key: { currency0: aIs0 ? a : b, currency1: aIs0 ? b : a, fee, tickSpacing: 60, hooks: ZERO }, aIs0 };
};

async function setup(opts: { tokenDec?: number; cap?: number; sizeX?: number } = {}) {
  const [owner, trader, guardian, stranger, treasury] = await viem.getWalletClients();
  const tokenDec = opts.tokenDec ?? 18;
  const usdc = await viem.deployContract("MockToken", ["USDC", 6]);
  const token = await viem.deployContract("MockToken", ["KNTQ", tokenDec]);
  const whype = await viem.deployContract("MockToken", ["WHYPE", 18]);
  const pm = await viem.deployContract("MockV4", []);
  // Route: token → WHYPE → USDC. HYPE at $40.
  const A = keyOf(token.address, whype.address);
  const B = keyOf(whype.address, usdc.address);
  /** Token at `usd` dollars: WHYPE per token on pool A (raw), USDC per WHYPE on pool B. */
  const setUsd = async (usd: number) => {
    const ppm = BigInt(Math.round(usd * 1e6)); // token price, USD·1e6
    // WHYPE raw per token raw = usd/40 × 10^18 / 10^dec
    const num = ppm * 10n ** 18n;
    const den = 40n * 10n ** 6n * 10n ** BigInt(tokenDec);
    await pm.write.setPrice([A.key, A.aIs0 ? sqrtX96(num, den) : sqrtX96(den, num)]);
  };
  // USDC raw per WHYPE raw = 40e6 / 1e18
  const bNum = 40n * 10n ** 6n;
  const bDen = 10n ** 18n;
  await pm.write.setPrice([B.key, B.aIs0 ? sqrtX96(bNum, bDen) : sqrtX96(bDen, bNum)]);
  await setUsd(0.5);
  for (const t of [usdc, token, whype]) await t.write.mint([pm.address, 10n ** 40n]);

  const feed = await viem.deployContract("PoolFeed", [pm.address, usdc.address, owner.account.address]);
  const hops = [
    { key: A.key, zeroForOne: A.aIs0 },
    { key: B.key, zeroForOne: B.aIs0 },
  ];
  await feed.write.addRoute([ID, token.address, hops]);
  const pricing = await viem.deployContract("FixedVolPricing", [E(1.5)]);
  const hedge = await viem.deployContract("HedgeV1", []);
  const book = await viem.deployContract("ElyBook", [usdc.address, pm.address, feed.address, treasury.account.address, owner.account.address, guardian.account.address]);
  await book.write.setModule([pricing.address, 1, true]);
  await book.write.setModule([hedge.address, 2, true]);
  await book.write.setMarket([ID, opts.sizeX ?? 25, true, USDC(opts.cap ?? 100_000), 100, USDC(1_000_000)]);
  await usdc.write.mint([trader.account.address, USDC(1_000_000)]);
  const asTrader = await viem.getContractAt("ElyBook", book.address, { client: { wallet: trader } });
  const asStranger = await viem.getContractAt("ElyBook", book.address, { client: { wallet: stranger } });
  const asGuardian = await viem.getContractAt("ElyBook", book.address, { client: { wallet: guardian } });
  await (await viem.getContractAt("MockToken", usdc.address, { client: { wallet: trader } })).write.approve([book.address, 2n ** 255n]);

  /** Fifteen samples a minute apart: the feed is warm. */
  const warm = async (n = 15) => {
    for (let i = 0; i < n; i++) {
      await feed.write.poke([[ID]]);
      await time.increase(60);
    }
  };
  await warm();
  const args = (o: Partial<{ moneyness: bigint; days: number; budget: bigint; maxPay: bigint; minUnits: bigint; pricing: Address; hedge: Address; hedgeNow: boolean }> = {}) => ({
    marketId: ID,
    moneyness: o.moneyness ?? E(1),
    expiry: 0n,
    budget: o.budget ?? USDC(50),
    pricing: o.pricing ?? pricing.address,
    hedge: o.hedge ?? hedge.address,
    minUnits: o.minUnits ?? 0n,
    maxPay: o.maxPay ?? USDC(1_000_000),
    hedgeNow: o.hedgeNow ?? false,
    days: o.days ?? 7,
  });
  const withExpiry = async (a: ReturnType<typeof args>) => {
    const now = BigInt((await pub.getBlock()).timestamp);
    const { days, ...rest } = a;
    return { ...rest, expiry: now + BigInt(days * DAY) };
  };
  const openOpt = async (o: Parameters<typeof args>[0] = {}) => {
    const a = await withExpiry(args(o));
    await asTrader.write.open([a]);
    return (await book.read.optionCount()) - 1n;
  };
  const bal = (t: { read: { balanceOf: (a: [Address]) => Promise<bigint> } }, a: Address) => t.read.balanceOf([a]);
  return { owner, trader, guardian, stranger, treasury, usdc, token, whype, pm, feed, pricing, hedge, book, asTrader, asStranger, asGuardian, setUsd, warm, args, withExpiry, openOpt, bal, A, B, tokenDec };
}

describe("pool feed: a median of minute samples along the route", () => {
  it("reads the price along the route, as WAD USD per token", async () => {
    const { feed } = await setup();
    near(await feed.read.spot([ID]), E(0.5), 1e-6);
    near(await feed.read.price([ID]), E(0.5), 1e-6);
  });

  it("also for a token with 6 decimals", async () => {
    const { feed } = await setup({ tokenDec: 6 });
    near(await feed.read.spot([ID]), E(0.5), 1e-6);
  });

  it("no price before fifteen samples; samples a minute apart at most; stale after three minutes", async () => {
    const { feed, pm, usdc, owner } = await setup();
    const f2 = await viem.deployContract("PoolFeed", [pm.address, usdc.address, owner.account.address]);
    await reverts(f2.read.price([ID]), "NoPrice");
    // A second poke in the same minute is skipped.
    const before = await feed.read.lastPoke([ID]);
    await feed.write.poke([[ID]]);
    await feed.write.poke([[ID]]);
    assert.ok((await feed.read.lastPoke([ID])) >= before);
    await time.increase(4 * 60);
    await reverts(feed.read.price([ID]), "Stale");
  });

  it("one moment's spike moves neither the median nor what the book will trade at", async () => {
    const { feed, setUsd, warm } = await setup();
    // Seven samples at twice the price: under half of fifteen, the median holds.
    await setUsd(1);
    await warm(7);
    near(await feed.read.price([ID]), E(0.5), 1e-6);
    assert.equal(await feed.read.spotNear([ID, await feed.read.price([ID])]), false);
    // Held for eight samples, it is the price.
    await warm(1);
    near(await feed.read.price([ID]), E(1), 1e-6);
  });

  it("only the owner adds routes; a route must run from the token to USDC through live pools", async () => {
    const { feed, token, whype, A, B, usdc } = await setup();
    const [, , , stranger] = await viem.getWalletClients();
    const asStranger = await viem.getContractAt("PoolFeed", feed.address, { client: { wallet: stranger } });
    await assert.rejects(asStranger.write.addRoute([2, token.address, [{ key: A.key, zeroForOne: A.aIs0 }]]));
    await reverts(feed.write.addRoute([ID, token.address, [{ key: A.key, zeroForOne: A.aIs0 }, { key: B.key, zeroForOne: B.aIs0 }]]), "Listed");
    // Ends on WHYPE, not USDC.
    await reverts(feed.write.addRoute([2, token.address, [{ key: A.key, zeroForOne: A.aIs0 }]]), "BadRoute");
    // Wrong direction.
    await reverts(feed.write.addRoute([2, token.address, [{ key: A.key, zeroForOne: !A.aIs0 }, { key: B.key, zeroForOne: B.aIs0 }]]), "BadRoute");
    // A pool never initialized.
    const C = keyOf(token.address, usdc.address, 500);
    await reverts(feed.write.addRoute([2, token.address, [{ key: C.key, zeroForOne: C.aIs0 }]]), "BadRoute");
    void whype;
  });
});

describe("Elysium book: open", () => {
  it("takes the budget, room for the whole size and the fee; the fee goes to the treasury", async () => {
    const { book, usdc, trader, treasury, openOpt, bal } = await setup();
    const t0 = await bal(usdc, trader.account.address);
    const id = await openOpt();
    const o = await book.read.option([id]);
    assert.equal(o.status, 1);
    const need = (USDC(50) * 105n) / 100n + (o.units * o.strike) / 10n ** 30n;
    near(o.deposit, need, 1e-6);
    assert.equal(o.cash, o.deposit);
    const fee = (o.notional * 5n) / 10_000n;
    assert.equal(t0 - (await bal(usdc, trader.account.address)), o.deposit + fee);
    assert.equal(await bal(usdc, treasury.account.address), fee);
    near(o.strike, E(0.5), 1e-6);
    // A 50 USD call: its notional within the market's 25 budgets.
    assert.ok(o.notional <= USDC(50 * 25));
  });

  it("refuses: over what the trader allowed, over the cap, a stopped market, unknown modules, a term out of range, a spot off the median", async () => {
    const { book, asTrader, args, withExpiry, setUsd, owner } = await setup({ cap: 300 });
    await reverts(asTrader.write.open([await withExpiry(args({ maxPay: USDC(10) }))]), "TooMuch");
    await reverts(asTrader.write.open([await withExpiry(args({ budget: USDC(100) }))]), "OverCap");
    await reverts(asTrader.write.open([await withExpiry(args({ days: 0.5 }))]), "BadTerm");
    await reverts(asTrader.write.open([await withExpiry(args({ budget: USDC(10) }))]), "BadQuote");
    await reverts(asTrader.write.open([await withExpiry(args({ pricing: owner.account.address }))]), "BadModule");
    await setUsd(0.53);
    await reverts(asTrader.write.open([await withExpiry(args())]), "SpotOff");
    await setUsd(0.5);
    await book.write.setMarket([ID, 10, false, USDC(300), 100, USDC(1_000_000)]);
    await reverts(asTrader.write.open([await withExpiry(args())]), "BadMarket");
  });

  it("refuses a quote the pricing module bent: wrong size or wrong strike", async () => {
    const { pricing, asTrader, args, withExpiry } = await setup();
    await pricing.write.set([E(1.5), E(1.05)]);
    await reverts(asTrader.write.open([await withExpiry(args())]), "BadQuote");
    await pricing.write.set([E(1.5), E(1)]);
    await pricing.write.setStrikeMult([E(1.01)]);
    await reverts(asTrader.write.open([await withExpiry(args())]), "BadQuote");
  });

  it("refuses a size past the market's limit", async () => {
    const { asTrader, args, withExpiry } = await setup({ sizeX: 2 });
    await reverts(asTrader.write.open([await withExpiry(args({ moneyness: E(1.3) }))]), "TooLarge");
  });
});

describe("Elysium book: hedging", () => {
  it("hedgeNow: the open buys its delta in the same transaction; if that trade cannot go, nothing opens", async () => {
    const { book, pm, openOpt, asTrader, withExpiry, args, A } = await setup();
    const id = await openOpt({ hedgeNow: true });
    const o = await book.read.option([id]);
    const share = Number(o.held) / Number(o.units);
    assert.ok(share > 0.5 && share < 0.65, `share ${share}`);
    assert.equal((await book.simulate.rebalance([id])).result, false);
    await pm.write.setSkim([A.key, 200]); // the pool pays 2% short: past the market's 1%
    const n = await book.read.optionCount();
    await assert.rejects(asTrader.write.open([await withExpiry(args({ hedgeNow: true }))]));
    assert.equal(await book.read.optionCount(), n);
    await asTrader.write.open([await withExpiry(args())]); // without it, it opens and waits for the keeper
  });

  it("buys its delta in the token, then trades only past the band", async () => {
    const { book, token, openOpt, bal } = await setup();
    const id = await openOpt();
    await book.write.rebalance([id]);
    const o = await book.read.option([id]);
    // ATM call, 7 days at 150%: delta a little over a half.
    const share = Number(o.held) / Number(o.units);
    assert.ok(share > 0.5 && share < 0.65, `share ${share}`);
    assert.equal(await bal(token, book.address), o.held);
    // Nothing moved: within the band, no trade.
    const sim = await book.simulate.rebalance([id]);
    assert.equal(sim.result, false);
  });

  it("buys more as the price rises, sells as it falls, never more than its size", async () => {
    const { book, openOpt, setUsd, warm } = await setup();
    const id = await openOpt();
    await book.write.rebalance([id]);
    const h0 = (await book.read.option([id])).held;
    await setUsd(0.6);
    await warm();
    await book.write.rebalance([id]);
    const h1 = (await book.read.option([id])).held;
    assert.ok(h1 > h0);
    await setUsd(0.45);
    await warm();
    await book.write.rebalance([id]);
    const o = await book.read.option([id]);
    assert.ok(o.held < h1);
    assert.ok(o.held <= o.units);
  });

  it("does not trade while the spot is off the median", async () => {
    const { book, openOpt, setUsd } = await setup();
    const id = await openOpt();
    await setUsd(0.6);
    const sim = await book.simulate.rebalance([id]);
    assert.equal(sim.result, false);
  });

  it("a swap that pays out short of the median less 1% reverts, and so does one that cannot take it all", async () => {
    const { book, pm, A, openOpt } = await setup();
    const id = await openOpt();
    await pm.write.setSkim([A.key, 200]);
    await reverts(book.write.rebalance([id]), "Short");
    await pm.write.setSkim([A.key, 0]);
    await pm.write.setShort([A.key, 100]);
    await assert.rejects(book.write.rebalance([id]));
    await pm.write.setShort([A.key, 0]);
    await book.write.rebalance([id]);
  });

  it("a hedge module asking for too much is clamped to the size; a silent or broken one falls back to the call's own delta", async () => {
    const { book, asTrader, withExpiry, args } = await setup();
    const rogue = await viem.deployContract("RogueHedge", []);
    await rogue.write.set([E(1_000_000), false]);
    await book.write.setModule([rogue.address, 2, true]);
    await asTrader.write.open([await withExpiry(args({ hedge: rogue.address }))]);
    const id = (await book.read.optionCount()) - 1n;
    await book.write.rebalance([id]);
    let o = await book.read.option([id]);
    assert.ok(o.held <= o.units);
    assert.ok(o.cash >= 0n);
    // Broken (reverts, burns its gas): the call's own delta, and the floor buffer at its cap.
    await rogue.write.set([0n, true]);
    await book.write.rebalance([id]);
    o = await book.read.option([id]);
    assert.ok(o.held <= o.units);
    assert.equal(await book.read.floorOf([id]), -((o.budget * 9n) / 10n));
    // Too few bytes back: the call's own delta. A huge blob back: only its first word is read
    // (zero: hold nothing), and it cannot run the step out of gas.
    for (const [name, holds] of [["MuteHedge", true], ["BombHedge", false]] as const) {
      const m = await viem.deployContract(name, []);
      await book.write.setModule([m.address, 2, true]);
      await asTrader.write.open([await withExpiry(args({ hedge: m.address }))]);
      const j = (await book.read.optionCount()) - 1n;
      await book.write.rebalance([j], { gas: 3_000_000n });
      const q = await book.read.option([j]);
      assert.equal(q.held > 0n, holds, name);
      assert.ok(q.held <= q.units);
    }
  });

  it("options keep their money apart: what the book holds is the sum of what each holds", async () => {
    const { book, usdc, token, openOpt, setUsd, warm, bal, treasury } = await setup();
    const ids = [await openOpt(), await openOpt({ moneyness: E(1.1), budget: USDC(80) }), await openOpt({ moneyness: E(0.95), days: 3 })];
    for (const id of ids) await book.write.rebalance([id]);
    await setUsd(0.58);
    await warm();
    for (const id of ids) await book.write.rebalance([id]);
    let cash = 0n;
    let held = 0n;
    for (const id of ids) {
      const o = await book.read.option([id]);
      cash += o.cash;
      held += o.held;
    }
    assert.equal(await bal(usdc, book.address), cash);
    assert.equal(await bal(token, book.address), held);
    void treasury;
  });
});

describe("Elysium book: close, floor, expiry, withdraw", () => {
  it("before expiry only the owner may close (early); it sells everything and the owner takes the USDC once", async () => {
    const { book, asTrader, asStranger, usdc, trader, stranger, openOpt, bal } = await setup();
    const id = await openOpt();
    await book.write.rebalance([id]);
    await reverts(asStranger.write.close([id]), "NotOwner");
    await asTrader.write.close([id]);
    const o = await book.read.option([id]);
    assert.equal(o.status, 2);
    assert.equal(o.early, true);
    assert.equal(o.held, 0n);
    // Bought and sold at the same price, less the pools' 0.3% each way twice: a small loss.
    assert.ok(o.result < 0n && o.result > -USDC(5), `result ${o.result}`);
    await reverts(asStranger.write.withdraw([id, stranger.account.address]), "NotOwner");
    const t0 = await bal(usdc, trader.account.address);
    await asTrader.write.withdraw([id, trader.account.address]);
    assert.equal((await bal(usdc, trader.account.address)) - t0, o.cash);
    await reverts(asTrader.write.withdraw([id, trader.account.address]), "NotClosed");
  });

  it("past expiry anyone may close; a call that ended in the money pays back more than went in", async () => {
    const { book, asStranger, openOpt, setUsd, warm } = await setup();
    const id = await openOpt({ days: 2 });
    await book.write.rebalance([id]);
    for (const p of [0.55, 0.62, 0.7]) {
      await setUsd(p);
      await warm();
      await book.write.rebalance([id]);
    }
    await time.increase(2 * DAY);
    await warm();
    await asStranger.write.close([id]);
    const o = await book.read.option([id]);
    assert.equal(o.status, 2);
    assert.equal(o.early, false);
    assert.ok(o.result > 0n, `result ${o.result}`);
  });

  it("a slow fall: the hedge sheds its delta and shrinks, and the loss stays inside the budget", async () => {
    const { book, openOpt, setUsd, warm } = await setup();
    const id = await openOpt({ budget: USDC(50) });
    await book.write.rebalance([id]);
    for (let p = 0.49; p > 0.2; p -= 0.01) {
      await setUsd(p);
      await warm();
      await book.write.rebalance([id]);
    }
    const o = await book.read.option([id]);
    assert.equal(o.status, 1);
    assert.equal(o.shrinks, 2);
    const feed = await viem.getContractAt("PoolFeed", await book.read.feed());
    const eq = await book.read.equityAt([id, await feed.read.price([ID])]);
    assert.ok(eq < 0n && eq > (await book.read.floorOf([id])), `equity ${eq}`);
  });

  it("a jump through the floor: the next step closes it, and its notional leaves the cap", async () => {
    const { book, openOpt, setUsd, warm } = await setup();
    const id = await openOpt({ budget: USDC(50) });
    await book.write.rebalance([id]);
    await setUsd(0.3);
    await warm(8);
    await book.write.rebalance([id]);
    const o = await book.read.option([id]);
    assert.equal(o.status, 2);
    assert.ok(o.result < (await book.read.floorOf([id])), `result ${o.result}`);
    assert.ok(o.cash > 0n);
    assert.equal((await book.read.markets([ID]))[3], 0n);
  });

  it("a close that cannot trade for a day past expiry: the owner takes USDC and tokens as they are", async () => {
    const { book, asTrader, token, trader, openOpt, pm, A, warm, bal } = await setup();
    const id = await openOpt({ days: 2 });
    await book.write.rebalance([id]);
    await time.increase(2 * DAY);
    await warm();
    await pm.write.setSkim([A.key, 5_000]); // the pool pays half: every close reverts
    await assert.rejects(book.write.close([id]));
    await reverts(asTrader.write.closeInKind([id]), "NotYet");
    await time.increase(DAY);
    await asTrader.write.closeInKind([id]);
    const o = await book.read.option([id]);
    const held = o.held;
    assert.ok(held > 0n);
    await asTrader.write.withdraw([id, trader.account.address]);
    assert.equal(await bal(token, trader.account.address), held);
  });

  it("a stale feed stops trading", async () => {
    const { book, openOpt } = await setup();
    const id = await openOpt({ days: 2 });
    await time.increase(10 * 60);
    await reverts(book.write.rebalance([id]), "Stale");
  });

  it("too little left to sell: the close hands it back as tokens instead of a swap a pool may refuse", async () => {
    const { book, asTrader, token, trader, setUsd, warm, withExpiry, args, bal } = await setup();
    const rogue = await viem.deployContract("RogueHedge", []);
    await book.write.setModule([rogue.address, 2, true]);
    await rogue.write.set([E(40), false]); // 40 tokens: $20 at $0.50
    await asTrader.write.open([await withExpiry(args({ hedge: rogue.address }))]);
    const id = (await book.read.optionCount()) - 1n;
    await book.write.rebalance([id]);
    const held = (await book.read.option([id])).held;
    assert.ok(held > E(39) && held <= E(40), `held ${held}`);
    await setUsd(0.3); // now $12: under the smallest trade
    await warm();
    await asTrader.write.close([id]);
    const o = await book.read.option([id]);
    assert.equal(o.status, 2);
    assert.equal(o.held, held);
    await asTrader.write.withdraw([id, trader.account.address]);
    assert.equal(await bal(token, trader.account.address), held);
  });
});

describe("Elysium book: trade sizes and bands", () => {
  it("no hedge trade under $15", async () => {
    const { book, asTrader, withExpiry, args } = await setup();
    const rogue = await viem.deployContract("RogueHedge", []);
    await book.write.setModule([rogue.address, 2, true]);
    await rogue.write.set([E(20), false]); // $10 of tokens
    await asTrader.write.open([await withExpiry(args({ hedge: rogue.address }))]);
    const id = (await book.read.optionCount()) - 1n;
    assert.equal((await book.simulate.rebalance([id])).result, false);
    await rogue.write.set([E(40), false]); // $20
    assert.equal((await book.simulate.rebalance([id])).result, true);
  });

  it("a market's slippage is set between 0.1% and 3%", async () => {
    const { book } = await setup();
    await reverts(book.write.setMarket([ID, 10, true, USDC(1_000), 5, USDC(1_000)]), "BadMarket");
    await reverts(book.write.setMarket([ID, 10, true, USDC(1_000), 301, USDC(1_000)]), "BadMarket");
    await reverts(book.write.setMarket([ID, 10, true, USDC(1_000), 300, USDC(14)]), "BadMarket");
    await book.write.setMarket([ID, 10, true, USDC(1_000), 300, USDC(1_000)]);
    assert.equal((await book.read.markets([ID]))[4], 300);
  });

  it("a thin pool takes the hedge in steps: no trade past the market's largest, the next step goes on", async () => {
    const { book, openOpt } = await setup();
    await book.write.setMarket([ID, 25, true, USDC(100_000), 100, USDC(40)]);
    const id = await openOpt();
    const start = (await book.read.option([id])).cash;
    await book.write.rebalance([id]);
    const one = (await book.read.option([id])).cash;
    assert.equal(start - one, USDC(40));
    await book.write.rebalance([id]);
    assert.equal(one - (await book.read.option([id])).cash, USDC(40));
    let steps = 2;
    while ((await book.simulate.rebalance([id])).result) {
      await book.write.rebalance([id]);
      steps++;
    }
    const o = await book.read.option([id]);
    const share = Number(o.held) / Number(o.units);
    assert.ok(steps > 2 && share > 0.45, `steps ${steps}, share ${share}`);
  });

  it("a wider band trades less often: a move a 5% band trades on, a 12% band lets pass", async () => {
    const { book, asTrader, withExpiry, args, setUsd, warm } = await setup();
    await reverts(viem.deployContract("HedgeBand", [E(0.3)]), "BadBand");
    const wide = await viem.deployContract("HedgeBand", [E(0.12)]);
    await book.write.setModule([wide.address, 2, true]);
    const a = await withExpiry(args());
    await asTrader.write.open([a]);
    const narrowId = (await book.read.optionCount()) - 1n;
    await asTrader.write.open([{ ...a, hedge: wide.address }]);
    const wideId = narrowId + 1n;
    await book.write.rebalance([narrowId]);
    await book.write.rebalance([wideId]);
    // +4%: the delta moves about 0.075 of the size, past 5%, short of 12%.
    await setUsd(0.52);
    await warm();
    assert.equal((await book.simulate.rebalance([narrowId])).result, true);
    assert.equal((await book.simulate.rebalance([wideId])).result, false);
  });
});

describe("Elysium book: roles", () => {
  it("the guardian may pause and stop or shrink a market at once, never undo either; only the owner sets things up", async () => {
    const { book, asGuardian, asStranger, asTrader, args, withExpiry, owner } = await setup();
    await asGuardian.write.setPaused([true]);
    await reverts(asTrader.write.open([await withExpiry(args())]), "IsPaused");
    await reverts(asGuardian.write.setPaused([false]), "NotOwner");
    await book.write.setPaused([false]);
    await asGuardian.write.guardMarket([ID, true, USDC(1_000)]);
    await reverts(asGuardian.write.guardMarket([ID, true, USDC(2_000)]), "NotOwner");
    await asGuardian.write.guardMarket([ID, false, USDC(1_000)]);
    await reverts(asGuardian.write.guardMarket([ID, true, USDC(1_000)]), "NotOwner");
    await assert.rejects(asStranger.write.setMarket([ID, 10, true, USDC(1), 100, USDC(1_000)]));
    await assert.rejects(asStranger.write.setModule([owner.account.address, 1, true]));
    await reverts(asStranger.write.setPaused([true]), "NotOwner");
  });

  it("the PoolManager is the only one who may call back", async () => {
    const { asStranger } = await setup();
    await reverts(asStranger.write.unlockCallback(["0x"]), "NotPoolManager");
  });
});
