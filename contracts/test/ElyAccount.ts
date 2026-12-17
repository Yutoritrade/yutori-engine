// Option accounts on Elysium: a USDC balance on chain, funded with USDC or HYPE, spent on calls in
// the book, paid back on close, withdrawn as USDC or HYPE. Stand-in PoolManager (mocks/ElyMocks.sol).
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { network } from "hardhat";
import { parseEther, toFunctionSelector, zeroAddress, type Address } from "viem";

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
const sqrtX96 = (num: bigint, den: bigint) => isqrt((num << 192n) / den);
const keyOf = (a: Address, b: Address, fee = 3000) => {
  const aIs0 = BigInt(a) < BigInt(b);
  return { key: { currency0: aIs0 ? a : b, currency1: aIs0 ? b : a, fee, tickSpacing: 60, hooks: zeroAddress as Address }, aIs0 };
};

async function setup() {
  const [owner, trader, guardian, stranger, treasury] = await viem.getWalletClients();
  const usdc = await viem.deployContract("MockToken", ["USDC", 6]);
  const token = await viem.deployContract("MockToken", ["KNTQ", 18]);
  const whype = await viem.deployContract("MockToken", ["WHYPE", 18]);
  const pm = await viem.deployContract("MockV4", []);
  // token → WHYPE → USDC for the market; native HYPE / USDC for the account. HYPE at $40.
  const A = keyOf(token.address, whype.address);
  const B = keyOf(whype.address, usdc.address);
  const setUsd = async (usd: number) => {
    const num = BigInt(Math.round(usd * 1e6)) * 10n ** 18n;
    const den = 40n * 10n ** 6n * 10n ** 18n;
    await pm.write.setPrice([A.key, A.aIs0 ? sqrtX96(num, den) : sqrtX96(den, num)]);
  };
  await pm.write.setPrice([B.key, B.aIs0 ? sqrtX96(40n * 10n ** 6n, 10n ** 18n) : sqrtX96(10n ** 18n, 40n * 10n ** 6n)]);
  const N = { currency0: zeroAddress as Address, currency1: usdc.address, fee: 3000, tickSpacing: 60, hooks: zeroAddress as Address };
  await pm.write.setPrice([N, sqrtX96(40n * 10n ** 6n, 10n ** 18n)]);
  await pm.write.setFee([N, 30n]);
  await setUsd(0.5);
  for (const t of [usdc, token, whype]) await t.write.mint([pm.address, 10n ** 40n]);
  await networkHelpers.setBalance(pm.address, E(100_000));

  const feed = await viem.deployContract("PoolFeed", [pm.address, usdc.address, owner.account.address]);
  await feed.write.addRoute([ID, token.address, [{ key: A.key, zeroForOne: A.aIs0 }, { key: B.key, zeroForOne: B.aIs0 }]]);
  const pricing = await viem.deployContract("FixedVolPricing", [E(1.5)]);
  const hedge = await viem.deployContract("HedgeV1", []);
  const book = await viem.deployContract("ElyBook", [usdc.address, pm.address, feed.address, treasury.account.address, owner.account.address, guardian.account.address]);
  await book.write.setModule([pricing.address, 1, true]);
  await book.write.setModule([hedge.address, 2, true]);
  await book.write.setMarket([ID, 25, true, USDC(100_000), 100, USDC(1_000_000)]);
  const swap = await viem.deployContract("ElySwap", [pm.address, usdc.address, 3000, 60, zeroAddress]);
  const acct = await viem.deployContract("ElyAccount", [book.address, swap.address]);

  await usdc.write.mint([trader.account.address, USDC(100_000)]);
  const as = (w: typeof trader) => viem.getContractAt("ElyAccount", acct.address, { client: { wallet: w } });
  const asTrader = await as(trader);
  const asStranger = await as(stranger);
  await (await viem.getContractAt("MockToken", usdc.address, { client: { wallet: trader } })).write.approve([acct.address, 2n ** 255n]);

  const warm = async (n = 15) => {
    for (let i = 0; i < n; i++) {
      await feed.write.poke([[ID]]);
      await time.increase(60);
    }
  };
  await warm();
  const args = async (o: { days?: number; maxPay?: bigint } = {}) => ({
    marketId: ID,
    moneyness: E(1),
    expiry: BigInt((await pub.getBlock()).timestamp) + BigInt((o.days ?? 7) * DAY),
    budget: USDC(50),
    pricing: pricing.address,
    hedge: hedge.address,
    minUnits: 0n,
    maxPay: o.maxPay ?? USDC(2_000),
    hedgeNow: true,
  });
  return { trader, stranger, treasury, usdc, token, book, swap, acct, asTrader, asStranger, warm, args, setUsd };
}

