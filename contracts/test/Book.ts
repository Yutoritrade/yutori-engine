// The on-chain book against a small HyperCore (contracts/mocks/MockHyperCore.sol) placed at the real
// precompile and CoreWriter addresses. Actions queue up and run only on `core.process()`, the way
// Hyperliquid runs them a moment after the EVM call, so every in-flight gap can be tested.
// The mock follows what was checked on Hyperliquid testnet: under-$10 orders are dropped except a
// reduce-only order closing the whole position, a rejected action never reverts, actions run in
// order, and an increasing order needs 20x initial margin.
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
const SPOT = 4294967295;
const E18 = 10n ** 18n;
const USD = (n: number) => BigInt(Math.round(n * 1e6));
const DAY = 86_400;
const BTC = { orderAsset: 3, readId: 3, dex: 0, szDecimals: 5, maxLeverage: 40, maxSizeX: 25, coverable: true, live: true };
const SILVER = { orderAsset: 110026, readId: 10026, dex: 1, szDecimals: 2, maxLeverage: 25, maxSizeX: 10, coverable: false, live: true };
const btcPx = (usd: number) => BigInt(Math.round(usd * 10)); // read price for szDecimals 5
const silverPx = (usd: number) => BigInt(Math.round(usd * 10_000)); // szDecimals 2
const ST = { Funding: 1, Active: 2, Closing: 3, Closed: 4, Void: 5 };
/** The book's fee goes to the treasury's spot on Hyperliquid: what it holds is every fee paid so far. */
const TREASURY = "0xF721B7b71f43b0b2b36e1d0B835181e893BdD85f";
const FEE_PAID = parseAbiItem("event FeePaid(address indexed account, uint256 fee)");
/** The fees the book charged an account (BookOps.payFee, logged by the book), all together. */
const feesOf = async (book: Address, account: Address) =>
  (await pub.getLogs({ address: book, event: FEE_PAID, args: { account }, fromBlock: 0n })).reduce((t, l) => t + l.args.fee!, 0n);

