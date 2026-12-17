import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { network } from "hardhat";
import { keccak256, parseEther, toFunctionSelector, toHex } from "viem";
import { grant } from "./helpers/grant.js";

const { viem, networkHelpers } = await network.create();
const { time } = networkHelpers;

const T = (n: number | string) => parseEther(String(n));
const DAY = 86_400;
const REF = keccak256(toHex("position-1"));

/** Reverts with the custom error `name`, matched by name or by its 4-byte selector. */
async function reverts(p: Promise<unknown>, name: string) {
  const selector = toFunctionSelector(`${name}()`);
  await assert.rejects(p, (e: Error) => {
    const text = `${e.message} ${(e as { details?: string }).details ?? ""}`;
    assert.ok(text.includes(name) || text.includes(selector), `expected ${name} (${selector}), got: ${text.slice(0, 300)}`);
    return true;
  });
}

async function deploy() {
  const [owner, engine, alice, bob, trader, stranger] = await viem.getWalletClients();
  const token = await viem.deployContract("TestYutori", []);
  const vault = await viem.deployContract("YutoriVault", [token.address, owner.account.address]);
  const fuel = await viem.deployContract("YutoriFuel", [token.address, vault.address, owner.account.address]);
  const flywheel = await viem.deployContract("YutoriFlywheel", [token.address, vault.address, owner.account.address]);
  await vault.write.setEngine([engine.account.address]);
  await fuel.write.setEngine([engine.account.address]);
  const as = async (who: typeof owner, name: "TestYutori" | "YutoriVault" | "YutoriFuel" | "YutoriFlywheel", address: `0x${string}`) =>
    viem.getContractAt(name, address, { client: { wallet: who } });
  for (const w of [alice, bob, trader, stranger, owner]) {
    const t = await as(w, "TestYutori", token.address);
    await t.write.faucet([T(100_000)]);
  }
  return { owner, engine, alice, bob, trader, stranger, token, vault, fuel, flywheel, as };
}

