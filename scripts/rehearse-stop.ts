// The emergency stop, walked through live on Elysium testnet against a pool deployed behind a
// timelock (contracts/scripts/deploy.ts with GOVERN=1 and a short TIMELOCK_SECONDS):
//
//   1. a cover is queued with the engine key (as a thief would, after buying itself a policy);
//   2. the Safe (here the deployer key) pulls YutoriOwner.emergencyStop: every engine seat is
//      locked, covers are off, the queued cover is void and pays nothing;
//   3. the Safe restores through the timelock: refused before the delay, done after it;
//   4. covers work again.
//
//   KEY_FILE=… DEPLOYMENT=contracts/deployments/rehearsal-99801.json npx tsx scripts/rehearse-stop.ts
//
// Testnet only. The key is read from a file and never printed.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createPublicClient, createWalletClient, defineChain, encodeFunctionData, http, keccak256, parseAbi, parseEther, toHex, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";

type Addr = `0x${string}`;
const d = JSON.parse(readFileSync(process.env.DEPLOYMENT!, "utf8")) as { chainId: number; token: Addr; vault: Addr; fuel: Addr; guard: Addr; engine: Addr; timelock: Addr; ownerContract: Addr };
if (d.chainId !== 99801) throw new Error("testnet only");
const chain = defineChain({ id: 99801, name: "elysium-testnet", nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 }, rpcUrls: { default: { http: ["https://testnet-rpc.elysium.kinetiq.xyz"] } } });
const pub = createPublicClient({ chain, transport: http() });
const me = privateKeyToAccount(readFileSync(process.env.KEY_FILE!, "utf8").trim() as Hex);
const wal = createWalletClient({ chain, transport: http(), account: me });
const NOBODY = "0x000000000000000000000000000000000000dEaD";
const T = (n: number) => parseEther(String(n));
const log = (s: string) => console.log(`${new Date().toISOString().slice(11, 19)} ${s}`);
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

const ERC20 = parseAbi(["function faucet(uint256)", "function approve(address,uint256) returns (bool)", "function balanceOf(address) view returns (uint256)"]);
const VAULT = parseAbi(["function stake(uint256) returns (uint256)", "function engine() view returns (address)", "function coverCapBps() view returns (uint256)", "function stakersAssets() view returns (uint256)", "function totalAssets() view returns (uint256)", "function setEngine(address)", "function setCoverCap(uint256)"]);
const FUEL = parseAbi([
  "struct Authorization { address user; uint256 premium; uint256 reserve; uint256 burn; uint64 deadline; bytes32 salt; }",
  "function deposit(uint256)",
  "function engine() view returns (address)",
  "function setEngine(address)",
  "function payPremium(address,uint256,bytes32)",
  "function authorize(Authorization a, bytes signature)",
]);
const GUARD = parseAbi([
  "function cover(address,uint256,bytes32) returns (uint256)",
  "function execute(uint256) returns (uint256)",
  "function engine() view returns (address)",
  "function dailyBps() view returns (uint256)",
  "function pendingCovers() view returns (uint256)",
  "function queuedCount() view returns (uint256)",
  "function remaining() view returns (uint256)",
  "function setEngine(address)",
  "function setDailyBps(uint256)",
]);
const OWNER = parseAbi([
  "function emergencyStop()",
  "function execute(address,uint256,bytes) payable returns (bytes)",
  "function lowerCoverCap(uint256)",
  "function lowerDailyLimit(uint256)",
  "function setFuelEngine(address)",
]);
const TL = parseAbi([
  "function scheduleBatch(address[],uint256[],bytes[],bytes32,bytes32,uint256)",
  "function executeBatch(address[],uint256[],bytes[],bytes32,bytes32) payable",
  "function getMinDelay() view returns (uint256)",
]);

