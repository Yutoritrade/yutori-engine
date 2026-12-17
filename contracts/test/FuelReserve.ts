// The fuel tank's reserves: a term's fuel set aside when an on-chain option starts, burned as the
// engine works, the rest freed at the close; never withdrawable meanwhile, never locked forever.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { network } from "hardhat";
import { keccak256, parseEther, toFunctionSelector, toHex } from "viem";
import { grant } from "./helpers/grant.js";

const { viem, networkHelpers } = await network.create();
const { time } = networkHelpers;
const T = (n: number) => parseEther(String(n));
const REF = keccak256(toHex("onchain:998:0xbook:1"));

async function reverts(p: Promise<unknown>, name: string) {
  const selector = toFunctionSelector(`${name}()`);
  await assert.rejects(p, (e: Error) => {
    const text = `${e.message} ${(e as { details?: string }).details ?? ""}`;
    assert.ok(text.includes(name) || text.includes(selector), `expected ${name}, got: ${text.slice(0, 300)}`);
    return true;
  });
}

async function setup() {
  const [owner, engine, trader, stranger] = await viem.getWalletClients();
  const token = await viem.deployContract("TestYutori", []);
  const vault = await viem.deployContract("YutoriVault", [token.address, owner.account.address]);
  const fuel = await viem.deployContract("YutoriFuel", [token.address, vault.address, owner.account.address]);
  await fuel.write.setEngine([engine.account.address]);
  const as = (w: typeof owner) => viem.getContractAt("YutoriFuel", fuel.address, { client: { wallet: w } });
  await token.write.faucet([T(100)], { account: trader.account });
  await token.write.approve([fuel.address, T(100)], { account: trader.account });
  await (await as(trader)).write.deposit([T(100)]);
  await grant(fuel as never, trader as never, { premium: T(1_000), reserve: T(1_000), burn: T(1_000) }); // signed on the site
  const now = async () => Number((await (await viem.getPublicClient()).getBlock()).timestamp);
  return { owner, engine, trader, stranger, token, fuel, eng: await as(engine), tr: await as(trader), st: await as(stranger), now };
}

