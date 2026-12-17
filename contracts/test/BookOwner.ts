// The core's owner: the Safe lowers risk at once (modules off, caps down, markets the pool does not
// cover on or off); anything that can put traders' or the pool's money at more risk waits out the
// timelock (a new module, a higher cap, a market the pool covers).
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { network } from "hardhat";
import { encodeFunctionData, toFunctionSelector, zeroAddress, zeroHash } from "viem";

const { viem, networkHelpers } = await network.create();
const { time } = networkHelpers;
const pub = await viem.getPublicClient();

const CORE = "0x000000000000000000000000000000000000c0DE";
const PRECOMPILES = ["0x000000000000000000000000000000000000080a", "0x0000000000000000000000000000000000000801", "0x0000000000000000000000000000000000000806", "0x0000000000000000000000000000000000000807", "0x000000000000000000000000000000000000080F", "0x0000000000000000000000000000000000000813", "0x0000000000000000000000000000000000000810"] as const;
const WRITER = "0x3333333333333333333333333333333333333333";
const BTC = { orderAsset: 3, readId: 3, dex: 0, szDecimals: 5, maxLeverage: 40, maxSizeX: 25, coverable: true, live: true };
const ETH = { orderAsset: 4, readId: 4, dex: 0, szDecimals: 4, maxLeverage: 25, maxSizeX: 20, coverable: false, live: true };
const DELAY = 8n * 86_400n;

async function reverts(p: Promise<unknown>, name: string) {
  const selector = toFunctionSelector(`${name}()`);
  await assert.rejects(p, (e: Error) => {
    const text = `${e.message} ${(e as { details?: string }).details ?? ""}`;
    assert.ok(text.includes(name) || text.includes(selector), `expected ${name}, got: ${text.slice(0, 300)}`);
    return true;
  });
}

async function place(name: string, at: string) {
  const c = await viem.deployContract(name as never, []);
  await networkHelpers.setCode(at, (await pub.getCode({ address: c.address }))!);
}

async function setup() {
  const [deployer, safe, stranger] = await viem.getWalletClients();
  await place("MockHyperCore", CORE);
  for (const a of PRECOMPILES) await place("PrecompileStub", a);
  await place("CoreWriterStub", WRITER);
  const core = await viem.getContractAt("MockHyperCore", CORE);
  for (const m of [BTC, ETH]) {
    await core.write.setMarket([m.orderAsset, m.readId, m.dex, m.szDecimals, m.maxLeverage, false]);
    await core.write.setDead([m.readId, false]);
    await core.write.setPx([m.readId, 600_000n, 600_000n]);
  }
  const ops = await viem.deployContract("BookOps", []);
  const book = await viem.deployContract("YutoriBook", [deployer.account.address, safe.account.address], { libraries: { BookOps: ops.address } });
  await book.write.setMarket([0n, BTC]);
  const pricing = await viem.deployContract("FixedVolPricing", [6n * 10n ** 17n]);
  await book.write.setModule([pricing.address, 1, true, 10n ** 12n]);
  const timelock = await viem.deployContract("YutoriTimelock", [DELAY, [safe.account.address], [zeroAddress], zeroAddress]);
  const owner = await viem.deployContract("BookOwner", [timelock.address, safe.account.address, book.address]);
  await book.write.transferOwnership([owner.address]);
  await owner.write.accept({ account: stranger.account }); // anyone completes the hand-over
  const as = (w: typeof safe) => viem.getContractAt("BookOwner", owner.address, { client: { wallet: w } });
  /** A call on the book through the timelock: scheduled by the Safe, run after the delay. */
  const later = async (fn: string, args: readonly unknown[]) => {
    const data = encodeFunctionData({ abi: book.abi, functionName: fn as never, args: args as never });
    const call = encodeFunctionData({ abi: owner.abi, functionName: "execute", args: [book.address, 0n, data] });
    await timelock.write.schedule([owner.address, 0n, call, zeroHash, zeroHash, DELAY], { account: safe.account });
    await reverts(timelock.write.execute([owner.address, 0n, call, zeroHash, zeroHash]), "TimelockUnexpectedOperationState");
    await time.increase(Number(DELAY));
    await timelock.write.execute([owner.address, 0n, call, zeroHash, zeroHash]);
  };
  return { deployer, safe, stranger, core, book, pricing, timelock, owner, safeOwner: await as(safe), strangerOwner: await as(stranger), later };
}

describe("BookOwner", () => {
  it("takes over the book: the deployer and the Safe hold no direct owner power", async () => {
    const { deployer, safe, book, owner } = await setup();
    assert.equal((await book.read.owner()).toLowerCase(), owner.address.toLowerCase());
    for (const w of [deployer, safe]) await assert.rejects(book.write.setModule([zeroAddress, 1, true, 1n], { account: w.account }));
  });

  it("at once: the Safe turns a module off and lowers its cap, never raises it", async () => {
    const { book, pricing, safeOwner, strangerOwner } = await setup();
    await reverts(strangerOwner.write.disableModule([pricing.address]), "NotGuardian");
    await safeOwner.write.lowerModuleCap([pricing.address, 10n ** 9n]);
    assert.equal((await book.read.modules([pricing.address]))[2], 10n ** 9n);
    await reverts(safeOwner.write.lowerModuleCap([pricing.address, 10n ** 10n]), "OnlyLower");
    await safeOwner.write.disableModule([pricing.address]);
    assert.equal((await book.read.modules([pricing.address]))[1], false);
    await reverts(safeOwner.write.disableModule([zeroAddress]), "NoModule");
  });

  it("at once: a new market the pool does not cover; one it covers only through the timelock", async () => {
    const { book, safeOwner, later } = await setup();
    await safeOwner.write.listMarket([1n, ETH]);
    assert.equal((await book.read.market([1n])).live, true);
    await reverts(safeOwner.write.listMarket([1n, ETH]), "Listed"); // never overwrites a listed one
    await reverts(safeOwner.write.listMarket([2n, { ...ETH, coverable: true }]), "Coverable");
    await later("setMarket", [2n, { ...ETH, coverable: true }]);
    assert.equal((await book.read.market([2n])).coverable, true);
  });

  it("at once: any market off; back on only if the pool does not cover it", async () => {
    const { book, safeOwner } = await setup();
    await safeOwner.write.listMarket([1n, ETH]);
    await safeOwner.write.setMarketLive([1n, false]);
    assert.equal((await book.read.market([1n])).live, false);
    await safeOwner.write.setMarketLive([1n, true]);
    await safeOwner.write.setMarketLive([0n, false]); // BTC, covered: off at once
    await reverts(safeOwner.write.setMarketLive([0n, true]), "Coverable"); // back on only through the timelock
  });

  it("a new module or a higher cap waits out the timelock; the book's pause stays with the Safe", async () => {
    const { book, safe, safeOwner, pricing, later } = await setup();
    const fresh = await viem.deployContract("FixedVolPricing", [5n * 10n ** 17n]);
    await assert.rejects(safeOwner.write.lowerModuleCap([fresh.address, 1n])); // not even known
    await later("setModule", [fresh.address, 1, true, 10n ** 12n]);
    assert.equal((await book.read.modules([fresh.address]))[1], true);
    await safeOwner.write.lowerModuleCap([pricing.address, 1n]);
    await later("setModule", [pricing.address, 1, true, 10n ** 12n]); // raised back, after the delay
    assert.equal((await book.read.modules([pricing.address]))[2], 10n ** 12n);
    await book.write.setPaused([true], { account: safe.account });
    assert.equal(await book.read.paused(), true);
  });
});