async function reverts(p: Promise<unknown>, name: string) {
  const selector = toFunctionSelector(name.includes("(") ? name : `${name}()`);
  const bare = name.split("(")[0]!;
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

type Over = Partial<{ marketId: number; isCall: boolean; moneyness: bigint; days: number; budget: bigint; hedge: Address; pricing: Address; needCover: boolean; minUnits: bigint }>;

async function setup() {
  const [owner, guardian, trader, keeper, stranger] = await viem.getWalletClients();
  await place("MockHyperCore", CORE);
  for (const a of PRECOMPILES) await place("PrecompileStub", a);
  await place("CoreWriterStub", WRITER);
  const core = await viem.getContractAt("MockHyperCore", CORE);
  await core.write.setMarket([BTC.orderAsset, BTC.readId, BTC.dex, BTC.szDecimals, BTC.maxLeverage, false]);
  await core.write.setPx([BTC.readId, btcPx(60_000), btcPx(60_000)]);
  await core.write.setMarket([SILVER.orderAsset, SILVER.readId, SILVER.dex, SILVER.szDecimals, SILVER.maxLeverage, false]);
  await core.write.setPx([SILVER.readId, silverPx(50), silverPx(50)]);
  for (const r of [BTC.readId, SILVER.readId]) await core.write.setDead([r, false]); // the mock's storage outlives a test

  const ops = await viem.deployContract("BookOps", []);
  const book = await viem.deployContract("YutoriBook", [owner.account.address, guardian.account.address], { libraries: { BookOps: ops.address } });
  await book.write.setMarket([0n, BTC]);
  await book.write.setMarket([1n, SILVER]);
  const pricing = await viem.deployContract("FixedVolPricing", [6n * 10n ** 17n]); // 60%
  const hedge = await viem.deployContract("HedgeV1", []);
  await book.write.setModule([pricing.address, 1, true, USD(1_000_000)]);
  await book.write.setModule([hedge.address, 2, true, USD(1_000_000)]);

  const as = (w: typeof trader) => viem.getContractAt("YutoriBook", book.address, { client: { wallet: w } });
  const asTrader = await as(trader);
  const asKeeper = await as(keeper);
  const asStranger = await as(stranger);

  const newAccount = async (fund = 1_000, dex = 0) => {
    const { result } = await asTrader.simulate.newAccount({ account: trader.account });
    await asTrader.write.newAccount();
    if (fund) await core.write.fund([result, dex, USD(fund)]);
    return result as Address;
  };
  const openArgs = async (account: Address, over: Over = {}) => {
    const now = Number((await pub.getBlock()).timestamp);
    return {
      account,
      marketId: over.marketId ?? 0,
      isCall: over.isCall ?? true,
      moneyness: over.moneyness ?? E18,
      expiry: BigInt(now + (over.days ?? 14) * DAY),
      budget: over.budget ?? USD(100),
      pricing: over.pricing ?? pricing.address,
      hedge: over.hedge ?? hedge.address,
      needCover: over.needCover ?? false,
      minUnits: over.minUnits ?? 0n,
    };
  };
  const open = async (account: Address, over: Over = {}) => {
    const args = await openArgs(account, over);
    const { result } = await asTrader.simulate.open([args], { account: trader.account });
    await asTrader.write.open([args]);
    return result as bigint;
  };
  /** Open and let the collateral land: still Funding until a rebalance starts it. */
  const openFunded = async (account: Address, over: Over = {}) => {
    const id = await open(account, over);
    await core.write.process();
    return id;
  };
  /** Open, start, and let the first hedge order land. */
  const openHedged = async (account: Address, over: Over = {}) => {
    const id = await openFunded(account, over);
    await asKeeper.write.rebalance([id]);
    await core.write.process();
    return id;
  };
  const lastOrder = async () => (await book.getEvents.Order({}, { fromBlock: 0n })).at(-1)!.args;
  const opt = (id: bigint) => book.read.option([id]);
  const setBtc = (mark: number, oracle = mark) => core.write.setPx([BTC.readId, btcPx(mark), btcPx(oracle)]);
  const held = async (account: Address, readId = BTC.readId) => Number(await core.read.szi([account, readId]));
  return { owner, guardian, trader, keeper, stranger, core, book, asTrader, asKeeper, asStranger, pricing, hedge, newAccount, openArgs, open, openFunded, openHedged, lastOrder, opt, setBtc, held, as };
}

describe("YutoriBook: accounts", () => {
  it("an account acts only for the book, and the template can never be set up", async () => {
    const { book, newAccount, stranger } = await setup();
    const acct = await viem.getContractAt("OptionAccount", await newAccount(0), { client: { wallet: stranger } });
    await reverts(acct.write.act(["0x01"]), "NotBook");
    await reverts(acct.write.init([stranger.account.address]), "Initialized");
    const impl = await viem.getContractAt("OptionAccount", await book.read.accountImpl(), { client: { wallet: stranger } });
    await reverts(impl.write.init([stranger.account.address]), "Initialized");
  });

  it("money leaves an account only on its owner's word, never while an option runs, and to where they say", async () => {
    const { core, asTrader, asStranger, newAccount, open, trader, stranger, opt } = await setup();
    const account = await newAccount(1_000);
    await reverts(asStranger.write.withdraw([account, 0, USD(10), stranger.account.address]), "NotOwner");
    const id = await open(account);
    await reverts(asTrader.write.withdraw([account, 0, USD(10), trader.account.address]), "AccountBusy");
    await core.write.process();
    await asTrader.write.close([id]); // still funding: the owner calls it off
    assert.equal((await opt(id)).status, ST.Void);
    await asTrader.write.withdraw([account, SPOT, USD(500), stranger.account.address]);
    await core.write.process();
    assert.equal(await core.read.spot([stranger.account.address]), USD(500));
  });

  it("a huge withdrawal amount reverts instead of wrapping around", async () => {
    const { asTrader, newAccount, trader } = await setup();
    const account = await newAccount(0);
    await reverts(asTrader.write.withdraw([account, 0, 2n ** 62n, trader.account.address]), "SafeCastOverflowedUintDowncast(uint8,uint256)");
  });
});

describe("audit: a withdrawal still in flight cannot back an option", () => {
  it("no open right after a withdrawal", async () => {
    const { asTrader, newAccount, openArgs, trader } = await setup();
    const account = await newAccount(1_000);
    await asTrader.write.withdraw([account, 0, USD(500), trader.account.address]);
    await reverts(asTrader.write.open([await openArgs(account)]), "AccountBusy");
    await time.increase(61);
    await reverts(asTrader.write.open([await openArgs(account)]), "AccountBusy"); // a minute on, still not landed
  });

  it("audit 2: a withdrawal that lands late still holds the account until it has visibly left", async () => {
    const { core, asTrader, newAccount, openArgs, trader } = await setup();
    const account = await newAccount(1_000);
    await asTrader.write.withdraw([account, 0, USD(500), trader.account.address]);
    await time.increase(61);
    await reverts(asTrader.write.open([await openArgs(account)]), "AccountBusy");
    await core.write.process(); // it lands
    await asTrader.write.open([await openArgs(account)]);
  });

  it("money that leaves before the option starts voids it: no starting value is taken until it has landed", async () => {
    const { core, asKeeper, newAccount, open, opt } = await setup();
    const account = await newAccount(1_000);
    const id = await open(account);
    await core.write.fund([account, 0, -USD(1_000)]); // gone before the collateral move ran
    await core.write.process();
    await time.increase(31);
    await asKeeper.write.rebalance([id]);
    const o = await opt(id);
    assert.equal(o.status, ST.Void);
    assert.equal(o.overshoot, 0n);
  });
});

describe("YutoriBook: open", () => {
  it("starts only once the collateral is in place, keeping only what the option needs on perps", async () => {
    const { core, book, asKeeper, newAccount, open, opt } = await setup();
    const account = await newAccount(1_000);
    const id = await open(account);
    assert.equal((await opt(id)).status, ST.Funding);
    await core.write.process();
    const o = await opt(id);
    assert.equal(await core.read.accountValue([account, 0]), o.need);
    const fee = await feesOf(book.address, account);
    assert.ok(fee > 0n, "the book's fee went to the treasury");
    assert.equal(await core.read.spot([account]), USD(1_000) - o.need - fee);
    await asKeeper.write.rebalance([id]);
    const started = await opt(id);
    assert.equal(started.status, ST.Active);
    assert.equal(started.deposit, USD(1_000) - fee); // the fee left before the starting value was read
    assert.ok((await book.read.equity([id])) <= 0n);
  });

  it("collateral is the budget with a cushion plus the full hedge's initial margin", async () => {
    const { newAccount, open, opt } = await setup();
    const id = await open(await newAccount(1_000));
    const o = await opt(id);
    const notional = (o.units * 60_000n * E18) / 10n ** 30n;
    assert.equal(o.need, (USD(100) * 105n) / 100n + notional / 20n);
  });

  it("refuses an account without enough money, an unapproved module, a bad term or moneyness", async () => {
    const { asTrader, newAccount, openArgs, stranger } = await setup();
    await reverts(asTrader.write.open([await openArgs(await newAccount(50))]), "Underfunded");
    const rich = await newAccount(1_000);
    await reverts(asTrader.write.open([await openArgs(rich, { hedge: stranger.account.address })]), "BadModule");
    await reverts(asTrader.write.open([{ ...(await openArgs(rich)), expiry: BigInt(Number((await pub.getBlock()).timestamp) + 3_600) }]), "BadTerm");
    await reverts(asTrader.write.open([await openArgs(rich, { moneyness: 3n * E18 })]), "BadQuote");
  });

  it("refuses a quote that is not what the option costs, a strike not where asked, or a size over the market's cap", async () => {
    const { asTrader, newAccount, openArgs, pricing } = await setup();
    const account = await newAccount(10_000);
    await pricing.write.set([6n * 10n ** 17n, (105n * E18) / 100n]);
    await reverts(asTrader.write.open([await openArgs(account)]), "BadQuote");
    await pricing.write.set([6n * 10n ** 17n, E18]);
    await pricing.write.setStrikeMult([E18 / 2n]); // a module quoting a deep ITM strike for an ATM ask
    await reverts(asTrader.write.open([await openArgs(account)]), "BadQuote");
    await pricing.write.setStrikeMult([E18]);
    await reverts(asTrader.write.open([await openArgs(account, { moneyness: (14n * E18) / 10n, days: 2 })]), "TooLarge");
    await reverts(asTrader.write.open([await openArgs(account, { marketId: 1, moneyness: (12n * E18) / 10n, days: 2 })]), "TooLarge"); // SILVER caps at 10x
  });

  it("an option held back by the size cap opens at the cap, for less than its budget, and still risks the budget at most", async () => {
    const { core, asTrader, asKeeper, newAccount, openArgs, pricing, openHedged, opt, setBtc } = await setup();
    const args = async (a: Address, over: Over = {}) => openArgs(a, { days: 1.25, ...over });
    // Unclipped, a day at the money is over the cap: refused as before.
    await reverts(asTrader.write.open([await args(await newAccount(5_000))]), "TooLarge");
    await pricing.write.setCap([25n]);
    const account = await newAccount(5_000);
    const id = await openHedged(account, { days: 1.25 });
    const o = await opt(id);
    assert.equal(o.status, ST.Active);
    assert.equal((o.units * 60_000n + E18 - 1n) / E18, 2_500n); // 25 budgets, rounded down
    assert.equal(o.budget, USD(100));
    assert.ok(USD(105) + USD(2_500) / 20n - o.need <= 1n);
    // The price falls away: the option is worth nothing, the loss stays well inside the budget.
    await setBtc(57_000);
    for (let i = 0; i < 4; i++) {
      await asKeeper.write.rebalance([id]).catch(() => {});
      await core.write.process();
      await time.increase(35);
    }
    const lost = -Number((await opt(id)).status === ST.Active ? await (await viem.getContractAt("YutoriBook", asTrader.address)).read.equity([id]) : (await opt(id)).result) / 1e6;
    assert.ok(lost > 0 && lost <= 100, `lost ${lost}`);
  });

  it("only an option at the cap may cost less than its budget, and not next to nothing", async () => {
    const { asTrader, newAccount, openArgs, pricing } = await setup();
    const account = await newAccount(5_000);
    await pricing.write.setCap([20n]); // a module selling short of the cap
    await reverts(asTrader.write.open([await openArgs(account, { days: 1.25 })]), "BadQuote");
    await pricing.write.setCap([25n]);
    await reverts(asTrader.write.open([await openArgs(account, { days: 1.25, moneyness: (115n * E18) / 100n })]), "TooLarge"); // worth under 5% of it
    const a = await openArgs(account, { days: 1.25 });
    await reverts(asTrader.write.open([{ ...a, minUnits: E18 }]), "BadQuote"); // the trader's own least size holds
    await asTrader.write.open([a]);
  });

  it("a market with a coarse price lists small and uncovered only, and its options are hedged", async () => {
    const { core, book, asKeeper, openHedged, newAccount, held, pricing } = await setup();
    const PUMP = { orderAsset: 90, readId: 90, dex: 0, szDecimals: 0, maxLeverage: 10, maxSizeX: 10, coverable: false, live: true };
    await core.write.setMarket([90, 90, 0, 0, 10, false]);
    await core.write.setDead([90, false]);
    await core.write.setPx([90, 2_322n, 2_322n]); // $0.002322
    await reverts(book.write.setMarket([2n, { ...PUMP, coverable: true }]), "BadMarket");
    await reverts(book.write.setMarket([2n, { ...PUMP, maxSizeX: 11 }]), "BadMarket");
    await core.write.setPx([90, 999n, 999n]);
    await reverts(book.write.setMarket([2n, PUMP]), "BadMarket");
    await core.write.setPx([90, 2_322n, 2_322n]);
    await book.write.setMarket([2n, PUMP]);
    await pricing.write.setCap([10n]);
    const account = await newAccount(5_000);
    const id = await openHedged(account, { marketId: 2, days: 30 });
    const o = await book.read.option([id]);
    const share = (await held(account, 90)) / (Number(o.units) / 1e18);
    assert.ok(share > 0.45 && share < 0.7, `holds ${share} of the option`);
    await core.write.setPx([90, 2_800n, 2_800n]);
    await time.increase(35);
    await asKeeper.write.rebalance([id]);
    await core.write.process();
    assert.ok((await held(account, 90)) / (Number(o.units) / 1e18) > share + 0.1);
  });

  it("refuses to open while the mark is more than 1% off the oracle", async () => {
    const { asTrader, newAccount, openArgs, setBtc } = await setup();
    await setBtc(58_000, 60_000);
    await reverts(asTrader.write.open([await openArgs(await newAccount(1_000))]), "PriceGap");
  });

  it("a retired module takes no new options but keeps its running ones; a capped one fills up", async () => {
    const { book, asTrader, asKeeper, newAccount, openFunded, openArgs, hedge } = await setup();
    const id = await openFunded(await newAccount(1_000));
    await book.write.setModule([hedge.address, 2, false, USD(1_000_000)]);
    const a2 = await newAccount(1_000);
    await reverts(asTrader.write.open([await openArgs(a2)]), "BadModule");
    await asKeeper.write.rebalance([id]); // still runs
    await book.write.setModule([hedge.address, 2, true, USD(150)]);
    await reverts(asTrader.write.open([await openArgs(a2)]), "ModuleFull");
  });

  it("the guardian can pause new options at once but only the owner lifts it", async () => {
    const { book, guardian, asTrader, newAccount, openArgs, as } = await setup();
    const asGuardian = await as(guardian);
    await asGuardian.write.setPaused([true]);
    await reverts(asTrader.write.open([await openArgs(await newAccount())]), "IsPaused");
    await reverts(asGuardian.write.setPaused([false]), "NotGuardian");
    await book.write.setPaused([false]);
  });
});

describe("audit: a market's terms never change under running options", () => {
  it("only `live` can change; the option keeps the terms it opened with", async () => {
    const { book, newAccount, openHedged, opt } = await setup();
    const id = await openHedged(await newAccount(1_000));
    await reverts(book.write.setMarket([0n, { ...BTC, readId: 99 }]), "MarketFixed");
    await reverts(book.write.setMarket([0n, { ...BTC, dex: 1 }]), "MarketFixed");
    await reverts(book.write.setMarket([0n, { ...BTC, szDecimals: 4 }]), "MarketFixed");
    await book.write.setMarket([0n, { ...BTC, live: false }]);
    assert.equal((await opt(id)).m.readId, BTC.readId);
  });
});

describe("audit: collateral moves Hyperliquid drops are sent again", () => {
  it("a dropped move is re-sent after the timeout and the option then starts", async () => {
    const { core, asKeeper, newAccount, open, opt } = await setup();
    const account = await newAccount(1_000);
    const id = await open(account, { marketId: 1, moneyness: (85n * E18) / 100n }); // HIP-3: money must reach the dex
    await core.write.discard();
    await reverts(asKeeper.write.rebalance([id]), "InFlight");
    await time.increase(31);
    await asKeeper.write.rebalance([id]); // sends the move again
    assert.equal((await opt(id)).status, ST.Funding);
    await core.write.process();
    await asKeeper.write.rebalance([id]);
    assert.equal((await opt(id)).status, ST.Active);
  });

  it("HIP-3: the collateral goes to the market's dex, the rest to spot; orders use the order id", async () => {
    const { core, asKeeper, newAccount, openFunded, opt, lastOrder, held, book } = await setup();
    const account = await newAccount(1_000);
    const id = await openFunded(account, { marketId: 1, moneyness: (85n * E18) / 100n });
    const o = await opt(id);
    assert.equal(await core.read.accountValue([account, 1]), o.need);
    assert.equal(await core.read.accountValue([account, 0]), 0n);
    assert.equal(await core.read.spot([account]), USD(1_000) - o.need - (await feesOf(book.address, account)));
    await asKeeper.write.rebalance([id]);
    await core.write.process();
    assert.equal(BigInt(await held(account, SILVER.readId)), (await lastOrder()).lots);
  });
});

describe("YutoriBook: running", () => {
  it("hedges to delta, one order at a time, and holds inside the band", async () => {
    const { core, book, asKeeper, newAccount, openFunded, lastOrder, opt, held } = await setup();
    const account = await newAccount(1_000);
    const id = await openFunded(account);
    await asKeeper.write.rebalance([id]);
    const ord = await lastOrder();
    const o = await opt(id);
    const want = Number((o.units * 53n) / 100n / 10n ** 13n); // ATM call delta ≈ 0.53
    assert.ok(ord.isBuy && Math.abs(Number(ord.lots) - want) / want < 0.03, `lots ${ord.lots} vs ~${want}`);
    await reverts(asKeeper.write.rebalance([id]), "InFlight");
    await core.write.process();
    assert.equal(BigInt(await held(account)), ord.lots);
    await reverts(asKeeper.write.rebalance([id]), "NothingToDo");
    const eq = await book.read.equity([id]);
    assert.ok(eq < 0n && eq > -USD(2), `only the fee is spent: ${eq}`);
  });

  it("an order Hyperliquid drops is given up after the timeout and sent again", async () => {
    const { core, asKeeper, newAccount, openFunded } = await setup();
    const id = await openFunded(await newAccount(1_000));
    await asKeeper.write.rebalance([id]);
    await core.write.discard();
    await reverts(asKeeper.write.rebalance([id]), "InFlight");
    await time.increase(31);
    await reverts(asKeeper.write.rebalance([id]), "NothingToDo"); // it might still land
    await time.increase(10 * 60);
    await asKeeper.write.rebalance([id]); // ten minutes on it is given up and sent again
    assert.equal(await core.read.queued(), 1n);
  });

  it("a caller cannot starve the module calls of gas", async () => {
    const { asKeeper, newAccount, openFunded } = await setup();
    const id = await openFunded(await newAccount(1_000));
    await reverts(asKeeper.write.rebalance([id], { gas: 1_000_000n }), "LowGas");
  });

  it("never holds more than the option, whatever the hedge module asks", async () => {
    const { core, book, asKeeper, newAccount, openFunded, lastOrder, opt } = await setup();
    const rogue = await viem.deployContract("RogueHedge", []);
    await book.write.setModule([rogue.address, 2, true, USD(1_000_000)]);
    await rogue.write.set([1000n * E18, false]);
    const id = await openFunded(await newAccount(5_000), { hedge: rogue.address });
    await asKeeper.write.rebalance([id]);
    const o = await opt(id);
    assert.equal((await lastOrder()).lots, o.units / 10n ** 13n); // clamped to the option's size
    assert.equal((await opt(id)).units, o.units); // asked to grow: did not
    await core.write.process();
    await rogue.write.set([-1000n * E18, false]);
    await time.increase(31);
    await asKeeper.write.rebalance([id]);
    const down = await lastOrder();
    assert.equal(down.isBuy, false);
    assert.equal(down.reduceOnly, true);
    assert.equal(down.lots, o.units / 10n ** 13n); // a call never goes short
  });

  it("a hedge module that burns gas or answers in the wrong shape cannot stop a close", async () => {
    const { core, book, asKeeper, asStranger, newAccount, openFunded, opt, held, setBtc } = await setup();
    const rogue = await viem.deployContract("RogueHedge", []);
    await book.write.setModule([rogue.address, 2, true, USD(1_000_000)]);
    const account = await newAccount(5_000);
    const id = await openFunded(account, { hedge: rogue.address });
    await rogue.write.set([(await opt(id)).units / 2n, false]);
    await asKeeper.write.rebalance([id]);
    await core.write.process();
    await rogue.write.set([0n, true]); // now it fails and burns all gas when asked for its floor buffer
    await time.increase(31);
    await reverts(asKeeper.write.rebalance([id]), "NothingToDo"); // no target: the hedge holds
    await reverts(asStranger.write.close([id]), "NotYet"); // the floor still reads, at the budget itself
    const gap = 101 / ((await held(account)) / 1e5);
    await setBtc(60_000 - gap);
    await asStranger.write.close([id]);
    await core.write.process();
    await time.increase(31);
    await asStranger.write.close([id]);
    assert.equal((await opt(id)).status, ST.Closed);

    const mute = await viem.deployContract("MuteHedge", []);
    await book.write.setModule([mute.address, 2, true, USD(1_000_000)]);
    const id2 = await openFunded(await newAccount(5_000), { hedge: mute.address });
    await asKeeper.write.rebalance([id2]); // starts; no target, so no trade
    await reverts(asKeeper.write.rebalance([id2]), "NothingToDo"); // and nothing to do after
    await reverts(asStranger.write.close([id2]), "NotYet"); // but the floor still works
  });

  it("audit: a shrink is kept even when no trade follows it", async () => {
    const { book, asKeeper, newAccount, openFunded, opt } = await setup();
    const sh = await viem.deployContract("ShrinkHedge", []);
    await book.write.setModule([sh.address, 2, true, USD(1_000_000)]);
    const id = await openFunded(await newAccount(1_000), { hedge: sh.address });
    const before = (await opt(id)).units;
    await asKeeper.write.rebalance([id]);
    const o = await opt(id);
    assert.equal(o.shrinks, 1);
    assert.equal(o.units, before / 2n);
  });

  it("shrinks near the floor (v1 rules) so the option runs on within the same budget", async () => {
    const { asKeeper, newAccount, openHedged, opt, held, setBtc } = await setup();
    const account = await newAccount(1_000);
    const id = await openHedged(account);
    const before = (await opt(id)).units;
    const drop = 75 / ((await held(account)) / 1e5);
    await setBtc(60_000 - drop);
    await time.increase(31);
    await asKeeper.write.rebalance([id]);
    const o = await opt(id);
    assert.equal(o.shrinks, 1);
    assert.ok(o.units <= before / 2n, `shrunk to ${o.units} of ${before}`);
  });

  it("audit: near the floor a hedge order's worst cost is capped at a quarter of the room left", async () => {
    const { asKeeper, newAccount, openHedged, lastOrder, held, setBtc, opt } = await setup();
    const account = await newAccount(1_000);
    const id = await openHedged(account);
    // Price falls about 85% of the budget's worth: the option shrinks and sells, with little room left.
    const drop = 85 / ((await held(account)) / 1e5);
    const px = 60_000 - drop;
    await setBtc(px);
    await time.increase(31);
    await asKeeper.write.rebalance([id]);
    const ord = await lastOrder();
    assert.equal(ord.isBuy, false);
    const slip = 1 - Number(ord.limitPx) / 1e8 / px;
    const o = await opt(id);
    const room = Number(o.budget) * 0.97 + Number(await asKeeper.read.equity([id])); // USD·1e6
    const orderUsd = (Number(ord.lots) / 1e5) * px * 1e6;
    const cap = Math.max(0.001, (0.25 * room) / orderUsd);
    assert.ok(cap < 0.01, `the cap binds here (${cap})`);
    assert.ok(slip <= cap + 0.0002, `slippage ${slip} over the cap ${cap}`);
  });
});

describe("audit: a pushed mark on a thin book decides nothing", () => {
  it("the floor reads the oracle: a mark pushed 5% down neither closes the option nor trades it", async () => {
    const { asKeeper, asStranger, newAccount, openHedged, setBtc, opt } = await setup();
    const id = await openHedged(await newAccount(1_000));
    await setBtc(57_000, 60_000);
    await time.increase(31);
    await reverts(asKeeper.write.rebalance([id]), "NothingToDo"); // no trading while they are apart
    await reverts(asStranger.write.close([id]), "NotYet");
    assert.equal((await opt(id)).status, ST.Active);
  });
});

describe("YutoriBook: closing", () => {
  it("audit: past the floor the pool answers only for the loss where the close began, not for the close's own slippage", async () => {
    const { core, asStranger, newAccount, openHedged, setBtc, held, opt, lastOrder } = await setup();
    const account = await newAccount(1_000);
    const id = await openHedged(account);
    const h = (await held(account)) / 1e5;
    const gap = 120 / h; // a gap straight through the floor: 120% of the budget
    await setBtc(60_000 - gap);
    await time.increase(31);
    await asStranger.write.rebalance([id]);
    const closing = await opt(id);
    assert.equal(closing.status, ST.Closing);
    assert.ok(closing.closeEquity < -USD(119) && closing.closeEquity > -USD(122), `snapshot ${closing.closeEquity}`);
    const first = await lastOrder();
    assert.equal(first.reduceOnly, true);
    // the close then fills 0.4% lower (someone's resting bid): that part is not the pool's
    await setBtc((60_000 - gap) * 0.996, 60_000 - gap);
    await core.write.process();
    await time.increase(31);
    await asStranger.write.close([id]);
    const done = await opt(id);
    assert.equal(done.status, ST.Closed);
    assert.ok(done.result < closing.closeEquity, "the close cost more");
    assert.equal(done.overshoot, BigInt(-closing.closeEquity) - USD(100));
  });

  it("audit: an owner who closes early gets no cover, whatever the close costs", async () => {
    const { core, asTrader, newAccount, openHedged, setBtc, held, opt } = await setup();
    const account = await newAccount(1_000);
    const id = await openHedged(account);
    const h = (await held(account)) / 1e5;
    await setBtc(60_000 - 50 / h); // half the budget down
    await time.increase(31);
    await asTrader.write.close([id]);
    await setBtc(60_000 - 200 / h); // then the market gaps before the close can fill
    await core.write.process(); // the first close order misses
    await time.increase(31);
    await asTrader.write.close([id]);
    await core.write.process(); // the next one fills, far past the budget
    await time.increase(31);
    await asTrader.write.close([id]);
    const o = await opt(id);
    assert.equal(o.status, ST.Closed);
    assert.ok(o.result < -USD(100));
    assert.equal(o.overshoot, 0n);
    assert.equal(o.noCover, true);
  });

  it("audit: the close starts tight and widens on each retry", async () => {
    const { core, asTrader, newAccount, openHedged, lastOrder } = await setup();
    const id = await openHedged(await newAccount(1_000));
    await time.increase(31);
    await asTrader.write.close([id]);
    const a = Number((await lastOrder()).limitPx) / 1e8;
    await core.write.discard();
    await time.increase(31);
    await asTrader.write.close([id]);
    const b = Number((await lastOrder()).limitPx) / 1e8;
    assert.ok(Math.abs(a / 60_000 - 0.995) < 1e-4, `first at ${a}`);
    assert.ok(Math.abs(b / 60_000 - 0.99) < 1e-4, `second at ${b}`);
  });

  it("audit: a griefer re-sending orders cannot stop the owner closing", async () => {
    const { asTrader, newAccount, openFunded, asKeeper, opt } = await setup();
    const id = await openFunded(await newAccount(1_000));
    await asKeeper.write.rebalance([id]); // an order in flight
    await asTrader.write.close([id]); // the owner goes ahead regardless
    assert.equal((await opt(id)).status, ST.Closing);
  });

  it("audit: a flat account settles only once nothing sent could still land; a late fill is closed, not orphaned", async () => {
    const { core, asTrader, asKeeper, newAccount, openFunded, opt, held } = await setup();
    const account = await newAccount(1_000);
    const id = await openFunded(account);
    await asKeeper.write.rebalance([id]); // a buy goes out and is slow
    await asTrader.write.close([id]); // flat as far as anyone can see
    assert.equal((await opt(id)).status, ST.Closing); // not settled: the buy could still land
    await core.write.process(); // it lands
    assert.ok((await held(account)) > 0);
    await time.increase(31);
    await asTrader.write.close([id]); // so the close sells it
    await core.write.process();
    await time.increase(31);
    await asTrader.write.close([id]);
    assert.equal((await opt(id)).status, ST.Closed);
    assert.equal(await held(account), 0);
  });

  it("audit: a position that lands after settling is swept by anyone, and blocks a new option until then", async () => {
    const { core, asTrader, asKeeper, asStranger, newAccount, openFunded, openArgs, held, opt } = await setup();
    const account = await newAccount(1_000);
    const id = await openFunded(account);
    await asKeeper.write.rebalance([id]); // a buy goes out and is very slow (past every timeout)
    await time.increase(31);
    await asTrader.write.close([id]); // flat, but the unseen buy may still land: it waits
    assert.equal((await opt(id)).status, ST.Closing);
    await time.increase(10 * 60);
    await asTrader.write.close([id]); // ten minutes on, it settles
    assert.equal((await opt(id)).status, ST.Closed);
    await core.write.process(); // the buy lands only now
    assert.ok((await held(account)) > 0);
    await reverts(asTrader.write.open([await openArgs(account)]), "NotFlat");
    // nor can margin leave while it is open (Hyperliquid would refuse it and only hold the account);
    // money already on spot backs nothing and may always go
    const onSpot = await core.read.spot([account]);
    await reverts(asTrader.write.withdraw([account, SPOT, onSpot + USD(10), asTrader.address]), "NotFlat");
    await reverts(asTrader.write.withdraw([account, 0, USD(10), asTrader.address]), "NotFlat");
    await asTrader.write.withdraw([account, SPOT, USD(10), asTrader.address]);
    await asStranger.write.sweep([account, 0n]);
    await reverts(asStranger.write.sweep([account, 0n]), "InFlight");
    await core.write.process();
    assert.equal(await held(account), 0);
    await time.increase(61);
    await asTrader.write.open([await openArgs(account)]);
  });

  it("before expiry only the owner may close; after it anyone", async () => {
    const { asTrader, asStranger, newAccount, openHedged, opt, core } = await setup();
    const id = await openHedged(await newAccount(1_000));
    await time.increase(31);
    await reverts(asStranger.write.close([id]), "NotYet");
    await time.increase(15 * DAY);
    await asStranger.write.close([id]);
    await core.write.process();
    await time.increase(31);
    await asStranger.write.close([id]);
    assert.equal((await opt(id)).status, ST.Closed);
    void asTrader;
  });

  it("a whole position under $10 still closes (reduce-only, as on Hyperliquid)", async () => {
    const { core, asTrader, newAccount, openHedged, opt } = await setup();
    const account = await newAccount(1_000);
    const id = await openHedged(account);
    await core.write.setSzi([account, BTC.readId, 10]); // 0.0001 BTC, about $6, left by a partial liquidation
    await time.increase(31);
    await asTrader.write.close([id]);
    await core.write.process();
    await time.increase(31);
    await asTrader.write.close([id]);
    assert.equal((await opt(id)).status, ST.Closed);
  });

  it("audit: a close that can never fill leaves the owner a way out a week after expiry, without cover", async () => {
    const { core, asTrader, asStranger, newAccount, openHedged, opt } = await setup();
    const id = await openHedged(await newAccount(1_000));
    await time.increase(15 * DAY);
    await asStranger.write.close([id]);
    await core.write.discard(); // the market is halted: nothing fills
    await reverts(asTrader.write.forceSettle([id]), "NotYet");
    await time.increase(7 * DAY);
    await reverts(asStranger.write.forceSettle([id]), "NotOwner");
    await asTrader.write.forceSettle([id]);
    const o = await opt(id);
    assert.equal(o.status, ST.Closed);
    assert.equal(o.overshoot, 0n);
  });
});


describe("audit 2", () => {
  it("an option that starts with nothing to trade stays started", async () => {
    const { book, asKeeper, newAccount, openFunded, opt } = await setup();
    const rogue = await viem.deployContract("RogueHedge", []);
    await book.write.setModule([rogue.address, 2, true, USD(1_000_000)]);
    await rogue.write.set([0n, false]);
    const id = await openFunded(await newAccount(1_000), { hedge: rogue.address });
    await asKeeper.write.rebalance([id]);
    assert.equal((await opt(id)).status, ST.Active);
  });

  it("money sent to an account while it funds cannot void the option", async () => {
    const { core, asKeeper, asStranger, newAccount, openFunded, opt } = await setup();
    const account = await newAccount(1_000);
    const id = await openFunded(account);
    await core.write.fund([account, 0, USD(5)]); // a stranger's gift
    await time.increase(11 * 60);
    await asKeeper.write.rebalance([id]); // the surplus is parked first
    assert.equal((await opt(id)).status, ST.Funding);
    await core.write.process();
    await asKeeper.write.rebalance([id]);
    assert.equal((await opt(id)).status, ST.Active);
    await reverts(asStranger.write.close([id]), "NotYet");
  });

  it("an order that timed out unseen is counted as landing: no second full order", async () => {
    const { core, asKeeper, newAccount, openFunded, held } = await setup();
    const account = await newAccount(1_000);
    const id = await openFunded(account);
    await asKeeper.write.rebalance([id]); // a buy goes out and is slow
    await time.increase(31);
    await reverts(asKeeper.write.rebalance([id]), "NothingToDo"); // sized as if it lands
    await core.write.process();
    const h = await held(account);
    assert.equal(await core.read.queued(), 0n);
    assert.ok(h > 0);
  });

  it("the floor does not wait for an order in flight", async () => {
    const { asKeeper, asStranger, newAccount, openHedged, setBtc, held, opt } = await setup();
    const account = await newAccount(1_000);
    const id = await openHedged(account);
    const h = (await held(account)) / 1e5;
    await setBtc(60_000 - 60 / h);
    await time.increase(31);
    await asKeeper.write.rebalance([id]); // a hedge sell goes out (and does not fill)
    await setBtc(60_000 - 120 / h); // a crash straight through the floor
    await asStranger.write.close([id]); // no waiting on the order in flight
    assert.equal((await opt(id)).status, ST.Closing);
  });

  it("a market with no price decides nothing", async () => {
    const { core, asKeeper, asStranger, newAccount, openHedged } = await setup();
    const id = await openHedged(await newAccount(1_000));
    await core.write.setPx([BTC.readId, btcPx(60_000), 0n]);
    await time.increase(31);
    await reverts(asKeeper.write.rebalance([id]), "NoPrice");
    await reverts(asStranger.write.close([id]), "NoPrice");
  });

  it("no cover on a market the pool does not cover (HIP-3)", async () => {
    const { core, asStranger, newAccount, openFunded, asKeeper, opt, held } = await setup();
    const account = await newAccount(1_000);
    const id = await openFunded(account, { marketId: 1, moneyness: (85n * E18) / 100n });
    await asKeeper.write.rebalance([id]);
    await core.write.process();
    const h = (await held(account, SILVER.readId)) / 100;
    const px = 50 - 150 / h;
    await core.write.setPx([SILVER.readId, silverPx(px), silverPx(px)]);
    await time.increase(31);
    await asStranger.write.close([id]); // a HIP-3 breach is first only seen
    await time.increase(61);
    await asStranger.write.close([id]); // a minute on, still below at both prices: closing
    await core.write.process();
    await time.increase(31);
    await asStranger.write.close([id]);
    const o = await opt(id);
    assert.equal(o.status, ST.Closed);
    assert.ok(o.result < -USD(100));
    assert.equal(o.overshoot, 0n);
  });

  it("HIP-3: a pushed oracle alone never closes an option; a breach at both prices must last a minute", async () => {
    const { core, asStranger, asKeeper, newAccount, openFunded, opt, held } = await setup();
    const account = await newAccount(1_000);
    const id = await openFunded(account, { marketId: 1, moneyness: (85n * E18) / 100n });
    await asKeeper.write.rebalance([id]);
    await core.write.process();
    const h = (await held(account, SILVER.readId)) / 100;
    const low = 50 - 150 / h; // well past the floor
    // The deployer drops only the oracle: the account (valued at the mark) is fine.
    await core.write.setPx([SILVER.readId, silverPx(50), silverPx(low)]);
    await time.increase(31);
    await reverts(asStranger.write.close([id]), "NotYet");
    await reverts(asKeeper.write.rebalance([id]), "NotYet");
    assert.equal((await opt(id)).status, ST.Active);
    // Both prices down: the first sighting is recorded, nothing closes yet.
    await core.write.setPx([SILVER.readId, silverPx(low), silverPx(low)]);
    await asKeeper.write.rebalance([id]);
    assert.equal((await opt(id)).status, ST.Active);
    await time.increase(30);
    await reverts(asStranger.write.close([id]), "NotYet");
    // It comes back above the floor and is seen there: the breach is over.
    await core.write.setPx([SILVER.readId, silverPx(50), silverPx(50)]);
    await time.increase(31);
    await asKeeper.write.observe([id]);
    // Down again: the minute starts over; a moment later is not enough.
    await core.write.setPx([SILVER.readId, silverPx(low), silverPx(low)]);
    await asStranger.write.close([id]);
    await time.increase(10);
    await reverts(asStranger.write.close([id]), "NotYet");
    assert.equal((await opt(id)).status, ST.Active);
    await time.increase(61);
    await asStranger.write.close([id]);
    assert.equal((await opt(id)).status, ST.Closing);
  });

  it("HIP-3: two short dips a minute apart do not close it once anyone sees the mark back above the floor", async () => {
    const { core, asStranger, asKeeper, book, newAccount, openFunded, opt, held } = await setup();
    const account = await newAccount(1_000);
    const id = await openFunded(account, { marketId: 1, moneyness: (85n * E18) / 100n });
    await asKeeper.write.rebalance([id]);
    await core.write.process();
    const h = (await held(account, SILVER.readId)) / 100;
    const low = 50 - 150 / h;
    await time.increase(31);
    // dip one: both prices down for a block, the deployer calls close
    await core.write.setPx([SILVER.readId, silverPx(low), silverPx(low)]);
    await asStranger.write.close([id]);
    assert.ok((await book.read.breachAt([id])) > 0n);
    // the mark comes back (the oracle is kept down): the keeper sees it and the sighting is cleared
    await core.write.setPx([SILVER.readId, silverPx(50), silverPx(low)]);
    await asKeeper.write.close([id]);
    assert.equal(await book.read.breachAt([id]), 0n);
    // dip two, a minute after the first: only a new first sighting
    await time.increase(61);
    await core.write.setPx([SILVER.readId, silverPx(low), silverPx(low)]);
    await asStranger.write.close([id]);
    assert.equal((await opt(id)).status, ST.Active);
  });

  it("HIP-3: a sighting nobody followed up for days is stale: one later dip does not close the option", async () => {
    const { core, asStranger, asKeeper, newAccount, openFunded, opt, held } = await setup();
    const account = await newAccount(1_000);
    const id = await openFunded(account, { marketId: 1, moneyness: (85n * E18) / 100n, days: 30 });
    await asKeeper.write.rebalance([id]);
    await core.write.process();
    const h = (await held(account, SILVER.readId)) / 100;
    const low = 50 - 150 / h;
    await time.increase(31);
    await core.write.setPx([SILVER.readId, silverPx(low), silverPx(low)]);
    await asStranger.write.close([id]); // recorded
    await core.write.setPx([SILVER.readId, silverPx(50), silverPx(50)]);
    await time.increase(3 * DAY); // nobody looked since
    await core.write.setPx([SILVER.readId, silverPx(low), silverPx(low)]);
    await asStranger.write.close([id]); // starts over, does not close
    assert.equal((await opt(id)).status, ST.Active);
    await time.increase(61);
    await asStranger.write.close([id]); // a minute on, still down: now it closes
    assert.equal((await opt(id)).status, ST.Closing);
  });

  it("a market whose leverage Hyperliquid raised keeps hedging: only a cut is a risk", async () => {
    const { core, asKeeper, newAccount, openHedged, setBtc } = await setup();
    const account = await newAccount(1_000);
    const id = await openHedged(account);
    await core.write.setMarket([BTC.orderAsset, BTC.readId, BTC.dex, BTC.szDecimals, 50, false]); // was 40
    await setBtc(63_000);
    await time.increase(31);
    await asKeeper.write.rebalance([id]);
  });

  it("HIP-3: the owner may still close at once, and a main-perp floor still closes at once", async () => {
    const { core, asTrader, asStranger, asKeeper, newAccount, openFunded, openHedged, opt, held, setBtc } = await setup();
    const account = await newAccount(1_000);
    const id = await openFunded(account, { marketId: 1, moneyness: (85n * E18) / 100n });
    await asKeeper.write.rebalance([id]);
    await core.write.process();
    const h = (await held(account, SILVER.readId)) / 100;
    const low = 50 - 150 / h;
    await core.write.setPx([SILVER.readId, silverPx(low), silverPx(low)]);
    await time.increase(31);
    await asTrader.write.close([id]);
    assert.equal((await opt(id)).status, ST.Closing);
    // BTC (main perps): the floor closes on the first call, as before.
    const a2 = await newAccount(1_000);
    const id2 = await openHedged(a2);
    const hb = (await held(a2)) / 1e5;
    const lowB = 60_000 - 150 / hb;
    await setBtc(lowB);
    await time.increase(31);
    await asStranger.write.close([id2]);
    assert.equal((await opt(id2)).status, ST.Closing);
  });

  it("HIP-3: a position changed by something other than our orders is never traded again, only closed", async () => {
    const { core, asKeeper, asTrader, newAccount, openFunded, opt, held } = await setup();
    const account = await newAccount(1_000);
    const id = await openFunded(account, { marketId: 1, moneyness: (85n * E18) / 100n });
    await asKeeper.write.rebalance([id]);
    await core.write.process();
    await time.increase(31);
    await asKeeper.write.observe([id]); // the hedge's fill is seen
    const h = await held(account, SILVER.readId);
    assert.ok(h !== 0);
    // A halt settles the position (and the slot may now be another contract).
    await core.write.setSzi([account, SILVER.readId, 0n]);
    await core.write.fund([account, SILVER.dex, BigInt(h) * silverPx(50)]); // settled at the mark, as Hyperliquid would
    await time.increase(31);
    // The hedge would put the position back (on what may now be another contract): it does not.
    await reverts(asKeeper.write.rebalance([id]), "NothingToDo");
    assert.equal(await held(account, SILVER.readId), 0);
    void h;
    await asTrader.write.close([id]);
    assert.notEqual((await opt(id)).status, ST.Active); // nothing held: it settles at once
  });

  it("a market whose leverage Hyperliquid lowered is held as it is: no more hedge trades", async () => {
    const { core, asKeeper, newAccount, openHedged, setBtc } = await setup();
    const account = await newAccount(1_000);
    const id = await openHedged(account);
    await core.write.setMarket([BTC.orderAsset, BTC.readId, BTC.dex, BTC.szDecimals, 20, false]); // was 40
    await setBtc(63_000);
    await time.increase(31);
    await reverts(asKeeper.write.rebalance([id]), "NothingToDo");
    await core.write.setMarket([BTC.orderAsset, BTC.readId, BTC.dex, BTC.szDecimals, BTC.maxLeverage, false]);
    await asKeeper.write.rebalance([id]); // back as listed: it trades again
  });

  it("markets are checked against Hyperliquid: ids, decimals, leverage, cross margin, size cap", async () => {
    const { book, core } = await setup();
    const ETH = { orderAsset: 1, readId: 1, dex: 0, szDecimals: 4, maxLeverage: 25, maxSizeX: 20, coverable: true, live: true };
    await core.write.setMarket([1, 1, 0, 4, 25, false]);
    await core.write.setPx([1, 300_000n, 300_000n]); // $3,000
    await reverts(book.write.setMarket([2n, { ...ETH, orderAsset: 2 }]), "BadMarket()");
    await reverts(book.write.setMarket([2n, { ...ETH, szDecimals: 3 }]), "BadMarket()");
    await reverts(book.write.setMarket([2n, { ...ETH, maxLeverage: 50 }]), "BadMarket()");
    await reverts(book.write.setMarket([2n, { ...ETH, maxSizeX: 40 }]), "BadMarket()"); // liquidation too far past the budget
    await reverts(book.write.setMarket([2n, { ...ETH, maxSizeX: 26 }]), "BadMarket()"); // past 25 budgets on a main perp
    await reverts(book.write.setMarket([2n, { ...ETH, dex: 1 }]), "BadMarket()");
    await core.write.setMarket([10026, 10026, 1, 2, 25, true]); // isolated-only
    await reverts(book.write.setMarket([2n, { ...SILVER, orderAsset: 110026, readId: 10026 }]), "BadMarket()");
    await book.write.setMarket([2n, ETH]);
  });

  it("a close widens only after a miss, not after a partial fill", async () => {
    const { core, asTrader, newAccount, openHedged, lastOrder, held } = await setup();
    const account = await newAccount(1_000);
    const id = await openHedged(account);
    await time.increase(31);
    await asTrader.write.close([id]);
    await core.write.discard();
    await core.write.setSzi([account, BTC.readId, BigInt(Math.floor((await held(account)) / 2))]); // half filled
    await asTrader.write.close([id]);
    const px = Number((await lastOrder()).limitPx) / 1e8;
    assert.ok(Math.abs(px / 60_000 - 0.995) < 1e-4, `still at the first step: ${px}`);
  });

  it("budgets under $20 are refused", async () => {
    const { asTrader, newAccount, openArgs } = await setup();
    await reverts(asTrader.write.open([await openArgs(await newAccount(1_000), { budget: USD(10) })]), "BadQuote");
  });

  it("a position on any market the account ever traded blocks a new option and can be swept", async () => {
    const { core, asTrader, asStranger, newAccount, openFunded, openArgs, opt, held } = await setup();
    const account = await newAccount(1_000);
    const id = await openFunded(account); // BTC
    await asTrader.write.close([id]); // still funding: voided
    assert.equal((await opt(id)).status, ST.Void);
    await core.write.setSzi([account, BTC.readId, 30]); // something lands on BTC
    await reverts(asTrader.write.open([await openArgs(account, { marketId: 1, moneyness: (85n * E18) / 100n })]), "NotFlat");
    await asStranger.write.sweep([account, 0n]);
    await core.write.process();
    assert.equal(await held(account), 0);
    await asTrader.write.open([await openArgs(account, { marketId: 1, moneyness: (85n * E18) / 100n })]);
  });
});


describe("audit 3", () => {
  it("an option never starts before its surplus is parked (no double parking)", async () => {
    const { core, asKeeper, newAccount, open, opt, book } = await setup();
    const account = await newAccount(400);
    const id = await open(account);
    await reverts(asKeeper.write.rebalance([id]), "InFlight"); // the parking move has not landed
    await core.write.process();
    await asKeeper.write.rebalance([id]);
    const o = await opt(id);
    assert.equal(o.status, ST.Active);
    await core.write.process();
    assert.equal(await core.read.spot([account]), USD(400) - o.need - (await feesOf(book.address, account)), "parked once, not twice");
  });

  it("growing orders never stack while an earlier one might still land", async () => {
    const { core, asKeeper, newAccount, openFunded, held, opt, setBtc } = await setup();
    const account = await newAccount(2_000);
    const id = await openFunded(account);
    await asKeeper.write.rebalance([id]); // buy A, slow
    await time.increase(31);
    await reverts(asKeeper.write.rebalance([id]), "NothingToDo"); // A might land: nothing more grows
    await time.increase(31);
    await reverts(asKeeper.write.rebalance([id]), "NothingToDo");
    await core.write.process(); // A lands
    await setBtc(63_000); // and the target grows
    await asKeeper.write.rebalance([id]); // now it may grow again
    await core.write.process();
    assert.ok(BigInt(await held(account)) * 10n ** 13n <= (await opt(id)).units);
    assert.equal(await core.read.queued(), 0n);
  });

  it("a market that stopped quoting can still be closed after expiry, then force-settled, without cover", async () => {
    const { core, asTrader, asStranger, newAccount, openHedged, opt } = await setup();
    const id = await openHedged(await newAccount(1_000));
    await core.write.setPx([BTC.readId, 0n, 0n]);
    await reverts(asStranger.write.close([id]), "NoPrice");
    await time.increase(15 * DAY);
    await asStranger.write.close([id]);
    const o = await opt(id);
    assert.equal(o.status, ST.Closing);
    assert.equal(o.noCover, true);
    await time.increase(7 * DAY);
    await asTrader.write.forceSettle([id]);
    assert.equal((await opt(id)).status, ST.Closed);
  });

  it("audit 5: one withdrawal at a time, and an empty one is refused", async () => {
    const { core, asTrader, newAccount, trader } = await setup();
    const account = await newAccount(1_000);
    await asTrader.write.withdraw([account, 0, USD(300), trader.account.address]);
    await reverts(asTrader.write.withdraw([account, 0, 0n, trader.account.address]), "NothingToDo");
    await time.increase(61);
    await reverts(asTrader.write.withdraw([account, 0, USD(3), trader.account.address]), "AccountBusy"); // the first is unseen
    await core.write.process();
    await asTrader.write.withdraw([account, 0, USD(3), trader.account.address]); // seen: the next may go
  });

  it("a withdrawal that timed out unseen counts as dropped: the next one may go, and options keep their cover", async () => {
    const { core, asTrader, newAccount, open, opt, trader } = await setup();
    const account = await newAccount(1_500);
    await asTrader.write.withdraw([account, 0, USD(300), trader.account.address]);
    await core.write.discard(); // never lands
    await time.increase(11 * 60);
    await asTrader.write.withdraw([account, 0, USD(100), trader.account.address]);
    await core.write.process();
    await time.increase(61);
    const id = await open(account);
    assert.equal((await opt(id)).noCover, false); // ten minutes is far past any action's latency
  });

  it("an option opened ten minutes after a withdrawal that was never seen keeps its cover", async () => {
    const { core, asTrader, newAccount, open, opt, trader } = await setup();
    const account = await newAccount(1_500);
    await asTrader.write.withdraw([account, 0, USD(300), trader.account.address]);
    await core.write.discard(); // never seen to leave
    await time.increase(11 * 60);
    const id = await open(account);
    assert.equal((await opt(id)).noCover, false);
  });

  it("a position Hyperliquid cut with nothing of ours in flight voids the cover", async () => {
    const { core, asKeeper, newAccount, openHedged, opt, held } = await setup();
    const account = await newAccount(1_000);
    const id = await openHedged(account);
    await time.increase(3 * 60);
    await asKeeper.write.observe([id]);
    const h = await held(account);
    const left = Math.floor(h / 3);
    await core.write.setSzi([account, BTC.readId, BigInt(left)]); // liquidated in part, at the mark
    await core.write.fund([account, 0, BigInt(h - left) * btcPx(60_000)]);
    await asKeeper.write.observe([id]);
    assert.equal((await opt(id)).noCover, true);
  });

  it("no cover when no keeper saw the option above its floor in the last five minutes", async () => {
    const { core, asStranger, asKeeper, newAccount, openHedged, opt, held, setBtc } = await setup();
    const a1 = await newAccount(1_000);
    const id1 = await openHedged(a1);
    const h1 = (await held(a1)) / 1e5;
    await time.increase(10 * 60);
    await setBtc(60_000 - 130 / h1);
    await asStranger.write.close([id1]);
    assert.equal((await opt(id1)).noCover, true);
  });

  it("with a keeper sighting inside five minutes, a gap past the floor is covered", async () => {
    const { core, asStranger, asKeeper, newAccount, openHedged, opt, held, setBtc } = await setup();
    const a = await newAccount(1_000);
    const id = await openHedged(a);
    const h = (await held(a)) / 1e5;
    await time.increase(10 * 60);
    await asKeeper.write.observe([id]);
    await time.increase(60);
    await setBtc(60_000 - 130 / h);
    await asStranger.write.close([id]);
    await core.write.process();
    await time.increase(3 * 60);
    await asStranger.write.close([id]);
    const o = await opt(id);
    assert.equal(o.noCover, false);
    const base = o.result > o.closeEquity ? o.result : o.closeEquity;
    assert.equal(o.overshoot, -base - USD(100));
  });

  it("puts hedge short, never go long, and close by buying", async () => {
    const { core, asKeeper, asStranger, newAccount, openHedged, opt, held, setBtc, lastOrder } = await setup();
    const account = await newAccount(1_000);
    const id = await openHedged(account, { isCall: false });
    const h = await held(account);
    assert.ok(h < 0, `put hedge is short: ${h}`);
    assert.ok(BigInt(-h) * 10n ** 13n <= (await opt(id)).units);
    await setBtc(60_000 + 130 / (-h / 1e5)); // up through the floor
    await time.increase(31);
    await asStranger.write.rebalance([id]);
    const ord = await lastOrder();
    assert.equal(ord.isBuy, true);
    assert.equal(ord.reduceOnly, true);
    await core.write.process();
    await time.increase(3 * 60);
    await asStranger.write.close([id]);
    assert.equal((await opt(id)).status, ST.Closed);
    void asKeeper;
  });

  it("a module returning a huge blob cannot run a rebalance out of gas", async () => {
    const { book, asKeeper, newAccount, openFunded } = await setup();
    const bomb = await viem.deployContract("BombHedge", []);
    await book.write.setModule([bomb.address, 2, true, USD(1_000_000)]);
    const id = await openFunded(await newAccount(1_000), { hedge: bomb.address });
    await asKeeper.write.rebalance([id], { gas: 3_000_000n }); // starts; its answers are junk, so no trade
  });

  it("markets: a HIP-3 option stays within 10 budgets", async () => {
    const { book, core } = await setup();
    const GOLD = { orderAsset: 110005, readId: 10005, dex: 1, szDecimals: 2, maxLeverage: 20, maxSizeX: 11, coverable: false, live: true };
    await core.write.setMarket([GOLD.orderAsset, GOLD.readId, GOLD.dex, GOLD.szDecimals, GOLD.maxLeverage, false]);
    await core.write.setPx([GOLD.readId, 400_000n, 400_000n]);
    await reverts(book.write.setMarket([2n, GOLD]), "BadMarket()");
    await book.write.setMarket([2n, { ...GOLD, maxSizeX: 10 }]);
  });

  it("markets: no cover on HIP-3, no coins too cheap for the slippage rules", async () => {
    const { book, core } = await setup();
    await core.write.setMarket([10005, 10005, 1, 2, 20, false]);
    await core.write.setPx([10005, 500_000n, 500_000n]);
    const GOLDISH = { orderAsset: 110005, readId: 10005, dex: 1, szDecimals: 2, maxLeverage: 20, maxSizeX: 10, coverable: true, live: true };
    await reverts(book.write.setMarket([2n, GOLDISH]), "BadMarket()");
    await core.write.setMarket([7, 7, 0, 0, 10, false]);
    await core.write.setPx([7, 900n, 900n]); // $0.0009 at szDecimals 0: ticks over 0.1%
    await reverts(book.write.setMarket([2n, { orderAsset: 7, readId: 7, dex: 0, szDecimals: 0, maxLeverage: 10, maxSizeX: 10, coverable: false, live: true }]), "BadMarket()");
  });

  it("sweep widens only after a try that filled nothing, and starts tight again on the next option", async () => {
    const { core, book, asTrader, asStranger, newAccount, openFunded, opt } = await setup();
    const account = await newAccount(1_000);
    const id = await openFunded(account);
    await asTrader.write.close([id]);
    assert.equal((await opt(id)).status, ST.Void);
    await core.write.setSzi([account, BTC.readId, 30]);
    await asStranger.write.sweep([account, 0n]);
    await core.write.discard();
    await time.increase(31);
    await asStranger.write.sweep([account, 0n]);
    assert.equal((await book.read.sweeps([account]))[1], 1);
  });
});


describe("audit 4", () => {
  it("a liquidation right after one of our orders landed still voids the cover", async () => {
    const { core, asKeeper, asStranger, newAccount, openHedged, opt, held } = await setup();
    const account = await newAccount(1_000);
    const id = await openHedged(account); // an order just landed
    await asKeeper.write.observe([id]);
    const h = await held(account);
    await core.write.setSzi([account, BTC.readId, 0n]); // liquidated 10 s later
    await core.write.fund([account, 0, BigInt(h) * btcPx(60_000) - USD(250)]); // with a loss past the budget
    await time.increase(10);
    await asStranger.write.close([id]);
    await time.increase(3 * 60);
    await asStranger.write.close([id]);
    const o = await opt(id);
    assert.equal(o.status, ST.Closed);
    assert.equal(o.noCover, true);
    assert.equal(o.overshoot, 0n);
  });

  it("a late reduce order landing is ours, not a liquidation, and blocks nothing it should not", async () => {
    const { core, asKeeper, newAccount, openHedged, opt, held, setBtc, lastOrder } = await setup();
    const account = await newAccount(1_000);
    const id = await openHedged(account);
    const h = (await held(account)) / 1e5;
    await setBtc(60_000 - 40 / h);
    await time.increase(31);
    await asKeeper.write.rebalance([id]); // a sell goes out and is slow
    assert.equal((await lastOrder()).isBuy, false);
    await time.increase(31);
    await setBtc(60_000); // the price comes back: the target grows again
    await reverts(asKeeper.write.rebalance([id]), "NothingToDo"); // nothing while the sell might land
    await setBtc(60_000 - 40 / h);
    await core.write.process(); // the sell lands, late
    await setBtc(60_000);
    await asKeeper.write.rebalance([id]); // explained by the late order: hedging resumes
    assert.equal((await opt(id)).noCover, false);
  });

  it("a withdrawal confirmed once stays confirmed, whatever is deposited later", async () => {
    const { core, book, asTrader, asStranger, newAccount, open, opt, trader } = await setup();
    const account = await newAccount(1_000);
    await asTrader.write.withdraw([account, 0, USD(300), trader.account.address]);
    await core.write.process();
    await time.increase(61);
    await asStranger.write.confirmWithdrawal([account]);
    await core.write.fund([account, 0, USD(500)]); // a top-up later
    await time.increase(30 * DAY);
    const id = await open(account);
    assert.equal((await opt(id)).noCover, false);
    assert.equal((await book.read.lastWithdrawal([account]))[0], 0n);
  });

  it("a stranger's small gift cannot make a withdrawal look unseen", async () => {
    const { core, asTrader, newAccount, open, opt, trader } = await setup();
    const account = await newAccount(1_000);
    await asTrader.write.withdraw([account, 0, USD(300), trader.account.address]);
    await core.write.fund([account, 0, USD(2)]);
    await core.write.process();
    await time.increase(61);
    const id = await open(account);
    assert.equal((await opt(id)).noCover, false);
  });

  it("money cannot be sent out from a dex the account never traded", async () => {
    const { asTrader, newAccount, trader } = await setup();
    await reverts(asTrader.write.withdraw([await newAccount(1_000), 7, USD(10), trader.account.address]), "BadMarket");
  });

  it("after a HIP-3 option settles its collateral goes back to the main perps", async () => {
    const { core, asTrader, newAccount, openHedged, opt } = await setup();
    const account = await newAccount(1_000);
    const id = await openHedged(account, { marketId: 1, moneyness: (85n * E18) / 100n });
    await time.increase(31);
    await asTrader.write.close([id]);
    await core.write.process();
    await time.increase(3 * 60);
    await asTrader.write.close([id]);
    assert.equal((await opt(id)).status, ST.Closed);
    await core.write.process();
    assert.equal(await core.read.accountValue([account, 1]), 0n);
  });

  it("a delisted market can be dropped from the account's list so it does not block new options", async () => {
    const { core, asTrader, asStranger, newAccount, openFunded, openArgs, book } = await setup();
    const account = await newAccount(1_000);
    const id = await openFunded(account, { marketId: 1, moneyness: (85n * E18) / 100n });
    await asTrader.write.close([id]); // voided while funding
    await core.write.setDead([SILVER.readId, true]);
    await assert.rejects(asTrader.write.open([await openArgs(account)])); // its read fails
    await reverts(asStranger.write.forget([account, 0n]), "NotOwner");
    await reverts(asTrader.write.forget([account, 0n]), "NotYet"); // money still sits on its dex
    const { trader } = { trader: (await viem.getWalletClients())[2]! };
    await asTrader.write.withdraw([account, 1, await core.read.accountValue([account, 1]), trader.account.address]);
    await core.write.process();
    await asTrader.write.forget([account, 0n]);
    await time.increase(61);
    await asTrader.write.open([await openArgs(account)]);
    void book;
  });

  it("anyone may force-settle two weeks after a close began, so capacity is not stranded", async () => {
    const { core, asStranger, newAccount, openHedged, opt } = await setup();
    const id = await openHedged(await newAccount(1_000));
    await time.increase(15 * DAY);
    await asStranger.write.close([id]);
    await core.write.discard();
    await time.increase(8 * DAY);
    await reverts(asStranger.write.forceSettle([id]), "NotOwner");
    await time.increase(7 * DAY);
    await asStranger.write.forceSettle([id]);
    assert.equal((await opt(id)).status, ST.Closed);
  });

  it("a hedge order starts 0.2% through the oracle and widens by 0.2% after each miss", async () => {
    const { core, asKeeper, newAccount, openFunded, lastOrder } = await setup();
    const id = await openFunded(await newAccount(1_000));
    await asKeeper.write.rebalance([id]);
    assert.equal(Number((await lastOrder()).limitPx) / 1e8, 60_120);
    await core.write.discard();
    await time.increase(31 + 120);
    await asKeeper.write.rebalance([id]);
    assert.equal(Number((await lastOrder()).limitPx) / 1e8, 60_240);
  });

  it("collateral for a market under 20x leverage uses its own leverage", async () => {
    const { book } = await setup();
    const m = { orderAsset: 110002, readId: 10002, dex: 1, szDecimals: 3, maxLeverage: 10, maxSizeX: 10, coverable: false, live: true };
    const need = await book.read.required([m, "0x0000000000000000000000000000000000000001", 10n * E18, 200n * E18, USD(100)]);
    assert.equal(need, USD(105) + USD(2_000) / 10n);
  });
});


describe("mutation survivors", () => {
  it("the floor closes at exactly the floor", async () => {
    const { core, book, asStranger, newAccount, openFunded, opt } = await setup();
    const rogue = await viem.deployContract("RogueHedge", []);
    await book.write.setModule([rogue.address, 2, true, USD(1_000_000)]);
    await rogue.write.set([0n, false]);
    const account = await newAccount(1_000);
    const id = await openFunded(account, { hedge: rogue.address });
    await asStranger.write.rebalance([id]); // starts, holds nothing
    await core.write.fund([account, 0, -USD(90)]); // RogueHedge's buffer is capped at 10%: the floor is −$90
    await asStranger.write.rebalance([id]); // the keeper's call, not close(): the floor itself must fire
    assert.equal((await opt(id)).status, ST.Closed); // flat: closed at once
  });

  it("a put never holds more than its size, whatever the hedge module asks", async () => {
    const { book, asKeeper, newAccount, openFunded, lastOrder, opt } = await setup();
    const rogue = await viem.deployContract("RogueHedge", []);
    await book.write.setModule([rogue.address, 2, true, USD(1_000_000)]);
    await rogue.write.set([-1000n * E18, false]);
    const id = await openFunded(await newAccount(5_000), { hedge: rogue.address, isCall: false });
    await asKeeper.write.rebalance([id]);
    const ord = await lastOrder();
    assert.equal(ord.isBuy, false);
    assert.equal(ord.lots, (await opt(id)).units / 10n ** 13n);
  });

  it("a cut larger than our order in flight is a liquidation", async () => {
    const { core, asKeeper, newAccount, openHedged, opt, held, setBtc, lastOrder } = await setup();
    const account = await newAccount(1_000);
    const id = await openHedged(account);
    const h = await held(account);
    await setBtc(60_000 - 40 / (h / 1e5));
    await time.increase(31);
    await asKeeper.write.rebalance([id]); // a small sell goes out and stays in flight
    const ord = await lastOrder();
    assert.ok(Number(ord.lots) < h);
    await core.write.setSzi([account, BTC.readId, 0n]); // Hyperliquid takes it all
    await asKeeper.write.observe([id]).catch(() => undefined);
    await asKeeper.write.rebalance([id]).catch(() => undefined);
    assert.equal((await opt(id)).noCover, true);
  });

  it("no term of a market can change once added", async () => {
    const { book } = await setup();
    for (const change of [{ coverable: false }, { maxSizeX: 20 }, { maxLeverage: 20 }, { orderAsset: 4 }]) {
      await reverts(book.write.setMarket([0n, { ...BTC, ...change }]), "MarketFixed");
    }
  });

  it("an order that adds risk near the floor is capped at a quarter of the room left", async () => {
    const { core, asKeeper, newAccount, openFunded, lastOrder, opt, book } = await setup();
    const rogue = await viem.deployContract("RogueHedge", []);
    await book.write.setModule([rogue.address, 2, true, USD(1_000_000)]);
    const account = await newAccount(1_000);
    const id = await openFunded(account, { hedge: rogue.address });
    const units = (await opt(id)).units;
    await rogue.write.set([units / 4n, false]);
    await asKeeper.write.rebalance([id]);
    await core.write.process();
    await rogue.write.set([units / 2n, false]); // the module wants more: a buy that adds risk
    await core.write.fund([account, 0, -(await book.read.equity([id])) - USD(89)]); // 89% of the budget gone; RogueHedge's floor is −$90
    await time.increase(31);
    await asKeeper.write.rebalance([id]);
    const ord = await lastOrder();
    assert.equal(ord.isBuy, true);
    assert.equal(ord.reduceOnly, false);
    const room = Number(await book.read.equity([id])) + 90e6; // USD·1e6 above the floor
    const orderUsd = (Number(ord.lots) / 1e5) * 60_000 * 1e6;
    const cap = (0.25 * room) / orderUsd;
    assert.ok(cap < 0.002, `the cap must bind here, got ${cap}`);
    const slip = Number(ord.limitPx) / 1e8 / 60_000 - 1;
    assert.ok(slip <= cap + 0.0001, `slippage ${slip} over the cap ${cap}`);
  });

  it("a seen withdrawal is cleared at open, so a later top-up never makes it look unseen", async () => {
    const { core, book, asTrader, newAccount, open, opt, trader } = await setup();
    const account = await newAccount(1_000);
    await asTrader.write.withdraw([account, 0, USD(300), trader.account.address]);
    await core.write.process();
    await time.increase(61);
    const id = await open(account);
    assert.equal((await book.read.lastWithdrawal([account]))[0], 0n);
    await asTrader.write.close([id]);
    await core.write.fund([account, 0, USD(500)]);
    await time.increase(11 * 60);
    const id2 = await open(account);
    assert.equal((await opt(id2)).noCover, false);
  });

  it("a gift past the tolerance keeps a withdrawal unseen", async () => {
    const { core, asTrader, newAccount, openArgs, trader } = await setup();
    const account = await newAccount(1_000);
    await asTrader.write.withdraw([account, 0, USD(300), trader.account.address]);
    await core.write.fund([account, 0, USD(100)]);
    await core.write.process();
    await time.increase(61);
    await reverts(asTrader.write.open([await openArgs(account)]), "AccountBusy");
  });

  it("an order replaced while in flight is still waited for before settling", async () => {
    const { core, asKeeper, asTrader, newAccount, openFunded, opt, held } = await setup();
    const account = await newAccount(1_000);
    const id = await openFunded(account);
    await asKeeper.write.rebalance([id]); // buy in flight
    await asTrader.write.close([id]); // the owner closes: held is 0, nothing to sell yet
    await time.increase(61);
    await reverts(asTrader.write.close([id]), "NotYet");
    assert.equal((await opt(id)).status, ST.Closing, "the buy could still land");
    await time.increase(2 * 60);
    await asTrader.write.close([id]);
    assert.equal((await opt(id)).status, ST.Closed);
    void core;
    void held;
  });
});


describe("mutation survivors, round 2", () => {
  it("a growing order replaced by a close is still waited for, not orphaned", async () => {
    const { core, asKeeper, asTrader, newAccount, openHedged, opt, setBtc } = await setup();
    const account = await newAccount(2_000);
    const id = await openHedged(account);
    await setBtc(63_000);
    await time.increase(31);
    await asKeeper.write.rebalance([id]); // a growing buy in flight
    await asTrader.write.close([id]); // the owner closes: a sell replaces the buy in flight
    await core.write.discard();
    await core.write.setSzi([account, BTC.readId, 0n]); // the sell filled; the buy has not arrived
    await time.increase(31);
    await reverts(asTrader.write.close([id]), "NotYet");
    assert.equal((await opt(id)).status, ST.Closing, "the replaced buy could still land");
  });

  it("a reduce order that lands late is ours, even with nothing else in flight", async () => {
    const { core, asKeeper, newAccount, openHedged, opt, held, setBtc } = await setup();
    const account = await newAccount(1_000);
    const id = await openHedged(account);
    await setBtc(60_000 - 40 / ((await held(account)) / 1e5));
    await time.increase(31);
    await asKeeper.write.rebalance([id]); // a sell, slow
    await time.increase(31);
    await asKeeper.write.observe([id]); // its timeout is recorded (observe does not revert)
    await core.write.process(); // it lands late
    await asKeeper.write.observe([id]);
    assert.equal((await opt(id)).noCover, false);
  });

  it("a position grown past the option's size voids the cover", async () => {
    const { core, asKeeper, newAccount, openHedged, opt } = await setup();
    const account = await newAccount(2_000);
    const id = await openHedged(account);
    const units = (await opt(id)).units;
    await core.write.setSzi([account, BTC.readId, (units * 3n) / 2n / 10n ** 13n]);
    await asKeeper.write.observe([id]).catch(() => undefined);
    await asKeeper.write.rebalance([id]).catch(() => undefined);
    assert.equal((await opt(id)).noCover, true);
  });

  it("a sweep that partly filled starts tight again", async () => {
    const { core, book, asTrader, asStranger, newAccount, openFunded, lastOrder } = await setup();
    void lastOrder;
    const account = await newAccount(1_000);
    const id = await openFunded(account);
    await asTrader.write.close([id]);
    await core.write.setSzi([account, BTC.readId, 30]);
    await asStranger.write.sweep([account, 0n]);
    await core.write.discard();
    await time.increase(31);
    await asStranger.write.sweep([account, 0n]);
    assert.equal((await book.read.sweeps([account]))[1], 1);
    await core.write.discard();
    await core.write.setSzi([account, BTC.readId, 15]); // part of it filled
    await time.increase(31);
    await asStranger.write.sweep([account, 0n]);
    assert.equal((await book.read.sweeps([account]))[1], 0);
  });
});

/* ── math: the same numbers as the engine's src/math.ts ─────────────────── */

function normCdf(x: number) {
  const z = Math.abs(x) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * z);
  const poly = t * (0.254829592 + t * (-0.284496736 + t * (1.421413741 + t * (-1.453152027 + t * 1.061405429))));
  const erf = 1 - poly * Math.exp(-z * z);
  return x >= 0 ? 0.5 * (1 + erf) : 0.5 * (1 - erf);
}
function jsDelta(call: boolean, s: number, k: number, t: number, v: number) {
  const d1 = (Math.log(s / k) + 0.5 * v * v * t) / (v * Math.sqrt(t));
  return call ? normCdf(d1) : normCdf(d1) - 1;
}
function jsPrice(call: boolean, s: number, k: number, t: number, v: number) {
  const d1 = (Math.log(s / k) + 0.5 * v * v * t) / (v * Math.sqrt(t));
  const d2 = d1 - v * Math.sqrt(t);
  return call ? s * normCdf(d1) - k * normCdf(d2) : k * normCdf(-d2) - s * normCdf(-d1);
}
const wad = (x: number) => BigInt(Math.round(x * 1e9)) * 10n ** 9n;

