// The pool switch, redone after the December audit. The first switch (deploy-switch.ts) would make
// the queued cover guard the vault's engine; on the live V1 vault a staker could then leave inside
// the queue's 12 hours at the old price. This one puts the escrow guard there instead (the cover
// leaves the vault when it is queued), under a new owner whose guardian can no longer seat any fuel
// key at once, and gives up the old fuel tank's ownership for good.
//
// Deploys: YutoriEscrowGuard (vault, the live fuel tank for policies, the engine wallet) and a new
// YutoriOwner (behind the timelock already deployed for the first switch), which takes the guard.
// Then prints the Safe's transactions, none sent from here:
//   1. on the OLD timelock: cancel the first switch's batch (anyone could otherwise run it);
//   2. on the OLD timelock: schedule the new hand-over (vault engine → escrow guard, vault and
//      flywheel → new owner, old fuel key → nobody, old fuel tank's ownership renounced);
//   3. on the NEW timelock: schedule the live fuel tank's move from the first switch's owner to the
//      new one.
// After the delays anyone runs both and calls `accept` on the new owner for the vault, flywheel
// and fuel tank.
//
//   DEPLOYER_PRIVATE_KEY=… SWITCH=deployments/<chainId>-switch.json [COVER_DAILY_BPS=500] \
//     npx hardhat run scripts/deploy-switch2.ts --network elysium
//
// Writes deployments/<chainId>-switch2.json.

import { readFileSync, writeFileSync } from "node:fs";
import { network } from "hardhat";
import { encodeFunctionData, keccak256, parseAbi, toHex } from "viem";

const { viem } = await network.create();
const pub = await viem.getPublicClient();
const [deployer] = await viem.getWalletClients();
const chainId = await pub.getChainId();
const NOBODY = "0x000000000000000000000000000000000000dEaD";
const ZERO32 = `0x${"0".repeat(64)}` as `0x${string}`;
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
type Addr = `0x${string}`;

const sw = JSON.parse(readFileSync(process.env.SWITCH ?? `deployments/${chainId}-switch.json`, "utf8")) as {
  chainId: number;
  kept: { token: Addr; vault: Addr; flywheel: Addr; stream: Addr };
  replaced: { oldFuel: Addr; oldOwner: Addr; oldTimelock: Addr };
  fuel: Addr;
  guard: Addr;
  timelock: Addr;
  ownerContract: Addr;
  engine: Addr;
  admin: Addr;
  safeTx: { data: `0x${string}` };
};
if (sw.chainId !== chainId) throw new Error("SWITCH is for another chain");
const dailyBps = BigInt(process.env.COVER_DAILY_BPS ?? 500);

const R = parseAbi([
  "function owner() view returns (address)",
  "function engine() view returns (address)",
  "function getMinDelay() view returns (uint256)",
  "function isOperationPending(bytes32) view returns (bool)",
  "function hashOperationBatch(address[],uint256[],bytes[],bytes32,bytes32) view returns (bytes32)",
]);
const read = <T>(address: Addr, fn: string, args: readonly unknown[] = []) => pub.readContract({ address, abi: R, functionName: fn as never, args: args as never }) as Promise<T>;
async function mined(p: Promise<`0x${string}`>, what: string) {
  const r = await pub.waitForTransactionReceipt({ hash: await p });
  if (r.status !== "success") throw new Error(`${what} reverted`);
}

// ── what is live, checked first ──
const { vault, flywheel, stream } = sw.kept;
if (!same(await read<string>(vault, "owner"), sw.replaced.oldOwner)) throw new Error("the vault is no longer the old owner's");
if (!same(await read<string>(sw.fuel, "owner"), sw.ownerContract)) throw new Error("the live fuel tank is not the first switch's owner's");

// ── the escrow guard and the new owner ──
const guard = await viem.deployContract("YutoriEscrowGuard", [vault, sw.fuel, deployer.account.address, sw.engine, dailyBps]);
const owner = await viem.deployContract("YutoriOwner", [sw.timelock, sw.admin, vault, sw.fuel, guard.address, flywheel, stream]);
await mined(guard.write.transferOwnership([owner.address]), "guard.transferOwnership");
await mined(owner.write.accept([guard.address]), "owner.accept(guard)");
if (!same(await guard.read.owner(), owner.address)) throw new Error("the guard is not the new owner's");
if (!same(await guard.read.engine(), sw.engine)) throw new Error("the guard's engine is wrong");

// ── 1. cancel the first switch's batch on the old timelock ──
const TL = parseAbi([
  "function cancel(bytes32 id)",
  "function scheduleBatch(address[] targets, uint256[] values, bytes[] payloads, bytes32 predecessor, bytes32 salt, uint256 delay)",
  "function executeBatch(address[] targets, uint256[] values, bytes[] payloads, bytes32 predecessor, bytes32 salt)",
  "function schedule(address target, uint256 value, bytes data, bytes32 predecessor, bytes32 salt, uint256 delay)",
  "function execute(address target, uint256 value, bytes payload, bytes32 predecessor, bytes32 salt)",
]);
const OWNER_EXEC = parseAbi(["function execute(address,uint256,bytes) payable returns (bytes)"]);
const SEATS = parseAbi(["function setEngine(address)", "function transferOwnership(address)", "function renounceOwnership()"]);
const ACCEPT = parseAbi(["function accept(address)"]);
const first = (await import("viem")).decodeFunctionData({ abi: TL, data: sw.safeTx.data });
if (first.functionName !== "scheduleBatch") throw new Error("the first switch's Safe transaction is not a scheduleBatch");
const [t0, v0, p0, pred0, salt0] = first.args as [Addr[], bigint[], `0x${string}`[], `0x${string}`, `0x${string}`, bigint];
const firstId = await read<`0x${string}`>(sw.replaced.oldTimelock, "hashOperationBatch", [t0, v0, p0, pred0, salt0]);
const firstPending = await read<boolean>(sw.replaced.oldTimelock, "isOperationPending", [firstId]);
const cancel = encodeFunctionData({ abi: TL, functionName: "cancel", args: [firstId] });

