// Hard Floor end to end on a local chain: the on-chain core settles an option past its budget after a
// gap, and the engine charges the premium and pays the cover from the staking pool, through the
// real fuel tank, cover guard and vault, with the engine's real code (OnchainHardFloor, TokenChain).
//
//   cd contracts && npx hardhat node                                      (terminal 1)
//   cd contracts && npx hardhat run scripts/deploy.ts --network localhost
//   cd contracts && npx hardhat run scripts/local-book.ts --network localhost
//   npx tsx scripts/onchain-hardfloor-e2e.ts
//
// The keys below are Hardhat's public test accounts; they hold nothing anywhere else.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createPublicClient, createWalletClient, defineChain, formatEther, http, parseAbi, parseEther, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { CoverQueue } from "../src/engine/coverQueue.js";
import { hyperEvmReader, OnchainHardFloor, positionIdFor, STATUS } from "../src/engine/onchain.js";
import { refFor, TokenChain, type Deployment } from "../src/engine/token.js";
import { checkGrant, GRANT_HEADROOM, GrantStore, signGrant } from "../src/engine/grants.js";
import { premiumTokens } from "../src/engine/tokenomics.js";

const KEYS = {
  operator: "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
  trader: "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
  staker: "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a",
  keeper: "0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6",
} as const satisfies Record<string, Hex>;
const RPC = "http://127.0.0.1:8545";
const PRICE = 0.5;

const deployment = JSON.parse(readFileSync("contracts/deployments/31337.json", "utf8")) as Deployment & { guard: `0x${string}` };
const local = JSON.parse(readFileSync("contracts/deployments/book-31337.json", "utf8")) as { book: `0x${string}`; pricing: `0x${string}`; hedge: `0x${string}`; core: `0x${string}` };
const chain = defineChain({ id: 31337, name: "local", nativeCurrency: { name: "ETH", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [RPC] } } });
const pub = createPublicClient({ chain, transport: http(RPC) });
const art = (p: string) => JSON.parse(readFileSync(`contracts/artifacts/contracts/${p}`, "utf8")).abi;
const BOOK = art("onchain/YutoriBook.sol/YutoriBook.json");
const CORE = art("mocks/MockHyperCore.sol/MockHyperCore.json");
const ERC20 = parseAbi(["function faucet(uint256)", "function approve(address,uint256) returns (bool)", "function balanceOf(address) view returns (uint256)"]);
const VAULT = parseAbi(["function stake(uint256) returns (uint256)", "function totalPremiums() view returns (uint256)", "function totalCovered() view returns (uint256)"]);
const FUEL = parseAbi(["function deposit(uint256)", "function fuelOf(address) view returns (uint256)", "function policyOf(bytes32) view returns (address,uint256)"]);
const GUARD = parseAbi(["function coveredOf(bytes32) view returns (uint256)"]);

async function tx(key: Hex, address: `0x${string}`, abi: readonly unknown[], functionName: string, args: readonly unknown[] = []) {
  const wallet = createWalletClient({ chain, transport: http(RPC), account: privateKeyToAccount(key) });
  const hash = await wallet.writeContract({ address, abi: abi as never, functionName: functionName as never, args: args as never });
  const r = await pub.waitForTransactionReceipt({ hash });
  assert.equal(r.status, "success", `${functionName} reverted`);
  return r;
}
const read = <T>(address: `0x${string}`, abi: readonly unknown[], functionName: string, args: readonly unknown[] = []) => pub.readContract({ address, abi: abi as never, functionName: functionName as never, args: args as never }) as Promise<T>;
const trader = privateKeyToAccount(KEYS.trader).address;
const bal = async (who: `0x${string}`) => Number(formatEther(await read<bigint>(deployment.token, ERC20, "balanceOf", [who])));
const process_ = () => tx(KEYS.operator, local.core, CORE, "process");
const step = (s: string) => console.log(`- ${s}`);

// ── the pool: a staker in, the trader's fuel in ──
await tx(KEYS.staker, deployment.token, ERC20, "faucet", [parseEther("100000")]);
await tx(KEYS.staker, deployment.token, ERC20, "approve", [deployment.vault, parseEther("100000")]);
await tx(KEYS.staker, deployment.vault, VAULT, "stake", [parseEther("100000")]);
await tx(KEYS.trader, deployment.token, ERC20, "faucet", [parseEther("100")]);
await tx(KEYS.trader, deployment.token, ERC20, "approve", [deployment.fuel, parseEther("100")]);
await tx(KEYS.trader, deployment.fuel, FUEL, "deposit", [parseEther("100")]);
step("pool 100,000 $YTR staked; trader fuel 100 $YTR");

