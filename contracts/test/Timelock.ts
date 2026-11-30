import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { network } from "hardhat";
import { encodeFunctionData, keccak256, parseEther, toFunctionSelector, toHex, zeroAddress, zeroHash } from "viem";

const { viem, networkHelpers } = await network.create();
const { time } = networkHelpers;

const T = (n: number | string) => parseEther(String(n));
const DAY = 86_400;
const DELAY = 8n * BigInt(DAY);
const NOBODY = "0x000000000000000000000000000000000000dEaD";

async function reverts(p: Promise<unknown>, name: string) {
  const selector = name.includes("(") ? toFunctionSelector(name) : toFunctionSelector(`${name}()`);
  const bare = name.split("(")[0]!;
  await assert.rejects(p, (e: Error) => {
    const text = `${e.message} ${(e as { details?: string }).details ?? ""}`;
    assert.ok(text.includes(bare) || text.includes(selector), `expected ${bare}, got: ${text.slice(0, 300)}`);
    return true;
  });
}

/** Today's setup handed over: the Safe offers ownership to YutoriOwner, which takes it up. */
async function deploy() {
  const [safe, engine, staker, stranger] = await viem.getWalletClients();
  const token = await viem.deployContract("TestYutori", []);
  const vault = await viem.deployContract("YutoriVault", [token.address, safe.account.address]);
  const fuel = await viem.deployContract("YutoriFuel", [token.address, vault.address, safe.account.address]);
  const flywheel = await viem.deployContract("YutoriFlywheel", [token.address, vault.address, safe.account.address]);
  const guard = await viem.deployContract("YutoriCoverGuard", [vault.address, safe.account.address, engine.account.address, 500n]);
  await vault.write.setEngine([guard.address]);
  await fuel.write.setEngine([engine.account.address]);
  await vault.write.setCoverCap([1_000n]);

  const timelock = await viem.deployContract("YutoriTimelock", [DELAY, [safe.account.address], [zeroAddress], zeroAddress]);
  const owner = await viem.deployContract("YutoriOwner", [timelock.address, safe.account.address, vault.address, fuel.address]);
  for (const c of [vault, fuel, flywheel, guard]) await c.write.transferOwnership([owner.address]);
  // Anyone can complete the hand-over.
  const asStranger = await viem.getContractAt("YutoriOwner", owner.address, { client: { wallet: stranger } });
  for (const c of [vault, fuel, flywheel, guard]) await asStranger.write.accept([c.address]);

  await token.write.faucet([T(10_000)], { account: staker.account });
  await token.write.approve([vault.address, T(10_000)], { account: staker.account });
  await vault.write.stake([T(10_000)], { account: staker.account });
  return { safe, engine, staker, stranger, token, vault, fuel, flywheel, guard, timelock, owner };
}

/** An owner call on `target`, wrapped for the timelock: the timelock calls YutoriOwner.execute. */
const wrap = (owner: `0x${string}`, target: `0x${string}`, data: `0x${string}`) => ({
  target: owner,
  data: encodeFunctionData({
    abi: [{ type: "function", name: "execute", stateMutability: "payable", inputs: [{ type: "address" }, { type: "uint256" }, { type: "bytes" }], outputs: [{ type: "bytes" }] }],
    functionName: "execute",
    args: [target, 0n, data],
  }),
});
const setCoverCap = (bps: bigint) =>
  encodeFunctionData({ abi: [{ type: "function", name: "setCoverCap", stateMutability: "nonpayable", inputs: [{ type: "uint256" }], outputs: [] }], functionName: "setCoverCap", args: [bps] });
const setEngine = (a: `0x${string}`) =>
  encodeFunctionData({ abi: [{ type: "function", name: "setEngine", stateMutability: "nonpayable", inputs: [{ type: "address" }], outputs: [] }], functionName: "setEngine", args: [a] });