const late = async () => BigInt((await pub.getBlock()).timestamp) + 600n;

describe("Elysium option account", () => {
  it("funds with USDC, opens from the balance (the account owns the option for the wallet), closes back into it, withdraws", async () => {
    const { trader, stranger, usdc, book, acct, asTrader, asStranger, args } = await setup();
    await asTrader.write.fund([USDC(2_000)]);
    assert.equal(await acct.read.balanceOf([trader.account.address]), USDC(2_000));
    await asTrader.write.open([await args({ maxPay: USDC(2_000) })]);
    const id = (await book.read.optionCount()) - 1n;
    const o = await book.read.option([id]);
    assert.equal(o.owner.toLowerCase(), acct.address.toLowerCase());
    assert.equal((await acct.read.ownerOf([id])).toLowerCase(), trader.account.address.toLowerCase());
    assert.ok(o.held > 0n, "hedged at open");
    const fee = (o.notional * 5n) / 10_000n;
    assert.equal(await acct.read.balanceOf([trader.account.address]), USDC(2_000) - o.deposit - fee);
    assert.deepEqual(await acct.read.optionsOf([trader.account.address]), [id]);

    await reverts(asStranger.write.close([id]), "NotOwner");
    await asTrader.write.close([id]);
    const c = await book.read.option([id]);
    assert.equal(c.paid, true);
    const after = await acct.read.balanceOf([trader.account.address]);
    // Bought and sold at one price: back all but the pools' fees and the open's fee.
    assert.ok(after > USDC(1_985) && after < USDC(2_000), `balance ${after}`);
    assert.deepEqual(await acct.read.openOf([trader.account.address]), []);

    const w0 = await usdc.read.balanceOf([trader.account.address]);
    await asTrader.write.withdraw([after, trader.account.address]);
    assert.equal((await usdc.read.balanceOf([trader.account.address])) - w0, after);
    assert.equal(await acct.read.balanceOf([trader.account.address]), 0n);
    await reverts(asStranger.write.withdraw([1n, stranger.account.address]), "Short(uint256,uint256)");
  });

  it("funds with HYPE and withdraws as HYPE, through the pool", async () => {
    const { trader, acct, asTrader } = await setup();
    await asTrader.write.fundHype([USDC(390), await late()], { value: E(10) });
    const bal = await acct.read.balanceOf([trader.account.address]);
    assert.ok(bal > USDC(398) && bal <= USDC(398.8), `got ${bal}`);
    await reverts(asTrader.write.fundHype([USDC(41), await late()], { value: E(1) }), "Short(uint256,uint256)");

    const h0 = await pub.getBalance({ address: trader.account.address });
    const hash = await asTrader.write.withdrawHype([bal, E(9.8), await late(), trader.account.address]);
    const r = await pub.waitForTransactionReceipt({ hash });
    const got = (await pub.getBalance({ address: trader.account.address })) - h0 + r.gasUsed * r.effectiveGasPrice;
    assert.ok(got > E(9.9) && got < E(10), `got ${got}`);
    assert.equal(await acct.read.balanceOf([trader.account.address]), 0n);
    assert.equal(await pub.getBalance({ address: acct.address }), 0n);
  });

  it("refuses an open over the balance and a stray HYPE transfer", async () => {
    const { trader, acct, asTrader, args } = await setup();
    await asTrader.write.fund([USDC(100)]);
    await reverts(asTrader.write.open([await args({ maxPay: USDC(2_000) })]), "Short(uint256,uint256)");
    await assert.rejects(trader.sendTransaction({ to: acct.address, value: E(1) }));
  });

  it("a close by the keeper at expiry: counted in the total at once, settled into the balance by anyone", async () => {
    const { trader, book, acct, asTrader, asStranger, args, warm } = await setup();
    await asTrader.write.fund([USDC(2_000)]);
    await asTrader.write.open([await args({ days: 2, maxPay: USDC(2_000) })]);
    const id = (await book.read.optionCount()) - 1n;
    const left = await acct.read.balanceOf([trader.account.address]);
    await time.increase(2 * DAY);
    await warm();
    await book.write.close([id]); // the keeper, on the book
    const cash = (await book.read.option([id])).cash;
    assert.equal(await acct.read.balanceOf([trader.account.address]), left);
    assert.equal(await acct.read.totalOf([trader.account.address]), left + cash);
    await asStranger.write.settle([trader.account.address]);
    assert.equal(await acct.read.balanceOf([trader.account.address]), left + cash);
    assert.equal((await book.read.option([id])).paid, true);
  });
});
