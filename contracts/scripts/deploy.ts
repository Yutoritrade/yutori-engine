// Deploys the yutori token contracts and writes deployments/<chainId>.json.
//
//   npx hardhat run scripts/deploy.ts --network localhost
//   DEPLOYER_PRIVATE_KEY=… ENGINE_ADDRESS=0x… npx hardhat run scripts/deploy.ts --network elysiumTestnet
//
// TOKEN=0x… uses an existing $YUTORI; without it a TestYutori (with a faucet) is deployed.
// ENGINE_ADDRESS is the engine's operator wallet (the one that burns fuel and pays covers);
// it defaults to the deployer. ADMIN is the wallet that ends up owning every contract
// (it accepts ownership of Vault, Fuel and Flywheel from the site's admin page) and owns
// the creator-fee reserve from the start; it defaults to the deployer.
//
// GOVERN=1 hands Vault, Fuel, Flywheel and the guard to YutoriOwner behind a YutoriTimelock
// (TIMELOCK_DAYS, default 8: longer than the vault's 7-day exit). ADMIN (the Safe) then only
// proposes owner actions, and holds the emergency stop. It is always on for Elysium mainnet.
// Off a local chain the engine must be its own wallet: never the deployer, the admin or a contract owner
// (SHARED_ENGINE=1 allows it on a testnet stand only).

import { mkdir, writeFile } from "node:fs/promises";
import { network } from "hardhat";

const { viem } = await network.create();
const publicClient = await viem.getPublicClient();
const [deployer] = await viem.getWalletClients();
const chainId = await publicClient.getChainId();

const owner = deployer.account.address;
const engine = (process.env.ENGINE_ADDRESS ?? owner) as `0x${string}`;
const admin = (process.env.ADMIN ?? owner) as `0x${string}`;
const LOCAL = chainId === 31337;
const MAINNET = chainId === 99901;
const govern = MAINNET || process.env.GOVERN === "1";
const timelockDays = Number(process.env.TIMELOCK_DAYS ?? 8);
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
if (!LOCAL) {
  if (!process.env.ENGINE_ADDRESS) throw new Error("ENGINE_ADDRESS is required off a local chain");
  // A testnet may share one wallet for a quick stand (SHARED_ENGINE=1); mainnet never.
  const shared = !MAINNET && process.env.SHARED_ENGINE === "1";
  if (!shared && (same(engine, owner) || same(engine, admin))) throw new Error("the engine wallet must not be the deployer or the admin");
}
if (MAINNET) {
  if (!process.env.TOKEN) throw new Error("mainnet uses the real $YTR: set TOKEN");
  if (!process.env.ADMIN || same(admin, owner)) throw new Error("mainnet needs ADMIN (the Safe), not the deployer");
}
// A testnet rehearsal may run the timelock in seconds (TIMELOCK_SECONDS) to walk a stop and a restore through; never mainnet.
const rehearsal = !MAINNET && process.env.TIMELOCK_SECONDS !== undefined;
const delaySeconds = rehearsal ? Number(process.env.TIMELOCK_SECONDS) : timelockDays * 86_400;
if (govern && !rehearsal && !(timelockDays >= 8 && timelockDays <= 30)) throw new Error("TIMELOCK_DAYS must be 8..30 (longer than the 7-day exit)");
if (rehearsal && !(delaySeconds >= 0 && delaySeconds <= 86_400)) throw new Error("TIMELOCK_SECONDS must be 0..86400");