describe("OptionMath", () => {
  it("delta and price match the engine's over 600 options, from a minute to a year, vol 5% to 500%, $0.0001 to $1M", async () => {
    const m = await viem.deployContract("MathHarness", []);
    let seed = 7;
    const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    let worstD = 0;
    let worstP = 0;
    for (let i = 0; i < 600; i++) {
      const call = rnd() < 0.5;
      const s = 10 ** (-4 + rnd() * 10);
      const k = s * (0.5 + rnd() * 1.5);
      const t = 10 ** (Math.log10(60 / 31_536_000) + rnd() * Math.log10(366 / (60 / 86_400)));
      const v = 0.05 + rnd() * 4.95;
      const r = (x: number) => Math.round(x * 1e9) / 1e9;
      const d = Number(await m.read.delta([call, wad(s), wad(k), wad(t), wad(v)])) / 1e18;
      const p = Number(await m.read.price([call, wad(s), wad(k), wad(t), wad(v)])) / 1e18;
      worstD = Math.max(worstD, Math.abs(d - jsDelta(call, r(s), r(k), r(t), r(v))));
      worstP = Math.max(worstP, Math.abs(p - Math.max(0, jsPrice(call, r(s), r(k), r(t), r(v)))) / r(s));
    }
    assert.ok(worstD < 1e-6, `worst delta gap ${worstD}`);
    assert.ok(worstP < 1e-6, `worst price gap (share of spot) ${worstP}`);
  });

  it("order prices follow Hyperliquid's rule at every magnitude", async () => {
    const m = await viem.deployContract("MathHarness", []);
    const px = async (x: string, sz: number, up: boolean) => Number(await m.read.orderPx([BigInt(Math.round(Number(x) * 1e12)) * 10n ** 6n, sz, up])) / 1e8;
    assert.equal(await px("61234.56", 5, false), 61234);
    assert.equal(await px("61234.56", 5, true), 61235);
    assert.equal(await px("99999.5", 5, true), 100000);
    assert.equal(await px("123456.7", 5, false), 123456);
    assert.equal(await px("123.456789", 1, false), 123.45);
    assert.equal(await px("123.456789", 1, true), 123.46);
    assert.equal(await px("1.23456789", 3, false), 1.234);
    assert.equal(await px("1.23456789", 4, true), 1.24);
    assert.equal(await px("0.012345678", 0, false), 0.012345);
    assert.equal(await px("0.000123456", 0, true), 0.000124);
    assert.equal(await px("51.926", 2, true), 51.926);
  });
});

