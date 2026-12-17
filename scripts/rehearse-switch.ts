// Testnet: the switch of a live pool walked through to the end, after contracts/scripts/deploy-switch.ts.
// The Safe (the deployer key on testnet) sends the one scheduled transaction to the old timelock,
// it is refused before the delay and runs after it, the new owner takes the vault and the flywheel,
// and then: the staker's value is unchanged, the old guard and the old fuel key are powerless, and a
// premium and a queued cover go through the new fuel tank and guard on the same vault.
//
//   KEY_FILE=… SWITCH=contracts/deployments/99801-switch.json OLDPOOL=contracts/deployments/99801-oldpool.json \
//     npx tsx scripts/rehearse-switch.ts

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createPublicClient, createWalletClient, defineChain, http, keccak256, parseAbi, parseEther, toHex, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";

type Addr = `0x${string}`;
const sw = JSON.parse(readFileSync(process.env.SWITCH!, "utf8")) as { chainId: number; fuel: Addr; guard: Addr; ownerContract: Addr; kept: { token: Addr; vault: Addr; flywheel: Addr }; replaced: { oldFuel: Addr }; safeTx: { to: Addr; data: Hex }; afterDelay: { to: Addr; data: Hex; what: string }[] };
const old = JSON.parse(readFileSync(process.env.OLDPOOL!, "utf8")) as { guard: Addr; oldTimelock: Addr };
if (sw.chainId !== 99801) throw new Error("testnet only");
const chain = defineChain({ id: 99801, name: "elysium-testnet", nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 }, rpcUrls: { default: { http: ["https://testnet-rpc.elysium.kinetiq.xyz"] } } });
const pub = createPublicClient({ chain, transport: http() });
const me = privateKeyToAccount(readFileSync(process.env.KEY_FILE!, "utf8").trim() as Hex);
const wal = createWalletClient({ chain, transport: http(), account: me });
const NOBODY = "0x000000000000000000000000000000000000dEaD";
const T = (n: number) => parseEther(String(n));
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const log = (s: string) => console.log(`${new Date().toISOString().slice(11, 19)} ${s}`);
const send = async (to: Addr, data: Hex, what: string) => {
  const hash = await wal.sendTransaction({ to, data, chain });
  const r = await pub.waitForTransactionReceipt({ hash, timeout: 120_000 });
  assert.equal(r.status, "success", `${what} reverted (${hash})`);
};
const A = parseAbi([
  "function owner() view returns (address)",
  "function engine() view returns (address)",
  "function stakedOf(address) view returns (uint256)",
  "function totalPremiums() view returns (uint256)",
  "function pendingCovers() view returns (uint256)",
  "function approve(address,uint256) returns (bool)",
  "function deposit(uint256)",
  "function payPremium(address,uint256,bytes32)",
  "function cover(address,uint256,bytes32) returns (uint256)",
  "struct Authorization { address user; uint256 premium; uint256 reserve; uint256 burn; uint64 deadline; bytes32 salt; }",
  "function authorize(Authorization a, bytes signature)",
]);
const read = <R>(address: Addr, fn: string, args: readonly unknown[] = []) => pub.readContract({ address, abi: A, functionName: fn as never, args: args as never }) as Promise<R>;
const call = async (address: Addr, fn: string, args: readonly unknown[]) => {
  const hash = await wal.writeContract({ address, abi: A, functionName: fn as never, args: args as never, chain });
  const r = await pub.waitForTransactionReceipt({ hash, timeout: 120_000 });
  assert.equal(r.status, "success", `${fn} reverted`);
};

const { vault, flywheel, token } = sw.kept;
const staked0 = await read<bigint>(vault, "stakedOf", [me.address]);
log(`before: the vault's engine is the old guard ${await read<string>(vault, "engine")}; stake ${Number(staked0) / 1e18}`);

// ── the Safe's one transaction, then the delay ──
await send(sw.safeTx.to, sw.safeTx.data, "schedule");
await assert.rejects(pub.call({ to: sw.afterDelay[0]!.to, data: sw.afterDelay[0]!.data, account: me.address }), "ran before the delay");
log("hand-over scheduled on the old timelock; refused before its delay");
await new Promise((r) => setTimeout(r, 75_000));
for (const t of sw.afterDelay) await send(t.to, t.data, t.what);
log("after the delay: run, and the new owner took the vault and the flywheel");

// ── what is true now ──
assert.ok(same(await read<string>(vault, "owner"), sw.ownerContract), "vault owner");
assert.ok(same(await read<string>(flywheel, "owner"), sw.ownerContract), "flywheel owner");
assert.ok(same(await read<string>(vault, "engine"), sw.guard), "vault engine is the new guard");
assert.ok(same(await read<string>(sw.replaced.oldFuel, "engine"), NOBODY), "old fuel key emptied");
assert.equal(await read<bigint>(vault, "stakedOf", [me.address]), staked0);
await assert.rejects(pub.simulateContract({ address: old.guard, abi: A, functionName: "cover", args: [me.address, 1n, keccak256(toHex("x"))], account: me }), "the old guard still pays");
log("stake unchanged; the old guard and the old fuel key are powerless");

// ── the new fuel tank and guard on the same vault ──
await call(token, "approve", [sw.fuel, T(20)]);
await call(sw.fuel, "deposit", [T(20)]);
const auth = { user: me.address, premium: T(1), reserve: 0n, burn: 0n, deadline: BigInt(Math.floor(Date.now() / 1000) + 3_600), salt: keccak256(toHex(`switch-${Date.now()}`)) };
const signature = await wal.signTypedData({
  domain: { name: "yutori fuel", version: "1", verifyingContract: sw.fuel },
  types: { Authorization: [{ name: "user", type: "address" }, { name: "premium", type: "uint256" }, { name: "reserve", type: "uint256" }, { name: "burn", type: "uint256" }, { name: "deadline", type: "uint64" }, { name: "salt", type: "bytes32" }] },
  primaryType: "Authorization",
  message: auth,
});
await call(sw.fuel, "authorize", [auth, signature]);
const ref = keccak256(toHex(`switch-policy-${Date.now()}`));
const prem0 = await read<bigint>(vault, "totalPremiums");
await call(sw.fuel, "payPremium", [me.address, T(1), ref]);
assert.equal((await read<bigint>(vault, "totalPremiums")) - prem0, T(1));
await call(sw.guard, "cover", [me.address, T(5), ref]);
assert.equal(await read<bigint>(sw.guard, "pendingCovers"), T(5));
log("a signed premium landed in the same vault; a cover queued on the new guard for it");
console.log("ok");