/** Wait for a transaction to mine and fail loudly if it reverted: the next step may depend on it. */
async function mined(p: Promise<`0x${string}`>, what: string) {
  const hash = await p;
  const r = await publicClient.waitForTransactionReceipt({ hash });
  if (r.status !== "success") throw new Error(`${what} reverted (${hash})`);
}
const SAFE_ABI = [
  { type: "function", name: "getThreshold", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
  { type: "function", name: "getOwners", stateMutability: "view", inputs: [], outputs: [{ type: "address[]" }] },
] as const;
if (MAINNET) {
  // The admin is the timelock's only proposer and the guardian for good: it must be a working Safe.
  const code = await publicClient.getCode({ address: admin });
  if (!code || code === "0x") throw new Error("ADMIN has no code: it must be the Safe");
  const threshold = await publicClient.readContract({ address: admin, abi: SAFE_ABI, functionName: "getThreshold" });
  const owners = await publicClient.readContract({ address: admin, abi: SAFE_ABI, functionName: "getOwners" });
  if (threshold < 2n || owners.length < threshold) throw new Error(`ADMIN Safe needs at least 2 signers (threshold ${threshold}, owners ${owners.length})`);
  // The fuel tank burns the token and assumes no fee on transfer: check it is the 18-decimal $YTR.
  const tokenCode = await publicClient.getCode({ address: process.env.TOKEN as `0x${string}` });
  if (!tokenCode || tokenCode === "0x") throw new Error("TOKEN has no code");
}

const token = process.env.TOKEN
  ? await viem.getContractAt("TestYutori", process.env.TOKEN as `0x${string}`)
  : await viem.deployContract("TestYutori", []);
const vault = await viem.deployContract("YutoriVault", [token.address, owner]);
const fuel = await viem.deployContract("YutoriFuel", [token.address, vault.address, owner]);
const flywheel = await viem.deployContract("YutoriFlywheel", [token.address, vault.address, owner]);
// Under governance the stream starts with the deployer and goes to YutoriOwner with the rest.
const stream = await viem.deployContract("YutoriRewardStream", [vault.address, govern ? owner : admin]);
// Covers always go through the guard: a daily limit, and only to traders whose premium bought one.
const dailyBps = BigInt(process.env.COVER_DAILY_BPS ?? 500);
const guard = await viem.deployContract("YutoriCoverGuard", [vault.address, fuel.address, owner, engine, dailyBps]);
if (process.env.TOKEN && Number(await token.read.decimals()) !== 18) throw new Error("TOKEN must have 18 decimals");
await mined(vault.write.setEngine([guard.address]), "vault.setEngine");
await mined(fuel.write.setEngine([engine]), "fuel.setEngine");
let timelock: `0x${string}` | null = null;
let ownerContract: `0x${string}` | null = null;
if (govern) {
  // The Safe proposes and may cancel; anyone executes after the delay; no admin over the timelock.
  const zero = "0x0000000000000000000000000000000000000000";
  const tl = await viem.deployContract("YutoriTimelock", [BigInt(delaySeconds), [admin], [zero], zero]);
  const yo = await viem.deployContract("YutoriOwner", [tl.address, admin, vault.address, fuel.address, guard.address, flywheel.address, stream.address]);
  for (const c of [vault, fuel, flywheel, guard, stream]) {
    await mined(c.write.transferOwnership([yo.address]), `${c.address}.transferOwnership`);
    await mined(yo.write.accept([c.address]), `accept ${c.address}`);
  }
  // Read back: every contract is owned by YutoriOwner, nothing left pending, the deployer holds nothing.
  for (const c of [vault, fuel, flywheel, guard, stream]) {
    const o = (await c.read.owner()) as string;
    const pending = (await c.read.pendingOwner()) as string;
    if (!same(o, yo.address) || !same(pending, "0x0000000000000000000000000000000000000000")) throw new Error(`${c.address} not handed over (owner ${o}, pending ${pending})`);
  }
  // And the wiring the owner contract and the timelock were built with.
  if (!same(await yo.read.guardian(), admin) || !same(await yo.read.timelock(), tl.address)) throw new Error("YutoriOwner wired wrong");
  if (!same(await yo.read.vault(), vault.address) || !same(await yo.read.fuel(), fuel.address) || !same(await yo.read.guard(), guard.address) || !same(await yo.read.flywheel(), flywheel.address) || !same(await yo.read.stream(), stream.address)) throw new Error("YutoriOwner points at the wrong contracts");
  if ((await tl.read.getMinDelay()) !== BigInt(delaySeconds)) throw new Error("timelock delay wrong");
  const PROPOSER = await tl.read.PROPOSER_ROLE();
  const ADMIN_ROLE = await tl.read.DEFAULT_ADMIN_ROLE();
  if (!(await tl.read.hasRole([PROPOSER, admin])) || (await tl.read.hasRole([ADMIN_ROLE, owner]))) throw new Error("timelock roles wrong");
  timelock = tl.address;
  ownerContract = yo.address;
} else if (!same(admin, owner)) {
  // Two-step hand-over: the admin wallet calls acceptOwnership on each (the admin page does it).
  for (const c of [vault, fuel, flywheel, guard]) await mined(c.write.transferOwnership([admin]), `${c.address}.transferOwnership`);
}
// The engine seats, read back.
if (!same(await vault.read.engine(), guard.address) || !same(await fuel.read.engine(), engine) || !same(await guard.read.engine(), engine)) throw new Error("engine wiring wrong");

const out = {
  chainId,
  deployedAt: new Date().toISOString(),
  owner,
  engine,
  token: token.address,
  testToken: !MAINNET, // every token off mainnet is a TestYutori with a faucet
  vault: vault.address,
  fuel: fuel.address,
  guard: guard.address,
  flywheel: flywheel.address,
  stream: stream.address,
  admin,
  rewardsOwner: govern ? ownerContract : admin,
  timelock,
  timelockDays: govern ? delaySeconds / 86_400 : null,
  ownerContract,
};
await mkdir("deployments", { recursive: true });
await writeFile(`deployments/${chainId}.json`, JSON.stringify(out, null, 2));
console.log(JSON.stringify(out, null, 2));