describe("live testnet findings (the user's side)", () => {
  it("one withdrawal from spot takes everything: the perps' money is brought over first", async () => {
    const { core, asTrader, newAccount, trader, stranger } = await setup();
    const account = await newAccount(1_000);
    await core.write.fundSpot([account, USD(40)]);
    const before = await core.read.spot([stranger.account.address]);
    await asTrader.write.withdraw([account, SPOT, USD(1_040), stranger.account.address]);
    await core.write.process();
    assert.equal((await core.read.spot([stranger.account.address])) - before, USD(1_040));
    assert.equal(await core.read.accountValue([account, 0]), 0n);
    assert.equal(await core.read.spot([account]), 0n);
    await time.increase(61);
    await asTrader.write.confirmWithdrawal([account]); // seen at once: no lock, no stale flag
    assert.equal((await asTrader.read.lastWithdrawal([account]))[0], 0n);
    void trader;
  });

  it("a withdrawal from spot asking for more than the account holds moves nothing", async () => {
    const { core, asTrader, newAccount, stranger } = await setup();
    const account = await newAccount(100);
    const before = await core.read.spot([stranger.account.address]);
    await asTrader.write.withdraw([account, SPOT, USD(200), stranger.account.address]);
    await core.write.process();
    assert.equal(await core.read.spot([stranger.account.address]), before);
    assert.equal(await core.read.accountValue([account, 0]), USD(100));
  });

  it("a withdrawal hidden by a new deposit holds the account ten minutes, then the option opens with cover", async () => {
    const { core, asTrader, newAccount, openArgs, open, opt, stranger } = await setup();
    const account = await newAccount(1_000);
    await asTrader.write.withdraw([account, 0, USD(1_000), stranger.account.address]);
    await core.write.process(); // it left...
    await core.write.fund([account, 0, USD(1_000)]); // ...and the owner sent money again before anyone confirmed it
    await time.increase(61);
    await reverts(asTrader.write.confirmWithdrawal([account]), "NotYet");
    await reverts(asTrader.write.open([await openArgs(account, { needCover: true })]), "AccountBusy");
    await time.increase(10 * 60);
    const id = await open(account, { needCover: true }); // past the time any action takes: it opens, with cover
    assert.equal((await opt(id)).noCover, false);
  });

  it("asking for cover on a market the pool does not cover is refused; on a covered one it opens", async () => {
    const { asTrader, newAccount, openArgs, open, opt } = await setup();
    const a1 = await newAccount(1_000);
    const args = await openArgs(a1, { marketId: 1, moneyness: (85n * E18) / 100n, needCover: true });
    await asTrader.simulate.open([{ ...args, needCover: false }], { account: (await viem.getWalletClients())[2].account }); // opens without the flag
    await reverts(asTrader.simulate.open([args], { account: (await viem.getWalletClients())[2].account }), "NoCover");
    const id = await open(a1, { needCover: true });
    assert.equal((await opt(id)).noCover, false);
  });

  it("a close with nothing to do yet says NotYet instead of a call that does nothing", async () => {
    const { core, asTrader, newAccount, openHedged, opt } = await setup();
    const account = await newAccount(1_000);
    const id = await openHedged(account);
    await asTrader.write.close([id]); // begins: the close order goes out
    await core.write.process(); // flat
    await asTrader.write.close([id]).catch(() => {}); // sees flat; settle waits for SETTLE_DELAY
    await reverts(asTrader.write.close([id]), "NotYet");
    await time.increase(31);
    await asTrader.write.close([id]);
    assert.equal((await opt(id)).status, ST.Closed);
  });
});