describe("YutoriTimelock + YutoriOwner", () => {
  it("takes over all four contracts; the Safe has no direct owner power left", async () => {
    const { safe, vault, fuel, flywheel, guard, owner } = await deploy();
    for (const c of [vault, fuel, flywheel, guard]) assert.equal((await c.read.owner()).toLowerCase(), owner.address.toLowerCase());
    await reverts(vault.write.setCoverCap([2_500n]), "OwnableUnauthorizedAccount(address)");
    await reverts(guard.write.setDailyBps([2_500n]), "OwnableUnauthorizedAccount(address)");
    // Nor through the owner contract directly.
    await reverts(owner.write.execute([vault.address, 0n, setCoverCap(2_500n)], { account: safe.account }), "NotTimelock");
  });

  it("an owner action waits out the 8-day delay, then anyone can carry it out", async () => {
    const { safe, stranger, vault, timelock, owner } = await deploy();
    const op = wrap(owner.address, vault.address, setCoverCap(500n));
    const salt = keccak256(toHex("cap-500"));
    // Shorter than the delay is refused.
    await reverts(timelock.write.schedule([op.target, 0n, op.data, zeroHash, salt, DELAY - 1n], { account: safe.account }), "TimelockInsufficientDelay(uint256,uint256)");
    await timelock.write.schedule([op.target, 0n, op.data, zeroHash, salt, DELAY], { account: safe.account });
    await time.increase(7 * DAY);
    await reverts(timelock.write.execute([op.target, 0n, op.data, zeroHash, salt], { account: stranger.account }), "TimelockUnexpectedOperationState(bytes32,bytes32)");
    await time.increase(DAY + 1);
    await timelock.write.execute([op.target, 0n, op.data, zeroHash, salt], { account: stranger.account });
    assert.equal(await vault.read.coverCapBps(), 500n);
  });

  it("only the Safe proposes, and it can cancel before it lands", async () => {
    const { safe, stranger, vault, timelock, owner } = await deploy();
    const op = wrap(owner.address, vault.address, setEngine(stranger.account.address));
    const salt = keccak256(toHex("bad"));
    await reverts(timelock.write.schedule([op.target, 0n, op.data, zeroHash, salt, DELAY], { account: stranger.account }), "AccessControlUnauthorizedAccount(address,bytes32)");
    await timelock.write.schedule([op.target, 0n, op.data, zeroHash, salt, DELAY], { account: safe.account });
    const id = await timelock.read.hashOperation([op.target, 0n, op.data, zeroHash, salt]);
    await timelock.write.cancel([id], { account: safe.account });
    await time.increase(9 * DAY);
    await reverts(timelock.write.execute([op.target, 0n, op.data, zeroHash, salt], { account: stranger.account }), "TimelockUnexpectedOperationState(bytes32,bytes32)");
    assert.notEqual((await vault.read.engine()).toLowerCase(), stranger.account.address.toLowerCase());
  });

  it("a staker who sees a bad action scheduled is out before it can land", async () => {
    const { safe, stranger, staker, token, vault, timelock, owner } = await deploy();
    const op = wrap(owner.address, vault.address, setEngine(stranger.account.address));
    const salt = keccak256(toHex("drain"));
    await timelock.write.schedule([op.target, 0n, op.data, zeroHash, salt, DELAY], { account: safe.account });
    const shares = await vault.read.sharesOf([staker.account.address]);
    await vault.write.requestExit([shares], { account: staker.account });
    await time.increase(7 * DAY + 1);
    await vault.write.withdraw({ account: staker.account });
    assert.equal(await token.read.balanceOf([staker.account.address]), T(10_000));
    // Only now could the action land.
    await time.increase(DAY);
    await timelock.write.execute([op.target, 0n, op.data, zeroHash, salt], { account: stranger.account });
  });

  it("the delay itself only changes through the timelock", async () => {
    const { safe, timelock } = await deploy();
    await reverts(timelock.write.updateDelay([0n], { account: safe.account }), "TimelockUnauthorizedCaller(address)");
    assert.equal(await timelock.read.getMinDelay(), DELAY);
  });

  it("the emergency stop works at once, for the Safe only, and only takes powers away", async () => {
    const { safe, engine, stranger, vault, fuel, owner } = await deploy();
    await reverts(owner.write.emergencyStop({ account: stranger.account }), "NotGuardian");
    await owner.write.emergencyStop({ account: safe.account });
    assert.equal(await vault.read.coverCapBps(), 0n);
    assert.equal((await vault.read.engine()).toLowerCase(), NOBODY.toLowerCase());
    assert.equal((await fuel.read.engine()).toLowerCase(), NOBODY.toLowerCase());
    // The engine wallet can no longer burn fuel or pay covers.
    await reverts(fuel.write.burnFuel([stranger.account.address, 1n, zeroHash], { account: engine.account }), "NotEngine");
  });
});