describe("YutoriVault", () => {
  it("stakes, earns premiums, and pays out after the cooldown only", async () => {
    const { alice, bob, token, vault, as } = await deploy();
    for (const w of [alice, bob]) {
      await (await as(w, "TestYutori", token.address)).write.approve([vault.address, T(1000)]);
      await (await as(w, "YutoriVault", vault.address)).write.stake([T(1000)]);
    }
    const staked = await vault.read.stakedOf([alice.account.address]);
    assert.ok(staked <= T(1000) && staked >= T(1000) - 1n); // the virtual offset may round down a wei

    // A premium raises every share by the same amount.
    await (await as(bob, "TestYutori", token.address)).write.approve([vault.address, T(200)]);
    await (await as(bob, "YutoriVault", vault.address)).write.addPremium([T(200)]);
    const aliceNow = await vault.read.stakedOf([alice.account.address]);
    assert.ok(aliceNow > T(1099) && aliceNow <= T(1100));

    const aliceVault = await as(alice, "YutoriVault", vault.address);
    const shares = await vault.read.sharesOf([alice.account.address]);
    await aliceVault.write.requestExit([shares]);
    await reverts(aliceVault.write.withdraw(), "NotReady");
    await time.increase(7 * DAY);
    const before = await token.read.balanceOf([alice.account.address]);
    await aliceVault.write.withdraw();
    const got = (await token.read.balanceOf([alice.account.address])) - before;
    assert.ok(got > T(1099) && got <= T(1100));
    assert.equal(await vault.read.sharesOf([alice.account.address]), 0n);
  });

  it("a ready exit lapses after two days: nobody keeps one in reserve to step out before a cover", async () => {
    const { token, vault, alice, as } = await deploy();
    await (await as(alice, "TestYutori", token.address)).write.faucet([T(100)]);
    await (await as(alice, "TestYutori", token.address)).write.approve([vault.address, T(100)]);
    const v = await as(alice, "YutoriVault", vault.address);
    await v.write.stake([T(100)]);
    await v.write.requestExit([await vault.read.sharesOf([alice.account.address])]);
    await time.increase(7 * DAY + 2 * DAY + 60);
    await reverts(v.write.withdraw(), "Lapsed");
    await v.write.requestExit([await vault.read.sharesOf([alice.account.address])]); // a new request starts a new cooldown
    await reverts(v.write.withdraw(), "NotReady");
    await time.increase(7 * DAY);
    await v.write.withdraw();
  });

  it("covers a gap for the engine only, capped per event", async () => {
    const { alice, engine, trader, stranger, token, vault, as } = await deploy();
    await (await as(alice, "TestYutori", token.address)).write.approve([vault.address, T(10_000)]);
    await (await as(alice, "YutoriVault", vault.address)).write.stake([T(10_000)]);

    await reverts((await as(stranger, "YutoriVault", vault.address)).write.cover([stranger.account.address, T(1), REF]), "NotEngine");

    const before = await token.read.balanceOf([trader.account.address]);
    await (await as(engine, "YutoriVault", vault.address)).write.cover([trader.account.address, T(50), REF]);
    assert.equal((await token.read.balanceOf([trader.account.address])) - before, T(50));

    // Asking for more than 10% of the pool pays exactly the cap.
    const pool = await vault.read.totalAssets();
    await (await as(engine, "YutoriVault", vault.address)).write.cover([trader.account.address, T(5000), REF]);
    assert.equal(await vault.read.totalAssets(), pool - pool / 10n);
    assert.ok((await vault.read.stakedOf([alice.account.address])) < T(10_000)); // stakers carried it
  });

  it("an exit request does not shield a stake from a cover during the cooldown", async () => {
    const { alice, engine, trader, token, vault, as } = await deploy();
    await (await as(alice, "TestYutori", token.address)).write.approve([vault.address, T(1000)]);
    const v = await as(alice, "YutoriVault", vault.address);
    await v.write.stake([T(1000)]);
    await v.write.requestExit([await vault.read.sharesOf([alice.account.address])]);
    await (await as(engine, "YutoriVault", vault.address)).write.cover([trader.account.address, T(100), REF]);
    await time.increase(7 * DAY);
    const before = await token.read.balanceOf([alice.account.address]);
    await v.write.withdraw();
    const got = (await token.read.balanceOf([alice.account.address])) - before;
    assert.ok(got <= T(900) && got > T(899));
  });

  it("only the owner sets the engine and the cap, within bounds", async () => {
    const { stranger, vault, as, owner } = await deploy();
    await assert.rejects((await as(stranger, "YutoriVault", vault.address)).write.setEngine([stranger.account.address]));
    await reverts((await as(owner, "YutoriVault", vault.address)).write.setCoverCap([5000n]), "TooMuch");
  });
});

