// Automatic buy & burn: the treasury Safe's module that moves open fees (USDC on HyperCore spot)
// to the buyback address, and the Elysium contract that buys $YTR with HYPE and burns it.
// HyperCore and the v4 PoolManager are the test stand-ins (mocks/MockHyperCore.sol, mocks/BuybackMocks.sol);
// the real pool and Safe are rehearsed on forks (scripts/rehearse-buyburn.ts).
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { network } from "hardhat";
import { parseEther, toFunctionSelector, zeroHash, type Address } from "viem";

const { viem, networkHelpers } = await network.create();
const { time } = networkHelpers;
const pub = await viem.getPublicClient();

const CORE = "0x000000000000000000000000000000000000c0DE";
const WRITER = "0x3333333333333333333333333333333333333333";
const USDC = (n: number) => BigInt(Math.round(n * 1e6));
const E = (n: number | string) => parseEther(String(n));
const REF = "0x0000000000000000000000000000000000000000000000000000000000000001" as const;

async function reverts(p: Promise<unknown>, name: string) {
  const bare = name.split("(")[0]!;
  const selector = toFunctionSelector(name.includes("(") ? name : `${name}()`);
  await assert.rejects(p, (e: Error) => {
    const text = `${e.message} ${(e as { details?: string }).details ?? ""}`;
    assert.ok(text.includes(bare) || text.includes(selector), `expected ${bare}, got: ${text.slice(0, 300)}`);
    return true;
  });
}

async function place(name: string, at: string) {
  const c = await viem.deployContract(name as never, []);
  await networkHelpers.setCode(at, (await pub.getCode({ address: c.address }))!);
}

describe("buyback module: open fees from the treasury Safe to the buyback address, and nothing else", () => {
  async function setup(cap = 100) {
    const [owner, keeper, buyer, stranger] = await viem.getWalletClients();
    await place("MockHyperCore", CORE);
    await place("CoreWriterStub", WRITER);
    const core = await viem.getContractAt("MockHyperCore", CORE);
    const safe = await viem.deployContract("MockSafe", []);
    const mod = await viem.deployContract("YutoriBuybackModule", [safe.address, keeper.account.address, buyer.account.address, USDC(cap)]);
    await core.write.fundSpot([safe.address, USDC(1_000)]);
    await core.write.setUnknown([buyer.account.address, false]);
    const as = (w: typeof keeper) => viem.getContractAt("YutoriBuybackModule", mod.address, { client: { wallet: w } });
    return { owner, keeper, buyer, stranger, core, safe, mod, asKeeper: await as(keeper), asStranger: await as(stranger) };
  }

  it("the keeper moves USDC from the Safe's spot to the fixed recipient, within the daily cap", async () => {
    const { keeper, buyer, core, safe, mod, asKeeper } = await setup();
    // Not enabled in the Safe yet: refused.
    await assert.rejects(asKeeper.write.pull([USDC(10), REF]));
    await safe.write.enableModule([mod.address]);
    const spot0 = await core.read.spot([buyer.account.address]);
    await asKeeper.write.pull([USDC(40), REF]);
    await core.write.process();
    assert.equal((await core.read.spot([buyer.account.address])) - spot0, USDC(40));
    assert.equal(await core.read.spot([safe.address]), USDC(960));
    assert.equal(await mod.read.left(), USDC(60));
    await asKeeper.write.pull([USDC(60), REF]);
    await reverts(asKeeper.write.pull([USDC(1), REF]), "OverCap(uint256)");
    // A day later the cap is whole again.
    await time.increase(24 * 3600);
    assert.equal(await mod.read.left(), USDC(100));
    await asKeeper.write.pull([USDC(100), REF]);
    await core.write.process();
    assert.equal((await core.read.spot([buyer.account.address])) - spot0, USDC(200));
    assert.equal(await mod.read.totalPulled(), USDC(200));
    assert.equal(await mod.read.pulls(), 3n);
    assert.equal((await mod.read.keeper()).toLowerCase(), keeper.account.address.toLowerCase());
  });

  it("only the keeper; zero is refused; the Safe turns it off by disabling the module", async () => {
    const { safe, mod, asKeeper, asStranger } = await setup();
    await safe.write.enableModule([mod.address]);
    await reverts(asStranger.write.pull([USDC(1), REF]), "NotKeeper");
    await reverts(asKeeper.write.pull([0n, REF]), "Zero");
    await safe.write.disableModule([mod.address]);
    await assert.rejects(asKeeper.write.pull([USDC(1), REF]));
  });

  it("the action it sends is HyperCore's spot transfer of USDC to the recipient, from the Safe", async () => {
    const { buyer, safe, mod, asKeeper } = await setup();
    await safe.write.enableModule([mod.address]);
    const hash = await asKeeper.write.pull([USDC(12.5), REF]);
    const r = await pub.waitForTransactionReceipt({ hash });
    const writer = await viem.getContractAt("CoreWriterStub", WRITER);
    const logs = await pub.getContractEvents({ address: WRITER, abi: writer.abi, eventName: "RawAction", fromBlock: r.blockNumber, toBlock: r.blockNumber });
    assert.equal(logs.length, 1);
    assert.equal(logs[0]!.args.user!.toLowerCase(), safe.address.toLowerCase());
    const data = logs[0]!.args.data!;
    assert.equal(data.slice(0, 10), "0x0100000d"); // version 1, action 13 (sendAsset)
    const body = data.slice(10);
    const word = (i: number) => body.slice(i * 64, i * 64 + 64);
    assert.equal(`0x${word(0).slice(24)}`, buyer.account.address.toLowerCase()); // to
    assert.equal(BigInt(`0x${word(1)}`), 0n); // no sub-account
    assert.equal(BigInt(`0x${word(2)}`), 2n ** 32n - 1n); // from spot
    assert.equal(BigInt(`0x${word(3)}`), 2n ** 32n - 1n); // to spot
    assert.equal(BigInt(`0x${word(4)}`), 0n); // USDC
    assert.equal(BigInt(`0x${word(5)}`), 1_250_000_000n); // 12.5 USDC at 8 decimals
  });
});

