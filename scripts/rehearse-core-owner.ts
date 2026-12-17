// The core's owner, walked through live on HyperEVM testnet against a book handed to BookOwner
// behind a short timelock (scripts/deploy-core.ts with TIMELOCK_SECONDS):
//
//   1. at once, by the Safe: a module's cap down (never up), an uncovered market off and on, a
//      covered market off (back on refused), a module off, the book paused;
//   2. through the timelock: the module back on and the book unpaused, refused before the delay.
//
//   SAFE_KEY_FILE=… [CORE=contracts/deployments/core-998.json] npx tsx scripts/rehearse-core-owner.ts
//
// Testnet only. The key is read from a file and never printed; on testnet the "Safe" is a plain wallet.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createPublicClient, createWalletClient, defineChain, encodeFunctionData, http, keccak256, toHex, type Abi, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";

type Addr = `0x${string}`;
const core = JSON.parse(readFileSync(process.env.CORE ?? "contracts/deployments/core-998.json", "utf8")) as { chainId: number; book: Addr; pricing: Addr; hedge: Addr; timelock: Addr; bookOwner: Addr; safe: Addr };
if (core.chainId !== 998) throw new Error("testnet only");
const chain = defineChain({ id: 998, name: "hyperevm-testnet", nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 }, rpcUrls: { default: { http: ["https://rpc.hyperliquid-testnet.xyz/evm"] } } });
const pub = createPublicClient({ chain, transport: http() });
const safe = privateKeyToAccount(readFileSync(process.env.SAFE_KEY_FILE!, "utf8").trim() as Hex);
if (safe.address.toLowerCase() !== core.safe.toLowerCase()) throw new Error("this key is not the core's Safe");
const wal = createWalletClient({ chain, transport: http(), account: safe });
const art = (p: string, n: string) => JSON.parse(readFileSync(`contracts/artifacts/contracts/${p}/${n}.json`, "utf8")) as { abi: Abi };
const BOOK = art("onchain/YutoriBook.sol", "YutoriBook").abi;
const BO = art("onchain/BookOwner.sol", "BookOwner").abi;
const TL = art("YutoriTimelock.sol", "YutoriTimelock").abi;
const log = (s: string) => console.log(`${new Date().toISOString().slice(11, 19)} ${s}`);

async function tx(address: Addr, abi: Abi, functionName: string, args: readonly unknown[] = []) {
  const hash = await wal.writeContract({ address, abi, functionName, args, chain } as never);
  const r = await pub.waitForTransactionReceipt({ hash, timeout: 120_000 });
  assert.equal(r.status, "success", `${functionName} reverted (${hash})`);
}
const read = <R>(address: Addr, abi: Abi, functionName: string, args: readonly unknown[] = []) => pub.readContract({ address, abi, functionName, args } as never) as Promise<R>;
async function refused(address: Addr, abi: Abi, functionName: string, args: readonly unknown[], why: string) {
  await assert.rejects(pub.simulateContract({ address, abi, functionName, args, account: safe } as never), (e: Error) => {
    assert.ok(`${e.message}`.includes(why), `expected ${why}, got ${e.message.slice(0, 200)}`);
    return true;
  });
}
const mod = (m: Addr) => read<readonly [number, boolean, bigint, bigint]>(core.book, BOOK, "modules", [m]);
type Market = { orderAsset: number; readId: number; dex: number; szDecimals: number; maxLeverage: number; maxSizeX: number; coverable: boolean; live: boolean };
const markets: Market[] = [];
for (let i = 0; ; i++) {
  const m = await read<Market>(core.book, BOOK, "market", [BigInt(i)]).catch(() => null);
  if (!m) break;
  markets.push(m);
}
const covered = markets.findIndex((m) => m.coverable && m.live);
const uncovered = markets.findIndex((m) => !m.coverable && m.live);
assert.ok(covered >= 0 && uncovered >= 0, "needs one covered and one uncovered market");
log(`book ${core.book}: ${markets.length} markets; covered #${covered}, uncovered #${uncovered}`);

// ── 1. at once ──
const [, , cap0] = await mod(core.pricing);
await tx(core.bookOwner, BO, "lowerModuleCap", [core.pricing, cap0 / 2n]);
assert.equal((await mod(core.pricing))[2], cap0 / 2n);
await refused(core.bookOwner, BO, "lowerModuleCap", [core.pricing, cap0], "OnlyLower");
log("module cap halved at once; raising it that way refused");
await tx(core.bookOwner, BO, "setMarketLive", [BigInt(uncovered), false]);
assert.equal((await read<Market>(core.book, BOOK, "market", [BigInt(uncovered)])).live, false);
await tx(core.bookOwner, BO, "setMarketLive", [BigInt(uncovered), true]);
log("uncovered market off and back on at once");
await tx(core.bookOwner, BO, "setMarketLive", [BigInt(covered), false]);
await refused(core.bookOwner, BO, "setMarketLive", [BigInt(covered), true], "Coverable");
log("covered market off at once; back on refused (timelock only)");
await tx(core.bookOwner, BO, "disableModule", [core.hedge]);
assert.equal((await mod(core.hedge))[1], false);
await tx(core.book, BOOK, "setPaused", [true]);
assert.equal(await read<boolean>(core.book, BOOK, "paused"), true);
await refused(core.book, BOOK, "setPaused", [false], "NotGuardian");
log("hedge module off, book paused at once; unpausing is not the Safe's alone");

// ── 2. through the timelock ──
const [kind, , hcap] = await mod(core.hedge);
const calls = [
  encodeFunctionData({ abi: BOOK, functionName: "setModule", args: [core.hedge, kind, true, hcap] }),
  encodeFunctionData({ abi: BOOK, functionName: "setPaused", args: [false] }),
  encodeFunctionData({ abi: BOOK, functionName: "setMarket", args: [BigInt(covered), { ...markets[covered]!, live: true }] }),
].map((data) => encodeFunctionData({ abi: BO, functionName: "execute", args: [core.book, 0n, data] }));
const targets = calls.map(() => core.bookOwner);
const values = calls.map(() => 0n);
const zero = `0x${"0".repeat(64)}` as Hex;
const salt = keccak256(toHex(`core-restore-${Date.now()}`));
const delay = await read<bigint>(core.timelock, TL, "getMinDelay");
await tx(core.timelock, TL, "scheduleBatch", [targets, values, calls, zero, salt, delay]);
await refused(core.timelock, TL, "executeBatch", [targets, values, calls, zero, salt], "TimelockUnexpectedOperationState");
log(`hedge back on, unpause and the covered market scheduled; refused before the ${delay}s delay`);
await new Promise((r) => setTimeout(r, (Number(delay) + 15) * 1000));
await tx(core.timelock, TL, "executeBatch", [targets, values, calls, zero, salt]);
assert.equal((await mod(core.hedge))[1], true);
assert.equal(await read<boolean>(core.book, BOOK, "paused"), false);
assert.equal((await read<Market>(core.book, BOOK, "market", [BigInt(covered)])).live, true);
log("after the delay: hedge on, book unpaused, covered market back");
console.log("ok");
