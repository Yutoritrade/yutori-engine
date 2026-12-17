// The redone pool switch on the live pool's code: the first switch's batch (queued guard) is
// cancelled, the escrow guard and a new owner take over, the old fuel tank's ownership is given up,
// and the live fuel tank moves to the new owner. Stakes are untouched; covers leave the vault when
// queued; the first batch can never run.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { network } from "hardhat";
import { encodeFunctionData, keccak256, parseAbi, parseEther, toHex, zeroAddress } from "viem";
import { grant } from "./helpers/grant.js";

const { viem, networkHelpers } = await network.create();
const { time } = networkHelpers;
const T = (n: number) => parseEther(String(n));
const DAY = 86_400;
const NOBODY = "0x000000000000000000000000000000000000dEaD";
const ZERO32 = `0x${"0".repeat(64)}` as const;
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const EXEC = parseAbi(["function execute(address,uint256,bytes) payable returns (bytes)"]);
const SEATS = parseAbi(["function setEngine(address)", "function transferOwnership(address)", "function renounceOwnership()"]);

async function world() {
  const [deployer, engine, safe, alice, bob, trader, anyone] = await viem.getWalletClients();
  const token = await viem.deployContract("TestYutori", []);
  // the live pool: V1 vault, fuel and guard, flywheel; the old owner behind its own 8-day timelock
  const vault = await viem.deployContract("YutoriVaultV1", [token.address, deployer.account.address]);
  const fuelV1 = await viem.deployContract("YutoriFuelV1", [token.address, vault.address, deployer.account.address]);
  const guardV1 = await viem.deployContract("YutoriCoverGuardV1", [vault.address, deployer.account.address, engine.account.address, 500n]);
  const flywheel = await viem.deployContract("YutoriFlywheel", [token.address, vault.address, deployer.account.address]);
  await vault.write.setEngine([guardV1.address]);
  await fuelV1.write.setEngine([engine.account.address]);
  for (const [w, n] of [[alice, 6_000], [bob, 4_000]] as const) {
    await token.write.faucet([T(n)], { account: w.account });
    await token.write.approve([vault.address, T(n)], { account: w.account });
    await vault.write.stake([T(n)], { account: w.account });
  }
  const oldTl = await viem.deployContract("YutoriTimelock", [8n * BigInt(DAY), [safe.account.address], [zeroAddress], zeroAddress]);
  const oldOwner = await viem.deployContract("YutoriOwner", [oldTl.address, safe.account.address, vault.address, fuelV1.address, guardV1.address, flywheel.address, zeroAddress]);
  for (const c of [vault, fuelV1, flywheel]) {
    await c.write.transferOwnership([oldOwner.address]);
    await oldOwner.write.accept([c.address]);
  }
  // the first switch: new fuel and queued guard under owner 1 behind its timelock; its batch scheduled
  const fuel = await viem.deployContract("YutoriFuel", [token.address, vault.address, deployer.account.address]);
  const guard1 = await viem.deployContract("YutoriCoverGuard", [vault.address, fuel.address, deployer.account.address, engine.account.address, 500n]);
  await fuel.write.setEngine([engine.account.address]);
  const tl = await viem.deployContract("YutoriTimelock", [8n * BigInt(DAY), [safe.account.address], [zeroAddress], zeroAddress]);
  const owner1 = await viem.deployContract("YutoriOwner", [tl.address, safe.account.address, vault.address, fuel.address, guard1.address, flywheel.address, zeroAddress]);
  for (const c of [fuel, guard1]) {
    await c.write.transferOwnership([owner1.address]);
    await owner1.write.accept([c.address]);
  }
  const asSafeOld = await viem.getContractAt("YutoriTimelock", oldTl.address, { client: { wallet: safe } });
  const first: [`0x${string}`, `0x${string}`][] = [
    [vault.address, encodeFunctionData({ abi: SEATS, functionName: "setEngine", args: [guard1.address] })],
    [vault.address, encodeFunctionData({ abi: SEATS, functionName: "transferOwnership", args: [owner1.address] })],
    [flywheel.address, encodeFunctionData({ abi: SEATS, functionName: "transferOwnership", args: [owner1.address] })],
    [fuelV1.address, encodeFunctionData({ abi: SEATS, functionName: "setEngine", args: [NOBODY] })],
  ];
  const batch = (b: [`0x${string}`, `0x${string}`][]) => ({
    targets: b.map(() => oldOwner.address),
    values: b.map(() => 0n),
    payloads: b.map(([t, d]) => encodeFunctionData({ abi: EXEC, functionName: "execute", args: [t, 0n, d] })),
  });
  const f = batch(first);
  const salt1 = keccak256(toHex("first"));
  await asSafeOld.write.scheduleBatch([f.targets, f.values, f.payloads, ZERO32, salt1, 8n * BigInt(DAY)]);
  const firstId = await oldTl.read.hashOperationBatch([f.targets, f.values, f.payloads, ZERO32, salt1]);
  return { deployer, engine, safe, alice, bob, trader, anyone, token, vault, fuelV1, guardV1, flywheel, oldTl, oldOwner, fuel, guard1, tl, owner1, asSafeOld, f, salt1, firstId, batch };
}