// ── the engine's side, its real code ──
const token = new TokenChain(deployment, KEYS.operator, PRICE, RPC);
// The trader's signed fuel grants, as the engine keeps them from POST /onchain/grant: one per option,
// for the engine's own premium plus headroom, checked as the route checks them.
const grants = new GrantStore();
const signPremium = async () => {
  const g = await signGrant(privateKeyToAccount(KEYS.trader), deployment.fuel, { premium: premiumTokens(100, PRICE) * GRANT_HEADROOM }, Math.floor(Date.now() / 1000) + 30 * 86_400);
  grants.add({ ...g, ...(await checkGrant(g, deployment.fuel, Date.now())) }, deployment.fuel, Date.now());
};
const hf = new OnchainHardFloor({ chainId: 31337, books: [local.book], reader: hyperEvmReader(31337, RPC), token: () => token, grants, log: (l) => console.log(`  engine: ${l}`) });
// The guard's queue, as main.ts wires it: started with the engine, so it sees every cover queued after.
const alerts: string[] = [];
const queue = new CoverQueue({ token: () => token, owns: (ev) => hf.owns(ev), settled: (ev, now) => void hf.settled(ev, now), alert: (t) => alerts.push(t), log: (l) => console.log(`  engine: ${l}`) });
await queue.tick(Date.now());

// ── the trader: an account, funded on "Hyperliquid", an option, a cover asked for while funding ──
const sim = await pub.simulateContract({ address: local.book, abi: BOOK, functionName: "newAccount", account: trader });
await tx(KEYS.trader, local.book, BOOK, "newAccount");
const account = sim.result as `0x${string}`;
await tx(KEYS.operator, local.core, CORE, "fund", [account, 0, 1_000_000_000n]); // $1,000
const now = Number((await pub.getBlock()).timestamp);
const args = { account, marketId: 0, isCall: true, moneyness: 10n ** 18n, expiry: BigInt(now + 14 * 86_400), budget: 100_000_000n, pricing: local.pricing, hedge: local.hedge, needCover: true, minUnits: 0n };
const id = (await pub.simulateContract({ address: local.book, abi: BOOK, functionName: "open", args: [args], account: trader })).result as bigint;
await tx(KEYS.trader, local.book, BOOK, "open", [args]);
step(`option ${id} opened ($100 budget), funding`);
await hf.request(trader, local.book, { id: id }, Date.now());
await signPremium();
await assert.rejects(hf.request(trader, local.book, { id: id }, Date.now()), /already asked/);
step("cover asked for while funding (a second ask refused)");

// ── it starts; the engine charges the premium ──
await process_();
await tx(KEYS.keeper, local.book, BOOK, "rebalance", [id]);
await process_();
assert.equal(Number((await read<{ status: number }>(local.book, BOOK, "option", [id])).status), STATUS.Active);
await hf.tick(Date.now());
const pid = positionIdFor(31337, local.book, id);
const [holder, maxCover] = await read<[string, bigint]>(deployment.fuel, FUEL, "policyOf", [refFor(pid)]);
assert.equal(holder.toLowerCase(), trader.toLowerCase());
assert.equal(Number(formatEther(maxCover)), 400); // 4 $YTR premium (2% of $100 at $0.50) × 100
assert.equal(Number(formatEther(await read<bigint>(deployment.vault, VAULT, "totalPremiums"))), 4);
step("started; premium 4 $YTR charged, policy written (up to 400 $YTR)");

// ── a gap straight through the floor ──
await tx(KEYS.keeper, local.book, BOOK, "observe", [id]);
const held = Number(await read<bigint>(local.core, CORE, "szi", [account, 3]));
const drop = 150 / (held / 1e5); // a loss of 1.5 budgets in one jump
const px = BigInt(Math.round((60_000 - drop) * 10));
await tx(KEYS.operator, local.core, CORE, "setPx", [3, px, px]);
await tx(KEYS.keeper, local.book, BOOK, "rebalance", [id]); // past the floor: the close begins
await process_();
await pub.request({ method: "evm_increaseTime" as never, params: [31] as never });
await tx(KEYS.keeper, local.book, BOOK, "close", [id]);
const o = await read<{ status: number; overshoot: bigint; result: bigint }>(local.book, BOOK, "option", [id]);
assert.equal(Number(o.status), STATUS.Closed);
const over = Number(o.overshoot) / 1e6;
assert.ok(over > 40 && over <= 100, `overshoot ${over}`);
step(`gap: settled at $${(Number(o.result) / 1e6).toFixed(2)}, $${over.toFixed(2)} past the budget`);

