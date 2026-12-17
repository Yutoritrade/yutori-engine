// Switching the live pool to the new contracts without moving stakers: the vault live on Elysium
// mainnet (legacy/YutoriVaultV1, byte for byte the deployed code) keeps every stake; a new fuel tank,
// cover guard and owner are put around it, and the old owner hands over the vault's engine seat and
// the vault itself. Traders move their fuel when they choose.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { network } from "hardhat";
import { keccak256, parseEther, toFunctionSelector, toHex, zeroAddress } from "viem";
import { grant } from "./helpers/grant.js";

const { viem, networkHelpers } = await network.create();
const { time } = networkHelpers;
const T = (n: number) => parseEther(String(n));
const DAY = 86_400;
const NOBODY = "0x000000000000000000000000000000000000dEaD";

async function reverts(p: Promise<unknown>, name: string) {
  const selector = toFunctionSelector(`${name}()`);
  await assert.rejects(p, (e: Error) => {
    const text = `${e.message} ${(e as { details?: string }).details ?? ""}`;
    assert.ok(text.includes(name) || text.includes(selector), `expected ${name}, got: ${text.slice(0, 300)}`);
    return true;
  });
}

/** The pool as it runs on mainnet today: V1 vault, V1 fuel, V1 guard, two stakers, a trader's fuel. */
async function live() {
  const [oldOwner, engine, alice, bob, trader, safe, thief] = await viem.getWalletClients();
  const token = await viem.deployContract("TestYutori", []);
  const vault = await viem.deployContract("YutoriVaultV1", [token.address, oldOwner.account.address]);
  const fuelV1 = await viem.deployContract("YutoriFuelV1", [token.address, vault.address, oldOwner.account.address]);
  const guardV1 = await viem.deployContract("YutoriCoverGuardV1", [vault.address, oldOwner.account.address, engine.account.address, 500n]);
  await vault.write.setEngine([guardV1.address]);
  await fuelV1.write.setEngine([engine.account.address]);
  for (const [w, n] of [[alice, 6_000], [bob, 4_000]] as const) {
    await token.write.faucet([T(n)], { account: w.account });
    await token.write.approve([vault.address, T(n)], { account: w.account });
    await vault.write.stake([T(n)], { account: w.account });
  }
  await token.write.faucet([T(200)], { account: trader.account });
  await token.write.approve([fuelV1.address, T(200)], { account: trader.account });
  await fuelV1.write.deposit([T(200)], { account: trader.account });
  return { oldOwner, engine, alice, bob, trader, safe, thief, token, vault, fuelV1, guardV1 };
}

/** The new contracts around the same vault, and the old owner's hand-over (what the old timelock runs). */
async function migrate(l: Awaited<ReturnType<typeof live>>) {
  const { oldOwner, engine, safe, token, vault, fuelV1 } = l;
  const fuel = await viem.deployContract("YutoriFuel", [token.address, vault.address, oldOwner.account.address]);
  const guard = await viem.deployContract("YutoriCoverGuard", [vault.address, fuel.address, oldOwner.account.address, engine.account.address, 500n]);
  await fuel.write.setEngine([engine.account.address]);
  const flywheel = await viem.deployContract("YutoriFlywheel", [token.address, vault.address, oldOwner.account.address]);
  const timelock = await viem.deployContract("YutoriTimelock", [8n * BigInt(DAY), [safe.account.address], [zeroAddress], zeroAddress]);
  const owner = await viem.deployContract("YutoriOwner", [timelock.address, safe.account.address, vault.address, fuel.address, guard.address, flywheel.address, zeroAddress]);
  for (const c of [fuel, guard, flywheel]) {
    await c.write.transferOwnership([owner.address]);
    await owner.write.accept([c.address]);
  }
  // The old timelock's batch: the new guard pays covers from the vault, the vault goes to the new
  // owner, and the old fuel tank's engine seat is emptied (its traders withdraw when they like).
  await vault.write.setEngine([guard.address], { account: oldOwner.account });
  await vault.write.transferOwnership([owner.address], { account: oldOwner.account });
  await fuelV1.write.setEngine([NOBODY], { account: oldOwner.account });
  await owner.write.accept([vault.address]);
  return { fuel, guard, flywheel, timelock, owner };
}

