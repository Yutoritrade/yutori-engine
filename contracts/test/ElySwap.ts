// HYPE ⇄ USDC for the site's Deposit and Withdraw, against the stand-in PoolManager.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { network } from "hardhat";
import { parseEther, toFunctionSelector, zeroAddress } from "viem";

const { viem, networkHelpers } = await network.create();
const pub = await viem.getPublicClient();

const USDC = (n: number) => BigInt(Math.round(n * 1e6));
const E = (n: number | string) => parseEther(String(n));

async function reverts(p: Promise<unknown>, name: string) {
  const selector = toFunctionSelector(`${name}()`.replace("()()", "()"));
  await assert.rejects(p, (e: Error) => {
    const text = `${e.message} ${(e as { details?: string }).details ?? ""}`;
    assert.ok(text.includes(name.split("(")[0]!) || text.includes(selector), `expected ${name}, got: ${text.slice(0, 300)}`);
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

async function setup() {
  const [, user] = await viem.getWalletClients();
  const pm = await viem.deployContract("MockV4");
  const usdc = await viem.deployContract("MockToken", ["USDC", 6]);
  const key = { currency0: zeroAddress, currency1: usdc.address, fee: 3000, tickSpacing: 60, hooks: zeroAddress } as const;
  // HYPE at $40: 40e6 raw USDC per 1e18 raw HYPE.
  await pm.write.setPrice([key, isqrt((40n * 10n ** 6n << 192n) / 10n ** 18n)]);
  await pm.write.setFee([key, 30n]);
  await usdc.write.mint([pm.address, USDC(1_000_000)]);
  await networkHelpers.setBalance(pm.address, E(10_000));
  const swap = await viem.deployContract("ElySwap", [pm.address, usdc.address, 3000, 60, zeroAddress]);
  await usdc.write.mint([user.account.address, USDC(10_000)]);
  return { pm, usdc, swap, user, key };
}

const late = async () => BigInt((await pub.getBlock()).timestamp) + 600n;

describe("ElySwap", () => {
  it("sells HYPE for USDC at the pool price less the fee", async () => {
    const { usdc, swap, user } = await setup();
    const before = await usdc.read.balanceOf([user.account.address]);
    await swap.write.hypeToUsdc([USDC(39), await late()], { account: user.account, value: E(1) });
    const got = (await usdc.read.balanceOf([user.account.address])) - before;
    assert.ok(got > USDC(39.8) && got <= USDC(39.88), `got ${got}`);
    assert.equal(await pub.getBalance({ address: swap.address }), 0n);
    assert.equal(await usdc.read.balanceOf([swap.address]), 0n);
  });

  it("sells USDC for HYPE", async () => {
    const { usdc, swap, user } = await setup();
    await usdc.write.approve([swap.address, USDC(400)], { account: user.account });
    const before = await pub.getBalance({ address: user.account.address });
    const hash = await swap.write.usdcToHype([USDC(400), E(9.9), await late()], { account: user.account });
    const r = await pub.waitForTransactionReceipt({ hash });
    const gas = r.gasUsed * r.effectiveGasPrice;
    const got = (await pub.getBalance({ address: user.account.address })) - before + gas;
    assert.ok(got > E(9.96) && got <= E(9.97), `got ${got}`);
    assert.equal(await usdc.read.balanceOf([swap.address]), 0n);
  });

  it("refuses below the caller's minimum, past the deadline, and zero", async () => {
    const { usdc, swap, user } = await setup();
    await reverts(swap.write.hypeToUsdc([USDC(40), await late()], { account: user.account, value: E(1) }), "Short(uint256,uint256)");
    const past = BigInt((await pub.getBlock()).timestamp) - 1n;
    await reverts(swap.write.hypeToUsdc([0n, past], { account: user.account, value: E(1) }), "Late");
    await reverts(swap.write.hypeToUsdc([0n, await late()], { account: user.account, value: 0n }), "Zero");
    await usdc.write.approve([swap.address, USDC(100)], { account: user.account });
    await reverts(swap.write.usdcToHype([USDC(100), E(3), await late()], { account: user.account }), "Short(uint256,uint256)");
  });

  it("refuses a swap that hit its price limit (took less than given)", async () => {
    const { pm, swap, user, key } = await setup();
    await pm.write.setShort([key, 100n]);
    await reverts(swap.write.hypeToUsdc([0n, await late()], { account: user.account, value: E(1) }), "Short(uint256,uint256)");
  });

  it("only the PoolManager may call back", async () => {
    const { swap, user } = await setup();
    await reverts(swap.write.unlockCallback(["0x"], { account: user.account }), "NotPoolManager");
  });
});
