// Rehearsal of the timelock hand-over on a local fork of Elysium mainnet, against the live contracts:
// deploy YutoriTimelock + YutoriOwner, have the (impersonated) Safe hand the vault, fuel tank, flywheel
// and cover guard to it, then show that the engine keeps working, that the Safe can no longer act
// directly, that a scheduled action runs only after 8 days, and that the emergency stop works at once.
//   npx hardhat node --fork https://rpc.elysium.kinetiq.xyz --chain-id 99901 --port 8547   (in contracts/)
//   npx tsx scripts/timelock-rehearsal.ts
import { readFileSync } from "node:fs";
import { createPublicClient, createTestClient, createWalletClient, defineChain, encodeFunctionData, http, keccak256, parseAbi, parseAbiItem, parseEther, toHex, zeroAddress, zeroHash } from "viem";

const RPC = "http://127.0.0.1:8547";
const chain = defineChain({ id: 99901, name: "elysium-fork", nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 }, rpcUrls: { default: { http: [RPC] } } });
const VAULT = "0xad81960c747ba6b0e5fd604bb16439547e382bcf" as const;
const FUEL = "0x18bff1c4fecb4f8d5e853e4a65bf37643a7a3754" as const;
const FLYWHEEL = "0x1ff08a7f1fb792b11dec1dbac5ea07128141a3f6" as const;
const NOBODY = "0x000000000000000000000000000000000000dEaD";
const DELAY = BigInt(8 * 86_400);

const OWN = parseAbi(["function owner() view returns (address)", "function transferOwnership(address)", "function engine() view returns (address)"]);
const VAULT_ABI = parseAbi(["function coverCapBps() view returns (uint256)", "function setCoverCap(uint256)", "function engine() view returns (address)"]);
const FUEL_ABI = parseAbi(["function fuelOf(address) view returns (uint256)", "function burnFuel(address user, uint256 amount, bytes32 ref)", "function engine() view returns (address)"]);
const art = (n: string) => JSON.parse(readFileSync(`contracts/artifacts/contracts/${n}.sol/${n}.json`, "utf8")) as { abi: never; bytecode: `0x${string}` };
const TL = art("YutoriTimelock");
const OWNER = art("YutoriOwner");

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
const fails = async (p: Promise<unknown>) => p.then(() => false, () => true);

// Reads at the fork block itself fail on a chain the node has no hardfork history for: move past it first.
await test.mine({ blocks: 1 });
const SAFE = (await pub.readContract({ address: VAULT, abi: OWN, functionName: "owner" })) as `0x${string}`;
const GUARD = (await pub.readContract({ address: VAULT, abi: OWN, functionName: "engine" })) as `0x${string}`;
const ENGINE = (await pub.readContract({ address: FUEL, abi: FUEL_ABI, functionName: "engine" })) as `0x${string}`;
const DEPLOYER = "0x00000000000000000000000000000000000d3910" as const;
for (const a of [SAFE, ENGINE, DEPLOYER]) await imp(a);
console.log(`Safe ${SAFE}, guard ${GUARD}, engine ${ENGINE}`);

// 1. Deploy, as this page would from any wallet.
const tlHash = await as(DEPLOYER).deployContract({ abi: TL.abi, bytecode: TL.bytecode, args: [DELAY, [SAFE], [zeroAddress], zeroAddress] as never });
const timelock = (await mined(tlHash)).contractAddress!;
const ownHash = await as(DEPLOYER).deployContract({ abi: OWNER.abi, bytecode: OWNER.bytecode, args: [timelock, SAFE, VAULT, FUEL] as never });
const owner = (await mined(ownHash)).contractAddress!;
console.log(`timelock ${timelock}, owner ${owner}`);

// 2. The Safe offers all four; anyone completes it.
for (const c of [VAULT, FUEL, FLYWHEEL, GUARD]) await mined(await as(SAFE).writeContract({ address: c, abi: OWN, functionName: "transferOwnership", args: [owner] }));
for (const c of [VAULT, FUEL, FLYWHEEL, GUARD]) await mined(await as(DEPLOYER).writeContract({ address: owner, abi: OWNER.abi, functionName: "accept" as never, args: [c] as never }));
const owners = await Promise.all([VAULT, FUEL, FLYWHEEL, GUARD].map((c) => pub.readContract({ address: c, abi: OWN, functionName: "owner" })));
ok(owners.every((o) => o.toLowerCase() === owner.toLowerCase()), "vault, fuel, flywheel and guard are owned by the owner contract");

