// The keeper of the Elysium book (ElyBook: calls on KNTQ, MONTRA, YTR, hedged in the token itself).
// It runs inside the runner's trading lock, from the `onchain` hook in main.ts, once per pass
// (about every 5 seconds), with a send budget of its own:
//   1. the price feed: a sample a minute per market (PoolFeed.poke), so the median stays fresh;
//   2. the hourly price record (ElyPricing.recordMany), in the first five minutes of each hour;
//   3. every open option: one hedge step, or its close past expiry or at the floor (ElyBook.rebalance).
// Each send is simulated first: a revert costs nothing and is tried again on the next pass. The
// keeper's key only pays gas; it holds no one's money and may call nothing the public may not.

import { createPublicClient, createWalletClient, defineChain, nonceManager, parseAbi, type Hex, type Transport } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { budgetLeft, chainBudget, receiptWait, type ChainBudget } from "./onchain.js";
import { noteSent } from "./sent.js";
import { rpcHttp } from "./rpc.js";

export const ELY_ABI = parseAbi([
  "function ids() view returns (uint32[])",
  "function lastPoke(uint32 id) view returns (uint256)",
  "function poke(uint32[] which) returns (uint256)",
  "function series(uint32 marketId) view returns (uint128 lastPx, uint32 lastHour, uint32 firstHour, uint32 samples)",
  "function isSealed() view returns (bool)",
  "function recordMany(uint32[] marketIds) returns (uint256)",
  "function optionCount() view returns (uint256)",
  "function rebalance(uint256 id) returns (bool)",
  "struct Option { address owner; uint32 marketId; uint8 status; bool early; bool paid; uint8 shrinks; uint64 openedAt; uint64 expiry; uint64 dueAt; address pricing; address hedge; uint256 strike; uint256 units; uint256 vol; uint128 budget; uint128 deposit; uint128 cash; uint128 notional; uint256 held; int256 result; }",
  "function option(uint256 id) view returns (Option)",
  "error Stale()",
  "error NoPrice()",
  "error NotActive()",
  "error NotNow()",
  "error Short(uint256 got, uint256 min)",
  "error NotPoolManager()",
  "error Frozen()",
  "error NotSealed()",
]);

export const ELY_STATUS = { None: 0, Active: 1, Closed: 2 } as const;
export const POKE_EVERY = 60; // PoolFeed.INTERVAL
export const RECORD_WINDOW = 300; // ElyPricing.RECORD_WINDOW
/** The keeper's own budget per pass: sends and wall-clock time, apart from the runner's. */
export const ELY_SENDS = 8;
export const ELY_MS = 12_000;
/** One failing option is logged at most this often. */
const QUIET_MS = 10 * 60_000;

export type ElyFn = "poke" | "recordMany" | "rebalance";
export type ElySend = { ok: true; hash: string; done: Promise<boolean | "timeout"> } | { ok: false; error: string };
export interface ElyOption {
  id: number;
  status: number;
  marketId: number;
  expiry: number;
}

export interface ElyChain {
  /** The latest block's timestamp, seconds. */
  time(): Promise<number>;
  /** Markets on the feed. */
  ids(): Promise<number[]>;
  /** When each market was last sampled (unix seconds, 0: never). */
  lastPokes(ids: number[]): Promise<number[]>;
  /** The hour each market was last recorded in on the pricing (0: never), and whether it is sealed. */
  lastHours(ids: number[]): Promise<{ sealed: boolean; hours: number[] }>;
  optionCount(): Promise<number>;
  options(ids: number[]): Promise<ElyOption[]>;
  /** Simulates `rebalance` for each: true it would trade or close, false nothing to do, a string the revert. */
  wouldRebalance(ids: number[]): Promise<(boolean | string)[]>;
  /** Simulate, then broadcast without waiting. */
  send(fn: ElyFn, args: readonly unknown[]): Promise<ElySend>;
  /** HYPE left for gas on the keeper's key. */
  balance(): Promise<number>;
}

export interface ElyKeeperOpts {
  chain: ElyChain;
  log?: (line: string) => void;
  alert?: (level: "warn" | "error", text: string) => void;
  sends?: number;
  ms?: number;
}

export class ElysiumBookKeeper {
  private readonly c: ElyChain;
  private readonly log: (line: string) => void;
  private ids: number[] = [];
  private idsAt = 0;
  /** Options to look after: every one not yet closed. */
  private readonly active = new Set<number>();
  private scanned = 0;
  private readonly quiet = new Map<string, number>();
  private staleSince = 0;
  private lowGasAt = -Infinity;
  lastPassAt = 0;

  constructor(private readonly o: ElyKeeperOpts) {
    this.c = o.chain;
    this.log = o.log ?? ((line) => console.log(`[elysium ${new Date().toISOString()}] ${line}`));
  }

  /** Open options being looked after now. */
  watching() {
    return [...this.active].sort((a, b) => a - b);
  }