async function tx(address: `0x${string}`, abi: readonly unknown[], functionName: string, args: readonly unknown[] = []) {
  const hash = await wal.writeContract({ address, abi: abi as never, functionName: functionName as never, args: args as never, chain });
  const r = await pub.waitForTransactionReceipt({ hash, timeout: 120_000 });
  assert.equal(r.status, "success", `${functionName} reverted (${hash})`);
  return r;
}
const read = <R>(address: `0x${string}`, abi: readonly unknown[], functionName: string, args: readonly unknown[] = []) =>
  pub.readContract({ address, abi: abi as never, functionName: functionName as never, args: args as never }) as Promise<R>;
async function refused(address: `0x${string}`, abi: readonly unknown[], functionName: string, args: readonly unknown[] = []) {
  await assert.rejects(pub.simulateContract({ address, abi: abi as never, functionName: functionName as never, args: args as never, account: me }), `${functionName} should be refused`);
}

// ── a pool with a staker and a policy ──
await tx(d.token, ERC20, "faucet", [T(1_000)]);
await tx(d.token, ERC20, "approve", [d.vault, T(500)]);
await tx(d.vault, VAULT, "stake", [T(500)]);
await tx(d.token, ERC20, "approve", [d.fuel, T(10)]);
await tx(d.fuel, FUEL, "deposit", [T(10)]);
const auth = { user: me.address, premium: T(1), reserve: 0n, burn: 0n, deadline: BigInt(Math.floor(Date.now() / 1000) + 3_600), salt: keccak256(toHex(`rehearsal-${Date.now()}`)) };
const signature = await wal.signTypedData({
  domain: { name: "yutori fuel", version: "1", verifyingContract: d.fuel },
  types: { Authorization: [{ name: "user", type: "address" }, { name: "premium", type: "uint256" }, { name: "reserve", type: "uint256" }, { name: "burn", type: "uint256" }, { name: "deadline", type: "uint64" }, { name: "salt", type: "bytes32" }] },
  primaryType: "Authorization",
  message: auth,
});
await tx(d.fuel, FUEL, "authorize", [auth, signature]);
const ref = keccak256(toHex(`rehearsal-policy-${Date.now()}`));
await tx(d.fuel, FUEL, "payPremium", [me.address, T(1), ref]);
log("pool staked 500, a 1 $YTR premium bought a policy for up to 100");

// ── 1. the engine key queues a cover ──
// within the day's limit (5% of the pool by default)
const left = await read<bigint>(d.guard, GUARD, "remaining");
const amt = left < T(20) ? left : T(20);
assert.ok(amt > 0n, "the day's cover limit is spent: run again tomorrow or on a fresh pool");
const pend0 = await read<bigint>(d.guard, GUARD, "pendingCovers");
const before = await read<bigint>(d.vault, VAULT, "stakersAssets");
const id = await read<bigint>(d.guard, GUARD, "queuedCount");
await tx(d.guard, GUARD, "cover", [me.address, amt, ref]);
assert.equal((await read<bigint>(d.guard, GUARD, "pendingCovers")) - pend0, amt);
assert.equal(before - (await read<bigint>(d.vault, VAULT, "stakersAssets")), amt);
log(`cover #${id} of ${Number(amt) / 1e18} queued; stakers' share already counts it out`);

// ── 2. the emergency stop ──
await tx(d.ownerContract, OWNER, "emergencyStop");
for (const [name, seat] of [["vault", await read<string>(d.vault, VAULT, "engine")], ["fuel", await read<string>(d.fuel, FUEL, "engine")], ["guard", await read<string>(d.guard, GUARD, "engine")]] as const) {
  assert.ok(same(seat, NOBODY), `${name} engine seat is ${seat}`);
}
assert.equal(await read<bigint>(d.vault, VAULT, "coverCapBps"), 0n);
assert.equal(await read<bigint>(d.guard, GUARD, "dailyBps"), 0n);
assert.equal(await read<bigint>(d.guard, GUARD, "pendingCovers"), 0n);
assert.equal(await read<bigint>(d.vault, VAULT, "stakersAssets"), before + pend0); // every void cover is the stakers' again
await refused(d.guard, GUARD, "cover", [me.address, T(1), ref]);
await refused(d.fuel, FUEL, "payPremium", [me.address, T(1), keccak256(toHex("after-stop"))]);
const bal0 = await read<bigint>(d.token, ERC20, "balanceOf", [me.address]);
await tx(d.guard, GUARD, "execute", [id]); // anyone may clear it: dropped, nothing paid
assert.equal(await read<bigint>(d.token, ERC20, "balanceOf", [me.address]), bal0);
log("stop: every engine seat locked, covers off, the queued cover void and paid nothing");

