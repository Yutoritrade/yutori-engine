import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { network } from "hardhat";
import { keccak256, parseEther, toFunctionSelector, toHex } from "viem";

const { viem, networkHelpers } = await network.create();
const { time } = networkHelpers;

const T = (n: number | string) => parseEther(String(n));
const DAY = 86_400;
const REF = keccak256(toHex("position-1"));

async function reverts(p: Promise<unknown>, name: string) {
  const selector = toFunctionSelector(`${name}()`);
  await assert.rejects(p, (e: Error) => {
    const text = `${e.message} ${(e as { details?: string }).details ?? ""}`;
    assert.ok(text.includes(name) || text.includes(selector), `expected ${name}, got: ${text.slice(0, 300)}`);
    return true;
  });
}

/** A vault with 10,000 staked, its cover cap at 10%, and the guard as its engine at 10% a day. */
async function deploy() {
  const [owner, engine, staker, trader, stranger] = await viem.getWalletClients();
  const token = await viem.deployContract("TestYutori", []);
  const vault = await viem.deployContract("YutoriVault", [token.address, owner.account.address]);
  const guard = await viem.deployContract("YutoriCoverGuard", [vault.address, owner.account.address, engine.account.address, 1_000n]);
  await vault.write.setEngine([guard.address]);
  const as = async <N extends "TestYutori" | "YutoriVault" | "YutoriCoverGuard">(who: typeof owner, name: N, address: `0x${string}`) =>
    viem.getContractAt(name, address, { client: { wallet: who } });
  await (await as(staker, "TestYutori", token.address)).write.faucet([T(10_000)]);
  await (await as(staker, "TestYutori", token.address)).write.approve([vault.address, T(10_000)]);
  await (await as(staker, "YutoriVault", vault.address)).write.stake([T(10_000)]);
  return { owner, engine, staker, trader, stranger, token, vault, guard, as };
}

describe("YutoriCoverGuard", () => {
  it("passes covers through to the vault, within the vault's own per-cover cap", async () => {
    const { engine, trader, token, vault, guard, as } = await deploy();
    const g = await as(engine, "YutoriCoverGuard", guard.address);
    await g.write.cover([trader.account.address, T(300), REF]);
    assert.equal(await token.read.balanceOf([trader.account.address]), T(300));
    assert.equal(await vault.read.totalCovered(), T(300));
  });

  it("stops paying once the day's limit is spent, and pays again the next day", async () => {
    const { engine, trader, token, guard, as } = await deploy();
    const g = await as(engine, "YutoriCoverGuard", guard.address);
    // Day limit: 10% of 10,000 = 1,000. A thief asking 900 again and again gets 1,000 in total.
    for (let i = 0; i < 5; i++) await g.write.cover([trader.account.address, T(900), REF]);
    assert.equal(await token.read.balanceOf([trader.account.address]), T(1000));
    assert.equal(await guard.read.remaining(), 0n);
    await time.increase(DAY);
    await g.write.cover([trader.account.address, T(100), REF]);
    assert.equal(await token.read.balanceOf([trader.account.address]), T(1100));
  });

  it("only the engine may ask, and only the owner may change it", async () => {
    const { owner, stranger, trader, guard, as } = await deploy();
    await reverts((await as(stranger, "YutoriCoverGuard", guard.address)).write.cover([trader.account.address, T(1), REF]), "NotEngine");
    await assert.rejects((await as(stranger, "YutoriCoverGuard", guard.address)).write.setEngine([stranger.account.address]));
    await assert.rejects((await as(stranger, "YutoriCoverGuard", guard.address)).write.setDailyBps([2_000n]));
    const o = await as(owner, "YutoriCoverGuard", guard.address);
    await reverts(o.write.setDailyBps([2_501n]), "TooMuch");
    await o.write.setDailyBps([0n]); // covers off
    assert.equal(await guard.read.dailyBps(), 0n);
  });

  it("setting the limit to 0 stops covers at once, inside the day under way", async () => {
    const { owner, engine, trader, token, guard, as } = await deploy();
    const g = await as(engine, "YutoriCoverGuard", guard.address);
    await g.write.cover([trader.account.address, T(100), REF]);
    await (await as(owner, "YutoriCoverGuard", guard.address)).write.setDailyBps([0n]);
    await g.write.cover([trader.account.address, T(100), REF]);
    assert.equal(await token.read.balanceOf([trader.account.address]), T(100));
    assert.equal(await guard.read.remaining(), 0n);
  });

  it("the engine wallet can no longer cover the vault directly", async () => {
    const { engine, trader, vault, as } = await deploy();
    await reverts((await as(engine, "YutoriVault", vault.address)).write.cover([trader.account.address, T(1), REF]), "NotEngine");
  });
});
