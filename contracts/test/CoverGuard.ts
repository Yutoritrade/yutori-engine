import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { network } from "hardhat";
import { keccak256, parseEther, toFunctionSelector, toHex } from "viem";
import { grant } from "./helpers/grant.js";

const { viem, networkHelpers } = await network.create();
const { time } = networkHelpers;

const T = (n: number | string) => parseEther(String(n));
const DAY = 86_400;
const DELAY = 12 * 3_600;
const REF = keccak256(toHex("position-1"));

async function reverts(p: Promise<unknown>, name: string) {
  const selector = toFunctionSelector(`${name}()`);
  await assert.rejects(p, (e: Error) => {
    const text = `${e.message} ${(e as { details?: string }).details ?? ""}`;
    assert.ok(text.includes(name) || text.includes(selector), `expected ${name}, got: ${text.slice(0, 300)}`);
    return true;
  });
}

/**
 * A vault with 10,000 staked, its cover cap at 10%, and the guard as its engine at 10% a day. The
 * trader bought a cover for REF: a 100-token premium, so up to 10,000 may be paid for it.
 */
async function deploy() {
  const [owner, engine, staker, trader, stranger] = await viem.getWalletClients();
  const token = await viem.deployContract("TestYutori", []);
  const vault = await viem.deployContract("YutoriVault", [token.address, owner.account.address]);
  const fuel = await viem.deployContract("YutoriFuel", [token.address, vault.address, owner.account.address]);
  await fuel.write.setEngine([engine.account.address]);
  const guard = await viem.deployContract("YutoriCoverGuard", [vault.address, fuel.address, owner.account.address, engine.account.address, 1_000n]);
  await vault.write.setEngine([guard.address]);
  const as = async <N extends "TestYutori" | "YutoriVault" | "YutoriCoverGuard" | "YutoriFuel">(who: typeof owner, name: N, address: `0x${string}`) =>
    viem.getContractAt(name, address, { client: { wallet: who } });
  const buy = async (who: typeof owner, ref: `0x${string}`, premium: bigint) => {
    await (await as(who, "TestYutori", token.address)).write.faucet([premium]);
    await (await as(who, "TestYutori", token.address)).write.approve([fuel.address, premium]);
    await (await as(who, "YutoriFuel", fuel.address)).write.deposit([premium]);
    await grant(fuel as never, who as never, { premium }); // the trader signs for this premium
    await (await as(engine, "YutoriFuel", fuel.address)).write.payPremium([who.account.address, premium, ref]);
  };
  await (await as(staker, "TestYutori", token.address)).write.faucet([T(10_000)]);
  await (await as(staker, "TestYutori", token.address)).write.approve([vault.address, T(10_000)]);
  await (await as(staker, "YutoriVault", vault.address)).write.stake([T(10_000)]);
  await buy(trader, REF, T(100));
  const g = await as(engine, "YutoriCoverGuard", guard.address);
  const anyone = await as(stranger, "YutoriCoverGuard", guard.address);
  /** Wait out the delay and have a stranger pay every cover still queued. */
  const payAll = async () => {
    await time.increase(DELAY);
    const n = Number(await guard.read.queuedCount());
    for (let id = 0; id < n; id++) {
      const q = await guard.read.queued([BigInt(id)]);
      if (q[3] !== 0n) await anyone.write.execute([BigInt(id)]);
    }
  };
  return { owner, engine, staker, trader, stranger, token, vault, fuel, guard, as, buy, g, anyone, payAll };
}

