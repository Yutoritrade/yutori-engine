// $YUTORI end to end on a local chain: the real contracts, the real engine
// API, paper fills on live Hyperliquid prices.
//
//   cd contracts && npx hardhat node                                   (terminal 1)
//   cd contracts && npx hardhat run scripts/deploy.ts --network localhost
//   npm run token:e2e
//
// The keys below are Hardhat's public test accounts; they hold nothing anywhere else.

import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { createPublicClient, createWalletClient, defineChain, formatEther, http, parseAbi, parseEther, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { requestText } from "../src/engine/auth.js";
import { CoverQueue } from "../src/engine/coverQueue.js";
import { PaperExchange } from "../src/engine/exchange.js";
import { equity } from "../src/engine/position.js";
import { Runner } from "../src/engine/runner.js";
import { startServer } from "../src/engine/server.js";
import { Store } from "../src/engine/store.js";
import { TokenChain, type Deployment } from "../src/engine/token.js";
import { signGrant } from "../src/engine/grants.js";

const KEYS = {
  operator: "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
  trader: "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
  staker: "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a",
} as const satisfies Record<string, Hex>;

const RPC = "http://127.0.0.1:8545";
const PRICE = 0.5; // USD per token on this test chain
const PORT = 4198;
const base = `http://localhost:${PORT}`;
const deployment = JSON.parse(readFileSync("contracts/deployments/31337.json", "utf8")) as Deployment;

const chain = defineChain({ id: 31337, name: "local", nativeCurrency: { name: "ETH", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [RPC] } } });
const pub = createPublicClient({ chain, transport: http(RPC) });
const ERC20 = parseAbi([
  "function faucet(uint256)",
  "function approve(address,uint256) returns (bool)",
  "function balanceOf(address) view returns (uint256)",
  "function totalSupply() view returns (uint256)",
]);
const VAULT = parseAbi(["function stake(uint256) returns (uint256)", "function totalPremiums() view returns (uint256)"]);
const FUEL = parseAbi(["function deposit(uint256)"]);
const FLY = parseAbi(["function distribute(uint256,uint256,bytes32)"]);

async function tx(key: Hex, address: `0x${string}`, abi: readonly unknown[], functionName: string, args: readonly unknown[]) {
  const wallet = createWalletClient({ chain, transport: http(RPC), account: privateKeyToAccount(key) });
  const hash = await wallet.writeContract({ address, abi: abi as never, functionName: functionName as never, args: args as never });
  await pub.waitForTransactionReceipt({ hash });
}
const bal = async (who: Hex) => Number(formatEther(await pub.readContract({ address: deployment.token, abi: ERC20, functionName: "balanceOf", args: [privateKeyToAccount(who).address] })));
const supply = async () => Number(formatEther(await pub.readContract({ address: deployment.token, abi: ERC20, functionName: "totalSupply" })));

// ── engine, in process ──
const DATA = "data/engine-token-e2e.json";
await rm(DATA, { force: true });
const token = new TokenChain(deployment, KEYS.operator, PRICE, RPC);
const store = new Store(DATA, randomBytes(32));
const exchange = new PaperExchange();
const runner = new Runner(exchange, store, { tickMs: 60 * 60_000, log: () => {}, token });
const server = startServer({
  port: PORT,
  origin: "*",
  store,
  runner,
  exchange,
  token,
  limits: {
    coins: new Set(["HYPE", "ETH", "NVDA"]),
    minBudget: 10,
    maxBudget: 500,
    maxDays: 30,
    maxOpenPerUser: 5,
    allowedUsers: null,
    pauseFile: "data/PAUSE-token-e2e",
  },
});
// The guard's queue, as main.ts wires it: started with the engine, so it sees every cover queued after.
const alerts: string[] = [];
const queue = new CoverQueue({
  token: () => token,
  owns: (ev) => runner.ownsCover(ev),
  settled: (ev, now) => void runner.coverSettled(ev, now),
  known: () => runner.queuedCovers(),
  alert: (t) => alerts.push(t),
  log: () => {},
});
await queue.tick(Date.now());
const rpc = (method: string, params: unknown[] = []) => pub.request({ method: method as never, params: params as never });
const chainMs = async () => Number((await pub.getBlock()).timestamp) * 1000;

