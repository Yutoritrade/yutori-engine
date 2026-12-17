// Fuel bought with USDC: the trader's own signed grant converts their USDC into $YTR fuel in their
// own tank, once, at their price; nobody else can move it anywhere.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { network } from "hardhat";
import { encodeAbiParameters, keccak256, parseEther, toFunctionSelector, toHex, zeroAddress } from "viem";
import { AUTH_TYPES } from "./helpers/grant.js";

const { viem, networkHelpers } = await network.create();
const pub = await viem.getPublicClient();

const USDC = (n: number) => BigInt(Math.round(n * 1e6));
const E = (n: number | string) => parseEther(String(n));

async function reverts(p: Promise<unknown>, name: string) {
  const selector = toFunctionSelector(`${name}()`);
  await assert.rejects(p, (e: Error) => {
    const text = `${e.message} ${(e as { details?: string }).details ?? ""}`;
    assert.ok(text.includes(name) || text.includes(selector), `expected ${name}, got: ${text.slice(0, 300)}`);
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
  const [owner, trader, other] = await viem.getWalletClients();
  const pm = await viem.deployContract("MockV4");
  const usdc = await viem.deployContract("MockToken", ["USDC", 6]);
  const ytr = await viem.deployContract("MockToken", ["YTR", 18]);
  const vault = await viem.deployContract("YutoriVault", [ytr.address, owner.account.address]);
  const fuel = await viem.deployContract("YutoriFuel", [ytr.address, vault.address, owner.account.address]);
  const usdcKey = { currency0: zeroAddress, currency1: usdc.address, fee: 3000, tickSpacing: 60, hooks: zeroAddress } as const;
  const ytrKey = { currency0: zeroAddress, currency1: ytr.address, fee: 8388608, tickSpacing: 200, hooks: zeroAddress } as const;
  // HYPE at $40 (40e6 raw USDC per 1e18 raw HYPE); $YTR at $0.001: 40,000 YTR per HYPE.
  await pm.write.setPrice([usdcKey, isqrt((40n * 10n ** 6n << 192n) / 10n ** 18n)]);
  await pm.write.setPrice([ytrKey, isqrt(40_000n << 192n)]);
  await pm.write.setFee([usdcKey, 30n]);
  await pm.write.setFee([ytrKey, 100n]);
  await usdc.write.mint([pm.address, USDC(1_000_000)]);
  await ytr.write.mint([pm.address, E(1_000_000_000)]);
  await networkHelpers.setBalance(pm.address, E(10_000));
  const uf = await viem.deployContract("YutoriUsdcFuel", [pm.address, fuel.address, usdc.address, usdcKey, ytrKey]);
  await usdc.write.mint([trader.account.address, USDC(1_000)]);
  await usdc.write.approve([uf.address, USDC(1_000)], { account: trader.account });
  return { pm, usdc, ytr, fuel, uf, trader, other, usdcKey, ytrKey };
}

let n = 0;
/** The trader signs one fuel grant whose salt also asks for `usdcIn` → at least `minYtr`. */
async function signConversion(
  ctx: Awaited<ReturnType<typeof setup>>,
  usdcIn: bigint,
  minYtr: bigint,
  opts: { reserve?: bigint; deadline?: bigint; signer?: typeof ctx.trader; inner?: `0x${string}` } = {},
) {
  const inner = opts.inner ?? keccak256(toHex(`inner-${n++}`));
  const salt = await ctx.uf.read.conversionSalt([usdcIn, minYtr, inner]);
  const auth = { user: ctx.trader.account.address, premium: 0n, reserve: opts.reserve ?? 0n, burn: 0n, deadline: opts.deadline ?? 2n ** 63n, salt };
  const signer = opts.signer ?? ctx.trader;
  const signature = await signer.signTypedData({
    account: signer.account,
    domain: { name: "yutori fuel", version: "1", verifyingContract: ctx.fuel.address },
    types: AUTH_TYPES,
    primaryType: "Authorization",
    message: auth,
  });
  return { auth, signature, inner };
}

describe("YutoriUsdcFuel", () => {
  it("deposits and withdraws USDC", async () => {
    const { uf, usdc, trader } = await setup();
    await uf.write.deposit([USDC(100)], { account: trader.account });
    assert.equal(await uf.read.usdcOf([trader.account.address]), USDC(100));
    await uf.write.withdraw([USDC(40)], { account: trader.account });
    assert.equal(await uf.read.usdcOf([trader.account.address]), USDC(60));
    assert.equal(await usdc.read.balanceOf([trader.account.address]), USDC(940));
    await reverts(uf.write.withdraw([USDC(61)], { account: trader.account }), "NotEnough");
  });

  it("converts USDC into the trader's own fuel, sent by anyone, and the same grant still authorizes the tank", async () => {
    const ctx = await setup();
    const { uf, fuel, trader, other, usdc } = ctx;
    await uf.write.deposit([USDC(100)], { account: trader.account });
    const { auth, signature, inner } = await signConversion(ctx, USDC(10), E(9_800), { reserve: E(5_000) });
    // $10 → 0.25 HYPE less 0.3% → 40,000 YTR/HYPE less 1%: about 9,870 YTR.
    await uf.write.convert([auth, signature, USDC(10), E(9_800), inner], { account: other.account });
    const got = await fuel.read.fuelOf([trader.account.address]);
    assert.ok(got > E(9_860) && got < E(9_880), `got ${got}`);
    assert.equal(await uf.read.usdcOf([trader.account.address]), USDC(90));
    assert.equal(await usdc.read.balanceOf([uf.address]), USDC(90));
    assert.equal(await ctx.ytr.read.balanceOf([uf.address]), 0n);
    assert.equal(await pub.getBalance({ address: uf.address }), 0n);
    await fuel.write.authorize([auth, signature]);
    const [, reserve] = await fuel.read.allowanceOf([trader.account.address]);
    assert.equal(reserve, E(5_000));
  });

  it("each grant converts once", async () => {
    const ctx = await setup();
    await ctx.uf.write.deposit([USDC(100)], { account: ctx.trader.account });
    const { auth, signature, inner } = await signConversion(ctx, USDC(10), 1n);
    await ctx.uf.write.convert([auth, signature, USDC(10), 1n, inner]);
    await reverts(ctx.uf.write.convert([auth, signature, USDC(10), 1n, inner]), "Used");
  });

  it("the amount and the minimum are the trader's: other numbers do not match the salt", async () => {
    const ctx = await setup();
    await ctx.uf.write.deposit([USDC(100)], { account: ctx.trader.account });
    const { auth, signature, inner } = await signConversion(ctx, USDC(10), E(380_000));
    await reverts(ctx.uf.write.convert([auth, signature, USDC(50), E(380_000), inner]), "BadSalt");
    await reverts(ctx.uf.write.convert([auth, signature, USDC(10), 1n, inner]), "BadSalt");
  });

  it("refuses below the trader's minimum (a bad price)", async () => {
    const ctx = await setup();
    await ctx.uf.write.deposit([USDC(100)], { account: ctx.trader.account });
    await ctx.pm.write.setSkim([ctx.ytrKey, 500n]); // the pool pays 5% less
    const { auth, signature, inner } = await signConversion(ctx, USDC(10), E(9_800));
    await reverts(ctx.uf.write.convert([auth, signature, USDC(10), E(9_800), inner]), "Short");
    assert.equal(await ctx.uf.read.usdcOf([ctx.trader.account.address]), USDC(100));
  });

  it("refuses a signature by someone else, an expired grant, and more USDC than deposited", async () => {
    const ctx = await setup();
    await ctx.uf.write.deposit([USDC(5)], { account: ctx.trader.account });
    const forged = await signConversion(ctx, USDC(1), 1n, { signer: ctx.other });
    await reverts(ctx.uf.write.convert([forged.auth, forged.signature, USDC(1), 1n, forged.inner]), "BadSignature");
    const old = await signConversion(ctx, USDC(1), 1n, { deadline: 1n });
    await reverts(ctx.uf.write.convert([old.auth, old.signature, USDC(1), 1n, old.inner]), "Expired");
    const big = await signConversion(ctx, USDC(6), 1n);
    await reverts(ctx.uf.write.convert([big.auth, big.signature, USDC(6), 1n, big.inner]), "NotEnough");
  });

  it("refuses a swap that stops at its price limit (the route would owe HYPE)", async () => {
    const ctx = await setup();
    await ctx.uf.write.deposit([USDC(100)], { account: ctx.trader.account });
    await ctx.pm.write.setShort([ctx.ytrKey, 100n]);
    const { auth, signature, inner } = await signConversion(ctx, USDC(10), 1n);
    await reverts(ctx.uf.write.convert([auth, signature, USDC(10), 1n, inner]), "Short");
  });

  it("the salt is the one the engine and the site compute (abi.encode of the same five fields)", async () => {
    const { uf } = await setup();
    const inner = keccak256(toHex("x"));
    const local = keccak256(
      encodeAbiParameters(
        [{ type: "string" }, { type: "address" }, { type: "uint256" }, { type: "uint256" }, { type: "bytes32" }],
        ["yutori usdc fuel", uf.address, 5_000_000n, 123n, inner],
      ),
    );
    assert.equal(await uf.read.conversionSalt([5_000_000n, 123n, inner]), local);
  });

  it("only the PoolManager may call back", async () => {
    const { uf } = await setup();
    await reverts(uf.write.unlockCallback([encodeAbiParameters([{ type: "uint256" }], [1n])]), "NotPoolManager");
  });
});