describe("YutoriFuel reserves", () => {
  it("a reserve is locked: the trader cannot withdraw it or have it spent elsewhere", async () => {
    const { eng, tr, fuel, trader, now } = await setup();
    await eng.write.reserve([trader.account.address, T(60), BigInt((await now()) + 30 * 86_400), REF]);
    assert.equal(await fuel.read.lockedOf([trader.account.address]), T(60));
    await reverts(tr.write.withdraw([T(41)]), "NotEnoughFuel");
    await tr.write.withdraw([T(40)]); // the free part
    await reverts(eng.write.burnFuel([trader.account.address, T(1), keccak256(toHex("other"))]), "NotEnoughFuel");
    await reverts(eng.write.payPremium([trader.account.address, T(1), keccak256(toHex("other"))]), "NotEnoughFuel");
    await reverts(eng.write.reserve([trader.account.address, T(1), BigInt((await now()) + 86_400), keccak256(toHex("x"))]), "NotEnoughFuel");
  });

  it("burned as the engine works, never past the reserve; the rest freed at the close", async () => {
    const { eng, tr, fuel, token, trader, now } = await setup();
    await eng.write.reserve([trader.account.address, T(30), BigInt((await now()) + 30 * 86_400), REF]);
    await eng.write.burnReserved([REF, T(10)]);
    await eng.write.burnReserved([REF, T(50)]); // asks past what is left: burns only the 20
    assert.equal(await fuel.read.fuelOf([trader.account.address]), T(70));
    assert.equal(await fuel.read.lockedOf([trader.account.address]), 0n);
    assert.equal(await fuel.read.totalBurned(), T(30));
    assert.equal(await token.read.totalSupply(), T(70));
    const ref2 = keccak256(toHex("onchain:998:0xbook:2"));
    await eng.write.reserve([trader.account.address, T(40), BigInt((await now()) + 86_400), ref2]);
    await eng.write.burnReserved([ref2, T(5)]);
    await eng.write.release([ref2]); // closed early: the 35 left are free again
    assert.equal(await fuel.read.lockedOf([trader.account.address]), 0n);
    await tr.write.withdraw([T(65)]);
  });

  it("one reserve per position; only the engine sets and burns; a stranger may free one only once it is past due", async () => {
    const { eng, st, fuel, trader, now } = await setup();
    const until = BigInt((await now()) + 86_400);
    await eng.write.reserve([trader.account.address, T(10), until, REF]);
    await reverts(eng.write.reserve([trader.account.address, T(10), until, REF]), "ReserveExists");
    await reverts(st.write.reserve([trader.account.address, T(1), until, keccak256(toHex("y"))]), "NotEngine");
    await reverts(st.write.burnReserved([REF, T(1)]), "NotEngine");
    await reverts(st.write.release([REF]), "NotYet");
    await time.increase(86_401);
    await st.write.release([REF]); // the engine is gone: the trader's fuel does not stay locked
    assert.equal(await fuel.read.lockedOf([trader.account.address]), 0n);
    await reverts(eng.write.burnReserved([keccak256(toHex("none")), T(1)]), "NoReserve");
    await reverts(eng.write.reserve([trader.account.address, T(1), BigInt((await now()) + 86_400), REF]), "ReserveExists"); // a ref is never reused
  });

  it("a reserve must lock something and never for longer than an option can run", async () => {
    const { eng, trader, now } = await setup();
    const t = await now();
    await reverts(eng.write.reserve([trader.account.address, T(1), BigInt(t), keccak256(toHex("a"))]), "BadUntil"); // already due
    await reverts(eng.write.reserve([trader.account.address, T(1), BigInt(t + 400 * 86_400), keccak256(toHex("b"))]), "BadUntil"); // past any option
    await reverts(eng.write.reserve([trader.account.address, T(1), 2n ** 64n - 1n, keccak256(toHex("c"))]), "BadUntil");
    await eng.write.reserve([trader.account.address, T(1), BigInt(t + 373 * 86_400 - 60), keccak256(toHex("d"))]);
  });

  it("an emergency stop never locks fuel in: anyone may free a reserve while the engine is stopped", async () => {
    const { eng, st, fuel, trader, owner, now } = await setup();
    await eng.write.reserve([trader.account.address, T(30), BigInt((await now()) + 90 * 86_400), REF]);
    await reverts(st.write.release([REF]), "NotYet");
    await fuel.write.setEngine(["0x000000000000000000000000000000000000dEaD"], { account: owner.account });
    await st.write.release([REF]);
    assert.equal(await fuel.read.lockedOf([trader.account.address]), 0n);
    await st.write.release([REF]); // nothing left: a no-op, not an error
  });

  it("an engine seat left empty frees reserves too; a reserve freed burns nothing more", async () => {
    const { eng, st, fuel, trader, owner, now } = await setup();
    await eng.write.reserve([trader.account.address, T(30), BigInt((await now()) + 90 * 86_400), REF]);
    await eng.write.release([REF]); // the engine frees it at the close
    await eng.write.burnReserved([REF, T(5)]); // nothing is left to burn
    assert.equal(await fuel.read.fuelOf([trader.account.address]), T(100));
    assert.equal(await fuel.read.totalBurned(), 0n);
    const ref2 = keccak256(toHex("onchain:998:0xbook:2"));
    await eng.write.reserve([trader.account.address, T(10), BigInt((await now()) + 90 * 86_400), ref2]);
    await fuel.write.setEngine(["0x0000000000000000000000000000000000000000"], { account: owner.account });
    await st.write.release([ref2]);
    assert.equal(await fuel.read.lockedOf([trader.account.address]), 0n);
  });

  it("the longest reserve allowed is exactly 373 days from now", async () => {
    const { eng, trader, now } = await setup();
    // the next block lands a second later: aim at its own limit and one second past it
    const t = await now();
    await reverts(eng.write.reserve([trader.account.address, T(1), BigInt(t + 1 + 373 * 86_400 + 1), keccak256(toHex("over"))]), "BadUntil");
    const t2 = await now();
    await eng.write.reserve([trader.account.address, T(1), BigInt(t2 + 1 + 373 * 86_400), keccak256(toHex("edge"))]);
  });
});