describe("audit: withdraw-all, needCover, close NotYet (review)", () => {
  it("review: a withdraw-all from spot sent while the void's collateral move is still in flight moves nothing and holds the account ten minutes", async () => {
    const { core, asTrader, newAccount, open, opt, stranger, book } = await setup();
    const account = await newAccount(1_000); // all on main perps
    const id = await open(account); // queues: perps -> spot of everything but `need`
    await asTrader.write.close([id]); // owner cancels while Funding: Void, account idle at once
    const before = await core.read.spot([stranger.account.address]);
    // the site shows $1000 on perps, $0 on spot (the move has not run yet): "withdraw all"
    await asTrader.write.withdraw([account, SPOT, USD(1_000), stranger.account.address]);
    await core.write.process(); // the parking move runs first, then the shortfall transfer is too big: both dropped
    assert.equal(await core.read.spot([stranger.account.address]), before);
    assert.equal((await core.read.accountValue([account, 0])) + (await core.read.spot([account])) + (await feesOf(book.address, account)), USD(1_000));
    await time.increase(61);
    await reverts(asTrader.write.withdraw([account, SPOT, USD(1_000), stranger.account.address]), "AccountBusy"); // locked 10 min
    await reverts(asTrader.write.confirmWithdrawal([account]), "NotYet");
    await time.increase(10 * 60);
    const id2 = await open(account, { needCover: true }); // the dropped withdrawal costs ten minutes, not the cover
    assert.equal((await opt(id2)).noCover, false);
    void id;
  });

  it("review (flag removed): a withdrawal dropped unseen no longer costs the cover once it has timed out", async () => {
    const { core, asTrader, newAccount, open, opt, trader } = await setup();
    const account = await newAccount(1_500);
    await asTrader.write.withdraw([account, 0, USD(300), trader.account.address]);
    await core.write.discard(); // never lands
    await time.increase(11 * 60);
    await asTrader.write.withdraw([account, 0, USD(100), trader.account.address]);
    await core.write.process();
    await time.increase(61);
    const id = await open(account, { needCover: true });
    assert.equal((await opt(id)).noCover, false);
  });
});