describe("the redone pool switch", () => {
  it("cancels the first batch, seats the escrow guard and the new owner, gives up the old fuel tank, moves the live one", async () => {
    const w = await world();
    const before = await Promise.all([w.alice, w.bob].map((x) => w.vault.read.stakedOf([x.account.address])));
    // switch 2: escrow guard and owner 2
    const guard = await viem.deployContract("YutoriEscrowGuard", [w.vault.address, w.fuel.address, w.deployer.account.address, w.engine.account.address, 500n]);
    const owner2 = await viem.deployContract("YutoriOwner", [w.tl.address, w.safe.account.address, w.vault.address, w.fuel.address, guard.address, w.flywheel.address, zeroAddress]);
    await guard.write.transferOwnership([owner2.address]);
    await owner2.write.accept([guard.address]);
    // 1. the Safe cancels the first batch; 2. schedules the new one; 3. schedules the fuel tank's move
    await w.asSafeOld.write.cancel([w.firstId]);
    const n = w.batch([
      [w.vault.address, encodeFunctionData({ abi: SEATS, functionName: "setEngine", args: [guard.address] })],
      [w.vault.address, encodeFunctionData({ abi: SEATS, functionName: "transferOwnership", args: [owner2.address] })],
      [w.flywheel.address, encodeFunctionData({ abi: SEATS, functionName: "transferOwnership", args: [owner2.address] })],
      [w.fuelV1.address, encodeFunctionData({ abi: SEATS, functionName: "setEngine", args: [NOBODY] })],
      [w.fuelV1.address, encodeFunctionData({ abi: SEATS, functionName: "renounceOwnership", args: [] })],
    ]);
    const salt2 = keccak256(toHex("second"));
    await w.asSafeOld.write.scheduleBatch([n.targets, n.values, n.payloads, ZERO32, salt2, 8n * BigInt(DAY)]);
    const asSafeNew = await viem.getContractAt("YutoriTimelock", w.tl.address, { client: { wallet: w.safe } });
    const fuelMove = encodeFunctionData({ abi: EXEC, functionName: "execute", args: [w.fuel.address, 0n, encodeFunctionData({ abi: SEATS, functionName: "transferOwnership", args: [owner2.address] })] });
    const salt3 = keccak256(toHex("fuel"));
    await asSafeNew.write.schedule([w.owner1.address, 0n, fuelMove, ZERO32, salt3, 8n * BigInt(DAY)]);
    // 8 days on, anyone runs them; the first batch can never run
    await time.increase(8 * DAY + 1);
    const asAnyoneOld = await viem.getContractAt("YutoriTimelock", w.oldTl.address, { client: { wallet: w.anyone } });
    await assert.rejects(asAnyoneOld.write.executeBatch([w.f.targets, w.f.values, w.f.payloads, ZERO32, w.salt1]));
    await asAnyoneOld.write.executeBatch([n.targets, n.values, n.payloads, ZERO32, salt2]);
    const asAnyoneNew = await viem.getContractAt("YutoriTimelock", w.tl.address, { client: { wallet: w.anyone } });
    await asAnyoneNew.write.execute([w.owner1.address, 0n, fuelMove, ZERO32, salt3]);
    for (const c of [w.vault.address, w.flywheel.address, w.fuel.address]) await owner2.write.accept([c], { account: w.anyone.account });
    // what is true now
    assert.ok(same(await w.vault.read.engine(), guard.address), "vault engine is the escrow guard");
    for (const c of [w.vault, w.flywheel, w.fuel]) assert.ok(same(await c.read.owner(), owner2.address));
    assert.ok(same(await w.fuelV1.read.owner(), zeroAddress), "the old fuel tank has no owner any more");
    assert.ok(same(await w.fuelV1.read.engine(), NOBODY));
    const after = await Promise.all([w.alice, w.bob].map((x) => w.vault.read.stakedOf([x.account.address])));
    assert.deepEqual(after, before);
    // a cover now leaves the vault when queued, and the new owner's stop holds it
    await w.token.write.faucet([T(50)], { account: w.trader.account });
    await w.token.write.approve([w.fuel.address, T(50)], { account: w.trader.account });
    await w.fuel.write.deposit([T(50)], { account: w.trader.account });
    await grant(w.fuel as never, w.trader as never, { premium: T(2) });
    const ref = keccak256(toHex("p1"));
    await w.fuel.write.payPremium([w.trader.account.address, T(2), ref], { account: w.engine.account });
    const assets = await w.vault.read.totalAssets();
    await guard.write.cover([w.trader.account.address, T(150), ref], { account: w.engine.account });
    assert.equal(assets - (await w.vault.read.totalAssets()), T(150));
    await owner2.write.emergencyStop({ account: w.safe.account });
    await guard.write.execute([0n], { account: w.anyone.account });
    assert.equal(await w.vault.read.totalAssets(), assets, "the stopped cover went back to the vault");
    assert.ok(same(await w.vault.read.engine(), NOBODY));
  });
});
