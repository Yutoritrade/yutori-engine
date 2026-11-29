// Rehearsal of the cover guard on a local fork of Elysium mainnet, against the live vault:
// deploy YutoriCoverGuard, have the (impersonated) Safe make it the vault's engine, then show
// the engine wallet can no longer cover directly and the guard pays at most its daily limit.
//   npx hardhat node --fork https://rpc.elysium.kinetiq.xyz --chain-id 99901 --port 8547   (in contracts/)
//   TRADER=0x… npx tsx scripts/guard-rehearsal.ts   (an account with fuel in the tank)
import { readFileSync } from "node:fs";
import { createPublicClient, createTestClient, createWalletClient, defineChain, formatEther, http, parseAbi, parseEther, keccak256, toHex } from "viem";

const RPC = "http://127.0.0.1:8547";
const chain = defineChain({ id: 99901, name: "elysium-fork", nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 }, rpcUrls: { default: { http: [RPC] } } });
const VAULT = "0xad81960c747ba6b0e5fd604bb16439547e382bcf" as const;
const TOKEN = "0x5ebd8efb0ff0387702365ec0baccda20621f54eb" as const;

const VAULT_ABI = parseAbi([
  "function owner() view returns (address)",
  "function engine() view returns (address)",
  "function totalAssets() view returns (uint256)",
  "function coverCapBps() view returns (uint256)",
  "function setEngine(address)",
  "function cover(address,uint256,bytes32) returns (uint256)",
]);
const ERC20 = parseAbi(["function balanceOf(address) view returns (uint256)"]);
const artifact = JSON.parse(readFileSync("contracts/artifacts/contracts/YutoriCoverGuard.sol/YutoriCoverGuard.json", "utf8")) as { abi: unknown[]; bytecode: `0x${string}` };
const GUARD_ABI = artifact.abi as never;

const pub = createPublicClient({ chain, transport: http(RPC) });
const test = createTestClient({ chain, mode: "hardhat", transport: http(RPC) });
const as = (account: `0x${string}`) => createWalletClient({ chain, account, transport: http(RPC) });
const mined = async (hash: `0x${string}`) => {
  const r = await pub.waitForTransactionReceipt({ hash });
  if (r.status !== "success") throw new Error(`reverted: ${hash}`);
  return r;
};
const imp = async (a: `0x${string}`) => {
  await test.impersonateAccount({ address: a });
  await test.setBalance({ address: a, value: parseEther("10") });
};
const ok = (cond: boolean, what: string) => {
  console.log(`${cond ? "PASS" : "FAIL"}  ${what}`);
  if (!cond) process.exitCode = 1;
};

// Reads at the fork block itself need a hardfork history the node does not have: mine one first.
await test.mine({ blocks: 1 });
const safe = await pub.readContract({ address: VAULT, abi: VAULT_ABI, functionName: "owner" });
const engine = await pub.readContract({ address: VAULT, abi: VAULT_ABI, functionName: "engine" });
const assets = await pub.readContract({ address: VAULT, abi: VAULT_ABI, functionName: "totalAssets" });
const cap = await pub.readContract({ address: VAULT, abi: VAULT_ABI, functionName: "coverCapBps" });
console.log(`live vault: owner ${safe}, engine ${engine}, pool ${formatEther(assets)} YTR, cover cap ${cap} bps`);

// Deploy the guard from a throwaway account: owner the Safe, engine the live engine wallet, 10% a day.
const deployer = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8" as const;
await imp(deployer);
const hash = await as(deployer).deployContract({ abi: GUARD_ABI, bytecode: artifact.bytecode, args: [VAULT, safe, engine, 1_000n] });
const guard = (await mined(hash)).contractAddress!;
console.log(`guard deployed at ${guard}`);

// The Safe makes the guard the vault's engine (on mainnet: one Safe transaction, 2 of 3 owners).
await imp(safe);
await mined(await as(safe).writeContract({ address: VAULT, abi: VAULT_ABI, functionName: "setEngine", args: [guard] }));
ok((await pub.readContract({ address: VAULT, abi: VAULT_ABI, functionName: "engine" })).toLowerCase() === guard.toLowerCase(), "the vault's engine is now the guard");

// The engine wallet (a stolen key, say) can no longer cover the vault directly.
await imp(engine);
const thief = "0x00000000000000000000000000000000000beef1" as const;
const ref = keccak256(toHex("rehearsal"));
const direct = await as(engine)
  .writeContract({ address: VAULT, abi: VAULT_ABI, functionName: "cover", args: [thief, assets, ref] })
  .then(mined)
  .then(
    () => true,
    () => false,
  );
ok(!direct, "the engine wallet's direct cover is refused");