// ── 2. the new hand-over on the old timelock ──
const inner: [Addr, `0x${string}`][] = [
  [vault, encodeFunctionData({ abi: SEATS, functionName: "setEngine", args: [guard.address] })],
  [vault, encodeFunctionData({ abi: SEATS, functionName: "transferOwnership", args: [owner.address] })],
  [flywheel, encodeFunctionData({ abi: SEATS, functionName: "transferOwnership", args: [owner.address] })],
  [sw.replaced.oldFuel, encodeFunctionData({ abi: SEATS, functionName: "setEngine", args: [NOBODY] })],
  [sw.replaced.oldFuel, encodeFunctionData({ abi: SEATS, functionName: "renounceOwnership", args: [] })],
];
const oldDelay = await read<bigint>(sw.replaced.oldTimelock, "getMinDelay");
const targets = inner.map(() => sw.replaced.oldOwner);
const values = inner.map(() => 0n);
const payloads = inner.map(([t, d]) => encodeFunctionData({ abi: OWNER_EXEC, functionName: "execute", args: [t, 0n, d] }));
const salt = keccak256(toHex(`yutori switch 2 ${guard.address}`));
const scheduleOld = encodeFunctionData({ abi: TL, functionName: "scheduleBatch", args: [targets, values, payloads, ZERO32, salt, oldDelay] });
const executeOld = encodeFunctionData({ abi: TL, functionName: "executeBatch", args: [targets, values, payloads, ZERO32, salt] });

// ── 3. the live fuel tank to the new owner, on the new timelock ──
const newDelay = await read<bigint>(sw.timelock, "getMinDelay");
const fuelMove = encodeFunctionData({ abi: OWNER_EXEC, functionName: "execute", args: [sw.fuel, 0n, encodeFunctionData({ abi: SEATS, functionName: "transferOwnership", args: [owner.address] })] });
const salt2 = keccak256(toHex(`yutori fuel to owner 2 ${owner.address}`));
const scheduleNew = encodeFunctionData({ abi: TL, functionName: "schedule", args: [sw.ownerContract, 0n, fuelMove, ZERO32, salt2, newDelay] });
const executeNew = encodeFunctionData({ abi: TL, functionName: "execute", args: [sw.ownerContract, 0n, fuelMove, ZERO32, salt2] });

const out = {
  chainId,
  deployedAt: new Date().toISOString(),
  deployer: deployer.account.address,
  guard: guard.address,
  ownerContract: owner.address,
  timelock: sw.timelock,
  kept: sw.kept,
  fuel: sw.fuel,
  replaced: { ...sw.replaced, firstGuard: sw.guard, firstOwner: sw.ownerContract, firstBatch: firstId },
  engine: sw.engine,
  admin: sw.admin,
  dailyBps: Number(dailyBps),
  safeTxs: [
    ...(firstPending ? [{ to: sw.replaced.oldTimelock, value: "0", data: cancel, what: "cancel the first switch's hand-over on the old timelock" }] : []),
    { to: sw.replaced.oldTimelock, value: "0", data: scheduleOld, what: `schedule the new hand-over on the old timelock (runs after ${Number(oldDelay) / 86_400} days)` },
    { to: sw.timelock, value: "0", data: scheduleNew, what: `schedule the fuel tank's move to the new owner (runs after ${Number(newDelay) / 86_400} days)` },
  ],
  afterDelay: [
    { to: sw.replaced.oldTimelock, value: "0", data: executeOld, what: "run the new hand-over (any wallet)" },
    { to: sw.timelock, value: "0", data: executeNew, what: "run the fuel tank's move (any wallet)" },
    { to: owner.address, value: "0", data: encodeFunctionData({ abi: ACCEPT, functionName: "accept", args: [vault] }), what: "the new owner takes the vault (any wallet)" },
    { to: owner.address, value: "0", data: encodeFunctionData({ abi: ACCEPT, functionName: "accept", args: [flywheel] }), what: "the new owner takes the flywheel (any wallet)" },
    { to: owner.address, value: "0", data: encodeFunctionData({ abi: ACCEPT, functionName: "accept", args: [sw.fuel] }), what: "the new owner takes the fuel tank (any wallet)" },
  ],
  deployment: { chainId, token: sw.kept.token, vault, fuel: sw.fuel, guard: guard.address, flywheel, stream, ownerContract: owner.address, timelock: sw.timelock, legacyFuel: sw.replaced.oldFuel },
};
writeFileSync(`deployments/${chainId}-switch2.json`, JSON.stringify(out, null, 2));
console.log(JSON.stringify({ ...out, safeTxs: out.safeTxs.map((t) => ({ ...t, data: `${t.data.slice(0, 18)}… (${(t.data.length - 2) / 2} bytes)` })) }, null, 2));
