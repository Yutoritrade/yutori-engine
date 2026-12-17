// The engine's side of $YTR on Elysium: read a trader's stake and fuel,
// burn fuel, move Hard Floor premiums to the pool, pay covers. Signed by the
// engine's operator wallet, which the vault and the fuel tank accept as their
// `engine` and which can do nothing else with anyone's tokens.

import { readFileSync } from "node:fs";
import { noteSent } from "./sent.js";
import { serial } from "./signer.js";
import { isGrantUsed, type Allowance, type Authorization, type UsdcConversion } from "./grants.js";
import { createPublicClient, createWalletClient, decodeEventLog, defineChain, encodeAbiParameters, encodeFunctionData, formatEther, keccak256, parseAbi, parseEther, toHex, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";

import { signVoucher } from "./rewards-voucher.js";
import { rpcHttp } from "./rpc.js";

const VAULT_ABI = parseAbi([
  "function stakedOf(address) view returns (uint256)",
  "function totalAssets() view returns (uint256)",
  "function totalPremiums() view returns (uint256)",
  "function totalCovered() view returns (uint256)",
  "function pendingRewards(address) view returns (uint256)",
  "function exits(address) view returns (uint256 shares, uint64 readyAt)",
  "function convertToAssets(uint256) view returns (uint256)",
  "function totalRewards() view returns (uint256)",
  "function totalClaimed() view returns (uint256)",
  "function cover(address to, uint256 assets, bytes32 ref) returns (uint256)",
]);
/** Fuel bought with USDC (YutoriUsdcFuel): converts a trader's USDC on their own signed grant. */
const USDC_FUEL_ABI = parseAbi([
  "struct Authorization { address user; uint256 premium; uint256 reserve; uint256 burn; uint64 deadline; bytes32 salt; }",
  "function convert(Authorization a, bytes signature, uint256 usdcIn, uint256 minYtr, bytes32 inner) returns (uint256)",
  "function usdcOf(address) view returns (uint256)",
  "error Used()",
  "error Expired()",
  "error BadSignature()",
  "error BadSalt()",
  "error NotEnough()",
  "error Short(uint256 got, uint256 min)",
]);

/** The cover guard (YutoriCoverGuard): the vault's engine when the owner puts a daily cover limit in front of it. */
const GUARD_ABI = parseAbi([
  "function cover(address to, uint256 assets, bytes32 ref) returns (uint256)",
  "function vault() view returns (address)",
  "function engine() view returns (address)",
  "function policies() view returns (address)",
  "function coveredOf(bytes32) view returns (uint256)",
  "function execute(uint256 id) returns (uint256)",
  "event CoverQueued(uint256 indexed id, address indexed to, uint256 amount, bytes32 indexed ref, uint256 readyAt)",
  "event CoverPaid(uint256 indexed id, address indexed to, uint256 paid, bytes32 indexed ref)",
  "event CoverDropped(uint256 indexed id, bytes32 indexed ref, uint256 amount)",
  "error NoPolicy()",
  "error NotReady()",
  "error Gone()",
]);
/** What the guard's queue did, as the engine reads it from its logs (amounts in tokens, readyAt in ms). */
export type GuardEvent =
  | { kind: "queued"; id: string; ref: Hex; to: `0x${string}`; amount: number; readyAt: number; tx: `0x${string}` }
  | { kind: "paid"; id: string; ref: Hex; amount: number; tx: `0x${string}` }
  | { kind: "dropped"; id: string; ref: Hex; amount: number; tx: `0x${string}` };

/** The guard's queue events in a receipt or a log range. */
function guardEvents(logs: readonly { address: string; data: Hex; topics: readonly Hex[]; transactionHash: Hex | null }[], guard: string): GuardEvent[] {
  const out: GuardEvent[] = [];
  for (const log of logs) {
    if (log.address.toLowerCase() !== guard.toLowerCase()) continue;
    try {
      const ev = decodeEventLog({ abi: GUARD_ABI, data: log.data, topics: log.topics as [Hex, ...Hex[]] });
      const tx = (log.transactionHash ?? "0x") as `0x${string}`;
      if (ev.eventName === "CoverQueued") out.push({ kind: "queued", id: ev.args.id.toString(), ref: ev.args.ref, to: ev.args.to, amount: fromWei(ev.args.amount), readyAt: Number(ev.args.readyAt) * 1000, tx });
      else if (ev.eventName === "CoverPaid") out.push({ kind: "paid", id: ev.args.id.toString(), ref: ev.args.ref, amount: fromWei(ev.args.paid), tx });
      else if (ev.eventName === "CoverDropped") out.push({ kind: "dropped", id: ev.args.id.toString(), ref: ev.args.ref, amount: fromWei(ev.args.amount), tx });
    } catch {
      /* another event */
    }
  }
  return out;
}
const ENGINE_OF = parseAbi(["function engine() view returns (address)"]);
const COVERED_EVENT = parseAbi(["event Covered(address indexed to, uint256 requested, uint256 paid, bytes32 indexed ref)"]);

const FUEL_ABI = parseAbi([
  "function fuelOf(address) view returns (uint256)",
  "function totalBurned() view returns (uint256)",
  "function burnFuel(address user, uint256 amount, bytes32 ref)",
  "function payPremium(address user, uint256 amount, bytes32 ref)",
  "function policyOf(bytes32 ref) view returns (address user, uint256 maxCover)",
  "error PolicyExists()",
  "error NotEnoughFuel()",
  "function reserve(address user, uint256 amount, uint64 until, bytes32 ref)",
  "function burnReserved(bytes32 ref, uint256 amount) returns (uint256)",
  "function release(bytes32 ref)",
  "function reserves(bytes32) view returns (address user, uint64 until, uint128 amount)",
  "function lockedOf(address) view returns (uint256)",
  "error ReserveExists()",
  "error NoReserve()",
  // Traders' signed grants: the engine spends no more of anyone's fuel than they signed for.
  "struct Authorization { address user; uint256 premium; uint256 reserve; uint256 burn; uint64 deadline; bytes32 salt; }",
  "function authorize(Authorization a, bytes signature)",
  "function allowanceOf(address) view returns (uint256 premium, uint256 reserve, uint256 burn)",
  "function authorizationDigest(Authorization a) view returns (bytes32)",
  "error NotAllowed()",
  "error Expired()",
  "error Used()",
  "error BadSignature()",
]);
const FLYWHEEL_ABI = parseAbi([
  "function rounds() view returns (uint256)",
  "function totalBought() view returns (uint256)",
  "function totalBurned() view returns (uint256)",
  "function totalToPool() view returns (uint256)",
  "function totalUsdcSpent() view returns (uint256)",
]);
const STREAM_ABI = parseAbi([
  "function drip() returns (uint256)",
  "function due() view returns (uint256)",
  "function reserve() view returns (uint256)",
  "function perDay() view returns (uint256)",
  "function endsAt() view returns (uint64)",
  "function owner() view returns (address)",
  "function totalFunded() view returns (uint256)",
  "function totalStreamed() view returns (uint256)",
  "function totalPulled() view returns (uint256)",
]);
const TOKEN_ABI = parseAbi(["function totalSupply() view returns (uint256)", "function symbol() view returns (string)"]);

export interface Deployment {
  chainId: number;
  token: `0x${string}`;
  vault: `0x${string}`;
  fuel: `0x${string}`;
  flywheel: `0x${string}`;
  /** Creator-fee reserve that streams HYPE to stakers (older deployments have none). */
  stream?: `0x${string}`;
  /** The cover guard in front of the vault. Without it the vault's engine is taken as the guard. */
  guard?: `0x${string}`;
  /**
   * Fuel tanks of an earlier pool on this vault (after a switch). The engine never sends anything
   * to them; the site lets their traders take their fuel out or move it to `fuel`.
   */
  legacyFuel?: `0x${string}`[];
  testToken?: boolean;
}

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;

/**
 * Earlier fuel tanks as given in settings or a deployments file: one address, a list, or a
 * comma-separated string. Missing or empty: []. null when any entry is not an address.
 */
export function parseLegacyFuel(v: unknown): `0x${string}`[] | null {
  if (v === undefined || v === null || v === "") return [];
  const items = Array.isArray(v) ? v : typeof v === "string" ? v.split(",").map((s) => s.trim()).filter(Boolean) : null;
  if (!items) return null;
  const out: `0x${string}`[] = [];
  for (const a of items) {
    if (typeof a !== "string" || !ADDRESS.test(a)) return null;
    if (!out.some((x) => x.toLowerCase() === a.toLowerCase())) out.push(a as `0x${string}`);
  }
  return out;
}

/**
 * The contracts the engine uses, from a deployments file: deploy.ts writes them at the top,
 * deploy-switch.ts under `deployment`.
 */
export function deploymentFromJson(raw: unknown): Deployment {
  const top = (raw ?? {}) as Record<string, unknown>;
  const d = (top.deployment && typeof top.deployment === "object" && !top.vault ? top.deployment : top) as Record<string, unknown>;
  for (const k of ["token", "vault", "fuel", "flywheel"] as const) {
    if (typeof d[k] !== "string" || !ADDRESS.test(d[k] as string)) throw new Error(`the deployment has no ${k} address`);
  }
  for (const k of ["stream", "guard"] as const) {
    if (d[k] !== undefined && d[k] !== null && (typeof d[k] !== "string" || !ADDRESS.test(d[k] as string))) throw new Error(`the deployment's ${k} is not an address`);
  }
  const legacyFuel = parseLegacyFuel(d.legacyFuel);
  if (!legacyFuel) throw new Error("the deployment's legacyFuel must be one or more addresses");
  if (legacyFuel.some((a) => a.toLowerCase() === (d.fuel as string).toLowerCase())) throw new Error("legacyFuel lists the fuel tank in use");
  return {
    ...(d as unknown as Deployment),
    chainId: Number(d.chainId),
    stream: (d.stream as `0x${string}` | null | undefined) ?? undefined,
    guard: (d.guard as `0x${string}` | null | undefined) ?? undefined,
    legacyFuel,
  };
}

const RPC: Record<number, string> = {
  99901: "https://rpc.elysium.kinetiq.xyz",
  99801: "https://testnet-rpc.elysium.kinetiq.xyz",
  31337: "http://127.0.0.1:8545",
};

/** Elysium's logs are read up to this many blocks short of the newest (0.11 s each: about 11 s). */
const LOGS_BEHIND = 100n;

export const rpcFor = (chainId: number, override?: string) => override || RPC[chainId] || "";

const reader = (chainId: number, rpc: string) =>
  createPublicClient({
    chain: defineChain({ id: chainId, name: `elysium-${chainId}`, nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 }, rpcUrls: { default: { http: [rpc] } } }),
    transport: rpcHttp(rpc),
  });

