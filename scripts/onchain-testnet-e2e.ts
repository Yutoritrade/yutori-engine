// The whole on-chain path live, across both testnets: an option on the core (HyperEVM testnet) and
// its fuel and Hard Floor on the pool (Elysium testnet), driven by the engine's own services
// (OnchainFuel, OnchainHardFloor, OnchainKeeper, TokenChain). Checks every balance on both chains.
//
//   ELYSIUM_KEY_FILE=… USER_KEY_FILE=… KEEPER_KEY_FILE=… BOOK=0x… ACCOUNT=0x… PRICING=0x… HEDGE=0x… [MARKET=2] \
//     npx tsx scripts/onchain-testnet-e2e.ts
//
// Keys are read from files and never printed. Testnet only.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createPublicClient, createWalletClient, defineChain, formatEther, http, parseAbi, parseEther, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { hyperEvmKeeper, OnchainKeeper } from "../src/engine/keeper.js";
import { hyperEvmReader, OnchainHardFloor, positionIdFor, STATUS } from "../src/engine/onchain.js";
import { OnchainFuel, termFuel } from "../src/engine/onchainFuel.js";
import { refFor, TokenChain, type Deployment } from "../src/engine/token.js";
import { checkGrant, GRANT_HEADROOM, GrantStore, signGrant } from "../src/engine/grants.js";
import { premiumTokens } from "../src/engine/tokenomics.js";

const key = (f: string) => readFileSync(process.env[f]!, "utf8").trim() as Hex;
const deployment = JSON.parse(readFileSync("contracts/deployments/99801.json", "utf8")) as Deployment & { guard: `0x${string}` };
const BOOK = process.env.BOOK as `0x${string}`;
const ACCOUNT = process.env.ACCOUNT as `0x${string}`;
const MARKET = Number(process.env.MARKET ?? 2);
const PRICE = 0.5;
const log = (s: string) => console.log(`${new Date().toISOString().slice(11, 19)} ${s}`);

// ── Elysium testnet: the pool ──
const ely = defineChain({ id: 99801, name: "elysium-testnet", nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 }, rpcUrls: { default: { http: ["https://testnet-rpc.elysium.kinetiq.xyz"] } } });
const elyPub = createPublicClient({ chain: ely, transport: http() });
const op = privateKeyToAccount(key("ELYSIUM_KEY_FILE"));
const elyWal = createWalletClient({ chain: ely, transport: http(), account: op });
const ERC20 = parseAbi(["function faucet(uint256)", "function approve(address,uint256) returns (bool)", "function balanceOf(address) view returns (uint256)", "function totalSupply() view returns (uint256)"]);
const VAULT = parseAbi(["function stake(uint256) returns (uint256)", "function totalPremiums() view returns (uint256)", "function totalAssets() view returns (uint256)"]);
const FUEL = parseAbi([
  "function depositFor(address,uint256)",
  "function fuelOf(address) view returns (uint256)",
  "function lockedOf(address) view returns (uint256)",
  "function reserves(bytes32) view returns (address user, uint64 until, uint128 amount)",
  "function policyOf(bytes32) view returns (address,uint256)",
  "function totalBurned() view returns (uint256)",
]);
const elyTx = async (address: `0x${string}`, abi: readonly unknown[], functionName: string, args: readonly unknown[]) => {
  const hash = await elyWal.writeContract({ address, abi: abi as never, functionName: functionName as never, args: args as never });
  const r = await elyPub.waitForTransactionReceipt({ hash });
  assert.equal(r.status, "success", `${functionName} reverted`);
};
const elyRead = <T>(address: `0x${string}`, abi: readonly unknown[], functionName: string, args: readonly unknown[] = []) =>
  elyPub.readContract({ address, abi: abi as never, functionName: functionName as never, args: args as never }) as Promise<T>;
const tok = (x: bigint) => Number(formatEther(x));

// ── HyperEVM testnet: the core ──
const hev = defineChain({ id: 998, name: "hyperevm-testnet", nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 }, rpcUrls: { default: { http: ["https://rpc.hyperliquid-testnet.xyz/evm"] } } });
const hevPub = createPublicClient({ chain: hev, transport: http() });
const user = privateKeyToAccount(key("USER_KEY_FILE"));
const userWal = createWalletClient({ chain: hev, transport: http(), account: user });
const BOOK_ABI = JSON.parse(readFileSync("contracts/artifacts/contracts/onchain/YutoriBook.sol/YutoriBook.json", "utf8")).abi;
const PRICING_ABI = parseAbi(["function quote(uint32,bool,uint256,uint64,uint256,uint256) view returns (uint256,uint256,uint256)"]);
const bookRead = <T>(functionName: string, args: readonly unknown[] = []) => hevPub.readContract({ address: BOOK, abi: BOOK_ABI, functionName, args }) as Promise<T>;
const hlTotal = async (who: string) => {
  const post = (b: unknown) => fetch("https://api.hyperliquid-testnet.xyz/info", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(b) }).then((r) => r.json());
  const [p, s] = await Promise.all([post({ type: "clearinghouseState", user: who }), post({ type: "spotClearinghouseState", user: who })]);
  return Number(p.marginSummary?.accountValue ?? 0) + Number(s.balances?.find((b: { coin: string }) => b.coin === "USDC")?.total ?? 0);
};