describe("YutoriCoverGuard", () => {
  it("queues a cover and pays it only after the delay, to its trader, by anyone", async () => {
    const { trader, token, vault, guard, g, anyone } = await deploy();
    await g.write.cover([trader.account.address, T(300), REF]);
    assert.equal(await token.read.balanceOf([trader.account.address]), 0n); // nothing paid yet
    assert.equal(await guard.read.coveredOf([REF]), T(300)); // but counted against the position
    await reverts(anyone.write.execute([0n]), "NotReady");
    await time.increase(DELAY - 5);
    await reverts(anyone.write.execute([0n]), "NotReady");
    await time.increase(10);
    await anyone.write.execute([0n]);
    assert.equal(await token.read.balanceOf([trader.account.address]), T(300));
    assert.equal(await vault.read.totalCovered(), T(300));
    await reverts(anyone.write.execute([0n]), "Gone"); // once
  });

  it("a stolen engine key that buys itself a policy cannot cash it before the Safe stops it", async () => {
    const { owner, stranger, token, vault, guard, g, anyone, buy, as } = await deploy();
    // The thief, holding the engine key, pays a 5-token premium from its own fuel: a policy for 500.
    const thiefRef = keccak256(toHex("thief"));
    await buy(stranger, thiefRef, T(5));
    const before = await token.read.balanceOf([stranger.account.address]);
    await g.write.cover([stranger.account.address, T(250), thiefRef]);
    await time.increase(DAY); // the next window: its limit too
    await g.write.cover([stranger.account.address, T(250), thiefRef]);
    // Seen within the delay: the stop voids everything queued, at once.
    await (await as(owner, "YutoriCoverGuard", guard.address)).write.stop();
    await time.increase(DELAY);
    for (const id of [0n, 1n]) await anyone.write.execute([id]); // dropped, not paid
    assert.equal(await token.read.balanceOf([stranger.account.address]), before);
    assert.equal(await vault.read.totalCovered(), 0n);
    assert.equal(await guard.read.coveredOf([thiefRef]), 0n); // its room given back
    await reverts(g.write.cover([stranger.account.address, T(1), thiefRef]), "NotEngine"); // and the key is out
    assert.equal(await guard.read.dailyBps(), 0n);
  });

  it("a staker who leaves while a cover is queued carries their share of it; a voided one goes back to stakers", async () => {
    const { owner, staker, trader, token, vault, guard, as, g, payAll } = await deploy();
    const [, , , , , second] = await viem.getWalletClients();
    // a second staker with 10,000: the pool is 20,100 with the premium
    await (await as(second, "TestYutori", token.address)).write.faucet([T(10_000)]);
    await (await as(second, "TestYutori", token.address)).write.approve([vault.address, T(10_000)]);
    await (await as(second, "YutoriVault", vault.address)).write.stake([T(10_000)]);
    const s1 = await vault.read.sharesOf([staker.account.address]);
    await (await as(staker, "YutoriVault", vault.address)).write.requestExit([s1]);
    await time.increase(7 * DAY);
    const v0 = await vault.read.convertToAssets([s1]);
    await g.write.cover([trader.account.address, T(1_000), REF]);
    assert.equal(await guard.read.pendingCovers(), T(1_000));
    // the leaving staker's stake drops by their share of the queued cover, before it is paid
    const v1 = await vault.read.convertToAssets([s1]);
    const share = Number(s1) / Number(await vault.read.totalShares());
    assert.ok(Math.abs(Number(v0 - v1) / 1e18 - 1_000 * share) < 0.01, `dropped ${Number(v0 - v1) / 1e18}, share ${share}`);
    const before = await token.read.balanceOf([staker.account.address]);
    await (await as(staker, "YutoriVault", vault.address)).write.withdraw();
    assert.equal((await token.read.balanceOf([staker.account.address])) - before, v1);
    await payAll();
    assert.equal(await token.read.balanceOf([trader.account.address]), T(1_000)); // paid in full from what was kept
    assert.equal(await guard.read.pendingCovers(), 0n);
    // a cover queued then voided by a stop gives stakers their value back at once
    await g.write.cover([trader.account.address, T(500), REF]);
    const mid = await vault.read.stakersAssets();
    await (await as(owner, "YutoriCoverGuard", guard.address)).write.stop();
    assert.equal(await vault.read.stakersAssets(), mid + T(500));
  });

  it("stops queueing once the day's limit is spent, and queues again the next day", async () => {
    const { trader, token, guard, g, payAll } = await deploy();
    // Day limit: 10% of the pool (10,000 staked + the 100 premium) = 1,010. Asking 900 again and
    // again queues 1,010 in total.
    for (let i = 0; i < 5; i++) await g.write.cover([trader.account.address, T(900), REF]);
    assert.equal(await guard.read.remaining(), 0n);
    await payAll();
    // each paid within the vault's 10% per-cover cap of what is left in the pool
    const first = await token.read.balanceOf([trader.account.address]);
    assert.ok(first > 0n && first <= T(1010));
    await time.increase(DAY);
    await g.write.cover([trader.account.address, T(100), REF]);
    await payAll();
    assert.equal(await token.read.balanceOf([trader.account.address]), first + T(100));
  });

  it("what the vault's own cap holds back goes back to the position's room", async () => {
    const { owner, trader, token, vault, guard, g, payAll } = await deploy();
    await vault.write.setCoverCap([100n], { account: owner.account }); // 1% of the pool per cover
    await g.write.cover([trader.account.address, T(500), REF]);
    await payAll();
    const paid = await token.read.balanceOf([trader.account.address]);
    assert.ok(paid > 0n && paid < T(500));
    assert.equal(await guard.read.coveredOf([REF]), paid);
  });

  it("a queued cover nobody pays within a week of being ready lapses, and its room comes back", async () => {
    const { trader, token, guard, g, anyone } = await deploy();
    await g.write.cover([trader.account.address, T(100), REF]);
    await time.increase(DELAY + 7 * DAY + 10);
    await anyone.write.execute([0n]);
    assert.equal(await token.read.balanceOf([trader.account.address]), 0n);
    assert.equal(await guard.read.coveredOf([REF]), 0n);
  });

  it("only the engine may ask, and only the owner may change it or stop it", async () => {
    const { owner, stranger, trader, guard, as, anyone } = await deploy();
    await reverts(anyone.write.cover([trader.account.address, T(1), REF]), "NotEngine");
    await assert.rejects(anyone.write.setEngine([stranger.account.address]));
    await assert.rejects(anyone.write.setDailyBps([2_000n]));
    await assert.rejects(anyone.write.stop());
    const o = await as(owner, "YutoriCoverGuard", guard.address);
    await reverts(o.write.setDailyBps([2_501n]), "TooMuch");
    await o.write.setDailyBps([0n]); // covers off
    assert.equal(await guard.read.dailyBps(), 0n);
  });

  it("setting the limit to 0 stops new covers at once, inside the day under way", async () => {
    const { owner, trader, token, guard, as, g, payAll } = await deploy();
    await g.write.cover([trader.account.address, T(100), REF]);
    await (await as(owner, "YutoriCoverGuard", guard.address)).write.setDailyBps([0n]);
    await g.write.cover([trader.account.address, T(100), REF]);
    await payAll();
    assert.equal(await token.read.balanceOf([trader.account.address]), T(100)); // the one queued before
    assert.equal(await guard.read.remaining(), 0n);
  });

  it("the engine wallet can no longer cover the vault directly", async () => {
    const { engine, trader, vault, as } = await deploy();
    await reverts((await as(engine, "YutoriVault", vault.address)).write.cover([trader.account.address, T(1), REF]), "NotEngine");
  });

  it("pays only a trader who bought a cover, only for that position, and never past what the premium bought", async () => {
    const { stranger, trader, token, guard, buy, g, payAll } = await deploy();
    const other = keccak256(toHex("position-2"));
    await reverts(g.write.cover([trader.account.address, T(1), other]), "NoPolicy"); // never bought
    await reverts(g.write.cover([stranger.account.address, T(1), REF]), "NoPolicy"); // someone else's
    await buy(stranger, other, T(2)); // a 2-token premium: at most 200 for it
    const before = await token.read.balanceOf([stranger.account.address]);
    for (let i = 0; i < 3; i++) await g.write.cover([stranger.account.address, T(150), other]);
    await payAll();
    assert.equal((await token.read.balanceOf([stranger.account.address])) - before, T(200));
    assert.equal(await guard.read.coveredOf([other]), T(200));
    void trader;
  });

  it("a position buys one cover, once", async () => {
    const { engine, trader, fuel, as } = await deploy();
    await reverts((await as(engine, "YutoriFuel", fuel.address)).write.payPremium([trader.account.address, T(1), REF]), "PolicyExists");
    await reverts((await as(engine, "YutoriFuel", fuel.address)).write.payPremium([trader.account.address, 0n, keccak256(toHex("x"))]), "Zero");
    const [user, max] = await fuel.read.policyOf([REF]);
    assert.equal(user.toLowerCase(), trader.account.address.toLowerCase());
    assert.equal(max, T(10_000));
  });
});