  private say(key: string, line: string, now = Date.now()) {
    if ((this.quiet.get(key) ?? 0) > now) return;
    this.quiet.set(key, now + QUIET_MS);
    this.log(line);
  }

  /** One pass. `outer` is the runner's budget: only its deadline is shared, never its sends. */
  async tick(now = Date.now(), outer?: ChainBudget) {
    const budget = chainBudget(this.o.ms ?? ELY_MS, this.o.sends ?? ELY_SENDS);
    if (outer) budget.until = Math.max(budget.until, outer.until);
    const t = await this.c.time();

    if (!this.ids.length || now - this.idsAt > 10 * 60_000) {
      this.ids = await this.c.ids();
      this.idsAt = now;
    }
    if (!this.ids.length) return;

    // 1. The feed: a sample once a minute per market. Waited for: what follows reads the median.
    const pokes = await this.c.lastPokes(this.ids);
    if (pokes.some((p) => t - p >= POKE_EVERY) && budgetLeft(budget) > 0) {
      await this.sendAndWait("poke", [this.ids], budget, "feed");
    }
    const oldest = Math.min(...pokes);
    if (t - oldest > 180) {
      if (!this.staleSince) this.staleSince = now;
      if (now - this.staleSince > 5 * 60_000 && (this.quiet.get("stale") ?? 0) <= now && this.quiet.set("stale", now + 30 * 60_000)) this.o.alert?.("warn", `Elysium feed: a market not sampled for ${Math.round((t - oldest) / 60)} min: no opens or hedges on it`);
    } else this.staleSince = 0;

    // 2. The hourly record, in its window.
    if (t % 3600 < RECORD_WINDOW && budgetLeft(budget) > 0) {
      const { sealed, hours } = await this.c.lastHours(this.ids);
      const hour = Math.floor(t / 3600);
      if (sealed && hours.some((h) => h < hour)) await this.sendAndWait("recordMany", [this.ids], budget, "record");
    }

    // 3. Options: new ones first into the set, closed ones out.
    const count = await this.c.optionCount();
    if (count > this.scanned) {
      const fresh = Array.from({ length: count - this.scanned }, (_, i) => this.scanned + i);
      for (const o of await this.readOptions(fresh)) if (o.status === ELY_STATUS.Active) this.active.add(o.id);
      this.scanned = count;
    }
    const mine = this.watching();
    if (mine.length) {
      const opts = await this.readOptions(mine);
      for (const o of opts) if (o.status !== ELY_STATUS.Active) this.active.delete(o.id);
      const live = opts.filter((o) => o.status === ELY_STATUS.Active);
      // Due ones first (expired: a close waits for nobody), then the rest.
      live.sort((a, b) => Number(b.expiry <= t) - Number(a.expiry <= t) || a.id - b.id);
      const answers = await this.simulateAll(live.map((o) => o.id));
      const pending: { id: number; done: Promise<boolean | "timeout"> }[] = [];
      for (let i = 0; i < live.length; i++) {
        const a = answers[i];
        const id = live[i]!.id;
        if (a === false || a === undefined) continue;
        if (typeof a === "string") {
          // A thin pool still moved by our own last step, or the feed not ready: next pass.
          this.say(`r${id}`, `option ${id}: rebalance waits (${a})`, now);
          continue;
        }
        if (budgetLeft(budget) <= 0) break;
        budget.sends--;
        const r = await this.c.send("rebalance", [BigInt(id)]);
        if (!r.ok) {
          this.say(`r${id}`, `option ${id}: rebalance refused (${r.error})`, now);
          continue;
        }
        noteSent(r.hash, now);
        pending.push({ id, done: r.done });
      }
      // Sent back to back; their receipts within what is left of the pass.
      const wait = receiptWait(budget);
      const results = await Promise.all(pending.map((p) => Promise.race([p.done, new Promise<"timeout">((s) => setTimeout(() => s("timeout"), wait))])));
      results.forEach((r, i) => r !== true && this.say(`r${pending[i]!.id}`, `option ${pending[i]!.id}: rebalance ${r === false ? "reverted" : "not mined yet"}`, now));
    }

    // Gas: the keeper's own key.
    if (now - this.lowGasAt > 3_600_000) {
      const left = await this.c.balance().catch(() => Infinity);
      if (left < 0.05) {
        this.lowGasAt = now;
        this.o.alert?.("warn", `Elysium keeper: ${left.toFixed(4)} HYPE left for gas`);
      }
    }
    this.lastPassAt = now;
  }

  private async readOptions(ids: number[]) {
    const out: ElyOption[] = [];
    for (let i = 0; i < ids.length; i += 200) out.push(...(await this.c.options(ids.slice(i, i + 200))));
    return out;
  }

  private async simulateAll(ids: number[]) {
    const out: (boolean | string)[] = [];
    for (let i = 0; i < ids.length; i += 50) out.push(...(await this.c.wouldRebalance(ids.slice(i, i + 50))));
    return out;
  }