// ── 1. the pool: a staker, and the trader's fuel ──
if ((await elyRead<bigint>(deployment.vault, VAULT, "totalAssets")) < parseEther("10000")) {
  await elyTx(deployment.token, ERC20, "faucet", [parseEther("10000")]);
  await elyTx(deployment.token, ERC20, "approve", [deployment.vault, parseEther("10000")]);
  await elyTx(deployment.vault, VAULT, "stake", [parseEther("10000")]);
}
if ((await elyRead<bigint>(deployment.fuel, FUEL, "fuelOf", [user.address])) < parseEther("300")) {
  await elyTx(deployment.token, ERC20, "faucet", [parseEther("500")]);
  await elyTx(deployment.token, ERC20, "approve", [deployment.fuel, parseEther("500")]);
  await elyTx(deployment.fuel, FUEL, "depositFor", [user.address, parseEther("500")]);
}
const fuel0 = tok(await elyRead<bigint>(deployment.fuel, FUEL, "fuelOf", [user.address]));
const premiums0 = tok(await elyRead<bigint>(deployment.vault, VAULT, "totalPremiums"));
const burned0 = tok(await elyRead<bigint>(deployment.fuel, FUEL, "totalBurned"));
log(`pool staked; trader fuel ${fuel0} $YTR`);

// ── 2. the engine's services, its real code ──
const token = new TokenChain(deployment, key("ELYSIUM_KEY_FILE"), PRICE, "https://testnet-rpc.elysium.kinetiq.xyz");
const reader = hyperEvmReader(998);
// The trader's signed fuel grants, as the engine keeps them from POST /onchain/grant.
const grants = new GrantStore();
const fuel = new OnchainFuel({ chainId: 998, books: [BOOK], reader, token: () => token, grants, log: (l) => log(`  ${l}`) });
const hf = new OnchainHardFloor({ chainId: 998, books: [BOOK], reader, token: () => token, grants, log: (l) => log(`  ${l}`) });
const keeper = new OnchainKeeper({ books: [BOOK], pricing: [], chain: hyperEvmKeeper(998, key("KEEPER_KEY_FILE")), fueled: (b, id) => fuel.isFueled(b, id), log: (l) => /start|rebalance|observe|close|sweep|failed/.test(l) && log(`  ${l.replace(/^\[keeper [^\]]+\] /, "")}`) });
const pass = async () => {
  await fuel.tick(Date.now()); // Elysium steps, as inside the engine's lock: fuel first, then Hard Floor
  await hf.tick(Date.now());
  await keeper.tick();
};

// ── 3. the trader asks for cover on the account's next option, then opens it ──
await hf.request(user.address, BOOK, { account: ACCOUNT }, Date.now());
const now = BigInt((await hevPub.getBlock()).timestamp);
const expiry = now + 60n * 86_400n;
const m = await bookRead<{ readId: number; szDecimals: number }>("market", [BigInt(MARKET)]);
const [, , oracleRaw] = await bookRead<[bigint, bigint, bigint]>("readOf", [ACCOUNT, m.readId]);
const px = (oracleRaw * 10n ** 18n) / 10n ** BigInt(6 - m.szDecimals);
const [, units] = (await hevPub.readContract({ address: process.env.PRICING as `0x${string}`, abi: PRICING_ABI, functionName: "quote", args: [MARKET, true, 10n ** 18n, expiry, 20_000_000n, px] })) as [bigint, bigint, bigint];
const args = { account: ACCOUNT, marketId: MARKET, isCall: true, moneyness: 10n ** 18n, expiry, budget: 20_000_000n, pricing: process.env.PRICING, hedge: process.env.HEDGE, needCover: true, minUnits: (units * 99n) / 100n };
const { result: id } = (await hevPub.simulateContract({ address: BOOK, abi: BOOK_ABI, functionName: "open", args: [args], account: user })) as { result: bigint };
const h = await userWal.writeContract({ address: BOOK, abi: BOOK_ABI, functionName: "open", args: [args] });
assert.equal((await hevPub.waitForTransactionReceipt({ hash: h })).status, "success");
const deposit0 = await hlTotal(ACCOUNT);
log(`option ${id} opened: 60-day ETH call, $20 budget, cover asked for before the open`);
const pid = positionIdFor(998, BOOK, id);
// The trader signs the fuel grant the site has them sign: the engine's own figures plus headroom,
// checked and kept as the route does.
const grant = await signGrant(user, deployment.fuel, { premium: premiumTokens(20, PRICE) * GRANT_HEADROOM, reserve: termFuel(units, px, Number(expiry - now), PRICE) * GRANT_HEADROOM }, Number(expiry));
grants.add({ ...grant, ...(await checkGrant(grant, deployment.fuel, Date.now())) }, deployment.fuel, Date.now());
log("fuel grant signed for the premium and the term's fuel");

