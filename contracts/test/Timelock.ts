import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { network } from "hardhat";
import { encodeFunctionData, keccak256, parseEther, toFunctionSelector, toHex, zeroAddress, zeroHash } from "viem";
import { grant } from "./helpers/grant.js";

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
  const guard = await viem.deployContract("YutoriCoverGuard", [vault.address, fuel.address, safe.account.address, engine.account.address, 500n]);
  const stream = await viem.deployContract("YutoriRewardStream", [vault.address, safe.account.address]);
  await vault.write.setEngine([guard.address]);
  await fuel.write.setEngine([engine.account.address]);
  await vault.write.setCoverCap([1_000n]);

  const timelock = await viem.deployContract("YutoriTimelock", [DELAY, [safe.account.address], [zeroAddress], zeroAddress]);
  const owner = await viem.deployContract("YutoriOwner", [timelock.address, safe.account.address, vault.address, fuel.address, guard.address, flywheel.address, stream.address]);
  for (const c of [vault, fuel, flywheel, guard, stream]) await c.write.transferOwnership([owner.address]);
  // Anyone can complete the hand-over.
  const asStranger = await viem.getContractAt("YutoriOwner", owner.address, { client: { wallet: stranger } });
  for (const c of [vault, fuel, flywheel, guard, stream]) await asStranger.write.accept([c.address]);

  await token.write.faucet([T(10_000)], { account: staker.account });
  await token.write.approve([vault.address, T(10_000)], { account: staker.account });
  await vault.write.stake([T(10_000)], { account: staker.account });
  return { stream, safe, engine, staker, stranger, token, vault, fuel, flywheel, guard, timelock, owner };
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
    const { safe, engine, stranger, staker, token, vault, fuel, guard, owner } = await deploy();
    // A stolen engine key buys itself a policy and queues a cover on it.
    const ref = keccak256(toHex("thief"));
    await token.write.faucet([T(5)], { account: stranger.account });
    await token.write.approve([fuel.address, T(5)], { account: stranger.account });
    await fuel.write.deposit([T(5)], { account: stranger.account });
    await grant(fuel as never, stranger as never, { premium: T(5) }); // the thief signs for its own premium
    await fuel.write.payPremium([stranger.account.address, T(5), ref], { account: engine.account });
    await guard.write.cover([stranger.account.address, T(400), ref], { account: engine.account });
    await reverts(owner.write.emergencyStop({ account: stranger.account }), "NotGuardian");
    await owner.write.emergencyStop({ account: safe.account });
    // What it queued is void: past the delay it is dropped, nothing paid.
    await time.increase(13 * 3_600);
    const before = await token.read.balanceOf([stranger.account.address]);
    await guard.write.execute([0n], { account: staker.account });
    assert.equal(await token.read.balanceOf([stranger.account.address]), before);
    assert.equal((await guard.read.engine()).toLowerCase(), NOBODY.toLowerCase());
    assert.equal(await guard.read.dailyBps(), 0n);
    await reverts(guard.write.cover([stranger.account.address, 1n, ref], { account: engine.account }), "NotEngine");
    assert.equal(await vault.read.coverCapBps(), 0n);
    assert.equal((await vault.read.engine()).toLowerCase(), NOBODY.toLowerCase());
    assert.equal((await fuel.read.engine()).toLowerCase(), NOBODY.toLowerCase());
    // The engine wallet can no longer burn fuel or pay covers.
    await reverts(fuel.write.burnFuel([stranger.account.address, 1n, zeroHash], { account: engine.account }), "NotEngine");
  });

  it("the stop still locks the key out when one of its steps fails", async () => {
    const { safe, engine, stranger, vault, fuel, guard, owner, timelock } = await deploy();
    // the guard is handed elsewhere (a mistake, or a guard replaced): its stop would revert
    const asTl = { account: timelock.address } as never;
    void asTl;
    await networkHelpers.impersonateAccount(owner.address);
    await networkHelpers.setBalance(owner.address, 10n ** 18n);
    await guard.write.transferOwnership([stranger.account.address], { account: owner.address });
    await guard.write.acceptOwnership({ account: stranger.account });
    const hash = await owner.write.emergencyStop({ account: safe.account });
    const r = await (await viem.getPublicClient()).waitForTransactionReceipt({ hash });
    assert.equal(r.status, "success");
    assert.equal((await vault.read.engine()).toLowerCase(), NOBODY.toLowerCase());
    assert.equal((await fuel.read.engine()).toLowerCase(), NOBODY.toLowerCase());
    const ev = await owner.getEvents.StopIncomplete({}, { fromBlock: r.blockNumber, toBlock: r.blockNumber });
    assert.equal(ev.length, 1);
    assert.equal(ev[0]!.args.guardStopped, false);
    void engine;
  });

  it("at once, for the Safe only: lower the limits, never raise them; lock the fuel key out (a new key only through the timelock); the team's own fees", async () => {
    const { safe, stranger, engine, vault, fuel, guard, flywheel, stream, owner } = await deploy();
    await reverts(owner.write.lowerCoverCap([500n], { account: stranger.account }), "NotGuardian");
    await owner.write.lowerCoverCap([500n], { account: safe.account });
    assert.equal(await vault.read.coverCapBps(), 500n);
    await reverts(owner.write.lowerCoverCap([600n], { account: safe.account }), "OnlyLower");
    await owner.write.lowerDailyLimit([100n], { account: safe.account });
    assert.equal(await guard.read.dailyBps(), 100n);
    await reverts(owner.write.lowerDailyLimit([101n], { account: safe.account }), "OnlyLower");
    await reverts(owner.write.setFuelEngine([stranger.account.address], { account: safe.account }), "OnlyStop");
    await owner.write.setFuelEngine(["0x000000000000000000000000000000000000dEaD"], { account: safe.account });
    assert.equal((await fuel.read.engine()).toLowerCase(), "0x000000000000000000000000000000000000dead");
    await owner.write.setBurnBps([7_000n], { account: safe.account });
    assert.equal(await flywheel.read.burnBps(), 7_000n);
    await owner.write.setStreamDuration([14n * BigInt(DAY)], { account: safe.account });
    await reverts(owner.write.setFuelEngine([engine.account.address], { account: stranger.account }), "NotGuardian");
    void stream;
  });

  it("raising a limit or putting a payer back still waits out the timelock", async () => {
    const { safe, vault, guard, owner, timelock } = await deploy();
    await owner.write.lowerCoverCap([100n], { account: safe.account });
    // no instant path raises it, and the Safe holds no owner power of its own
    await assert.rejects(vault.write.setCoverCap([1_000n], { account: safe.account }));
    await assert.rejects(guard.write.setDailyBps([2_000n], { account: safe.account }));
    await assert.rejects(guard.write.setEngine([safe.account.address], { account: safe.account }));
    await assert.rejects(vault.write.setEngine([safe.account.address], { account: safe.account }));
    // through the timelock it lands, after the delay
    const op = wrap(owner.address, vault.address, setCoverCap(1_000n));
    await timelock.write.schedule([op.target, 0n, op.data, zeroHash, zeroHash, DELAY], { account: safe.account });
    await time.increase(Number(DELAY));
    await timelock.write.execute([op.target, 0n, op.data, zeroHash, zeroHash]);
    assert.equal(await vault.read.coverCapBps(), 1_000n);
  });
});
