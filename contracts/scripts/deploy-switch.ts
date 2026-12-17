// Switches a live pool to the new contracts without moving its stakers.
//
// Deploys, next to the vault already running:
//   - a new fuel tank (YutoriFuel: traders' signed grants, reserves, policies), paying premiums into
//     the same vault;
//   - a new cover guard (YutoriCoverGuard: 12 h queue, policy check, daily limit) for that vault;
//   - a new timelock and YutoriOwner (instant risk-lowering actions for the Safe), which take the
//     new fuel tank and guard at once.
// Then prints the one Safe transaction for the OLD timelock that hands the rest over once its delay
// has passed: the vault's engine seat to the new guard, the vault and the flywheel to the new owner,
// and the old fuel tank's engine seat to nobody (its traders withdraw their fuel whenever they like).
// After the old timelock runs it, anyone calls `accept` on the new owner for the vault and flywheel.
//
//   DEPLOYER_PRIVATE_KEY=… VAULT=0x… FLYWHEEL=0x… STREAM=0x… OLD_FUEL=0x… OLD_OWNER=0x… \
//   ENGINE_ADDRESS=0x… ADMIN=0x… [COVER_DAILY_BPS=500] [TIMELOCK_DAYS=8 | TIMELOCK_SECONDS=… testnet] \
//     npx hardhat run scripts/deploy-switch.ts --network elysium
//
// Writes deployments/<chainId>-switch.json. Nothing here touches the old contracts: the hand-over
// is only proposed, and waits out the old timelock in the open.

import { mkdir, writeFile } from "node:fs/promises";
import { network } from "hardhat";
import { encodeFunctionData, keccak256, parseAbi, toHex } from "viem";

const { viem } = await network.create();
const pub = await viem.getPublicClient();
const [deployer] = await viem.getWalletClients();
const chainId = await pub.getChainId();
const MAINNET = chainId === 99901;
const NOBODY = "0x000000000000000000000000000000000000dEaD";
const ZERO = "0x0000000000000000000000000000000000000000";
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const env = (k: string) => {
  const v = process.env[k];
  if (!v || !/^0x[0-9a-fA-F]{40}$/.test(v)) throw new Error(`${k} must be an address`);
  return v as `0x${string}`;
};
const vault = env("VAULT"), flywheel = env("FLYWHEEL"), stream = env("STREAM"), oldFuel = env("OLD_FUEL"), oldOwner = env("OLD_OWNER"), engine = env("ENGINE_ADDRESS"), admin = env("ADMIN");
const dailyBps = BigInt(process.env.COVER_DAILY_BPS ?? 500);
const delaySeconds = !MAINNET && process.env.TIMELOCK_SECONDS !== undefined ? BigInt(process.env.TIMELOCK_SECONDS) : BigInt(Number(process.env.TIMELOCK_DAYS ?? 8) * 86_400);
if (MAINNET && !(delaySeconds >= 8n * 86_400n && delaySeconds <= 30n * 86_400n)) throw new Error("TIMELOCK_DAYS must be 8..30");

async function mined(p: Promise<`0x${string}`>, what: string) {
  const r = await pub.waitForTransactionReceipt({ hash: await p });
  if (r.status !== "success") throw new Error(`${what} reverted`);
}
const R = parseAbi([
  "function owner() view returns (address)",
  "function token() view returns (address)",
  "function engine() view returns (address)",
  "function timelock() view returns (address)",
  "function guardian() view returns (address)",
  "function getMinDelay() view returns (uint256)",
  "function hasRole(bytes32,address) view returns (bool)",
  "function getThreshold() view returns (uint256)",
  "function getOwners() view returns (address[])",
]);
const read = <T>(address: `0x${string}`, fn: string, args: readonly unknown[] = []) => pub.readContract({ address, abi: R, functionName: fn as never, args: args as never }) as Promise<T>;

// ── what is live: checked before anything is deployed ──
const token = await read<`0x${string}`>(vault, "token");
if (!same(await read<string>(vault, "owner"), oldOwner)) throw new Error("the vault is not owned by OLD_OWNER");
if (!same(await read<string>(flywheel, "owner"), oldOwner)) throw new Error("the flywheel is not owned by OLD_OWNER");
if (!same(await read<string>(oldFuel, "owner"), oldOwner)) throw new Error("the old fuel tank is not owned by OLD_OWNER");
if (!same(await read<string>(oldFuel, "token"), token)) throw new Error("the old fuel tank is for another token");
const oldTimelock = await read<`0x${string}`>(oldOwner, "timelock");
if (!same(await read<string>(oldOwner, "guardian"), admin)) throw new Error("ADMIN is not the old owner's guardian");
const PROPOSER = keccak256(toHex("PROPOSER_ROLE"));
if (!(await read<boolean>(oldTimelock, "hasRole", [PROPOSER, admin]))) throw new Error("ADMIN cannot propose on the old timelock");
if (MAINNET) {
  const threshold = await read<bigint>(admin, "getThreshold");
  const owners = await read<readonly string[]>(admin, "getOwners");
  if (threshold < 2n || owners.length < threshold) throw new Error("ADMIN must be a Safe with at least 2 signers");
  if (same(engine, deployer.account.address) || same(engine, admin)) throw new Error("the engine wallet must be its own");
}

