// The December audit's attacks on the book, kept as tests: each must now fail.
//   - a starting value read in a block where money is still on its way out (a void, then a new
//     option started in the same block) made the pool pay a whole budget for no loss;
//   - the open fee could be skipped by leaving spot just short of it;
//   - a Funding option nobody starts held module room for up to a year;
//   - observe needed 1.2M gas, so a few full blocks kept the keeper out;
//   - a pricing module could quote a builder-dex market below the 25% floor.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { network } from "hardhat";
import { toFunctionSelector, type Address } from "viem";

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
const SILVER = { orderAsset: 110026, readId: 10026, dex: 1, szDecimals: 2, maxLeverage: 25, maxSizeX: 10, coverable: false, live: true };
const btcPx = (usd: number) => BigInt(Math.round(usd * 10));
const silverPx = (usd: number) => BigInt(Math.round(usd * 10_000));
const ST = { Funding: 1, Active: 2, Closing: 3, Closed: 4, Void: 5 };
const TREASURY = "0xF721B7b71f43b0b2b36e1d0B835181e893BdD85f";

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

async function setup(vol = 6n * 10n ** 17n) {
  const [owner, guardian, trader, keeper, stranger] = await viem.getWalletClients();
  await place("MockHyperCore", CORE);
  for (const a of PRECOMPILES) await place("PrecompileStub", a);
  await place("CoreWriterStub", WRITER);
  const core = await viem.getContractAt("MockHyperCore", CORE);
  await core.write.setMarket([BTC.orderAsset, BTC.readId, BTC.dex, BTC.szDecimals, BTC.maxLeverage, false]);
  await core.write.setPx([BTC.readId, btcPx(60_000), btcPx(60_000)]);
  await core.write.setMarket([SILVER.orderAsset, SILVER.readId, SILVER.dex, SILVER.szDecimals, SILVER.maxLeverage, false]);
  await core.write.setPx([SILVER.readId, silverPx(50), silverPx(50)]);
  const ops = await viem.deployContract("BookOps", []);
  const book = await viem.deployContract("YutoriBook", [owner.account.address, guardian.account.address], { libraries: { BookOps: ops.address } });
  await book.write.setMarket([0n, BTC]);
  await book.write.setMarket([1n, SILVER]);
  const pricing = await viem.deployContract("FixedVolPricing", [vol]);
  const hedge = await viem.deployContract("HedgeV1", []);
  await book.write.setModule([pricing.address, 1, true, USD(1_000_000)]);
  await book.write.setModule([hedge.address, 2, true, USD(1_000_000)]);
  const as = (w: typeof trader) => viem.getContractAt("YutoriBook", book.address, { client: { wallet: w } });
  const asTrader = await as(trader);
  const asKeeper = await as(keeper);
  const asStranger = await as(stranger);
  const attacker = await viem.deployContract("SameBlockTrader", [book.address]);
  const now = async () => Number((await pub.getBlock()).timestamp);
  const args = async (account: Address, marketId = 0, budget = USD(100), moneyness = E18) => ({
    account,
    marketId,
    isCall: true,
    moneyness,
    expiry: BigInt((await now()) + 14 * DAY),
    budget,
    pricing: pricing.address,
    hedge: hedge.address,
    needCover: false,
    minUnits: 0n,
  });
  const traderAccount = async (fund = 1_000) => {
    const { result } = await asTrader.simulate.newAccount({ account: trader.account });
    await asTrader.write.newAccount();
    if (fund) await core.write.fund([result, 0, USD(fund)]);
    return result as Address;
  };
  const attackerAccount = async () => {
    const { result } = await attacker.simulate.newAccount();
    await attacker.write.newAccount();
    return result as Address;
  };
  /** need and fee of a BTC option of `budget` opened about now. */
  const needFee = async (account: Address, budget: bigint) => {
    const a = await args(account, 0, budget);
    const px = 60_000n * E18;
    const [, units] = await pricing.read.quote([0, true, E18, a.expiry, budget, px]);
    const need = await book.read.required([BTC, account, units, px, budget]);
    return { need, fee: (((units * px) / 10n ** 30n) * 5n) / 10_000n };
  };
  return { core, book, pricing, hedge, trader, stranger, asTrader, asKeeper, asStranger, attacker, args, traderAccount, attackerAccount, needFee };
}