describe("YutoriVault HYPE rewards", () => {
  const stakeAs = async (d: Awaited<ReturnType<typeof deploy>>, who: Awaited<ReturnType<typeof deploy>>["alice"], n: number) => {
    await (await d.as(who, "TestYutori", d.token.address)).write.approve([d.vault.address, T(n)]);
    await (await d.as(who, "YutoriVault", d.vault.address)).write.stake([T(n)]);
  };
  const near = (a: bigint, b: bigint) => assert.ok(a <= b && b - a < 10_000n, `${a} vs ${b}`);

  it("splits HYPE pro rata by stake, from a plain transfer or addRewards", async () => {
    const d = await deploy();
    const { alice, bob, owner, vault } = d;
    await stakeAs(d, alice, 3000);
    await stakeAs(d, bob, 1000);
    await owner.sendTransaction({ to: vault.address, value: T(4) }); // plain transfer
    await vault.write.addRewards({ value: T(4) });
    near(await vault.read.pendingRewards([alice.account.address]), T(6));
    near(await vault.read.pendingRewards([bob.account.address]), T(2));
    assert.equal(await vault.read.totalRewards(), T(8));

    const pc = await viem.getPublicClient();
    const before = await pc.getBalance({ address: bob.account.address });
    const bv = await d.as(bob, "YutoriVault", vault.address);
    const hash = await bv.write.claim();
    const r = await pc.waitForTransactionReceipt({ hash });
    const gas = r.gasUsed * r.effectiveGasPrice;
    near((await pc.getBalance({ address: bob.account.address })) + gas - before, T(2));
    assert.equal(await vault.read.pendingRewards([bob.account.address]), 0n);
    await reverts(bv.write.claim(), "Zero");
  });

  it("a late staker earns nothing from earlier rewards, and withdrawing keeps what was earned", async () => {
    const d = await deploy();
    const { alice, bob, vault } = d;
    await stakeAs(d, alice, 1000);
    await vault.write.addRewards({ value: T(5) });
    await stakeAs(d, bob, 1000);
    near(await vault.read.pendingRewards([bob.account.address]), 0n);
    await vault.write.addRewards({ value: T(2) });
    near(await vault.read.pendingRewards([alice.account.address]), T(6));
    near(await vault.read.pendingRewards([bob.account.address]), T(1));

    // Alice leaves fully: her earned HYPE stays claimable, new rewards go to Bob only.
    const av = await d.as(alice, "YutoriVault", vault.address);
    await av.write.requestExit([await vault.read.sharesOf([alice.account.address])]);
    await time.increase(7 * DAY);
    await av.write.withdraw();
    await vault.write.addRewards({ value: T(3) });
    near(await vault.read.pendingRewards([alice.account.address]), T(6));
    near(await vault.read.pendingRewards([bob.account.address]), T(4));
  });

  it("holds rewards sent before anyone stakes and gives them to the first stakers", async () => {
    const d = await deploy();
    const { alice, vault } = d;
    await vault.write.addRewards({ value: T(1) });
    assert.equal(await vault.read.queuedRewards(), T(1));
    await stakeAs(d, alice, 10);
    assert.equal(await vault.read.queuedRewards(), 0n);
    near(await vault.read.pendingRewards([alice.account.address]), T(1));
    await reverts(vault.write.addRewards({ value: 0n }), "Zero");
  });
});

describe("YutoriRewardStream", () => {
  async function setup() {
    const d = await deploy();
    const stream = await viem.deployContract("YutoriRewardStream", [d.vault.address, d.owner.account.address]);
    await (await d.as(d.alice, "TestYutori", d.token.address)).write.approve([d.vault.address, T(1000)]);
    await (await d.as(d.alice, "YutoriVault", d.vault.address)).write.stake([T(1000)]);
    return { ...d, stream };
  }
  const close = (a: bigint, b: bigint, tol = T("0.001")) => assert.ok((a > b ? a - b : b - a) <= tol, `${a} vs ${b}`);

  it("streams creator fees to stakers evenly over 7 days", async () => {
    const { owner, alice, vault, stream } = await setup();
    await owner.sendTransaction({ to: stream.address, value: T(7) });
    close(await stream.read.perDay(), T(1));
    await time.increase(2 * DAY);
    await stream.write.drip();
    close(await vault.read.pendingRewards([alice.account.address]), T(2));
    close(await stream.read.reserve(), T(5));
    await time.increase(10 * DAY);
    await stream.write.drip();
    close(await vault.read.pendingRewards([alice.account.address]), T(7));
    assert.equal(await stream.read.perDay(), 0n);
  });

  it("lets only the owner pull back what has not streamed; streamed HYPE stays with stakers", async () => {
    const { owner, alice, stranger, vault, stream, as } = await setup();
    await stream.write.fund({ value: T(7) });
    await time.increase(1 * DAY);
    const s = await viem.getContractAt("YutoriRewardStream", stream.address, { client: { wallet: stranger } });
    await assert.rejects(s.write.pull([T(1), stranger.account.address]));
    const pc = await viem.getPublicClient();
    const before = await pc.getBalance({ address: owner.account.address });
    const r = await pc.waitForTransactionReceipt({ hash: await stream.write.pull([T(100), owner.account.address]) });
    close((await pc.getBalance({ address: owner.account.address })) + r.gasUsed * r.effectiveGasPrice - before, T(6)); // more than left = all of it
    close(await vault.read.pendingRewards([alice.account.address]), T(1)); // the day that streamed went to stakers first
    assert.equal(await stream.read.reserve(), 0n);
    await reverts(stream.write.pull([T(1), owner.account.address]), "Zero");
    void as;
  });

  it("a new deposit re-spreads the rest over a fresh period", async () => {
    const { owner, stream } = await setup();
    await stream.write.fund({ value: T(7) });
    await time.increase(3 * DAY + 1);
    await stream.write.fund({ value: T(3) }); // 4 left + 3 new = 7 over 7 days
    close(await stream.read.perDay(), T(1));
    await reverts(stream.write.setDuration([60n]), "BadDuration");
    void owner;
  });
});