// 3. The engine works as before: fuel burns for a trader who has fuel.
const burned = await pub.getLogs({ address: FUEL, event: parseAbiItem("event Burned(address indexed user, uint256 amount, bytes32 indexed ref)"), fromBlock: (await pub.getBlockNumber()) - BigInt(2_000_000) });
const trader = burned.map((l) => l.args.user!).find(Boolean);
if (trader && (await pub.readContract({ address: FUEL, abi: FUEL_ABI, functionName: "fuelOf", args: [trader] })) > BigInt(0)) {
  await mined(await as(ENGINE).writeContract({ address: FUEL, abi: FUEL_ABI, functionName: "burnFuel", args: [trader, BigInt(1), keccak256(toHex("rehearsal"))] }));
  ok(true, "the engine wallet still burns fuel");
} else console.log("SKIP  no trader with fuel found for the burn check");
ok((await pub.readContract({ address: VAULT, abi: VAULT_ABI, functionName: "engine" })).toLowerCase() === GUARD.toLowerCase(), "covers still go through the cover guard");

// 4. The Safe cannot act directly any more.
ok(await fails(as(SAFE).writeContract({ address: VAULT, abi: VAULT_ABI, functionName: "setCoverCap", args: [BigInt(2500)] })), "the Safe can no longer change the vault directly");

// 5. A scheduled action: refused early, runs after 8 days.
const capBefore = await pub.readContract({ address: VAULT, abi: VAULT_ABI, functionName: "coverCapBps" });
const inner = encodeFunctionData({ abi: VAULT_ABI, functionName: "setCoverCap", args: [BigInt(800)] });
const payload = (encodeFunctionData as (x: unknown) => `0x${string}`)({ abi: OWNER.abi, functionName: "execute", args: [VAULT, BigInt(0), inner] });
const salt = keccak256(toHex("rehearsal-cap"));
const TL_ABI = parseAbi([
  "function scheduleBatch(address[] targets, uint256[] values, bytes[] payloads, bytes32 predecessor, bytes32 salt, uint256 delay)",
  "function executeBatch(address[] targets, uint256[] values, bytes[] payloads, bytes32 predecessor, bytes32 salt) payable",
]);
ok(await fails(as(SAFE).writeContract({ address: timelock, abi: TL_ABI, functionName: "scheduleBatch", args: [[owner], [BigInt(0)], [payload], zeroHash, salt, DELAY - BigInt(1)] })), "a delay under 8 days is refused");
await mined(await as(SAFE).writeContract({ address: timelock, abi: TL_ABI, functionName: "scheduleBatch", args: [[owner], [BigInt(0)], [payload], zeroHash, salt, DELAY] }));
await test.increaseTime({ seconds: 7 * 86_400 });
await test.mine({ blocks: 1 });
ok(await fails(as(DEPLOYER).writeContract({ address: timelock, abi: TL_ABI, functionName: "executeBatch", args: [[owner], [BigInt(0)], [payload], zeroHash, salt] })), "after 7 days it still cannot run");
await test.increaseTime({ seconds: 86_400 + 1 });
await test.mine({ blocks: 1 });
await mined(await as(DEPLOYER).writeContract({ address: timelock, abi: TL_ABI, functionName: "executeBatch", args: [[owner], [BigInt(0)], [payload], zeroHash, salt] }));
const capAfter = await pub.readContract({ address: VAULT, abi: VAULT_ABI, functionName: "coverCapBps" });
ok(capAfter === BigInt(800), `after 8 days anyone runs it: cover cap ${capBefore} → ${capAfter}`);

// 6. The emergency stop, at once.
await mined(await as(SAFE).writeContract({ address: owner, abi: OWNER.abi, functionName: "emergencyStop" as never, args: [] as never }));
const [vEng, fEng, cap] = await Promise.all([
  pub.readContract({ address: VAULT, abi: VAULT_ABI, functionName: "engine" }),
  pub.readContract({ address: FUEL, abi: FUEL_ABI, functionName: "engine" }),
  pub.readContract({ address: VAULT, abi: VAULT_ABI, functionName: "coverCapBps" }),
]);
ok(vEng.toLowerCase() === NOBODY.toLowerCase() && fEng.toLowerCase() === NOBODY.toLowerCase() && cap === BigInt(0), "emergency stop: engine seats emptied and covers off, with no delay");