const META_ABI = parseAbi([
  "function name() view returns (string)",
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)",
  "function totalSupply() view returns (uint256)",
]);
const LINK_ABI = parseAbi([
  "function token() view returns (address)",
  "function vault() view returns (address)",
  "function engine() view returns (address)",
  "function owner() view returns (address)",
  "function policies() view returns (address)",
]);

/** Contract code, following an EIP-1167 clone to its implementation (launchpad tokens are clones). */
async function codeOf(client: ReturnType<typeof reader>, address: `0x${string}`): Promise<string> {
  const code = (await client.getCode({ address })) ?? "0x";
  const clone = /^0x363d3d373d3d3d363d73([0-9a-f]{40})5af43d82803e903d91602b57fd5bf3$/i.exec(code);
  if (clone) return (await client.getCode({ address: `0x${clone[1]}` })) ?? "0x";
  return code;
}

/** What the admin page shows before a token is used: is it an 18-decimal ERC-20 that can burn? */
export async function inspectToken(address: `0x${string}`, chainId: number, rpc: string) {
  const c = reader(chainId, rpc);
  const code = await codeOf(c, address);
  if (code === "0x") return { ok: false as const, problems: ["no contract at this address on this chain"] };
  const read = <T>(fn: string) => c.readContract({ address, abi: META_ABI, functionName: fn as never }).then((v) => v as T).catch(() => null);
  const [name, symbol, decimals, supply] = await Promise.all([read<string>("name"), read<string>("symbol"), read<number>("decimals"), read<bigint>("totalSupply")]);
  const hasBurn = code.toLowerCase().includes("6342966c68"); // PUSH4 burn(uint256)
  const problems: string[] = [];
  if (symbol === null || supply === null) problems.push("not an ERC-20 (no symbol or totalSupply)");
  if (decimals !== null && Number(decimals) !== 18) problems.push(`decimals is ${decimals}, the contracts expect 18`);
  if (!hasBurn) problems.push("no burn(uint256): fuel and the flywheel burn tokens, so this token cannot be used");
  const pool = problems.length ? null : await findPool(address, chainId, rpc).catch(() => null);
  const market = pool
    ? await marketPriceUsd(pool, chainId, rpc)
        .then((priceUsd) => ({ poolId: pool.id, priceUsd, mcapUsd: supply === null ? null : priceUsd * fromWei(supply) }))
        .catch(() => null)
    : null;
  return {
    ok: problems.length === 0,
    problems,
    market,
    name,
    symbol,
    decimals: decimals === null ? null : Number(decimals),
    supply: supply === null ? null : fromWei(supply),
  };
}

/** Checks that a set of contracts belongs together and accepts `operator` as the engine. */
export async function verifyDeployment(d: Omit<Deployment, "testToken">, operator: `0x${string}`, rpc: string) {
  const c = reader(d.chainId, rpc);
  return checkDeployment(d, operator, (address, fn) =>
    c.readContract({ address, abi: LINK_ABI, functionName: fn as never }).then((v) => (v as string).toLowerCase()).catch(() => null),
  );
}

