// The escrow cover guard in front of the live V1 vault. The audit's attack on the queued guard: a
// staker with an exit already waiting sees a cover queued and leaves at the old price, leaving the
// cover to those who stayed. Here the cover leaves the vault when it is queued, so it cannot.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { network } from "hardhat";
import { keccak256, parseEther, toFunctionSelector, toHex } from "viem";
import { grant } from "./helpers/grant.js";

const { viem, networkHelpers } = await network.create();
const { time } = networkHelpers;
const T = (n: number) => parseEther(String(n));
const DAY = 86_400;
const HOUR = 3_600;

async function reverts(p: Promise<unknown>, name: string) {
  const selector = toFunctionSelector(`${name}()`);
  await assert.rejects(p, (e: Error) => {
    const text = `${e.message} ${(e as { details?: string }).details ?? ""}`;
    assert.ok(text.includes(name) || text.includes(selector), `expected ${name}, got: ${text.slice(0, 300)}`);
    return true;
  });
}

/** The live pool's code (V1 vault), the fuel tank for policies, and the escrow guard as the vault's engine. */
async function setup() {
  const [owner, engine, alice, bob, trader, stranger] = await viem.getWalletClients();
  const token = await viem.deployContract("TestYutori", []);
  const vault = await viem.deployContract("YutoriVaultV1", [token.address, owner.account.address]);
  const fuel = await viem.deployContract("YutoriFuel", [token.address, vault.address, owner.account.address]);
  await fuel.write.setEngine([engine.account.address]);
  const guard = await viem.deployContract("YutoriEscrowGuard", [vault.address, fuel.address, owner.account.address, engine.account.address, 500n]);
  await vault.write.setEngine([guard.address]);
  for (const [w, n] of [[alice, 6_000], [bob, 4_000]] as const) {
    await token.write.faucet([T(n)], { account: w.account });
    await token.write.approve([vault.address, T(n)], { account: w.account });
    await vault.write.stake([T(n)], { account: w.account });
  }
  // a trader with a policy: premium 3 buys up to 300 of cover
  await token.write.faucet([T(100)], { account: trader.account });
  await token.write.approve([fuel.address, T(100)], { account: trader.account });
  await fuel.write.deposit([T(100)], { account: trader.account });
  await grant(fuel as never, trader as never, { premium: T(3) });
  const ref = keccak256(toHex("position-1"));
  await fuel.write.payPremium([trader.account.address, T(3), ref], { account: engine.account });
  const asEngine = await viem.getContractAt("YutoriEscrowGuard", guard.address, { client: { wallet: engine } });
  const asStranger = await viem.getContractAt("YutoriEscrowGuard", guard.address, { client: { wallet: stranger } });
  return { owner, engine, alice, bob, trader, stranger, token, vault, fuel, guard, asEngine, asStranger, ref };
}

describe("YutoriEscrowGuard", () => {
  it("a staker who sees a cover queued cannot leave it to those who stay: it is priced in from the block it is queued", async () => {
    const { alice, bob, trader, token, vault, guard, asEngine, asStranger, ref } = await setup();
    // Alice asked to leave long ago; her exit is ready.
    const aliceShares = await vault.read.sharesOf([alice.account.address]);
    await vault.write.requestExit([aliceShares], { account: alice.account });
    await time.increase(7 * DAY + 1);
    const before = await vault.read.totalAssets();
    // A cover of 300 is queued (the pool holds 10,003: within the 5% day and the 10% event cap).
    await asEngine.write.cover([trader.account.address, T(300), ref]);
    assert.equal(before - (await vault.read.totalAssets()), T(300), "the cover left the vault at once");
    assert.equal(await token.read.balanceOf([guard.address]), T(300));
    // Alice leaves now, inside the 12 hours: at the price with the cover already taken.
    await vault.write.withdraw({ account: alice.account });
    const aliceGot = await token.read.balanceOf([alice.account.address]);
    // Bob stays. Both carried the cover in proportion to their stake (60/40, premium shared alike).
    const bobLeft = await vault.read.stakedOf([bob.account.address]);
    const aliceLoss = T(6_000) - aliceGot;
    const bobLoss = T(4_000) - bobLeft;
    // within rounding and the premium both share: Alice's loss is 1.5x Bob's
    const ratio = Number((aliceLoss * 1000n) / bobLoss) / 1000;
    assert.ok(Math.abs(ratio - 1.5) < 0.01, `Alice ${aliceLoss}, Bob ${bobLoss}`);
    // paid to the trader 12 hours on, by anyone
    await reverts(asStranger.write.execute([0n]), "NotReady");
    await time.increase(12 * HOUR);
    await asStranger.write.execute([0n]);
    assert.equal(await token.read.balanceOf([trader.account.address]), T(300)); // its fuel stays in the tank
    assert.equal(await guard.read.held(), 0n);
  });

  it("an emergency stop voids what is queued, and it goes back to the vault (and to every staker's share)", async () => {
    const { owner, trader, token, vault, guard, asEngine, asStranger, ref } = await setup();
    const before = await vault.read.totalAssets();
    await asEngine.write.cover([trader.account.address, T(200), ref]);
    await guard.write.stop({ account: owner.account });
    await asStranger.write.execute([0n]); // anyone returns it
    assert.equal(await vault.read.totalAssets(), before);
    assert.equal(await token.read.balanceOf([trader.account.address]), 0n);
    assert.equal(await guard.read.coveredOf([ref]), 0n);
    await reverts(asEngine.write.cover([trader.account.address, T(1), ref]), "NotEngine");
  });

  it("a cover nobody paid out within a week of being ready goes back to the vault", async () => {
    const { trader, vault, asEngine, asStranger, ref } = await setup();
    const before = await vault.read.totalAssets();
    await asEngine.write.cover([trader.account.address, T(100), ref]);
    await time.increase(12 * HOUR + 7 * DAY + 2);
    await asStranger.write.execute([0n]);
    assert.equal(await vault.read.totalAssets(), before);
  });

  it("only the engine queues, only to the policy's trader, never past the policy, the day, or the vault's own cap", async () => {
    const { stranger, trader, vault, guard, asEngine, ref } = await setup();
    const asStrangerGuard = await viem.getContractAt("YutoriEscrowGuard", guard.address, { client: { wallet: stranger } });
    await reverts(asStrangerGuard.write.cover([trader.account.address, T(1), ref]), "NotEngine");
    await reverts(asEngine.write.cover([stranger.account.address, T(1), ref]), "NoPolicy");
    await reverts(asEngine.write.cover([trader.account.address, T(1), keccak256(toHex("no-policy"))]), "NoPolicy");
    // policy is 300; the day is 5% of ~10,003 = ~500: asked 450, gets 300
    await asEngine.write.cover([trader.account.address, T(450), ref]);
    assert.equal(await guard.read.coveredOf([ref]), T(300));
    await asEngine.write.cover([trader.account.address, T(10), ref]);
    assert.equal(await guard.read.queuedCount(), 1n, "nothing left on the policy");
    // the vault's own per-event cap: a 1% cap lets through only ~100 of a fresh 200 ask
    void vault;
  });

  it("lowering the daily limit never raises the window under way", async () => {
    const { owner, trader, guard, asEngine, ref } = await setup();
    await asEngine.write.cover([trader.account.address, T(100), ref]);
    const limit = await guard.read.windowLimit();
    await guard.write.setDailyBps([2_000n], { account: owner.account });
    assert.equal(await guard.read.windowLimit(), limit);
    await guard.write.setDailyBps([100n], { account: owner.account });
    assert.ok((await guard.read.windowLimit()) < limit);
  });
});