describe("buy & burn on Elysium: HYPE in, $YTR bought in the v4 pool and burned in the same transaction", () => {
  async function setup() {
    const [owner, engine, anyone] = await viem.getWalletClients();
    const token = await viem.deployContract("TestYutori", []);
    const pm = await viem.deployContract("MockPoolManager", [token.address]);
    await token.write.faucet([E(100_000)]);
    await token.write.transfer([pm.address, E(100_000)]);
    const hooks = "0x6b1216A40B65c83e9c9e18a562C446697B8cf8EC" as Address;
    const burn = await viem.deployContract("YutoriBuyBurn", [pm.address, token.address, 8388608, 200, hooks]);
    const as = (w: typeof engine) => viem.getContractAt("YutoriBuyBurn", burn.address, { client: { wallet: w } });
    return { owner, engine, anyone, token, pm, burn, hooks, asEngine: await as(engine), asAnyone: await as(anyone) };
  }

  it("buys with all the HYPE, burns every token bought, keeps nothing, records the round", async () => {
    const { token, pm, burn, asEngine, engine } = await setup();
    await pm.write.set([E(1_000), 100n]); // 1000 per HYPE, a 1% hook cut
    const supply0 = await token.read.totalSupply();
    await asEngine.write.buyAndBurn([E(1_980), USDC(30), REF], { value: E(2) });
    assert.equal(supply0 - (await token.read.totalSupply()), E(1_980));
    assert.equal(await token.read.balanceOf([burn.address]), 0n);
    assert.equal(await pub.getBalance({ address: burn.address }), 0n);
    assert.equal(await burn.read.rounds(), 1n);
    assert.equal(await burn.read.totalHypeIn(), E(2));
    assert.equal(await burn.read.totalBurned(), E(1_980));
    assert.equal(await burn.read.totalUsdcSpent(), USDC(30));
    const ev = await burn.getEvents.Burned();
    assert.equal(ev[0]!.args.from!.toLowerCase(), engine.account.address.toLowerCase());
  });

  it("refuses less than minOut (the price moved or the hook took more), and a call with no HYPE", async () => {
    const { pm, asEngine } = await setup();
    await pm.write.set([E(1_000), 500n]);
    await reverts(asEngine.write.buyAndBurn([E(960), 0n, zeroHash], { value: E(1) }), "TooLittle(uint256)");
    await reverts(asEngine.write.buyAndBurn([0n, 0n, zeroHash]), "Zero");
  });

  it("anyone may buy and burn with their own HYPE; only the PoolManager may call the callback", async () => {
    const { burn, token, pm, asAnyone } = await setup();
    await asAnyone.write.buyAndBurn([1n, 0n, zeroHash], { value: E(0.01) });
    assert.equal(await burn.read.rounds(), 1n);
    await reverts(asAnyone.write.unlockCallback(["0x"]), "NotPoolManager");
    // Its pool key is the YTR/HYPE pool's.
    const key = await burn.read.poolKey();
    assert.equal(key.currency0, "0x0000000000000000000000000000000000000000");
    assert.equal(key.currency1.toLowerCase(), token.address.toLowerCase());
    assert.equal(await pm.read.lastId(), await burn.read.poolId());
  });
});