/**
 * verifyDeployment's checks over any reader (`read` gives an address-valued view, lowercased, or
 * null when the contract has no such function). The fuel tank and the cover guard must both
 * belong to the configured vault; earlier fuel tanks must be for the same token and are never the
 * one in use. `engineOk`: the fuel tank and the guard take `operator` as their engine, and the
 * vault pays covers through that guard (false before a switch's hand-over has run).
 */
export async function checkDeployment(
  d: Omit<Deployment, "testToken">,
  operator: `0x${string}`,
  read: (address: `0x${string}`, fn: string) => Promise<string | null>,
) {
  const eq = (a: string | null, b: string) => a === b.toLowerCase();
  const problems: string[] = [];
  const notes: string[] = [];
  const legacy = d.legacyFuel ?? [];
  const [vToken, fToken, fVault, wToken, wVault, vEngine, fEngine, sVault] = await Promise.all([
    read(d.vault, "token"),
    read(d.fuel, "token"),
    read(d.fuel, "vault"),
    read(d.flywheel, "token"),
    read(d.flywheel, "vault"),
    read(d.vault, "engine"),
    read(d.fuel, "engine"),
    d.stream ? read(d.stream, "vault") : Promise.resolve(null),
  ]);
  if (!eq(vToken, d.token)) problems.push("the vault is not for this token");
  if (!eq(fToken, d.token)) problems.push("the fuel tank is not for this token");
  if (!eq(fVault, d.vault)) problems.push("the fuel tank pays its premiums into another vault");
  if (!eq(wToken, d.token) || !eq(wVault, d.vault)) problems.push("the flywheel is not for this token and vault");
  if (d.stream && !eq(sVault, d.vault)) problems.push("the HYPE reserve is not for this vault");

  // The cover guard: the one named, or else whatever the vault's engine is (when it is not the operator).
  const guard = d.guard ?? (vEngine && !eq(vEngine, operator) ? (vEngine as `0x${string}`) : null);
  let guardOk = false;
  if (guard) {
    const [gVault, gEngine, gPolicies] = await Promise.all([read(guard, "vault"), read(guard, "engine"), read(guard, "policies")]);
    if (!eq(gVault, d.vault)) problems.push(d.guard ? "the cover guard is not for this vault" : `the vault's engine ${guard} is not a cover guard for this vault`);
    // An older guard has no policies(): it cannot be checked, and is taken as it is.
    else if (gPolicies !== null && !eq(gPolicies, d.fuel)) {
      if (d.guard) problems.push("the cover guard reads its policies from another fuel tank");
      else notes.push("the vault's cover guard reads its policies from another fuel tank: covers fail until the hand-over runs");
    } else guardOk = eq(gEngine, operator);
    if (d.guard && !eq(vEngine, d.guard)) notes.push(`the vault's engine is ${vEngine ?? "unknown"}, not this cover guard: covers wait for the hand-over`);
  }

  for (const l of legacy) {
    if (l.toLowerCase() === d.fuel.toLowerCase()) {
      problems.push("an earlier fuel tank is the fuel tank in use");
      continue;
    }
    if (!eq(await read(l, "token"), d.token)) problems.push(`the earlier fuel tank ${l} is not for this token`);
  }

  const engineOk = eq(fEngine, operator) && (guard ? guardOk && eq(vEngine, guard) : eq(vEngine, operator));
  return { ok: problems.length === 0, problems, notes, engineOk };
}

// ── market price ────────────────────────────────────────────────────────────
// Launchpad tokens on Elysium trade in a Uniswap v4 pool against native HYPE.
// The price is read from that pool (tokens per HYPE) and turned into USD with
// HYPE's price on Hyperliquid.

/** Uniswap v4 PoolManager per chain. */
const POOL_MANAGER: Record<number, `0x${string}`> = { 99901: "0xE2e105d3F7209A9DA11f83cCf3E7398a753823F1" };
const POOLS_SLOT = 6n; // PoolManager's `pools` mapping
const PM_ABI = parseAbi([
  "event Initialize(bytes32 indexed id, address indexed currency0, address indexed currency1, uint24 fee, int24 tickSpacing, address hooks, uint160 sqrtPriceX96, int24 tick)",
  "function extsload(bytes32) view returns (bytes32)",
]);
const NATIVE = "0x0000000000000000000000000000000000000000";

export interface PoolRef {
  poolManager: `0x${string}`;
  id: `0x${string}`;
}

const stateSlot = (id: `0x${string}`, offset = 0n) =>
  toHex(BigInt(keccak256(encodeAbiParameters([{ type: "bytes32" }, { type: "uint256" }], [id, POOLS_SLOT]))) + offset, { size: 32 });

/** The token's deepest v4 pool against native HYPE, or null when it has none. */
export async function findPool(token: `0x${string}`, chainId: number, rpc: string): Promise<PoolRef | null> {
  const pm = POOL_MANAGER[chainId];
  if (!pm) return null;
  const c = reader(chainId, rpc);
  const logs = await c.getLogs({ address: pm, event: PM_ABI[0], args: { currency0: NATIVE, currency1: token }, fromBlock: 0n, toBlock: "latest" });
  let best: { id: `0x${string}`; liq: bigint } | null = null;
  for (const l of logs) {
    const id = l.args.id!;
    const word = await c.readContract({ address: pm, abi: PM_ABI, functionName: "extsload", args: [stateSlot(id, 3n)] });
    const liq = BigInt(word) & ((1n << 128n) - 1n);
    if (!best || liq > best.liq) best = { id, liq };
  }
  return best && best.liq > 0n ? { poolManager: pm, id: best.id } : null;
}

/** Tokens per HYPE in the pool right now (both sides 18 decimals). */
export async function poolTokensPerHype(pool: PoolRef, chainId: number, rpc: string): Promise<number> {
  const word = await reader(chainId, rpc).readContract({ address: pool.poolManager, abi: PM_ABI, functionName: "extsload", args: [stateSlot(pool.id)] });
  const sqrtP = Number(BigInt(word) & ((1n << 160n) - 1n)) / 2 ** 96;
  if (!(sqrtP > 0)) throw new Error("pool has no price");
  return sqrtP * sqrtP;
}

export async function hypeUsd(): Promise<number> {
  const res = await fetch("https://api.hyperliquid.xyz/info", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ type: "allMids" }) });
  const mids = (await res.json()) as Record<string, string>;
  const px = Number(mids.HYPE);
  if (!(px > 0)) throw new Error("no HYPE price from Hyperliquid");
  return px;
}

export async function marketPriceUsd(pool: PoolRef, chainId: number, rpc: string): Promise<number> {
  const [perHype, hype] = await Promise.all([poolTokensPerHype(pool, chainId, rpc), hypeUsd()]);
  return hype / perHype;
}