// ── 4. the engine sets the fuel aside, the keeper starts it, the premium is charged ──
for (let i = 0; i < 30; i++) {
  await pass();
  const o = await bookRead<{ status: number }>("option", [id]);
  const cover = hf.list(user.address).find((e) => e.id === id.toString());
  if (o.status === STATUS.Active && cover?.state === "charged") break;
  await new Promise((r) => setTimeout(r, 10_000));
}
const o1 = await bookRead<{ status: number; units: bigint; strike: bigint; expiry: bigint }>("option", [id]);
assert.equal(o1.status, STATUS.Active, "the keeper started it");
const [resUser, , resLeft] = await elyRead<[string, bigint, bigint]>(deployment.fuel, FUEL, "reserves", [refFor(pid)]);
assert.equal(resUser.toLowerCase(), user.address.toLowerCase());
const want = termFuel(o1.units, o1.strike, Number(o1.expiry) - Math.floor(Date.now() / 1000), PRICE);
assert.ok(Math.abs(tok(resLeft) / want - 1) < 0.01, `reserve ${tok(resLeft)} vs ${want}`);
const [polUser, polMax] = await elyRead<[string, bigint]>(deployment.fuel, FUEL, "policyOf", [refFor(pid)]);
assert.equal(polUser.toLowerCase(), user.address.toLowerCase());
const premium = tok(await elyRead<bigint>(deployment.vault, VAULT, "totalPremiums")) - premiums0;
assert.ok(Math.abs(premium - 0.8) < 1e-9, `premium ${premium}`); // 2% of $20 at $0.50
assert.equal(tok(polMax), premium * 100);
log(`started by the keeper; ${tok(resLeft).toFixed(4)} $YTR fuel set aside for the term, premium ${premium} $YTR, policy up to ${tok(polMax)} $YTR`);
assert.ok(tok(await elyRead<bigint>(deployment.fuel, FUEL, "lockedOf", [user.address])) > 0, "the reserve is locked");

// ── 5. the trader closes early; the keeper finishes; the fuel used is burned, the rest freed ──
const c = await userWal.writeContract({ address: BOOK, abi: BOOK_ABI, functionName: "close", args: [id], gas: 1_500_000n });
assert.equal((await hevPub.waitForTransactionReceipt({ hash: c })).status, "success");
log("closed early by the trader");
for (let i = 0; i < 40; i++) {
  await pass();
  const o = await bookRead<{ status: number }>("option", [id]);
  const f = fuel.list(user.address).find((e) => e.id === id.toString());
  if (o.status === STATUS.Closed && f?.state === "done" && hf.list(user.address).find((e) => e.id === id.toString())?.state === "done") break;
  await new Promise((r) => setTimeout(r, 10_000));
}
const o2 = await bookRead<{ status: number; result: bigint; deposit: bigint; overshoot: bigint }>("option", [id]);
assert.equal(o2.status, STATUS.Closed);
const hl = await hlTotal(ACCOUNT);
log(`settled: result ${Number(o2.result) / 1e6}, Hyperliquid says ${(hl - Number(o2.deposit) / 1e6).toFixed(6)}, overshoot ${o2.overshoot}`);
assert.ok(Math.abs(Number(o2.result) / 1e6 - (hl - Number(o2.deposit) / 1e6)) < 1e-6);
const burned = tok(await elyRead<bigint>(deployment.fuel, FUEL, "totalBurned")) - burned0;
const locked = tok(await elyRead<bigint>(deployment.fuel, FUEL, "lockedOf", [user.address]));
const fuel1 = tok(await elyRead<bigint>(deployment.fuel, FUEL, "fuelOf", [user.address]));
assert.equal(locked, 0, "the rest of the reserve is freed");
assert.ok(Math.abs(fuel0 - fuel1 - burned - premium) < 1e-9, "fuel moved only as burn and premium");
log(`fuel: ${burned.toFixed(6)} $YTR burned for the minutes it ran, the rest freed; trader fuel ${fuel0} → ${fuel1.toFixed(6)}`);
log(`cover: ${hf.list(user.address).find((e) => e.id === id.toString())?.notes.at(-1)?.text}`);
void deposit0;
console.log("ok");