describe("audit: re-review after the stale rule went away", () => {
  it("review 2 (fixed): a delisted HIP-3 read that burns its gas cannot hold the account's money", async () => {
    const { core, asTrader, newAccount, openFunded, trader } = await setup();
    const account = await newAccount(1_000);
    const id = await openFunded(account, { marketId: 1, moneyness: (85n * E18) / 100n });
    await asTrader.write.close([id]); // voided while funding: money sits on dex 1, SILVER on the list
    const onDex = await core.read.accountValue([account, 1]);
    assert.ok(onDex > 0n);
    // Delisted, and the position precompile now burns all the gas it is handed (JUMPDEST PUSH1 0 JUMP).
    const code = await pub.getCode({ address: "0x0000000000000000000000000000000000000813" });
    await networkHelpers.setCode("0x0000000000000000000000000000000000000813", "0x5b600056");
    // the flat check caps its read at 60k gas: a normal small-block call gets through
    await asTrader.write.withdraw([account, 1, onDex, trader.account.address], { gas: 2_000_000n });
    await networkHelpers.setCode("0x0000000000000000000000000000000000000813", code!);
    await core.write.process();
    assert.equal(await core.read.accountValue([account, 1]), 0n);
  });
});

describe("self-audit, round 2 (four reviewers, a random-sequence run, Slither)", () => {
  it("a hedge order near the floor cannot cost more than the room left: the pool never pays for the hedge's own fill", async () => {
    const { core, book, asKeeper, asStranger, newAccount, openFunded, opt, held, setBtc } = await setup();
    const rogue = await viem.deployContract("RogueHedge", []);
    await book.write.setModule([rogue.address, 2, true, USD(1_000_000)]);
    await rogue.write.set([1000n * E18, false]); // hold the full size
    const account = await newAccount(1_000);
    const id = await openFunded(account, { hedge: rogue.address });
    await asKeeper.write.rebalance([id]);
    await core.write.process();
    const lots = await held(account);
    const eq0 = Number(await book.read.equity([id])) / 1e6;
    const px = 60_000 - (85 + eq0) / (lots / 1e5); // a smooth drift to ~$85 down, just above the floor
    await setBtc(px);
    await time.increase(31);
    await asKeeper.write.observe([id]);
    await rogue.write.set([0n, false]); // now it wants flat: a reduce sell of everything
    for (let i = 0; i < 4; i++) {
      try { await asKeeper.write.rebalance([id]); } catch {}
      await setBtc(px * 0.97, px); // the mark is away when it lands: a miss
      await core.write.process();
      await setBtc(px);
      await time.increase(31);
      await asKeeper.write.observe([id]);
      await time.increase(2 * 60);
      await asKeeper.write.observe([id]);
    }
    await setBtc(px * 0.9901, px); // mark 0.99% under the oracle, no gap
    try { await asKeeper.write.rebalance([id]); } catch {}
    await core.write.process();
    await setBtc(px);
    await time.increase(31);
    await asStranger.write.close([id]).catch(() => {});
    await core.write.process();
    await time.increase(31);
    await asStranger.write.close([id]).catch(() => {});
    const o = await opt(id);
    assert.equal(o.overshoot, 0n, `the pool paid ${o.overshoot} for a fill, with the oracle unmoved`);
  });

  it("a market that stops answering: the owner may leave at once without cover; a stranger waits for expiry", async () => {
    const { core, asTrader, asStranger, newAccount, openHedged, opt } = await setup();
    const account = await newAccount(1_000);
    const id = await openHedged(account, { days: 300 });
    await core.write.setDead([BTC.readId, true]);
    await time.increase(DAY);
    await reverts(asStranger.write.close([id]), "NoPrice");
    await asTrader.write.close([id]);
    const o = await opt(id);
    assert.equal(o.status, ST.Closing);
    assert.equal(o.noCover, true);
    await time.increase(7 * DAY);
    await asTrader.write.forceSettle([id]);
    assert.equal((await opt(id)).status, ST.Closed);
  });

  it("a position left open never holds back money already on spot, and sweep works with the mark 2.2% off", async () => {
    const { core, asTrader, asKeeper, asStranger, newAccount, openFunded, opt, held, setBtc, trader } = await setup();
    const account = await newAccount(1_000);
    const id = await openFunded(account);
    await asKeeper.write.rebalance([id]);
    await time.increase(31);
    await asTrader.write.close([id]);
    await time.increase(10 * 60);
    await asTrader.write.close([id]);
    assert.equal((await opt(id)).status, ST.Closed);
    await core.write.process(); // the buy lands after settling
    assert.ok((await held(account)) > 0);
    await setBtc(61_300, 60_000); // mark 2.2% over the oracle (testnet BTC, a weekend stock)
    const before = await core.read.spot([trader.account.address]);
    await asTrader.write.withdraw([account, SPOT, USD(100), trader.account.address]);
    await core.write.process();
    assert.equal((await core.read.spot([trader.account.address])) - before, USD(100));
    await asStranger.write.sweep([account, 0n]); // a long: the sell is set from the oracle and fills at the higher mark
    await core.write.process();
    assert.equal(await held(account), 0);
  });

  it("every option keeps the account in Hyperliquid's standard mode (spot and perps apart)", async () => {
    const { core, newAccount, openFunded } = await setup();
    const account = await newAccount(1_000);
    await openFunded(account);
    assert.equal(await core.read.abstraction([account]), 1);
  });

  it("withdrawing everything to an address new to Hyperliquid: $1 is kept back for its fee, so the transfer is not refused", async () => {
    const { core, asTrader, newAccount, stranger } = await setup();
    const account = await newAccount(0);
    await core.write.fundSpot([account, USD(50)]);
    const to = stranger.account.address;
    await core.write.setUnknown([to, true]);
    const before = await core.read.spot([to]);
    const dropped = await core.read.dropped();
    await asTrader.write.withdraw([account, SPOT, USD(50), to]);
    await core.write.process();
    assert.equal(await core.read.dropped(), dropped);
    assert.equal((await core.read.spot([to])) - before, USD(49));
    assert.equal(await core.read.spot([account]), 0n);
  });

  it("a market Hyperliquid changed since listing takes no new option; re-scaled sizes stop the hedge", async () => {
    const { core, asTrader, asKeeper, newAccount, openArgs, openHedged, held } = await setup();
    const a1 = await newAccount(1_000);
    const id = await openHedged(a1);
    await core.write.setMarket([BTC.orderAsset, BTC.readId, BTC.dex, BTC.szDecimals, 3, false]); // leverage cut 40 -> 3
    await reverts(asTrader.write.open([await openArgs(await newAccount(1_000))]), "BadMarket");
    await core.write.setMarket([BTC.orderAsset, BTC.readId, BTC.dex, 4, BTC.maxLeverage, false]); // szDecimals 5 -> 4
    await core.write.setPx([BTC.readId, 6_000_000n, 6_000_000n]);
    const h = await held(a1);
    await core.write.setSzi([a1, BTC.readId, BigInt(Math.trunc(h / 10))]);
    for (let i = 0; i < 6; i++) {
      await time.increase(200);
      await reverts(asKeeper.write.rebalance([id]), "NothingToDo");
    }
    await core.write.setMarket([BTC.orderAsset, BTC.readId, BTC.dex, BTC.szDecimals, BTC.maxLeverage, false]);
  });

  it("the user can bound the quote: fewer units than asked reverts", async () => {
    const { asTrader, newAccount, openArgs } = await setup();
    const account = await newAccount(1_000);
    await reverts(asTrader.write.open([await openArgs(account, { minUnits: 10n ** 30n })]), "BadQuote");
  });

  it("a gap far past the floor: the pool pays at most the budget", async () => {
    const { core, asStranger, newAccount, openHedged, setBtc, held, opt } = await setup();
    const account = await newAccount(1_000);
    const id = await openHedged(account);
    const h = (await held(account)) / 1e5;
    await setBtc(60_000 - 350 / h); // a loss of 3.5 budgets in one jump
    await time.increase(31);
    await asStranger.write.rebalance([id]);
    await core.write.process();
    await time.increase(31);
    await asStranger.write.close([id]);
    const o = await opt(id);
    assert.equal(o.status, ST.Closed);
    assert.ok(o.result < -USD(300), `result ${o.result}`);
    assert.equal(o.overshoot, o.budget);
  });

  it("nobody but the owner opens an option on an account (it would spend their money)", async () => {
    const { asStranger, newAccount, openArgs, stranger } = await setup();
    const account = await newAccount(1_000);
    await reverts(asStranger.write.open([await openArgs(account)], { account: stranger.account }), "NotOwner");
  });

  it("no hedge order while the mark is more than 1% off the oracle, even on the side that would fill", async () => {
    const { core, asKeeper, newAccount, openFunded, opt, setBtc } = await setup();
    const id = await openFunded(await newAccount(1_000));
    await setBtc(58_700, 60_000); // mark 2.2% under: a buy would fill, at a price nobody can check
    await asKeeper.write.rebalance([id]); // starts the option, sends nothing
    const o = await opt(id);
    assert.equal(o.status, ST.Active);
    assert.equal(o.orders, 0);
    await time.increase(61);
    await reverts(asKeeper.write.rebalance([id]), "NothingToDo");
    await setBtc(60_000);
    await asKeeper.write.rebalance([id]);
    assert.equal((await opt(id)).orders, 1);
    void core;
  });

  it("ownership cannot be renounced (a pause could never be lifted)", async () => {
    const { book } = await setup();
    await reverts(book.write.renounceOwnership(), "NotGuardian");
  });
});