describe("Switching the live pool without moving stakers", () => {
  it("stakers keep every share and its value; the vault now belongs to the new owner", async () => {
    const l = await live();
    const before = await Promise.all([l.alice, l.bob].map((w) => l.vault.read.stakedOf([w.account.address])));
    const { owner } = await migrate(l);
    const after = await Promise.all([l.alice, l.bob].map((w) => l.vault.read.stakedOf([w.account.address])));
    assert.deepEqual(after, before);
    assert.equal((await l.vault.read.owner()).toLowerCase(), owner.address.toLowerCase());
    // and they leave the usual way
    const shares = await l.vault.read.sharesOf([l.bob.account.address]);
    await l.vault.write.requestExit([shares], { account: l.bob.account });
    await time.increase(7 * DAY);
    await l.vault.write.withdraw({ account: l.bob.account });
    assert.equal(await l.token.read.balanceOf([l.bob.account.address]), before[1]);
  });

  it("the old guard and the old fuel key lose their powers: a stolen key pays nothing out and spends no fuel", async () => {
    const l = await live();
    await migrate(l);
    const asEngine = await viem.getContractAt("YutoriCoverGuardV1", l.guardV1.address, { client: { wallet: l.engine } });
    await reverts(asEngine.write.cover([l.thief.account.address, T(100), keccak256(toHex("x"))]), "NotEngine");
    const oldFuel = await viem.getContractAt("YutoriFuelV1", l.fuelV1.address, { client: { wallet: l.engine } });
    await reverts(oldFuel.write.burnFuel([l.trader.account.address, T(1), keccak256(toHex("x"))]), "NotEngine");
    // the trader's old fuel is still theirs, whenever they take it
    await l.fuelV1.write.withdraw([T(200)], { account: l.trader.account });
    assert.equal(await l.token.read.balanceOf([l.trader.account.address]), T(200));
  });

  it("a trader moves fuel, signs, buys a cover: the premium lands in the same vault, the cover comes from it after 12 h", async () => {
    const l = await live();
    const { fuel, guard } = await migrate(l);
    // move: withdraw from the old tank, deposit into the new one
    await l.fuelV1.write.withdraw([T(200)], { account: l.trader.account });
    await l.token.write.approve([fuel.address, T(200)], { account: l.trader.account });
    await fuel.write.deposit([T(200)], { account: l.trader.account });
    await grant(fuel as never, l.trader as never, { premium: T(10) });
    const ref = keccak256(toHex("position-1"));
    const premiums0 = await l.vault.read.totalPremiums();
    await fuel.write.payPremium([l.trader.account.address, T(10), ref], { account: l.engine.account });
    assert.equal((await l.vault.read.totalPremiums()) - premiums0, T(10));
    await guard.write.cover([l.trader.account.address, T(300), ref], { account: l.engine.account });
    const bal0 = await l.token.read.balanceOf([l.trader.account.address]);
    await time.increase(12 * 3_600 + 5);
    await guard.write.execute([0n], { account: l.thief.account }); // anyone pays it out, to the trader only
    assert.equal((await l.token.read.balanceOf([l.trader.account.address])) - bal0, T(300));
  });

  it("the new owner's controls work on the old vault: instant lower cap, emergency stop", async () => {
    const l = await live();
    const { owner, guard, fuel } = await migrate(l);
    await owner.write.lowerCoverCap([300n], { account: l.safe.account });
    assert.equal(await l.vault.read.coverCapBps(), 300n);
    await reverts(owner.write.lowerCoverCap([400n], { account: l.safe.account }), "OnlyLower");
    await owner.write.emergencyStop({ account: l.safe.account });
    assert.equal((await l.vault.read.engine()).toLowerCase(), NOBODY.toLowerCase());
    assert.equal((await guard.read.engine()).toLowerCase(), NOBODY.toLowerCase());
    assert.equal((await fuel.read.engine()).toLowerCase(), NOBODY.toLowerCase());
    assert.equal(await l.vault.read.coverCapBps(), 0n);
  });
});