// ── 3. the restore, through the timelock ──
const wrap = (target: `0x${string}`, data: Hex) => encodeFunctionData({ abi: OWNER, functionName: "execute", args: [target, 0n, data] });
const calls: [`0x${string}`, Hex][] = [
  [d.vault, encodeFunctionData({ abi: VAULT, functionName: "setEngine", args: [d.guard] })],
  [d.guard, encodeFunctionData({ abi: GUARD, functionName: "setEngine", args: [d.engine] })],
  [d.guard, encodeFunctionData({ abi: GUARD, functionName: "setDailyBps", args: [500n] })],
  [d.vault, encodeFunctionData({ abi: VAULT, functionName: "setCoverCap", args: [1_000n] })],
];
const targets = calls.map(() => d.ownerContract);
const values = calls.map(() => 0n);
const payloads = calls.map(([t, data]) => wrap(t, data));
const zero = `0x${"0".repeat(64)}` as Hex;
const salt = keccak256(toHex(`restore-${Date.now()}`));
// The fuel key the Safe puts back at once: it spends only what traders signed for.
await tx(d.ownerContract, OWNER, "setFuelEngine", [d.engine]);
assert.ok(same(await read<string>(d.fuel, FUEL, "engine"), d.engine));
log("fuel key back at once (instant): it can spend only what traders signed for");
const delay = await read<bigint>(d.timelock, TL, "getMinDelay");
await tx(d.timelock, TL, "scheduleBatch", [targets, values, payloads, zero, salt, delay]);
await refused(d.timelock, TL, "executeBatch", [targets, values, payloads, zero, salt]);
log(`restore scheduled; refused before its ${delay}s delay`);
await new Promise((r) => setTimeout(r, (Number(delay) + 15) * 1000));
await tx(d.timelock, TL, "executeBatch", [targets, values, payloads, zero, salt]);
assert.ok(same(await read<string>(d.vault, VAULT, "engine"), d.guard));
assert.ok(same(await read<string>(d.guard, GUARD, "engine"), d.engine));
assert.ok(same(await read<string>(d.fuel, FUEL, "engine"), d.engine));
log("restore executed after the delay: the guard back in the vault seat, the engine key back on guard and fuel");

// ── 4. covers work again ──
const left2 = await read<bigint>(d.guard, GUARD, "remaining");
const amt2 = left2 < T(5) ? left2 : T(5);
await tx(d.guard, GUARD, "cover", [me.address, amt2, ref]);
assert.equal(await read<bigint>(d.guard, GUARD, "pendingCovers"), amt2);
log("a new cover queues again");

// ── 5. instant, for the Safe: lower limits at once, never raise them that way ──
await tx(d.ownerContract, OWNER, "lowerDailyLimit", [100n]);
assert.equal(await read<bigint>(d.guard, GUARD, "dailyBps"), 100n);
await refused(d.ownerContract, OWNER, "lowerDailyLimit", [200n]);
await tx(d.ownerContract, OWNER, "lowerCoverCap", [500n]);
assert.equal(await read<bigint>(d.vault, VAULT, "coverCapBps"), 500n);
await refused(d.ownerContract, OWNER, "lowerCoverCap", [600n]);
log("instant: daily limit and cover cap lowered at once; raising them that way is refused");
console.log("ok");