describe("YutoriBook: the December audit's attacks fail", () => {
  it("no starting value in a block where money is still leaving: void then open in one block is refused", async () => {
    const { core, attacker, args, attackerAccount, needFee } = await setup();
    const account = await attackerAccount();
    const { need } = await needFee(account, USD(100));
    await core.write.fund([account, 0, need + USD(0.5)]);
    await core.write.fundSpot([account, USD(2_000)]);
    // A builder-dex option queues its collateral move; voided; a BTC option opened and started at once.
    await reverts(attacker.write.voidThenOpen([await args(account, 1, USD(500), (85n * E18) / 100n), await args(account)]), "AccountBusy");
  });

  it("open and start in one block is refused; the next block starts it, its starting value without the fee", async () => {
    const { core, book, asKeeper, attacker, args, attackerAccount, needFee } = await setup();
    const account = await attackerAccount();
    const { need } = await needFee(account, USD(100));
    await core.write.fund([account, 0, need + USD(0.5)]);
    await core.write.fundSpot([account, USD(500)]);
    await reverts(attacker.write.openAndStart([await args(account)]), "InFlight");
    // Opened alone, then started after Hyperliquid ran the queue: the fee is not in the starting value.
    const { result: id } = await attacker.simulate.open([await args(account)]);
    await attacker.write.open([await args(account)]);
    const t0 = await core.read.spot([TREASURY]);
    await core.write.process();
    const fee = (await core.read.spot([TREASURY])) - t0;
    assert.ok(fee > 0n, "the fee was paid");
    await asKeeper.write.rebalance([id]);
    const o = await book.read.option([id]);
    assert.equal(o.status, ST.Active);
    assert.equal(o.deposit, need + USD(0.5) + USD(500) - fee);
  });

  it("the open fee cannot be skipped by keeping spot just short of it", async () => {
    const { core, asTrader, args, traderAccount, needFee } = await setup();
    const account = await traderAccount(0);
    const budget = USD(1_000);
    const { need, fee } = await needFee(account, budget);
    await core.write.fund([account, 0, need + USD(0.95)]);
    await core.write.fundSpot([account, fee - USD(0.9)]);
    await reverts(asTrader.write.open([await args(account, 0, budget)]), "Underfunded");
  });

  it("a Funding option nobody starts can be voided by anyone after an hour, freeing its module room", async () => {
    const { book, pricing, asTrader, asStranger, args, traderAccount } = await setup();
    const account = await traderAccount();
    const { result: id } = await asTrader.simulate.open([await args(account)], { account: (await viem.getWalletClients())[2].account });
    await asTrader.write.open([await args(account)]);
    const [, , , running] = await book.read.modules([pricing.address]);
    assert.equal(running, USD(100));
    await reverts(asStranger.write.close([id]), "NotYet");
    await time.increase(3_600);
    await asStranger.write.close([id]);
    assert.equal((await book.read.option([id])).status, ST.Void);
    const [, , , after] = await book.read.modules([pricing.address]);
    assert.equal(after, 0n);
  });

  it("observe runs on little gas: full blocks cannot keep the sighting out", async () => {
    const { core, asTrader, asKeeper, args, traderAccount } = await setup();
    const account = await traderAccount();
    const { result: id } = await asTrader.simulate.open([await args(account)], { account: (await viem.getWalletClients())[2].account });
    await asTrader.write.open([await args(account)]);
    await core.write.process();
    await time.increase(2);
    await asKeeper.write.rebalance([id]);
    await core.write.process();
    await time.increase(60);
    await asKeeper.write.observe([id], { gas: 400_000n });
  });

  it("a builder-dex market is never priced below 25% vol, whatever the pricing module says", async () => {
    const { core, asTrader, args, traderAccount } = await setup(10n ** 17n); // a module quoting 10%
    const account = await traderAccount();
    await core.write.fund([account, 1, USD(1_000)]);
    await reverts(asTrader.write.open([await args(account, 1, USD(100), (85n * E18) / 100n)]), "BadQuote");
  });
});
