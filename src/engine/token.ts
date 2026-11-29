// The engine's side of $YTR on Elysium: read a trader's stake and fuel,
// burn fuel, move Hard Floor premiums to the pool, pay covers. Signed by the
// engine's operator wallet, which the vault and the fuel tank accept as their
// `engine` and which can do nothing else with anyone's tokens.

import { readFileSync } from "node:fs";
import { serial } from "./signer.js";
import { createPublicClient, createWalletClient, decodeEventLog, defineChain, encodeAbiParameters, encodeFunctionData, formatEther, http, keccak256, parseAbi, parseEther, toHex, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";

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
/** The cover guard (YutoriCoverGuard): the vault's engine when the owner puts a daily cover limit in front of it. */
const GUARD_ABI = parseAbi([
  "function cover(address to, uint256 assets, bytes32 ref) returns (uint256)",
  "function vault() view returns (address)",
  "function engine() view returns (address)",
]);
const ENGINE_OF = parseAbi(["function engine() view returns (address)"]);
const COVERED_EVENT = parseAbi(["event Covered(address indexed to, uint256 requested, uint256 paid, bytes32 indexed ref)"]);

const FUEL_ABI = parseAbi([
  "function fuelOf(address) view returns (uint256)",
  "function totalBurned() view returns (uint256)",
  "function burnFuel(address user, uint256 amount, bytes32 ref)",
  "function payPremium(address user, uint256 amount, bytes32 ref)",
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
  testToken?: boolean;
}

const RPC: Record<number, string> = {
  99901: "https://rpc.elysium.kinetiq.xyz",
  99801: "https://testnet-rpc.elysium.kinetiq.xyz",
  31337: "http://127.0.0.1:8545",
};

export const rpcFor = (chainId: number, override?: string) => override || RPC[chainId] || "";

const reader = (chainId: number, rpc: string) =>
  createPublicClient({
    chain: defineChain({ id: chainId, name: `elysium-${chainId}`, nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 }, rpcUrls: { default: { http: [rpc] } } }),
    transport: http(rpc),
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
  const read = (address: `0x${string}`, fn: string) =>
    c.readContract({ address, abi: LINK_ABI, functionName: fn as never }).then((v) => (v as string).toLowerCase()).catch(() => null);
  const eq = (a: string | null, b: string) => a === b.toLowerCase();
  const problems: string[] = [];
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
  if (!eq(fToken, d.token) || !eq(fVault, d.vault)) problems.push("the fuel tank is not for this token and vault");
  if (!eq(wToken, d.token) || !eq(wVault, d.vault)) problems.push("the flywheel is not for this token and vault");
  if (d.stream && !eq(sVault, d.vault)) problems.push("the HYPE reserve is not for this vault");
  const engineOk = eq(vEngine, operator) && eq(fEngine, operator);
  return { ok: problems.length === 0, problems, engineOk };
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
      transport: http(rpc, { retryCount: 3, retryDelay: 1_000 }),
      ...(deployment.chainId === 99901 ? { batch: { multicall: true } } : {}),
    });
    this.writer = createWalletClient({ chain: this.chain, transport: http(rpc), account: privateKeyToAccount(operatorKey) });
  }

  static fromEnv(env: NodeJS.ProcessEnv): TokenChain | null {
    const file = env.YUTORI_DEPLOYMENT;
    if (!file) return null;
    const deployment = JSON.parse(readFileSync(file, "utf8")) as Deployment;
    const key = (env.YUTORI_OPERATOR_KEY ?? env.ELYSIUM_ANCHOR_KEY) as Hex | undefined;
    if (!key) throw new Error("YUTORI_DEPLOYMENT is set but there is no YUTORI_OPERATOR_KEY to act as the engine");
    const price = Number(env.YUTORI_PRICE_USD ?? 0);
    if (!(price > 0)) throw new Error("YUTORI_PRICE_USD must be a positive number");
    return new TokenChain(deployment, key, price, env.YUTORI_RPC);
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

  /** Push whatever creator fees have streamed so far to stakers. Skips the gas when nothing is due. */
  async drip(): Promise<{ amount: number; tx: string } | null> {
    const s = this.deployment.stream;
    if (!s) return null;
    const due = await this.reader.readContract({ address: s, abi: STREAM_ABI, functionName: "due" });
    if (due === 0n) return null;
    const tx = await this.send(s, STREAM_ABI, "drip", []);
    return { amount: fromWei(due), tx };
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

  private send(address: `0x${string}`, abi: typeof VAULT_ABI | typeof FUEL_ABI | typeof STREAM_ABI | typeof GUARD_ABI, functionName: string, args: readonly unknown[]) {
    // One transaction at a time from the engine's wallet, mined before the next (see signer.ts).
    return serial(this.writer.account.address, () => this.sendNow(address, abi, functionName, args));
  }

  /**
   * Sign first, then broadcast: the hash is known before anything leaves, and a broadcast that
   * errors is retried with the very same bytes, which can never run twice. If it still fails, the
   * node is asked whether it has the transaction: if it does (or cannot say), the error carries
   * `sentHash` and callers treat it as possibly done; if it does not, nothing went out and the
   * error is a plain one that is safe to retry.
   */
  private async signAndSend(request: unknown, nonce?: number): Promise<`0x${string}`> {
    // simulateContract hands back a contract call (address, abi, function, args): turn it into the
    // plain transaction it stands for before preparing and signing it.
    const call = request as { address: `0x${string}`; abi: readonly unknown[]; functionName: string; args?: readonly unknown[]; gas?: bigint };
    const prepared = await this.writer.prepareTransactionRequest({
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
    let last: unknown;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        await this.writer.sendRawTransaction({ serializedTransaction: raw });
        return hash;
      } catch (e) {
        last = e;
        // The node already has these exact bytes: an earlier attempt got through.
        if (/already known|known transaction/i.test(String((e as Error)?.message))) return hash;
        await new Promise((r) => setTimeout(r, 300 * (attempt + 1)));
      }
    }
    const seen = await this.reader.getTransaction({ hash }).then(
      () => true,
      (e: Error) => (/not found|could not be found/i.test(e.message) ? false : null),
    );
    const msg = String((last as Error)?.message ?? last).split("\n")[0];
    if (seen === false) throw new Error(`sending ${hash} failed, not sent: ${msg}`);
    throw Object.assign(new Error(`${hash} may have been sent: ${msg}`), { sentHash: hash });
  }

  private async sendNow(address: `0x${string}`, abi: typeof VAULT_ABI | typeof FUEL_ABI | typeof STREAM_ABI | typeof GUARD_ABI, functionName: string, args: readonly unknown[]) {
    const { request } = await this.reader.simulateContract({
      address,
      abi,
      functionName: functionName as never,
      args: args as never,
      account: this.writer.account,
    });
    const hash = await this.signAndSend(request);
    const receipt = await this.reader.waitForTransactionReceipt({ hash, timeout: 90_000 }).catch((e: Error) => {
      // Sent, but no receipt yet: it may still mine. Callers must not send the same charge again.
      throw Object.assign(new Error(`${functionName} sent in ${hash}, receipt not seen: ${e.message.split("\n")[0]}`), { sentHash: hash });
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
          const hash = await this.signAndSend(request, nonce);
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

  payPremium(user: `0x${string}`, tokens: number, positionId: string) {
    return this.send(this.deployment.fuel, FUEL_ABI, "payPremium", [user, toWei(tokens), refFor(positionId)]);
  }

  /**
   * Pay a cover. The vault's engine is either this wallet, or a cover guard that this wallet
   * drives (a daily limit the Safe put in front of the vault): the cover goes through whichever.
   */
  async cover(user: `0x${string}`, tokens: number, positionId: string) {
    const args = [user, toWei(tokens), refFor(positionId)] as const;
    const me = this.writer.account.address.toLowerCase();
    const vaultEngine = (await this.reader.readContract({ address: this.deployment.vault, abi: ENGINE_OF, functionName: "engine" })).toLowerCase();
    if (vaultEngine === me) return this.paidIn(await this.send(this.deployment.vault, VAULT_ABI, "cover", args));
    const guard = vaultEngine as `0x${string}`;
    const [guardVault, guardEngine] = await Promise.all([
      this.reader.readContract({ address: guard, abi: GUARD_ABI, functionName: "vault" }).catch(() => null),
      this.reader.readContract({ address: guard, abi: GUARD_ABI, functionName: "engine" }).catch(() => null),
    ]);
    if (guardVault?.toLowerCase() !== this.deployment.vault.toLowerCase() || guardEngine?.toLowerCase() !== me) {
      throw new Error(`the vault's engine ${guard} is neither this wallet nor a cover guard it drives`);
    }
    return this.paidIn(await this.send(guard, GUARD_ABI, "cover", args));
  }

  /** What the vault paid in a cover transaction, from its Covered events (0 if none). */
  private async paidIn(hash: `0x${string}`): Promise<{ hash: `0x${string}`; paid?: number }> {
    const receipt = await this.reader.getTransactionReceipt({ hash }).catch(() => null);
    if (!receipt) return { hash };
    let paid = 0n;
    for (const log of receipt.logs) {
      if (log.address.toLowerCase() !== this.deployment.vault.toLowerCase()) continue;
      try {
        const ev = decodeEventLog({ abi: COVERED_EVENT, data: log.data, topics: log.topics });
        if (ev.eventName === "Covered") paid += ev.args.paid;
      } catch {
        /* another event */
      }
    }
    return { hash, paid: fromWei(paid) };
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
    return {
      chainId: d.chainId,
      symbol,
      priceUsd: this.priceUsd,
      supply: fromWei(supply),
      pool: { assets: fromWei(poolAssets), premiums: fromWei(premiums), covered: fromWei(covered) },
      fuelBurned: fromWei(fuelBurned),
      /** Creator fees paid to stakers in HYPE. */
      rewardsHype: { total: fromWei(rewards), claimed: fromWei(claimed) },
      stream,
      flywheel: { rounds: Number(rounds), bought: fromWei(bought), burned: fromWei(flyBurned), toPool: fromWei(toPool), usdcSpent: Number(usdc) / 1e6 },
      addresses: { token: d.token, vault: d.vault, fuel: d.fuel, flywheel: d.flywheel, stream: d.stream ?? null },
    };
  }
}