  private async sendAndWait(fn: ElyFn, args: readonly unknown[], budget: ChainBudget, what: string) {
    budget.sends--;
    const r = await this.c.send(fn, args);
    if (!r.ok) {
      this.say(what, `${what}: refused (${r.error})`);
      return false;
    }
    noteSent(r.hash);
    const done = await Promise.race([r.done, new Promise<"timeout">((s) => setTimeout(() => s("timeout"), receiptWait(budget)))]);
    if (done !== true) this.say(what, `${what}: ${done === false ? "reverted" : "not mined yet"}`);
    return done === true;
  }
}

// ── the chain, on viem ───────────────────────────────────────────────────────

export const ELYSIUM_RPC = "https://rpc.elysium.kinetiq.xyz";
const MULTICALL3 = "0xcA11bde05977b3631167028862bE2a173976CA11" as const;

export interface ElyAddresses {
  book: `0x${string}`;
  feed: `0x${string}`;
  pricing: `0x${string}`;
}

export function elysiumChain(chainId: number, key: Hex, at: ElyAddresses, rpc = ELYSIUM_RPC, transport?: Transport): ElyChain & { address: `0x${string}` } {
  const chain = defineChain({
    id: chainId,
    name: `elysium-${chainId}`,
    nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 },
    rpcUrls: { default: { http: [rpc] } },
    contracts: { multicall3: { address: MULTICALL3 } },
  });
  const tr = transport ?? rpcHttp(rpc, { timeout: 10_000, retryCount: 1 });
  const pub = createPublicClient({ chain, transport: tr, batch: { multicall: true }, pollingInterval: 300 });
  const account = privateKeyToAccount(key, { nonceManager });
  const wallet = createWalletClient({ chain, transport: tr, account });
  const read = <T>(address: `0x${string}`, functionName: string, args: readonly unknown[] = []) =>
    pub.readContract({ address, abi: ELY_ABI, functionName: functionName as never, args: args as never }) as Promise<T>;
  const target = (fn: ElyFn) => (fn === "poke" ? at.feed : fn === "recordMany" ? at.pricing : at.book);
  const errorName = (e: unknown) => {
    let c: unknown = e;
    while (c && !(c as { data?: { errorName?: string } }).data?.errorName && (c as { cause?: unknown }).cause) c = (c as { cause?: unknown }).cause;
    return (c as { data?: { errorName?: string } })?.data?.errorName ?? ((e as { shortMessage?: string }).shortMessage ?? (e as Error).message).split("\n")[0]!;
  };
  return {
    address: account.address,
    async time() {
      return Number((await pub.getBlock()).timestamp);
    },
    async ids() {
      return (await read<readonly number[]>(at.feed, "ids")).map(Number);
    },
    async lastPokes(ids) {
      return (await Promise.all(ids.map((id) => read<bigint>(at.feed, "lastPoke", [id])))).map(Number);
    },
    async lastHours(ids) {
      const [sealed, ...series] = await Promise.all([read<boolean>(at.pricing, "isSealed"), ...ids.map((id) => read<readonly [bigint, number, number, number]>(at.pricing, "series", [id]))]);
      return { sealed: sealed as boolean, hours: (series as (readonly [bigint, number, number, number])[]).map((s) => Number(s[1])) };
    },
    async optionCount() {
      return Number(await read<bigint>(at.book, "optionCount"));
    },
    async options(ids) {
      const os = await Promise.all(ids.map((id) => read<{ status: number; marketId: number; expiry: bigint }>(at.book, "option", [BigInt(id)])));
      return os.map((o, i) => ({ id: ids[i]!, status: Number(o.status), marketId: Number(o.marketId), expiry: Number(o.expiry) }));
    },
    async wouldRebalance(ids) {
      return Promise.all(
        ids.map((id) =>
          pub
            .simulateContract({ address: at.book, abi: ELY_ABI, functionName: "rebalance", args: [BigInt(id)], account: account.address })
            .then((r) => r.result as boolean)
            .catch((e) => errorName(e)),
        ),
      );
    },
    async send(fn, args) {
      const address = target(fn);
      let gas: bigint;
      try {
        await pub.simulateContract({ address, abi: ELY_ABI, functionName: fn as never, args: args as never, account: account.address });
        // Hook pools charge gas the estimate may not see twice the same way: room on top.
        gas = ((await pub.estimateContractGas({ address, abi: ELY_ABI, functionName: fn as never, args: args as never, account: account.address })) * 3n) / 2n + 100_000n;
      } catch (e) {
        return { ok: false, error: errorName(e) };
      }
      try {
        const hash = await wallet.writeContract({ address, abi: ELY_ABI, functionName: fn as never, args: args as never, gas, chain });
        const done = pub.waitForTransactionReceipt({ hash, timeout: 30_000 }).then(
          (r) => r.status === "success",
          () => "timeout" as const,
        );
        return { ok: true, hash, done };
      } catch (e) {
        nonceManager.reset({ address: account.address, chainId });
        return { ok: false, error: errorName(e) };
      }
    },
    async balance() {
      return Number(await pub.getBalance({ address: account.address })) / 1e18;
    },
  };
}
