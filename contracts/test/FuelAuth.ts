// What a trader signs is all the engine may take from their fuel: a stolen engine key spends
// nothing a trader did not sign for, each grant counts once, and a trader can take it back.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { network } from "hardhat";
import { keccak256, parseEther, toFunctionSelector, toHex } from "viem";
import { signGrant } from "./helpers/grant.js";

const { viem, networkHelpers } = await network.create();
const { time } = networkHelpers;
const T = (n: number) => parseEther(String(n));
const ref = (s: string) => keccak256(toHex(s));

async function reverts(p: Promise<unknown>, name: string) {
  const selector = toFunctionSelector(`${name}()`);
  await assert.rejects(p, (e: Error) => {
    const text = `${e.message} ${(e as { details?: string }).details ?? ""}`;
    assert.ok(text.includes(name) || text.includes(selector), `expected ${name}, got: ${text.slice(0, 300)}`);
    return true;
  });
}

async function setup() {
  const [owner, engine, trader, other, staker] = await viem.getWalletClients();
  const token = await viem.deployContract("TestYutori", []);
  const vault = await viem.deployContract("YutoriVault", [token.address, owner.account.address]);
  const fuel = await viem.deployContract("YutoriFuel", [token.address, vault.address, owner.account.address]);
  await fuel.write.setEngine([engine.account.address]);
  for (const w of [trader, other]) {
    await token.write.faucet([T(100)], { account: w.account });
    await token.write.approve([fuel.address, T(100)], { account: w.account });
    await fuel.write.deposit([T(100)], { account: w.account });
  }
  await token.write.faucet([T(1_000)], { account: staker.account });
  await token.write.approve([vault.address, T(1_000)], { account: staker.account });
  await vault.write.stake([T(1_000)], { account: staker.account });
  const eng = await viem.getContractAt("YutoriFuel", fuel.address, { client: { wallet: engine } });
  const now = async () => Number((await (await viem.getPublicClient()).getBlock()).timestamp);
  return { owner, engine, trader, other, staker, token, vault, fuel, eng, now };
}

describe("YutoriFuel: what traders sign", () => {
  it("without a grant the engine can take nothing: no premium, no reserve, no burn", async () => {
    const { eng, trader, now } = await setup();
    await reverts(eng.write.payPremium([trader.account.address, T(1), ref("a")]), "NotAllowed");
    await reverts(eng.write.reserve([trader.account.address, T(1), BigInt((await now()) + 86_400), ref("b")]), "NotAllowed");
    await reverts(eng.write.burnFuel([trader.account.address, T(1), ref("c")]), "NotAllowed");
  });

  it("a grant is spent as signed, each part on its own, never past it", async () => {
    const { fuel, eng, trader, now } = await setup();
    const { auth, signature } = await signGrant(fuel.address, trader as never, { premium: T(2), reserve: T(10), burn: T(1) });
    await fuel.write.authorize([auth, signature]); // anyone may send it
    await eng.write.payPremium([trader.account.address, T(2), ref("p")]);
    await reverts(eng.write.payPremium([trader.account.address, T(1), ref("p2")]), "NotAllowed");
    await eng.write.reserve([trader.account.address, T(10), BigInt((await now()) + 86_400), ref("r")]);
    await eng.write.burnReserved([ref("r"), T(4)]); // what was set aside burns without a new grant
    await reverts(eng.write.burnFuel([trader.account.address, T(2), ref("x")]), "NotAllowed");
    await eng.write.burnFuel([trader.account.address, T(1), ref("x")]);
    const [p, r, b] = await fuel.read.allowanceOf([trader.account.address]);
    assert.deepEqual([p, r, b], [0n, 0n, 0n]);
  });

  it("a stolen engine key cannot spend one trader's grant on another, nor reuse a grant", async () => {
    const { fuel, eng, trader, other } = await setup();
    const { auth, signature } = await signGrant(fuel.address, trader as never, { premium: T(2) });
    await fuel.write.authorize([auth, signature]);
    await reverts(eng.write.payPremium([other.account.address, T(2), ref("o")]), "NotAllowed");
    await reverts(fuel.write.authorize([auth, signature]), "Used");
    // a grant made out to the trader but signed by someone else is refused
    const forged = await signGrant(fuel.address, other as never, { premium: T(50) });
    await reverts(fuel.write.authorize([{ ...forged.auth, user: trader.account.address }, forged.signature]), "BadSignature");
  });

  it("a grant past its deadline is refused; a trader can take back what is unused", async () => {
    const { fuel, eng, trader, now } = await setup();
    const late = await signGrant(fuel.address, trader as never, { premium: T(5) }, BigInt((await now()) + 60));
    await time.increase(120);
    await reverts(fuel.write.authorize([late.auth, late.signature]), "Expired");
    const g = await signGrant(fuel.address, trader as never, { premium: T(5), burn: T(5) });
    await fuel.write.authorize([g.auth, g.signature]);
    await fuel.write.revoke({ account: trader.account });
    await reverts(eng.write.payPremium([trader.account.address, T(1), ref("z")]), "NotAllowed");
  });

  it("the digest matches what a wallet signs (no chain id in the domain)", async () => {
    const { fuel, trader } = await setup();
    const { auth } = await signGrant(fuel.address, trader as never, { premium: T(1) });
    const { hashTypedData } = await import("viem");
    const { AUTH_TYPES } = await import("./helpers/grant.js");
    const want = hashTypedData({ domain: { name: "yutori fuel", version: "1", verifyingContract: fuel.address }, types: AUTH_TYPES, primaryType: "Authorization", message: auth });
    assert.equal(await fuel.read.authorizationDigest([auth]), want);
  });
});