// Through the guard, again and again: at most 10% of the pool in the day.
for (let i = 0; i < 6; i++) {
  await mined(await as(engine).writeContract({ address: guard, abi: GUARD_ABI, functionName: "cover", args: [thief, assets, ref] }));
}
const taken = await pub.readContract({ address: TOKEN, abi: ERC20, functionName: "balanceOf", args: [thief] });
console.log(`six covers asking for the whole pool paid ${formatEther(taken)} YTR (${((Number(taken) / Number(assets)) * 100).toFixed(2)}% of the pool)`);
ok(taken <= (assets * 1_000n) / 10_000n + 1n, "no more than the daily 10% left the pool");

// A new day opens a new limit, taken from what the pool holds then.
await test.increaseTime({ seconds: 86_400 });
await test.mine({ blocks: 1 });
await mined(await as(engine).writeContract({ address: guard, abi: GUARD_ABI, functionName: "cover", args: [thief, parseEther("1"), ref] }));
const after = await pub.readContract({ address: TOKEN, abi: ERC20, functionName: "balanceOf", args: [thief] });
ok(after === taken + parseEther("1"), "covers work again the next day");

// The Safe can switch covers off entirely.
await mined(await as(safe).writeContract({ address: guard, abi: GUARD_ABI, functionName: "setDailyBps", args: [0n] }));
await mined(await as(engine).writeContract({ address: guard, abi: GUARD_ABI, functionName: "cover", args: [thief, parseEther("1"), ref] }));
const off = await pub.readContract({ address: TOKEN, abi: ERC20, functionName: "balanceOf", args: [thief] });
ok(off === after, "with the daily limit at 0 nothing is paid");

// The engine's own code path (TokenChain.cover) through a guard, reading back what was paid.
// A second guard driven by a Hardhat public test key stands in for the engine wallet.
const { TokenChain } = await import("../src/engine/token.js");
const TEST_KEY = "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a" as const; // Hardhat #2, public
const testEngine = "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC" as const;
await imp(testEngine);
const h2 = await as(deployer).deployContract({ abi: GUARD_ABI, bytecode: artifact.bytecode, args: [VAULT, safe, testEngine, 1_000n] });
const guard2 = (await mined(h2)).contractAddress!;
await mined(await as(safe).writeContract({ address: VAULT, abi: VAULT_ABI, functionName: "setEngine", args: [guard2] }));
const FUEL = "0x18bff1c4fecb4f8d5e853e4a65bf37643a7a3754" as const;
const FUEL_ABI = parseAbi(["function setEngine(address)", "function fuelOf(address) view returns (uint256)"]);
// The fuel tank's engine becomes the test wallet too, so the engine's fuel and premium calls run for real.
await mined(await as(safe).writeContract({ address: FUEL, abi: FUEL_ABI, functionName: "setEngine", args: [testEngine] }));
const chainLib = new TokenChain({ chainId: 99901, token: TOKEN, vault: VAULT, fuel: FUEL, flywheel: VAULT } as never, TEST_KEY, 1, RPC);
// Any account with fuel in the tank on the forked chain.
const trader = process.env.TRADER as `0x${string}` | undefined;
if (!trader) throw new Error("set TRADER to an address with fuel in the tank");
const fuel0 = await pub.readContract({ address: FUEL, abi: FUEL_ABI, functionName: "fuelOf", args: [trader] });
console.log(`trader fuel before: ${formatEther(fuel0)} YTR`);
const burned = await chainLib.burnFuelMany([
  { user: trader, tokens: 1, positionId: "rehearsal-a" },
  { user: trader, tokens: 2, positionId: "rehearsal-b" },
]);
ok(burned.every((r) => r.hash && r.error === undefined), `burnFuelMany sends real transactions (${burned.map((r) => (r.error ? String((r.error as Error).message).slice(0, 80) : "ok")).join(", ")})`);
const fuel1 = await pub.readContract({ address: FUEL, abi: FUEL_ABI, functionName: "fuelOf", args: [trader] });
ok(fuel0 - fuel1 === parseEther("3"), `the trader's fuel went down by exactly 3 (${formatEther(fuel0 - fuel1)})`);
const prem = await chainLib.payPremium(trader, 1, "rehearsal-p").then(
  (h) => h,
  (e: Error) => `ERR ${e.message.slice(0, 120)}`,
);
ok(String(prem).startsWith("0x"), `payPremium sends a real transaction (${String(prem).slice(0, 80)})`);
const pool2 = await pub.readContract({ address: VAULT, abi: VAULT_ABI, functionName: "totalAssets" });
const small = await chainLib.cover(thief, 1_000, "rehearsal-small");
ok(Math.abs((small.paid ?? -1) - 1_000) < 1e-9, `the engine reads back a full cover (${small.paid})`);
const big = await chainLib.cover(thief, Number(formatEther(pool2)), "rehearsal-big");
const limit = (Number(formatEther(pool2)) * 1_000) / 10_000;
ok((big.paid ?? 0) > 0 && (big.paid ?? 0) < limit, `a cover past the daily limit is read back as paid in part (${big.paid?.toFixed(2)} of ${Number(formatEther(pool2)).toFixed(0)})`);