/**
 * Keeps a TokenChain's price on the market: one reading a minute, and the
 * median of the last 15, so a single large trade cannot move a trader's tier,
 * fuel or premium by itself.
 */
export class MarketPrice {
  private readings: number[] = [];
  private timer: NodeJS.Timeout | null = null;
  lastError: string | null = null;
  lastAt = 0;

  constructor(
    private pool: PoolRef,
    private chainId: number,
    private rpc: string,
    private apply: (usd: number) => void,
    private everyMs = 60_000,
    private window = 15,
  ) {}

  async read() {
    try {
      const px = await marketPriceUsd(this.pool, this.chainId, this.rpc);
      this.readings = [...this.readings.slice(-(this.window - 1)), px];
      const sorted = [...this.readings].sort((a, b) => a - b);
      this.apply(sorted[Math.floor(sorted.length / 2)]!);
      this.lastError = null;
      this.lastAt = Date.now();
    } catch (e) {
      this.lastError = (e as Error).message.split("\n")[0]!;
    }
  }

  start() {
    void this.read();
    this.timer = setInterval(() => void this.read(), this.everyMs);
    this.timer.unref();
    return this;
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
  }

  get spot() {
    return this.readings.at(-1) ?? null;
  }
}

/** Token amounts travel as numbers with at most 9 decimals, then as wei on chain. */
const toWei = (tokens: number) => parseEther(tokens.toFixed(9));
const fromWei = (wei: bigint) => Number(formatEther(wei));
export const refFor = (positionId: string): Hex => keccak256(toHex(positionId));

export class TokenChain {
  private reader;
  private quick;
  private logs;
  private writer;
  private chain;