const trader = privateKeyToAccount(KEYS.trader);
let lastNonce = 0;
async function call(path: string, action: string, payload: unknown) {
  const nonce = (lastNonce = Math.max(Date.now(), lastNonce + 1));
  const signature = await trader.signMessage({ message: requestText(action, trader.address, payload, nonce) });
  const res = await fetch(base + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ user: trader.address, payload, nonce, signature }) });
  return { status: res.status, body: (await res.json()) as { data?: any; error?: string } };
}
// The engine keeps an account read 10 s and the chain totals 30 s. A check that follows a chain
// write waits that out (`fresh`), as a trader's next look at the page would.
const readAt = { account: 0, treasury: 0 };
const fresh = async (what: keyof typeof readAt) => {
  const left = readAt[what] + (what === "account" ? 10_000 : 30_000) + 500 - Date.now();
  if (left > 0) await new Promise((r) => setTimeout(r, left));
};
const account = async () => {
  const data = ((await (await fetch(`${base}/account?user=${trader.address}`)).json()) as { data: any }).data;
  readAt.account = Date.now();
  return data;
};
const treasury = async () => {
  const data = ((await (await fetch(`${base}/treasury`)).json()) as { data: any }).data;
  readAt.treasury = Date.now();
  return data;
};
/**
 * An open as the site sends it: the engine quotes the fuel grant for the draft, the trader signs
 * exactly that and it rides along. A draft the engine will not quote (a refused market) goes bare.
 */
async function open(draft: Record<string, string | number | boolean>) {
  const q = new URLSearchParams({ user: trader.address });
  for (const [k, v] of Object.entries(draft)) q.set(k, v === true ? "1" : String(v));
  const quote = ((await (await fetch(`${base}/onchain/grant-quote?${q}`)).json()) as { data?: { premium: string; burn: string; deadline: string } }).data;
  // The local node's clock runs ahead of ours (each run moves it on a day and a half, and it keeps
  // running between runs): the deadline moves out by that lead, so the tank, on the chain's clock, takes it.
  const lead = Math.max(0, Math.ceil(((await chainMs()) - Date.now()) / 1000));
  const grant = quote ? await signGrant(trader, deployment.fuel, { premium: BigInt(quote.premium), burn: BigInt(quote.burn) }, Number(quote.deadline) + lead) : undefined;
  return call("/positions", "open", grant ? { ...draft, grant } : draft);
}

const results: [string, boolean, string][] = [];
const check = (name: string, ok: boolean, detail = "") => results.push([name, ok, detail]);