// ── the engine queues the cover, once; 12 hours later it pays it out ──
const before = await bal(trader);
await hf.tick(Date.now() + 61_000); // a covered option is looked at once a minute
assert.equal((await bal(trader)) - before, 0); // queued, not paid
assert.equal(Number(formatEther(await read<bigint>(deployment.guard, GUARD, "coveredOf", [refFor(pid)]))).toFixed(6), (over / PRICE).toFixed(6));
await hf.tick(Date.now() + 300_000); // not queued a second time
assert.equal(Number(formatEther(await read<bigint>(deployment.guard, GUARD, "coveredOf", [refFor(pid)]))).toFixed(6), (over / PRICE).toFixed(6));
await queue.tick(Date.now());
assert.equal(queue.list().length, 1, `queue: ${JSON.stringify(queue.list())} alerts: ${alerts.join(" | ")} state: ${JSON.stringify((queue as unknown as { state: unknown }).state)} block ${await pub.getBlockNumber()}`);
assert.deepEqual(alerts, []); // its own cover: no alarm
step(`cover of ${(over / PRICE).toFixed(4)} $YTR queued: ${hf.list(trader)[0]!.notes.at(-1)?.text ?? ""}`);
await queue.tick(Date.now() + 3_600_000); // an hour on by the engine's clock, still not ready on chain
assert.equal((await bal(trader)) - before, 0);
await pub.request({ method: "evm_increaseTime" as never, params: [12 * 3_600 + 5] as never });
await pub.request({ method: "evm_mine" as never, params: [] as never });
const chainMs = async () => Number((await pub.getBlock()).timestamp) * 1000;
await queue.tick((await chainMs()) + 5_000); // the engine's clock, as on a live chain, a moment past the ready time
const got = (await bal(trader)) - before;
assert.ok(Math.abs(got - over / PRICE) < 1e-6, `paid ${got}, owed ${over / PRICE}`);
await hf.tick((await chainMs()) + 300_000);
await queue.tick((await chainMs()) + 400_000);
assert.equal((await bal(trader)) - before, got);
assert.equal(hf.list(trader)[0]!.state, "done");
step(`cover paid after the delay: ${got.toFixed(4)} $YTR ($${(got * PRICE).toFixed(2)}), and not again`);
// ── a cover queued with the engine's key by someone else raises the alarm ──
const GUARD_W = parseAbi(["function cover(address,uint256,bytes32) returns (uint256)"]);
await tx(KEYS.operator, deployment.guard, GUARD_W, "cover", [trader, parseEther("1"), refFor(pid)]);
await queue.tick((await chainMs()) + 500_000);
assert.ok(alerts.some((a: string) => a.startsWith("SECURITY")), `no alarm: ${alerts.join(" | ")}`);
step("a cover queued outside the engine raises the SECURITY alarm");

// ── the guard refuses a cover nobody bought ──
await assert.rejects(token.cover(trader, 1, "never-bought"), /NoPolicy|reverted/);
step("a cover nobody bought is refused by the guard");
// ── a cover asked for before the open goes to the account's next option, even one started at once ──
await hf.request(trader, local.book, { account }, Date.now());
await signPremium();
await tx(KEYS.operator, local.core, CORE, "fund", [account, 0, 1_000_000_000n]);
await tx(KEYS.operator, local.core, CORE, "setPx", [3, px, px]);
await pub.request({ method: "evm_increaseTime" as never, params: [700] as never }); // past the settle's late window
const args2 = { ...args, expiry: BigInt(Number((await pub.getBlock()).timestamp) + 14 * 86_400) };
const id2 = (await pub.simulateContract({ address: local.book, abi: BOOK, functionName: "open", args: [args2], account: trader })).result as bigint;
await tx(KEYS.trader, local.book, BOOK, "open", [args2]);
await process_();
await tx(KEYS.keeper, local.book, BOOK, "rebalance", [id2]); // a keeper starts it before the engine looks
await hf.tick(Date.now());
const e2 = hf.list(trader).find((x) => x.id === id2.toString())!;
assert.equal(e2.state, "charged");
step(`a cover asked for before the open went to option ${id2}, started by a keeper first; premium charged`);
console.log("ok");