describe("YutoriFuel", () => {
  it("burns fuel for the engine's work and moves Hard Floor premiums to stakers", async () => {
    const { trader, engine, alice, stranger, token, vault, fuel, as } = await deploy();
    await (await as(trader, "TestYutori", token.address)).write.approve([fuel.address, T(500)]);
    await (await as(trader, "YutoriFuel", fuel.address)).write.deposit([T(500)]);
    assert.equal(await fuel.read.fuelOf([trader.account.address]), T(500));
    await grant(fuel as never, trader as never, { premium: T(500), burn: T(2_000) });

    await (await as(alice, "TestYutori", token.address)).write.approve([vault.address, T(1000)]);
    await (await as(alice, "YutoriVault", vault.address)).write.stake([T(1000)]);

    const supply = await token.read.totalSupply();
    const eng = await as(engine, "YutoriFuel", fuel.address);
    await eng.write.burnFuel([trader.account.address, T(30), REF]);
    assert.equal(await token.read.totalSupply(), supply - T(30));
    assert.equal(await fuel.read.totalBurned(), T(30));

    await eng.write.payPremium([trader.account.address, T(20), REF]);
    assert.equal(await vault.read.totalPremiums(), T(20));
    assert.equal(await fuel.read.fuelOf([trader.account.address]), T(450));

    await reverts(eng.write.burnFuel([trader.account.address, T(1000), REF]), "NotEnoughFuel");
    await reverts((await as(stranger, "YutoriFuel", fuel.address)).write.burnFuel([trader.account.address, T(1), REF]), "NotEngine");

    // The trader takes back what is left.
    const before = await token.read.balanceOf([trader.account.address]);
    await (await as(trader, "YutoriFuel", fuel.address)).write.withdraw([T(450)]);
    assert.equal((await token.read.balanceOf([trader.account.address])) - before, T(450));
  });
});

describe("YutoriFlywheel", () => {
  it("burns half of a buyback and puts the rest in the pool, on the record", async () => {
    const { owner, alice, token, vault, flywheel, as } = await deploy();
    await (await as(alice, "TestYutori", token.address)).write.approve([vault.address, T(1000)]);
    await (await as(alice, "YutoriVault", vault.address)).write.stake([T(1000)]);

    const supply = await token.read.totalSupply();
    await (await as(owner, "TestYutori", token.address)).write.approve([flywheel.address, T(400)]);
    await (await as(owner, "YutoriFlywheel", flywheel.address)).write.distribute([T(400), 250_000_000n, REF]);
    assert.equal(await token.read.totalSupply(), supply - T(200));
    assert.equal(await vault.read.totalPremiums(), T(200));
    assert.equal(await flywheel.read.rounds(), 1n);
    assert.equal(await flywheel.read.totalUsdcSpent(), 250_000_000n);
    await reverts((await as(owner, "YutoriFlywheel", flywheel.address)).write.setBurnBps([20_000n]), "TooMuch");
  });
});
