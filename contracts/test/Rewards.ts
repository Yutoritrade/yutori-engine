import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { network } from "hardhat";
import { parseEther, toFunctionSelector, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

import { CLAIM_TYPES, domain, signVoucher } from "../../src/engine/rewards-voucher.js";

const { viem, networkHelpers } = await network.create();
const { time } = networkHelpers;
const E = (n: number | string) => parseEther(String(n));
const HOUR = 3600;

async function reverts(p: Promise<unknown>, name: string) {
  const selector = toFunctionSelector(`${name}()`);
  await assert.rejects(p, (e: Error) => {
    const text = `${e.message} ${(e as { details?: string }).details ?? ""}`;
    assert.ok(text.includes(name) || text.includes(selector), `expected ${name}, got: ${text.slice(0, 300)}`);
    return true;
  });
}

async function setup(poolHype = 100) {
  const [owner, a, b, c, stranger] = await viem.getWalletClients();
  const engine = privateKeyToAccount(generatePrivateKey());
  const pool = await viem.deployContract("YutoriRewards", [owner.account.address, engine.address]);
  const pc = await viem.getPublicClient();
  const chainId = await pc.getChainId();
  if (poolHype) await owner.sendTransaction({ to: pool.address, value: E(poolHype) });
  const as = (w: typeof a) => viem.getContractAt("YutoriRewards", pool.address, { client: { wallet: w } });
  const now = async () => BigInt(await time.latest());
  /** The engine's voucher for `w`, valid ten minutes. */
  const voucher = async (w: Hex, amount: bigint, signer = engine) => {
    const deadline = (await now()) + 600n;
    return { amount, deadline, sig: await signVoucher(signer, pool.address, chainId, w, amount, deadline) };
  };
  const claim = async (w: typeof a, v: { amount: bigint; deadline: bigint; sig: Hex }) => (await as(w)).write.claim([v.amount, v.deadline, v.sig]);
  return { owner, a, b, c, stranger, engine, pool, pc, chainId, as, voucher, claim };
}

describe("YutoriRewards", () => {
  it("pays each station as it is reached: a voucher's total less what the wallet already took", async () => {
    const { a, pool, pc, voucher, claim } = await setup();
    const got = async (v: Awaited<ReturnType<typeof voucher>>) => {
      const before = await pc.getBalance({ address: a.account.address });
      const r = await pc.waitForTransactionReceipt({ hash: await claim(a, v) });
      return (await pc.getBalance({ address: a.account.address })) - before + r.gasUsed * r.effectiveGasPrice;
    };
    const v1 = await voucher(a.account.address, E("0.033"));
    assert.equal(await got(v1), E("0.033"));
    await reverts(claim(a, v1), "NothingDue");
    // station 2: total 0.083 pays 0.05
    assert.equal(await got(await voucher(a.account.address, E("0.083"))), E("0.05"));
    // an older, smaller voucher pays nothing
    await reverts(claim(a, await voucher(a.account.address, E("0.033"))), "NothingDue");
    // station 3: total 0.183 pays 0.1
    assert.equal(await got(await voucher(a.account.address, E("0.183"))), E("0.1"));
    assert.equal(await pool.read.claimed([a.account.address]), E("0.183"));
    assert.equal(await pool.read.claimedTotal(), E("0.183"));
    assert.equal(await pool.read.claims(), 1n);
  });

  it("several stations at once pay in one claim", async () => {
    const { a, pool, voucher, claim } = await setup();
    await claim(a, await voucher(a.account.address, E("0.183")));
    assert.equal(await pool.read.claimed([a.account.address]), E("0.183"));
  });

  it("refuses another wallet's voucher, a changed amount, a stranger's signature and an expired one", async () => {
    const { a, b, voucher, claim } = await setup();
    const v = await voucher(a.account.address, E("0.1"));
    await reverts(claim(b, v), "BadSignature");
    await reverts(claim(a, { ...v, amount: E("0.2") }), "BadSignature");
    await reverts(claim(a, { ...v, deadline: v.deadline + 1n }), "BadSignature");
    await reverts(claim(a, await voucher(a.account.address, E("0.1"), privateKeyToAccount(generatePrivateKey()))), "BadSignature");
    await reverts(claim(a, await voucher(a.account.address, 0n)), "Zero");
    await time.increase(601);
    await reverts(claim(a, v), "Expired");
  });

  it("a voucher for one pool or chain does not work on another", async () => {
    const { a, engine, pool, chainId, claim } = await setup();
    const other = await setup();
    const deadline = BigInt(await time.latest()) + 600n;
    const sig = await signVoucher(engine, other.pool.address, chainId, a.account.address, E("0.1"), deadline);
    await reverts(claim(a, { amount: E("0.1"), deadline, sig }), "BadSignature");
    const wrongChain = await engine.signTypedData({
      domain: domain(pool.address, chainId + 1),
      types: CLAIM_TYPES,
      primaryType: "Claim",
      message: { account: a.account.address, total: E("0.1"), deadline },
    });
    await reverts(claim(a, { amount: E("0.1"), deadline, sig: wrongChain }), "BadSignature");
  });

  it("says PoolShort when the pool cannot pay, and pays once it is topped up", async () => {
    const { owner, a, pool, voucher, claim } = await setup(0);
    await owner.sendTransaction({ to: pool.address, value: E("0.05") });
    const v = await voucher(a.account.address, E("0.1"));
    await reverts(claim(a, v), "PoolShort");
    await pool.write.fund({ value: E(10) });
    await claim(a, v);
  });

  it("pays at most the hour's share of the pool, then again the next hour", async () => {
    // 25% of 1 HYPE an hour: two claims of 0.1 pass, the third waits for the next hour.
    const { a, b, c, pool, voucher, claim } = await setup(1);
    await claim(a, await voucher(a.account.address, E("0.1")));
    await claim(b, await voucher(b.account.address, E("0.1")));
    assert.equal(await pool.read.hourLeft(), E("0.05"));
    await reverts(claim(c, await voucher(c.account.address, E("0.1"))), "HourCap");
    await time.increase(HOUR);
    assert.equal(await pool.read.hourLeft(), E("0.2")); // 25% of 0.8
    await claim(c, await voucher(c.account.address, E("0.1")));
  });

  it("a stolen signer key empties at most the hour's share before the owner pauses and swaps it", async () => {
    const { owner, pool, pc, engine, chainId } = await setup(100);
    const thieves = (await viem.getWalletClients()).slice(5, 15);
    let paid = 0n;
    for (const t of thieves) {
      const deadline = BigInt(await time.latest()) + 600n;
      const sig = await signVoucher(engine, pool.address, chainId, t.account.address, E(5), deadline);
      try {
        await (await viem.getContractAt("YutoriRewards", pool.address, { client: { wallet: t } })).write.claim([E(5), deadline, sig]);
        paid += E(5);
      } catch {
        /* the hour's cap */
      }
    }
    assert.equal(paid, E(25));
    await pool.write.setPaused([true]);
    await pool.write.setSigner([owner.account.address]);
    await pool.write.setPaused([false]);
    await time.increase(HOUR);
    const t = thieves[9]!;
    const deadline = BigInt(await time.latest()) + 600n;
    const sig = await signVoucher(engine, pool.address, chainId, t.account.address, E(1), deadline);
    await reverts((await viem.getContractAt("YutoriRewards", pool.address, { client: { wallet: t } })).write.claim([E(1), deadline, sig]), "BadSignature");
    assert.equal(await pc.getBalance({ address: pool.address }), E(75));
  });

  it("pause stops claims; only the owner changes settings; nobody can take HYPE out", async () => {
    const { a, pool, voucher, claim, as } = await setup();
    await pool.write.setPaused([true]);
    const v = await voucher(a.account.address, E("0.1"));
    await reverts(claim(a, v), "IsPaused");
    await pool.write.setPaused([false]);
    await claim(a, v);
    const mine = await as(a);
    await reverts(mine.write.setPaused([true]), "OwnableUnauthorizedAccount");
    await reverts(mine.write.setSigner([a.account.address]), "OwnableUnauthorizedAccount");
    await reverts(mine.write.setHourBps([100n]), "OwnableUnauthorizedAccount");
    await reverts(pool.write.setHourBps([5001n]), "BadBps");
    await reverts(pool.write.setHourBps([0n]), "BadBps");
    await pool.write.setHourBps([5000n]);
    const fns = (pool.abi as readonly { type: string; name?: string }[]).filter((x) => x.type === "function").map((x) => x.name ?? "");
    assert.ok(!fns.some((n) => /withdraw|sweep|rescue|^transfer$/i.test(n)), `unexpected way out: ${fns.join(", ")}`);
  });

  it("a contract that re-enters claim on receiving HYPE is paid once; a refused payout changes nothing", async () => {
    const { pool, pc, engine, chainId } = await setup();
    const bad = await viem.deployContract("RewardsAttacker", [pool.address]);
    const refuse = await viem.deployContract("RewardsAttacker", [pool.address]);
    const deadline = BigInt(await time.latest()) + 600n;
    const sb = await signVoucher(engine, pool.address, chainId, bad.address, E(1), deadline);
    const sr = await signVoucher(engine, pool.address, chainId, refuse.address, E(1), deadline);
    await bad.write.attack([E(1), deadline, sb, 0]);
    assert.equal(await bad.read.reentryFailed(), true);
    assert.equal(await pc.getBalance({ address: bad.address }), E(1));
    await reverts(bad.write.attack([E(1), deadline, sb, 0]), "NothingDue");
    await reverts(refuse.write.attack([E(1), deadline, sr, 1]), "SendFailed");
    assert.equal(await pool.read.claimed([refuse.address]), 0n);
  });
});