// ── the new contracts ──
const fuel = await viem.deployContract("YutoriFuel", [token, vault, deployer.account.address]);
const guard = await viem.deployContract("YutoriCoverGuard", [vault, fuel.address, deployer.account.address, engine, dailyBps]);
await mined(fuel.write.setEngine([engine]), "fuel.setEngine");
const timelock = await viem.deployContract("YutoriTimelock", [delaySeconds, [admin], [ZERO], ZERO]);
const owner = await viem.deployContract("YutoriOwner", [timelock.address, admin, vault, fuel.address, guard.address, flywheel, stream]);
for (const c of [fuel, guard]) {
  await mined(c.write.transferOwnership([owner.address]), "transferOwnership");
  await mined(owner.write.accept([c.address]), "accept");
  if (!same(await c.read.owner(), owner.address)) throw new Error(`${c.address} not handed to the new owner`);
}
if (!same(await guard.read.engine(), engine) || !same(await fuel.read.engine(), engine)) throw new Error("engine seats wrong");

// ── the Safe's one transaction on the OLD timelock, and the call that runs it after the delay ──
const OLD_OWNER_ABI = parseAbi(["function execute(address,uint256,bytes) payable returns (bytes)"]);
const SEATS = parseAbi(["function setEngine(address)", "function transferOwnership(address)"]);
const TL = parseAbi([
  "function scheduleBatch(address[] targets, uint256[] values, bytes[] payloads, bytes32 predecessor, bytes32 salt, uint256 delay)",
  "function executeBatch(address[] targets, uint256[] values, bytes[] payloads, bytes32 predecessor, bytes32 salt)",
]);
const inner: [`0x${string}`, `0x${string}`][] = [
  [vault, encodeFunctionData({ abi: SEATS, functionName: "setEngine", args: [guard.address] })],
  [vault, encodeFunctionData({ abi: SEATS, functionName: "transferOwnership", args: [owner.address] })],
  [flywheel, encodeFunctionData({ abi: SEATS, functionName: "transferOwnership", args: [owner.address] })],
  [oldFuel, encodeFunctionData({ abi: SEATS, functionName: "setEngine", args: [NOBODY] })],
];
const targets = inner.map(() => oldOwner);
const values = inner.map(() => 0n);
const payloads = inner.map(([t, d]) => encodeFunctionData({ abi: OLD_OWNER_ABI, functionName: "execute", args: [t, 0n, d] }));
const predecessor = `0x${"0".repeat(64)}` as `0x${string}`;
const salt = keccak256(toHex(`yutori switch ${guard.address}`));
const oldDelay = await read<bigint>(oldTimelock, "getMinDelay");
const schedule = encodeFunctionData({ abi: TL, functionName: "scheduleBatch", args: [targets, values, payloads, predecessor, salt, oldDelay] });
const execute = encodeFunctionData({ abi: TL, functionName: "executeBatch", args: [targets, values, payloads, predecessor, salt] });
const ACCEPT = parseAbi(["function accept(address)"]);

const out = {
  chainId,
  deployedAt: new Date().toISOString(),
  deployer: deployer.account.address,
  kept: { token, vault, flywheel, stream },
  replaced: { oldFuel, oldOwner, oldTimelock },
  fuel: fuel.address,
  guard: guard.address,
  timelock: timelock.address,
  ownerContract: owner.address,
  engine,
  admin,
  dailyBps: Number(dailyBps),
  timelockSeconds: Number(delaySeconds),
  safeTx: { to: oldTimelock, value: "0", data: schedule, what: "schedule the hand-over on the old timelock (Safe, once)" },
  afterDelay: [
    { to: oldTimelock, value: "0", data: execute, what: `run it once ${Number(oldDelay) / 86_400} days have passed (any wallet)` },
    { to: owner.address, value: "0", data: encodeFunctionData({ abi: ACCEPT, functionName: "accept", args: [vault] }), what: "the new owner takes the vault (any wallet)" },
    { to: owner.address, value: "0", data: encodeFunctionData({ abi: ACCEPT, functionName: "accept", args: [flywheel] }), what: "the new owner takes the flywheel (any wallet)" },
  ],
  // The engine's token settings after the switch: the same vault, the new fuel tank and guard.
  deployment: { chainId, token, vault, fuel: fuel.address, guard: guard.address, flywheel, stream, ownerContract: owner.address, timelock: timelock.address, legacyFuel: oldFuel },
};
await mkdir("deployments", { recursive: true });
await writeFile(`deployments/${chainId}-switch.json`, JSON.stringify(out, null, 2));
console.log(JSON.stringify({ ...out, safeTx: { ...out.safeTx, data: `${out.safeTx.data.slice(0, 18)}… (${(out.safeTx.data.length - 2) / 2} bytes)` } }, null, 2));