describe("the book's fee", () => {
  it("takes 0.05% of the option's size once, at open, to the treasury; the option's result starts after it", async () => {
    const { core, book, asKeeper, newAccount, open, opt } = await setup();
    const account = await newAccount(1_000);
    const before = await core.read.spot([TREASURY]);
    const id = await open(account);
    await core.write.process();
    const o = await opt(id);
    const fee = await feesOf(book.address, account);
    // the option's size at the price it opened at (BTC at $60,000 here): units × px, 0.05% of it
    const notional = (o.units * 60_000n) / 10n ** 12n; // USD·1e6
    assert.equal(fee, (notional * 5n) / 10_000n);
    assert.equal((await core.read.spot([TREASURY])) - before, fee);
    await asKeeper.write.rebalance([id]);
    const started = await opt(id);
    assert.equal(started.deposit, USD(1_000) - fee);
    assert.ok((await book.read.equity([id])) <= 0n && (await book.read.equity([id])) > -USD(1), "the fee is not a loss of the option");
    // nothing more is taken while it runs
    await core.write.process();
    await asKeeper.write.rebalance([id]).catch(() => undefined);
    await core.write.process();
    assert.equal(await feesOf(book.address, account), fee);
  });

  it("an account holding the collateral but not the fee does not open; with the fee it does", async () => {
    const { core, book, newAccount, open, opt, openArgs, asTrader } = await setup();
    const rich = await newAccount(1_000);
    const o = await opt(await open(rich));
    const fee = await feesOf(book.address, rich);
    const exact = await newAccount(0);
    await core.write.fund([exact, 0, o.need]);
    await reverts(asTrader.write.open([await openArgs(exact)]), "Underfunded");
    // the fee and the $2 room the book keeps for it (placement may leave $1 on perps and $1 on a dex)
    await core.write.fund([exact, 0, fee + USD(1.99)]);
    await reverts(asTrader.write.open([await openArgs(exact)]), "Underfunded");
    await core.write.fund([exact, 0, USD(0.02)]);
    await asTrader.write.open([await openArgs(exact)]);
  });
});