try {
  // Tokens for the trader and a staker.
  await tx(KEYS.trader, deployment.token, ERC20, "faucet", [parseEther("10000")]);
  await tx(KEYS.staker, deployment.token, ERC20, "faucet", [parseEther("50000")]);
  await tx(KEYS.staker, deployment.token, ERC20, "approve", [deployment.vault, parseEther("50000")]);
  await tx(KEYS.staker, deployment.vault, VAULT, "stake", [parseEther("50000")]);

  const hype = { symbol: "HYPE", side: "call", moneyness: 1, days: 2, budget: 100, margin: "isolated", leverage: 3, hardFloor: true };
  const noFuel = await open(hype);
  check("no fuel, no engine", noFuel.status === 402, noFuel.body.error);

  await tx(KEYS.trader, deployment.token, ERC20, "approve", [deployment.fuel, parseEther("2000")]);
  await tx(KEYS.trader, deployment.fuel, FUEL, "deposit", [parseEther("2000")]);
  const acct = await account();
  check("fuel shows on the account", Math.abs(acct.fuel - 2000) < 1e-6, `tier ${acct.tier.name}, fuel ${acct.fuel}`);

  // Every market is open to everyone: stocks need no stake (a stake buys better terms, below).
  const stocks = await open({ ...hype, symbol: "NVDA", hardFloor: false });
  const stocksClosed = stocks.body.data ? await call("/positions/close", "close", { id: stocks.body.data.id }) : null;
  check("stocks open without a stake", stocks.status === 200 && stocksClosed?.body.data?.status !== "open", stocks.body.error ?? `${stocks.body.data?.symbol} vol ${(stocks.body.data?.vol * 100).toFixed(1)}%, tier ${stocks.body.data?.tier}`);
  const big = await open({ ...hype, symbol: "NVDA", hardFloor: false, budget: 1000 });
  check("the open tier keeps the base size limit", big.status === 400 && /budget/.test(big.body.error ?? ""), big.body.error);

  const premiumsBefore = Number(formatEther(await pub.readContract({ address: deployment.vault, abi: VAULT, functionName: "totalPremiums" })));
  const opened = await open(hype);
  const pos = opened.body.data;
  const premiumsAfter = Number(formatEther(await pub.readContract({ address: deployment.vault, abi: VAULT, functionName: "totalPremiums" })));
  check("Hard Floor position opened", opened.status === 200 && pos?.hardFloor === true, opened.body.error ?? `${pos?.units?.toFixed(3)} units, held ${pos?.held?.toFixed(3)}`);
  check("premium went to the staking pool", Math.abs(premiumsAfter - premiumsBefore - 100 * 0.02 / PRICE) < 1e-6, `${(premiumsAfter - premiumsBefore).toFixed(4)} tokens`);

  // Two hours of engine work: fuel is burned on the next tick.
  const live = store.positions((p) => p.id === pos.id)[0]!;
  live.fuelPaidUntil = Date.now() - 2 * 3_600_000 - 1000;
  const supplyBefore = await supply();
  await runner.tick();
  const burned = supplyBefore - (await supply());
  const expected = (live.units * live.entryMark * 0.0002 * 2) / 24 / PRICE;
  check("fuel burned for the engine's hours", Math.abs(burned - expected) < 1e-6 && Math.abs((live.fuelBurned ?? 0) - expected) < 1e-6, `${burned.toFixed(5)} tokens burned (expected ${expected.toFixed(5)})`);

  // A gap: the replica closes $7 past its floor; the pool pays the $7 back.
  const mark = live.lastMark;
  live.cash -= equity(live, mark) + live.budget + 7;
  const traderBefore = await bal(KEYS.trader);
  await runner.close(live);
  // The guard queues the cover for 12 hours; then the engine's queue pays it out.
  const queuedAt = (await bal(KEYS.trader)) - traderBefore;
  await queue.tick(Date.now());
  await rpc("evm_increaseTime", [12 * 3_600 + 5]);
  await rpc("evm_mine");
  await queue.tick((await chainMs()) + 5_000); // the engine's clock, as on a live chain, a moment past the ready time
  const paid = (await bal(KEYS.trader)) - traderBefore;
  check("Hard Floor cover queued, then paid out after 12 h", queuedAt === 0 && queue.list().length === 0 && alerts.length === 0, `${queuedAt.toFixed(4)} tokens at the close, ${queue.list().length} still waiting${alerts.length ? `; ${alerts.join(" | ")}` : ""}`);
  // Closed, the result no longer depends on the mark: the actual overshoot is what the pool owes,
  // but never past where the close began (the close's own fill costs stay the trader's).
  const over = -equity(live, mark) - live.budget;
  const atStart = -(live.closeEquity ?? Number.NEGATIVE_INFINITY) - live.budget;
  const owed = Math.min(over, atStart);
  check(
    "Hard Floor cover paid the actual overshoot",
    owed > 0 && Math.abs(paid - owed / PRICE) < 1e-6 && Math.abs((live.covered ?? 0) - owed / PRICE) < 1e-6,
    `loss went $${over.toFixed(2)} past the floor ($${atStart.toFixed(2)} when the close began); pool paid ${paid.toFixed(4)} tokens = $${(paid * PRICE).toFixed(2)}`,
  );

  // Staking 300 tokens ($150) makes the trader "core" (from $100): a lower vol cushion and 5x the size limit.
  await tx(KEYS.trader, deployment.token, ERC20, "approve", [deployment.vault, parseEther("300")]);
  await tx(KEYS.trader, deployment.vault, VAULT, "stake", [parseEther("300")]);
  await fresh("account");
  const staked = await account();
  check("stake raises the tier", staked.tier.name === "core" && staked.tier.budgetMultiplier === 5, `${staked.staked.toFixed(2)} staked = $${staked.stakeUsd.toFixed(2)}, tier ${staked.tier.name}`);
  const nvda = await open({ ...hype, symbol: "NVDA", hardFloor: false, budget: 1000 });
  check("a staker opens past the base size limit", nvda.status === 200 && nvda.body.data?.tier === "core", nvda.body.error ?? `${nvda.body.data?.symbol} $${nvda.body.data?.budget}, vol ${(nvda.body.data?.vol * 100).toFixed(1)}%`);
  if (nvda.body.data) await call("/positions/close", "close", { id: nvda.body.data.id });

  // The flywheel: fees bought 400 tokens; half burned, half to the pool.
  const s0 = await supply();
  await tx(KEYS.operator, deployment.token, ERC20, "faucet", [parseEther("400")]);
  await tx(KEYS.operator, deployment.token, ERC20, "approve", [deployment.flywheel, parseEther("400")]);
  await tx(KEYS.operator, deployment.flywheel, FLY, "distribute", [parseEther("400"), 200_000_000n, `0x${"ab".repeat(32)}`]);
  const t = await treasury();
  check("flywheel round on the record", t.chain?.flywheel?.rounds === 1 && Math.abs(t.chain.flywheel.burned - 200) < 1e-9 && Math.abs((await supply()) - (s0 + 400 - 200)) < 1e-6, `burned ${t.chain?.flywheel?.burned}, to pool ${t.chain?.flywheel?.toPool}, $${t.chain?.flywheel?.usdcSpent} USDC`);
  check("treasury reports engine fees and chain totals", typeof t.protocolFeesUsd === "number" && t.chain?.pool?.covered > 0 && t.chain?.fuelBurned > 0, `pool ${t.chain?.pool?.assets?.toFixed(2)} tokens, covered ${t.chain?.pool?.covered?.toFixed(2)}, fuel burned ${t.chain?.fuelBurned?.toFixed(5)}`);

  // Creator fees: HYPE sent straight to the vault is split among stakers.
  const opWallet = createWalletClient({ chain, transport: http(RPC), account: privateKeyToAccount(KEYS.operator) });
  const r0 = (t.chain?.rewardsHype?.total ?? 0) as number;
  await pub.waitForTransactionReceipt({ hash: await opWallet.sendTransaction({ to: deployment.vault, value: parseEther("1") }) });
  await fresh("treasury");
  const t2 = await treasury();
  await fresh("account");
  const mine = await account();
  check("creator fees reach stakers in HYPE", Math.abs(t2.chain?.rewardsHype?.total - r0 - 1) < 1e-9 && mine.rewardsHype > 0, `pool got 1 HYPE, this staker can claim ${mine.rewardsHype?.toFixed(4)}`);

  // Unstake: the account shows the pending exit and when it unlocks.
  const VX = parseAbi(["function sharesOf(address) view returns (uint256)", "function requestExit(uint256)"]);
  const myShares = await pub.readContract({ address: deployment.vault, abi: VX, functionName: "sharesOf", args: [trader.address] });
  await tx(KEYS.trader, deployment.vault, VX, "requestExit", [myShares / 2n]);
  await fresh("account");
  const ex = (await account()).exit as { tokens: number; readyAt: number } | null;
  // By the chain's clock, which the cover's 12-hour wait moved on.
  const days = ex ? (ex.readyAt - (await chainMs())) / 86_400_000 : 0;
  check("unstake shows on the account with its 7-day unlock", !!ex && ex.tokens > 0 && days > 6.9 && days <= 7.01, ex ? `${ex.tokens.toFixed(2)} tokens, ready in ${days.toFixed(2)} days` : "no exit");

  // Creator-fee reserve: streams to stakers; the owner can take back only what has not streamed.
  if (deployment.stream) {
    const S = parseAbi(["function fund() payable", "function pull(uint256,address) returns (uint256)", "function reserve() view returns (uint256)"]);
    const owner = createWalletClient({ chain, transport: http(RPC), account: privateKeyToAccount(KEYS.operator) });
    await pub.waitForTransactionReceipt({ hash: await owner.writeContract({ address: deployment.stream, abi: S, functionName: "fund", value: parseEther("7") }) });
    await fresh("account");
    const before = (await account()).rewardsHype as number;
    await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "evm_increaseTime", params: [86_400] }) });
    await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "evm_mine", params: [] }) });
    const dripped = await token.drip();
    await fresh("account");
    const after = (await account()).rewardsHype as number;
    await fresh("treasury");
    const info = (await treasury()).chain?.stream;
    check("reserve streams a day's HYPE to stakers", !!dripped && Math.abs(dripped.amount - 1) < 0.01 && after > before && Math.abs(info?.perDay - 1) < 0.01, `streamed ${dripped?.amount.toFixed(4)} HYPE, ${info?.reserve?.toFixed(4)} left at ${info?.perDay?.toFixed(4)}/day`);
    await pub.waitForTransactionReceipt({ hash: await owner.writeContract({ address: deployment.stream, abi: S, functionName: "pull", args: [parseEther("1000"), owner.account.address] }) });
    const left = await pub.readContract({ address: deployment.stream, abi: S, functionName: "reserve" });
    const afterPull = (await account()).rewardsHype as number;
    check("owner takes back the unstreamed rest; stakers keep theirs", left === 0n && afterPull >= after, `reserve ${formatEther(left)}, staker still has ${afterPull.toFixed(4)} HYPE to claim`);
  }
} catch (e) {
  check("no unexpected error", false, (e as Error).message.split("\n")[0]!);
} finally {
  runner.stop();
  server.close();
}

for (const [name, ok, detail] of results) console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
if (results.some(([, ok]) => !ok)) process.exitCode = 1;