  constructor(
    readonly deployment: Deployment,
    operatorKey: Hex,
    /** USD per token. Testnet: a fixed figure; mainnet: from the token's pool. */
    /** USD per token: the admin's figure, or the market price kept fresh by a MarketPrice feed. */
    public priceUsd: number,
    rpc = RPC[deployment.chainId],
  ) {
    if (!rpc) throw new Error(`no RPC for chain ${deployment.chainId}`);
    this.chain = defineChain({
      id: deployment.chainId,
      name: `elysium-${deployment.chainId}`,
      nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 },
      rpcUrls: { default: { http: [rpc] } },
      // Elysium mainnet has Multicall3: reads made together go out as one call, which keeps
      // the engine under the public RPC's rate limit.
      ...(deployment.chainId === 99901 ? { contracts: { multicall3: { address: "0xcA11bde05977b3631167028862bE2a173976CA11" as const } } } : {}),
    });
    this.reader = createPublicClient({
      chain: this.chain,
      transport: rpcHttp(rpc, { retryCount: 3, retryDelay: 1_000 }),
      ...(deployment.chainId === 99901 ? { batch: { multicall: true } } : {}),
    });
    // Reads made inside the trading lock: short and without retries, so a slow node never holds it.
    this.quick = createPublicClient({
      chain: this.chain,
      transport: rpcHttp(rpc, { timeout: 5_000, retryCount: 0 }),
      ...(deployment.chainId === 99901 ? { batch: { multicall: true } } : {}),
    });
    // Logs always come from the chain's public RPC: a provider's free plan (YUTORI_RPC) serves 100 blocks
    // a request, a minute of Elysium is over 500.
    this.logs = createPublicClient({ chain: this.chain, transport: rpcHttp(RPC[deployment.chainId] ?? rpc, { timeout: 5_000, retryCount: 0 }) });
    this.writer = createWalletClient({ chain: this.chain, transport: rpcHttp(rpc), account: privateKeyToAccount(operatorKey) });
  }

  static fromEnv(env: NodeJS.ProcessEnv, rpc = env.YUTORI_RPC): TokenChain | null {
    const file = env.YUTORI_DEPLOYMENT;
    if (!file) return null;
    const deployment = deploymentFromJson(JSON.parse(readFileSync(file, "utf8")));
    const key = (env.YUTORI_OPERATOR_KEY ?? env.ELYSIUM_ANCHOR_KEY) as Hex | undefined;
    if (!key) throw new Error("YUTORI_DEPLOYMENT is set but there is no YUTORI_OPERATOR_KEY to act as the engine");
    const price = Number(env.YUTORI_PRICE_USD ?? 0);
    if (!(price > 0)) throw new Error("YUTORI_PRICE_USD must be a positive number");
    return new TokenChain(deployment, key, price, rpc);
  }

  /** One of the earlier fuel tanks the settings list (the engine never sends to them). */
  isLegacyFuel(address: string): boolean {
    return (this.deployment.legacyFuel ?? []).some((a) => a.toLowerCase() === address.toLowerCase());
  }

  get operator(): `0x${string}` {
    return this.writer.account.address;
  }

  async stakedOf(user: `0x${string}`): Promise<number> {
    return fromWei(await this.reader.readContract({ address: this.deployment.vault, abi: VAULT_ABI, functionName: "stakedOf", args: [user] }));
  }

  /** A pending unstake: how many tokens it is worth now and when it can be withdrawn (null if none). */
  async exitOf(user: `0x${string}`): Promise<{ tokens: number; readyAt: number } | null> {
    const d = this.deployment;
    const [shares, readyAt] = await this.reader.readContract({ address: d.vault, abi: VAULT_ABI, functionName: "exits", args: [user] });
    if (shares === 0n) return null;
    const assets = await this.reader.readContract({ address: d.vault, abi: VAULT_ABI, functionName: "convertToAssets", args: [shares] });
    return { tokens: fromWei(assets), readyAt: Number(readyAt) * 1000 };
  }

  /** HYPE (creator fees) a staker can claim now. */
  async rewardsOf(user: `0x${string}`): Promise<number> {
    return fromWei(await this.reader.readContract({ address: this.deployment.vault, abi: VAULT_ABI, functionName: "pendingRewards", args: [user] }));
  }

  async fuelOf(user: `0x${string}`): Promise<number> {
    return fromWei(await this.reader.readContract({ address: this.deployment.fuel, abi: FUEL_ABI, functionName: "fuelOf", args: [user] }));
  }

  /** What the trader has signed for and the engine has not spent yet, in tokens. */
  async allowanceOf(user: `0x${string}`): Promise<Allowance> {
    const [premium, reserve, burn] = await this.quick.readContract({ address: this.deployment.fuel, abi: FUEL_ABI, functionName: "allowanceOf", args: [user] });
    return { premium: fromWei(premium), reserve: fromWei(reserve), burn: fromWei(burn) };
  }

  /** The digest the tank keeps for a grant (the same one grants.ts computes locally). */
  authorizationDigest(auth: Authorization): Promise<Hex> {
    return this.quick.readContract({ address: this.deployment.fuel, abi: FUEL_ABI, functionName: "authorizationDigest", args: [auth] });
  }

  /**
   * Send a trader's signed grant to the tank. Idempotent: a grant the tank already used (an earlier
   * send whose receipt was not seen, or anyone else's) counts as done.
   */
  async authorize(auth: Authorization, signature: Hex, waitMs?: number): Promise<string> {
    try {
      return await this.send(this.deployment.fuel, FUEL_ABI, "authorize", [auth, signature], waitMs);
    } catch (e) {
      if (isGrantUsed(e)) return "already used";
      throw e;
    }
  }

  /** YutoriUsdcFuel on this chain (env USDC_FUEL): traders' fuel bought with USDC. Unset: off. */
  usdcFuel?: `0x${string}`;

  /**
   * Buy fuel with a trader's USDC on their grant that asks for it. Idempotent: a grant already
   * converted counts as done.
   */
  async convertUsdc(auth: Authorization, signature: Hex, c: UsdcConversion, waitMs?: number): Promise<string> {
    if (!this.usdcFuel) throw new Error("no USDC fuel contract configured");
    try {
      return await this.send(this.usdcFuel, USDC_FUEL_ABI, "convert", [auth, signature, BigInt(c.usdcIn), BigInt(c.minYtr), c.inner], waitMs);
    } catch (e) {
      if (isGrantUsed(e)) return "already converted";
      throw e;
    }
  }

  /** A trader's USDC kept for fuel, in dollars (0 when the contract is not configured). */
  async usdcFuelOf(user: `0x${string}`): Promise<number> {
    if (!this.usdcFuel) return 0;
    const raw = await this.quick.readContract({ address: this.usdcFuel, abi: USDC_FUEL_ABI, functionName: "usdcOf", args: [user] });
    return Number(raw) / 1e6;
  }

  /** A wallet with code (a smart wallet): its grants are checked by the chain (ERC-1271), not here. */
  async isContract(address: `0x${string}`): Promise<boolean> {
    const code = await this.reader.getCode({ address });
    return !!code && code !== "0x";
  }

  /** Push whatever creator fees have streamed so far to stakers. Skips the gas when nothing is due. */
  async drip(waitMs?: number): Promise<{ amount: number; tx: string } | null> {
    const s = this.deployment.stream;
    if (!s) return null;
    const due = await this.quick.readContract({ address: s, abi: STREAM_ABI, functionName: "due" });
    if (due === 0n) return null;
    const tx = await this.send(s, STREAM_ABI, "drip", [], waitMs);
    return { amount: fromWei(due), tx };
  }

  /** Sign a trader's rewards voucher (YutoriRewards.claim) with the engine's wallet: off chain, no transaction. */
  signRewardsVoucher(pool: `0x${string}`, chainId: number, account: `0x${string}`, amount: bigint, deadline: bigint) {
    return signVoucher(this.writer.account, pool, chainId, account, amount, deadline);
  }

  /** What only the admin page shows: the operator's gas, and who owns each contract. */
  async adminInfo() {
    const d = this.deployment;
    const OWN = parseAbi(["function owner() view returns (address)", "function pendingOwner() view returns (address)"]);
    const ownerOf = async (address: `0x${string}`) => {
      const [owner, pending] = await Promise.all([
        this.reader.readContract({ address, abi: OWN, functionName: "owner" }),
        this.reader.readContract({ address, abi: OWN, functionName: "pendingOwner" }),
      ]);
      return { owner, pending: pending === "0x0000000000000000000000000000000000000000" ? null : pending };
    };
    const ENG = parseAbi(["function engine() view returns (address)", "function coverCapBps() view returns (uint256)", "function burnBps() view returns (uint256)", "function duration() view returns (uint256)"]);
    const [gas, vault, fuel, flywheel, stream, vaultEngine, fuelEngine, coverCapBps, burnBps, duration] = await Promise.all([
      this.reader.getBalance({ address: this.operator }),
      ownerOf(d.vault),
      ownerOf(d.fuel),
      ownerOf(d.flywheel),
      d.stream ? ownerOf(d.stream) : Promise.resolve(null),
      this.reader.readContract({ address: d.vault, abi: ENG, functionName: "engine" }),
      this.reader.readContract({ address: d.fuel, abi: ENG, functionName: "engine" }),
      this.reader.readContract({ address: d.vault, abi: ENG, functionName: "coverCapBps" }),
      this.reader.readContract({ address: d.flywheel, abi: ENG, functionName: "burnBps" }),
      d.stream ? this.reader.readContract({ address: d.stream, abi: ENG, functionName: "duration" }) : Promise.resolve(0n),
    ]);
    return {
      operator: { address: this.operator, gasHype: fromWei(gas) },
      owners: { vault, fuel, flywheel, stream },
      settings: { vaultEngine, fuelEngine, coverCapBps: Number(coverCapBps), burnBps: Number(burnBps), streamDays: Number(duration) / 86_400 },
    };
  }

  /** The reserve as the site shows it. */
  async streamInfo() {
    const s = this.deployment.stream;
    if (!s) return null;
    const read = <T>(fn: string) => this.reader.readContract({ address: s, abi: STREAM_ABI, functionName: fn as never }) as Promise<T>;
    const [reserve, perDay, endsAt, owner, funded, streamed, pulled] = await Promise.all([
      read<bigint>("reserve"),
      read<bigint>("perDay"),
      read<bigint>("endsAt"),
      read<`0x${string}`>("owner"),
      read<bigint>("totalFunded"),
      read<bigint>("totalStreamed"),
      read<bigint>("totalPulled"),
    ]);
    return {
      address: s,
      owner,
      reserve: fromWei(reserve),
      perDay: fromWei(perDay),
      endsAt: Number(endsAt) * 1000,
      funded: fromWei(funded),
      streamed: fromWei(streamed),
      pulled: fromWei(pulled),
    };
  }

  /**
   * `waitMs`: the send runs inside the lock, so everything in it (the wait for the wallet's queue,
   * the simulation, the prepare, the receipt) ends by `waitMs` from now: the pass's budget.
   */
  private send(address: `0x${string}`, abi: typeof VAULT_ABI | typeof FUEL_ABI | typeof STREAM_ABI | typeof GUARD_ABI | typeof USDC_FUEL_ABI, functionName: string, args: readonly unknown[], waitMs?: number) {
    const deadline = waitMs === undefined ? undefined : Date.now() + waitMs;
    // One transaction at a time from the engine's wallet, mined before the next (see signer.ts).
    return serial(this.writer.account.address, () => this.sendNow(address, abi, functionName, args, deadline));
  }

  /**
   * Sign first, then broadcast: the hash is known before anything leaves, and a broadcast that
   * errors is retried with the very same bytes, which can never run twice. If it still fails, the
   * node is asked whether it has the transaction: if it does (or cannot say), the error carries
   * `sentHash` and callers treat it as possibly done; if it does not, nothing went out and the
   * error is a plain one that is safe to retry.
   */
  private async signAndSend(request: unknown, nonce?: number, fast = false): Promise<{ hash: `0x${string}`; nonce: number }> {
    // simulateContract hands back a contract call (address, abi, function, args): turn it into the
    // plain transaction it stands for before preparing and signing it.
    const call = request as { address: `0x${string}`; abi: readonly unknown[]; functionName: string; args?: readonly unknown[]; gas?: bigint };
    // An earlier pool's fuel tank belongs to its traders now: nothing from this wallet goes to it.
    if (this.isLegacyFuel(call.address)) throw new Error(`${call.functionName} not sent: ${call.address} is an earlier fuel tank`);
    // Inside the lock: prepared and broadcast through the short, retry-free client (signing is local).
    const via = (fast ? this.quick : this.writer) as unknown as Pick<typeof this.writer, "prepareTransactionRequest" | "sendRawTransaction">;
    const prepared = await via.prepareTransactionRequest({
      account: this.writer.account,
      chain: this.chain,
      to: call.address,
      data: encodeFunctionData({ abi: call.abi, functionName: call.functionName, args: call.args ?? [] } as Parameters<typeof encodeFunctionData>[0]),
      value: 0n,
      ...(call.gas ? { gas: call.gas } : {}),
      ...(nonce === undefined ? {} : { nonce }),
    } as never);
    const raw = await this.writer.signTransaction(prepared as never);
    const hash = keccak256(raw);
    const used = Number((prepared as { nonce: number }).nonce);
    noteSent(hash);
    let last: unknown;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        await via.sendRawTransaction({ serializedTransaction: raw });
        return { hash, nonce: used };
      } catch (e) {
        last = e;
        // The node already has these exact bytes: an earlier attempt got through.
        if (/already known|known transaction/i.test(String((e as Error)?.message))) return { hash, nonce: used };
        await new Promise((r) => setTimeout(r, 300 * (attempt + 1)));
      }
    }
    const seen = await (fast ? this.quick : this.reader).getTransaction({ hash }).then(
      () => true,
      (e: Error) => (/not found|could not be found/i.test(e.message) ? false : null),
    );
    const msg = String((last as Error)?.message ?? last).split("\n")[0];
    if (seen === false) throw new Error(`sending ${hash} failed, not sent: ${msg}`);
    throw Object.assign(new Error(`${hash} may have been sent: ${msg}`), { sentHash: hash, sentNonce: used });
  }

  private async sendNow(address: `0x${string}`, abi: typeof VAULT_ABI | typeof FUEL_ABI | typeof STREAM_ABI | typeof GUARD_ABI | typeof USDC_FUEL_ABI, functionName: string, args: readonly unknown[], deadline?: number) {
    const fast = deadline !== undefined;
    // Its pass ran out while it waited for the wallet's queue: nothing went out, the next pass sends it.
    if (fast && Date.now() >= deadline) throw new Error(`${functionName} not sent: the pass is out of time`);
    const { request } = await (fast ? this.quick : this.reader).simulateContract({
      address,
      abi,
      functionName: functionName as never,
      args: args as never,
      account: this.writer.account,
    });
    const { hash, nonce } = await this.signAndSend(request, undefined, fast);
    const waitMs = fast ? Math.max(1_000, deadline - Date.now()) : 90_000;
    const receipt = await this.reader.waitForTransactionReceipt({ hash, timeout: waitMs }).catch((e: Error) => {
      // Sent, but no receipt yet: it may still mine. Callers must not send the same charge again.
      throw Object.assign(new Error(`${functionName} sent in ${hash}, receipt not seen: ${e.message.split("\n")[0]}`), { sentHash: hash, sentNonce: nonce });
    });
    if (receipt.status !== "success") throw new Error(`${functionName} reverted in ${hash}`);
    return hash;
  }

  /**
   * Many fuel charges in one go, still one queue slot of the engine's wallet: each is simulated
   * (a trader out of fuel fails here, before anything is sent), sent with the next nonce, and only
   * then are all receipts awaited together. Results come back in order: a hash, or the error,
   * which carries `sentHash` when the charge went out but its receipt was not seen.
   */
  burnFuelMany(items: { user: `0x${string}`; tokens: number; positionId: string }[]): Promise<{ hash?: string; error?: unknown }[]> {
    return serial(this.writer.account.address, async () => {
      const results: { hash?: string; error?: unknown }[] = items.map(() => ({ error: new Error("not sent this tick") }));
      const sent: { i: number; hash: `0x${string}` }[] = [];
      let nonce = await this.reader.getTransactionCount({ address: this.writer.account.address, blockTag: "pending" });
      for (let i = 0; i < items.length; i++) {
        const it = items[i]!;
        let request;
        try {
          ({ request } = await this.reader.simulateContract({
            address: this.deployment.fuel,
            abi: FUEL_ABI,
            functionName: "burnFuel" as never,
            args: [it.user, toWei(it.tokens), refFor(it.positionId)] as never,
            account: this.writer.account,
          }));
        } catch (e) {
          results[i] = { error: e };
          continue;
        }
        // Signed before it is sent (signAndSend): a charge whose send errored and may have gone out
        // is counted, never burned twice; one the node never got is retried next tick.
        try {
          const { hash } = await this.signAndSend(request, nonce);
          nonce += 1;
          sent.push({ i, hash });
        } catch (e) {
          results[i] = { error: e };
          // Nothing after it is sent with a guessed nonce.
          break;
        }
      }
      if (sent.length === 0) return results;
      // The nonces follow each other, so once the last is mined every earlier one is too: one wait,
      // then each receipt is read.
      await this.reader.waitForTransactionReceipt({ hash: sent.at(-1)!.hash, timeout: 90_000 }).catch(() => undefined);
      for (const { i, hash } of sent) {
        const receipt = await this.reader.getTransactionReceipt({ hash }).catch(() => null);
        if (receipt) results[i] = receipt.status === "success" ? { hash } : { error: new Error(`burnFuel reverted in ${hash}`) };
        else results[i] = { error: Object.assign(new Error(`burnFuel sent in ${hash}, receipt not seen yet`), { sentHash: hash }) };
      }
      return results;
    });
  }

    burnFuel(user: `0x${string}`, tokens: number, positionId: string) {
    return this.send(this.deployment.fuel, FUEL_ABI, "burnFuel", [user, toWei(tokens), refFor(positionId)]);
  }

  /**
   * Charge a Hard Floor premium; it writes the position's policy. A premium already charged (a
   * retry after a receipt that was not seen) is reported as paid, never charged twice.
   */
  async payPremium(user: `0x${string}`, tokens: number, positionId: string, waitMs?: number): Promise<string> {
    try {
      return await this.send(this.deployment.fuel, FUEL_ABI, "payPremium", [user, toWei(tokens), refFor(positionId)], waitMs);
    } catch (e) {
      const [holder] = await this.policyOf(positionId).catch(() => [null] as const);
      if (holder?.toLowerCase() === user.toLowerCase()) return "already paid";
      throw e;
    }
  }

  /**
   * What became of a transaction that went out without its receipt being seen: mined (and how),
   * still waiting, or gone from the node (never mined). "unknown" when the node cannot say.
   * Nothing may be sent again for the same charge while it is "pending" or "unknown".
   * With the transaction's `nonce`, "dropped" means its nonce was used by another transaction, so
   * it can never mine; a nonce still free is "unknown" (another node may still hold it).
   */
  async txState(hash: `0x${string}`, nonce?: number): Promise<"success" | "reverted" | "pending" | "dropped" | "unknown"> {
    const notFound = (e: Error) => /not found|could not be found/i.test(e.message);
    const receipt = () => this.quick.getTransactionReceipt({ hash }).catch((e: Error) => (notFound(e) ? null : undefined));
    const r = await receipt();
    if (r === undefined) return "unknown";
    if (r) return r.status === "success" ? "success" : "reverted";
    const t = await this.quick.getTransaction({ hash }).then(
      () => true,
      (e: Error) => (notFound(e) ? false : null),
    );
    if (t === null) return "unknown";
    if (t) return "pending";
    if (nonce === undefined) return "dropped";
    const latest = await this.quick.getTransactionCount({ address: this.writer.account.address, blockTag: "latest" }).catch(() => null);
    if (latest === null || latest <= nonce) return "unknown";
    // The nonce is used: by this transaction (mined since the first read) or by another one.
    const again = await receipt();
    if (again === undefined) return "unknown";
    if (again) return again.status === "success" ? "success" : "reverted";
    return "dropped";
  }

  /** Set a term's fuel aside for an on-chain option (it writes the reserve; one per position). */
  reserveFuel(user: `0x${string}`, tokens: number, until: number, positionId: string, waitMs?: number) {
    return this.send(this.deployment.fuel, FUEL_ABI, "reserve", [user, toWei(tokens), BigInt(Math.floor(until)), refFor(positionId)], waitMs);
  }

  burnReserved(positionId: string, tokens: number, waitMs?: number) {
    return this.send(this.deployment.fuel, FUEL_ABI, "burnReserved", [refFor(positionId), toWei(tokens)], waitMs);
  }

  releaseFuel(positionId: string, waitMs?: number) {
    return this.send(this.deployment.fuel, FUEL_ABI, "release", [refFor(positionId)], waitMs);
  }

  /** HYPE the engine's wallet has left for gas on Elysium. */
  async operatorGas(): Promise<number> {
    return Number(await this.reader.getBalance({ address: this.writer.account.address })) / 1e18;
  }

  /** A position's fuel reserve: whose, and how much is still set aside (null if none). */
  async reserveOf(positionId: string): Promise<{ user: `0x${string}`; left: number } | null> {
    const [user, , amount] = await this.quick.readContract({ address: this.deployment.fuel, abi: FUEL_ABI, functionName: "reserves", args: [refFor(positionId)] });
    return /^0x0+$/.test(user) ? null : { user, left: fromWei(amount) };
  }

  /** A position's policy in tokens: the most the pool may pay for it, and what the guard has paid. */
  async coverState(positionId: string, minBlock?: bigint): Promise<{ max: number; covered: number; guard?: string }> {
    const [user, max] = await this.policyOf(positionId);
    if (/^0x0+$/.test(user)) return { max: 0, covered: 0 };
    const guard = (await this.quick.readContract({ address: this.deployment.vault, abi: ENGINE_OF, functionName: "engine" })) as `0x${string}`;
    // After a cover mined: read at a block that has it. A node still behind it would show the
    // count without that cover, and the same cover would be asked for again.
    let at: bigint | undefined;
    if (minBlock !== undefined) {
      at = await this.quick.getBlockNumber({ cacheTime: 0 });
      if (at < minBlock) throw new Error(`the node is at block ${at}, before the cover's block ${minBlock}: read again later`);
    }
    // Queued covers count here from the moment they are queued; a dropped one is given back.
    const paid = await this.quick.readContract({ address: guard, abi: GUARD_ABI, functionName: "coveredOf", args: [refFor(positionId)], ...(at === undefined ? {} : { blockNumber: at }) });
    return { max, covered: fromWei(paid), guard };
  }

  /** What a cover transaction that mined unseen did, read from its receipt (null: no receipt yet). */
  async coverResult(hash: `0x${string}`): Promise<{ hash: `0x${string}`; paid?: number; queued?: { id: string; amount: number; readyAt: number }[]; guard?: string; block?: bigint } | null> {
    const receipt = await this.quick.getTransactionReceipt({ hash });
    if (!receipt || receipt.status !== "success" || !receipt.to) return null;
    // The guard it went to, which may no longer be the vault's engine.
    return this.paidIn(hash, receipt.to, receipt);
  }

  /** The guard the vault pays covers through (the vault's engine). */
  private guard(): Promise<`0x${string}`> {
    return this.quick.readContract({ address: this.deployment.vault, abi: ENGINE_OF, functionName: "engine" }) as Promise<`0x${string}`>;
  }

  /** Pay out a queued cover once it is ready (anyone may; it goes only to its trader). Reverts `Gone` once it ran. */
  async executeCover(id: string, waitMs?: number): Promise<{ hash: `0x${string}`; paid?: number; dropped?: boolean }> {
    const guard = await this.guard();
    const hash = (await this.send(guard, GUARD_ABI, "execute", [BigInt(id)], waitMs)) as `0x${string}`;
    const receipt = await this.quick.getTransactionReceipt({ hash }).catch(() => null);
    const ev = receipt ? guardEvents(receipt.logs, guard).find((x) => x.id === id && x.kind !== "queued") : undefined;
    return { hash, paid: ev?.kind === "paid" ? ev.amount : ev ? 0 : undefined, dropped: ev?.kind === "dropped" };
  }

  /**
   * The guard's queue events from `from` (null: from the latest block on, nothing before), at
   * most `maxBlocks` at once. `to` is the last block read; the next scan starts after it.
   */
  async guardLogs(from: bigint | null, maxBlocks = 2_000): Promise<{ guard: `0x${string}`; from: bigint; to: bigint; head: bigint; events: GuardEvent[] }> {
    const guard = await this.guard();
    // Behind the RPC's address several nodes answer, a few blocks apart. One behind refuses a range past
    // its head or, a block past it, answers without that block's logs: a cover would go unseen for good.
    const tip = await this.logs.getBlockNumber({ cacheTime: 0 }); // never a cached head: the scan would stall on it
    const latest = tip > LOGS_BEHIND ? tip - LOGS_BEHIND : 0n;
    const start = from ?? latest;
    if (start > latest) return { guard, from: start, to: start - 1n, head: latest, events: [] };
    const to = start + BigInt(maxBlocks) - 1n < latest ? start + BigInt(maxBlocks) - 1n : latest;
    const logs = await this.logs.getLogs({ address: guard, fromBlock: start, toBlock: to });
    return { guard, from: start, to, head: latest, events: guardEvents(logs, guard) };
  }

  /** Tokens the pool may still pay for a position under its policy (0 if none was bought). */
  async coverRoom(positionId: string): Promise<number> {
    const { max, covered } = await this.coverState(positionId);
    return Math.max(0, max - covered);
  }

  /** The cover a position bought: who it goes to and the most the pool may pay, in tokens. */
  async policyOf(positionId: string): Promise<readonly [`0x${string}`, number]> {
    const [user, max] = await this.quick.readContract({ address: this.deployment.fuel, abi: FUEL_ABI, functionName: "policyOf", args: [refFor(positionId)] });
    return [user, fromWei(max)] as const;
  }

  /**
   * Pay a cover. The vault's engine is either this wallet, or a cover guard that this wallet
   * drives (a daily limit the Safe put in front of the vault): the cover goes through whichever.
   */
  async cover(user: `0x${string}`, tokens: number, positionId: string, waitMs?: number) {
    const args = [user, toWei(tokens), refFor(positionId)] as const;
    const me = this.writer.account.address.toLowerCase();
    const vaultEngine = (await this.quick.readContract({ address: this.deployment.vault, abi: ENGINE_OF, functionName: "engine" })).toLowerCase();
    // Covers go only through the guard: it pays only traders whose premium bought a cover.
    if (vaultEngine === me) throw new Error("the vault pays this wallet's covers directly: put the cover guard in front of it");
    const guard = vaultEngine as `0x${string}`;
    // After a switch the settings name the new guard: until the hand-over runs, the vault still pays
    // through the old one, which knows only the old fuel tank's policies.
    const named = this.deployment.guard?.toLowerCase();
    if (named && named !== vaultEngine) throw new Error(`the vault's engine is ${guard}, not the cover guard ${this.deployment.guard}: the hand-over has not run`);
    const [guardVault, guardEngine, guardPolicies] = await Promise.all([
      this.quick.readContract({ address: guard, abi: GUARD_ABI, functionName: "vault" }).catch(() => null),
      this.quick.readContract({ address: guard, abi: GUARD_ABI, functionName: "engine" }).catch(() => null),
      // An older guard has no policies(): null, and it is taken as it is.
      this.quick.readContract({ address: guard, abi: GUARD_ABI, functionName: "policies" }).catch(() => null),
    ]);
    if (guardVault?.toLowerCase() !== this.deployment.vault.toLowerCase() || guardEngine?.toLowerCase() !== me) {
      throw new Error(`the vault's engine ${guard} is neither this wallet nor a cover guard it drives`);
    }
    if (guardPolicies && guardPolicies.toLowerCase() !== this.deployment.fuel.toLowerCase()) {
      throw new Error(`the cover guard ${guard} reads its policies from ${guardPolicies}, not the fuel tank in use`);
    }
    return this.paidIn(await this.send(guard, GUARD_ABI, "cover", args, waitMs), guard);
  }

  /**
   * What a cover transaction did: the covers the guard queued (paid later, by `execute`), or for
   * an older guard that pays at once, what the vault paid from its Covered events.
   */
  private async paidIn(
    hash: `0x${string}`,
    guard: string,
    known?: { logs: Parameters<typeof guardEvents>[0]; blockNumber: bigint },
  ): Promise<{ hash: `0x${string}`; paid?: number; queued?: { id: string; amount: number; readyAt: number }[]; guard: string; block?: bigint }> {
    const receipt = known ?? (await this.quick.getTransactionReceipt({ hash }).catch(() => null));
    if (!receipt) return { hash, guard };
    const block = receipt.blockNumber;
    const queued = guardEvents(receipt.logs, guard).flatMap((e) => (e.kind === "queued" ? [{ id: e.id, amount: e.amount, readyAt: e.readyAt }] : []));
    if (queued.length) return { hash, queued, guard, block };
    let paid = 0n;
    for (const log of receipt.logs) {
      if (log.address.toLowerCase() !== this.deployment.vault.toLowerCase()) continue;
      try {
        const ev = decodeEventLog({ abi: COVERED_EVENT, data: log.data, topics: log.topics as [Hex, ...Hex[]] });
        if (ev.eventName === "Covered") paid += ev.args.paid;
      } catch {
        /* another event */
      }
    }
    return { hash, paid: fromWei(paid), guard, block };
  }

  /** Everything the flywheel page shows, read straight from the contracts. */
  async totals() {
    const read = <T>(address: `0x${string}`, abi: readonly unknown[], functionName: string) =>
      this.reader.readContract({ address, abi: abi as never, functionName: functionName as never }) as Promise<T>;
    const d = this.deployment;
    const [supply, symbol, poolAssets, premiums, covered, fuelBurned, rounds, bought, flyBurned, toPool, usdc, rewards, claimed] = await Promise.all([
      read<bigint>(d.token, TOKEN_ABI, "totalSupply"),
      read<string>(d.token, TOKEN_ABI, "symbol"),
      read<bigint>(d.vault, VAULT_ABI, "totalAssets"),
      read<bigint>(d.vault, VAULT_ABI, "totalPremiums"),
      read<bigint>(d.vault, VAULT_ABI, "totalCovered"),
      read<bigint>(d.fuel, FUEL_ABI, "totalBurned"),
      read<bigint>(d.flywheel, FLYWHEEL_ABI, "rounds"),
      read<bigint>(d.flywheel, FLYWHEEL_ABI, "totalBought"),
      read<bigint>(d.flywheel, FLYWHEEL_ABI, "totalBurned"),
      read<bigint>(d.flywheel, FLYWHEEL_ABI, "totalToPool"),
      read<bigint>(d.flywheel, FLYWHEEL_ABI, "totalUsdcSpent"),
      read<bigint>(d.vault, VAULT_ABI, "totalRewards"),
      read<bigint>(d.vault, VAULT_ABI, "totalClaimed"),
    ]);
    const stream = await this.streamInfo();
    // Fuel burned through earlier tanks on this vault counts too: the total never drops at a switch.
    const legacyBurned = await Promise.all((d.legacyFuel ?? []).map((f) => read<bigint>(f, FUEL_ABI, "totalBurned").catch(() => 0n)));
    const burnedAll = legacyBurned.reduce((t, b) => t + b, fuelBurned);
    return {
      chainId: d.chainId,
      symbol,
      priceUsd: this.priceUsd,
      supply: fromWei(supply),
      pool: { assets: fromWei(poolAssets), premiums: fromWei(premiums), covered: fromWei(covered) },
      fuelBurned: fromWei(burnedAll),
      /** Creator fees paid to stakers in HYPE. */
      rewardsHype: { total: fromWei(rewards), claimed: fromWei(claimed) },
      stream,
      flywheel: { rounds: Number(rounds), bought: fromWei(bought), burned: fromWei(flyBurned), toPool: fromWei(toPool), usdcSpent: Number(usdc) / 1e6 },
      addresses: { token: d.token, vault: d.vault, fuel: d.fuel, flywheel: d.flywheel, stream: d.stream ?? null },
    };
  }
}