describe("YutoriBook: take profit", () => {
  /** A hedged call with the price moved so it is worth `usd` at the oracle (and at the mark, unless given). */
  const at = async (usd: number, markUsd = usd) => {
    const t = await setup();
    const account = await t.newAccount(1_000);
    const id = await t.openHedged(account);
    const h = (await t.held(account)) / 1e5;
    const move = (o: number, m = o) => t.setBtc(60_000 + m / h, 60_000 + o / h);
    await move(usd, markUsd);
    await time.increase(31);
    return { ...t, account, id, move };
  };

  it("only the owner sets, moves and removes it, and only on an option not closing yet", async () => {
    const { asTrader, asStranger, asKeeper, book, core, id, opt } = await at(0);
    await reverts(asStranger.write.setTakeProfit([id, USD(50)]), "NotOwner");
    await asTrader.write.setTakeProfit([id, USD(50)]);
    assert.equal(await book.read.takeProfit([id]), USD(50));
    await asTrader.write.setTakeProfit([id, USD(70)]);
    assert.equal(await book.read.takeProfit([id]), USD(70));
    await asTrader.write.setTakeProfit([id, 0n]);
    assert.equal(await book.read.takeProfit([id]), 0n);
    await asTrader.write.close([id]);
    await reverts(asTrader.write.setTakeProfit([id, USD(50)]), "NotActive");
    await core.write.process();
    await time.increase(31);
    await asKeeper.write.close([id]);
    assert.equal((await opt(id)).status, ST.Closed);
    await reverts(asTrader.write.setTakeProfit([id, USD(50)]), "NotActive");
  });

  it("at the target anyone closes it, the profit stays in the owner's account, and there is no cover", async () => {
    const { asTrader, asStranger, core, id, opt } = await at(80);
    await reverts(asStranger.write.close([id]), "NotYet"); // none set: the owner's alone
    await asTrader.write.setTakeProfit([id, USD(50)]);
    await asStranger.write.close([id]);
    assert.equal((await opt(id)).status, ST.Closing);
    await core.write.process();
    await time.increase(31);
    await asStranger.write.close([id]);
    const o = await opt(id);
    assert.equal(o.status, ST.Closed);
    assert.ok(o.result > USD(50), `result ${o.result}`);
    assert.equal(o.noCover, true);
    assert.equal(o.overshoot, 0n);
  });

  it("below the target, at a loss, or once removed, a stranger cannot close it", async () => {
    const { asTrader, asStranger, id, move } = await at(45);
    await asTrader.write.setTakeProfit([id, USD(50)]);
    await reverts(asStranger.write.close([id]), "NotYet");
    await move(-30);
    await reverts(asStranger.write.close([id]), "NotYet");
    await move(80);
    await asTrader.write.setTakeProfit([id, 0n]);
    await reverts(asStranger.write.close([id]), "NotYet");
  });

  it("one price alone above the target closes nothing: it takes the oracle and the mark", async () => {
    const { asTrader, asStranger, id, move, opt } = await at(80, 20);
    await asTrader.write.setTakeProfit([id, USD(50)]);
    await reverts(asStranger.write.close([id]), "NotYet"); // the oracle jumped
    await move(20, 80);
    await reverts(asStranger.write.close([id]), "NotYet"); // the mark was pushed
    assert.equal((await opt(id)).status, ST.Active);
    await move(80);
    await asStranger.write.close([id]);
    assert.equal((await opt(id)).status, ST.Closing);
  });

  it("HIP-3: closes at once when both prices are there; one price alone closes nothing", async () => {
    const { core, asTrader, asStranger, asKeeper, newAccount, openFunded, opt, held } = await setup();
    const account = await newAccount(1_000);
    const id = await openFunded(account, { marketId: 1, moneyness: (85n * E18) / 100n });
    await asKeeper.write.rebalance([id]);
    await core.write.process();
    const h = (await held(account, SILVER.readId)) / 100;
    const up = silverPx(50 + 80 / h);
    await asTrader.write.setTakeProfit([id, USD(50)]);
    await time.increase(31);
    await reverts(asStranger.write.close([id]), "NotYet");
    await core.write.setPx([SILVER.readId, silverPx(50), up]);
    await reverts(asStranger.write.close([id]), "NotYet");
    await core.write.setPx([SILVER.readId, up, silverPx(50)]);
    await reverts(asStranger.write.close([id]), "NotYet");
    await core.write.setPx([SILVER.readId, up, up]);
    await asStranger.write.close([id]);
    assert.equal((await opt(id)).status, ST.Closing);
  });

  it("the largest target there is never turns negative and opens the close to everyone", async () => {
    const { asTrader, asStranger, id } = await at(80);
    await asTrader.write.setTakeProfit([id, 2n ** 128n - 1n]);
    await reverts(asStranger.write.close([id]), "NotYet");
  });

  it("the owner still closes whenever they like, below their own target too", async () => {
    const { asTrader, id, opt } = await at(10);
    await asTrader.write.setTakeProfit([id, USD(50)]);
    await asTrader.write.close([id]);
    assert.equal((await opt(id)).status, ST.Closing);
  });

  it("openWithTakeProfit opens for the caller with the target set; a stranger's account is still refused", async () => {
    const { book, asTrader, asStranger, newAccount, openArgs, trader, opt } = await setup();
    const account = await newAccount(1_000);
    const args = await openArgs(account);
    await reverts(asStranger.write.openWithTakeProfit([args, USD(50)]), "NotOwner");
    const { result: id } = await asTrader.simulate.openWithTakeProfit([args, USD(50)], { account: trader.account });
    await asTrader.write.openWithTakeProfit([args, USD(50)]);
    assert.equal(await book.read.takeProfit([id as bigint]), USD(50));
    assert.equal((await opt(id as bigint)).owner.toLowerCase(), trader.account.address.toLowerCase());
  });

  it("the floor still closes it with its cover: a target takes nothing from the loss side", async () => {
    const { asTrader, asStranger, asKeeper, core, id, move, opt } = await at(0);
    await asTrader.write.setTakeProfit([id, USD(50)]);
    await asKeeper.write.observe([id]);
    await move(-120);
    await asStranger.write.close([id]);
    await core.write.process();
    await time.increase(31);
    await asStranger.write.close([id]);
    const o = await opt(id);
    assert.equal(o.status, ST.Closed);
    assert.equal(o.noCover, false);
    assert.ok(o.overshoot > 0n);
  });
});
