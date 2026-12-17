// Public totals for the on-chain options, read from the books themselves: how many, by whom, how big,
// on which markets, and the book's open fees (its FeePaid events). Read outside the trading lock,
// kept for a few minutes: the Stats page asks often, the numbers move slowly.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createPublicClient, decodeAbiParameters, encodeAbiParameters, parseAbiItem, type PublicClient } from "viem";
import { BOOK_ABI, MULTICALL3, readShapeTails, shapeLegs, sideName } from "./onchain.js";
import { rpcHttp } from "./rpc.js";

export interface OnchainTotals {
  options: number;
  open: number;
  traders: string[];
  volumeUsd: number;
  volume24hUsd: number;
  budgetsUsd: number;
  feesUsd: number;
  /** Ended options by how: closed (settled) or void (never started). */
  ends: Record<string, number>;
  bySymbol: Record<string, number>;
  /** The latest options, newest first, in plain terms for the Stats page (no full addresses but the option's own account). */
  recent: RecentOption[];
  at: number;
}

export interface RecentOption {
  book: `0x${string}`;
  id: number;
  /** The option's own account on Hyperliquid and HyperEVM: every trade and transfer it made is there. */
  account: `0x${string}`;
  trader: string;
  symbol: string;
  /** "call", "put", or a shapes book's shape ("straddle"…). */
  side: string;
  strike: number;
  /** A shape's second strike (a spread's other leg, a strangle's put): absent for a call, a put or a straddle. */
  strike2?: number;
  budgetUsd: number;
  sizeUsd: number;
  openedAt: number;
  expiry: number;
  status: "funding" | "running" | "closing" | "settled" | "never started";
  /** USD, once settled: what the option made or lost. */
  resultUsd: number | null;
  /** USD the pool paid past the budget (Hard Floor). */
  coverUsd: number;
}

const RECENT = 20;

/**
 * An option's size, USD at its strikes: every option in a shape counts, as the book's fee does. A
 * straddle or a strangle is a put and a call, each at its own strike; a spread is its long leg.
 */
const sizeOf = (o: { units: bigint; strike: bigint }, t: { shape: number; strike2: bigint }) => {
  const units = Number(o.units) / 1e18;
  const second = shapeLegs(t.shape) === 2 ? Number(t.strike2 > BigInt(0) ? t.strike2 : o.strike) / 1e18 : 0;
  return units * (Number(o.strike) / 1e18 + second);
};
const STATUS_TEXT: Record<number, RecentOption["status"]> = { 1: "funding", 2: "running", 3: "closing", 4: "settled", 5: "never started" };

const STATUS_NAME: Record<number, string> = { 4: "settled", 5: "void" };
const FEE_PAID = parseAbiItem("event FeePaid(address indexed account, uint256 fee)");
/** Hyperliquid's perp asset info precompile: the market's coin name. */
const ASSET_INFO = "0x000000000000000000000000000000000000080a";
/** As often as the Stats page asks (every 30 s): a new option shows up within a minute. A read is a few calls per book. */
const CACHE_MS = 30_000;
const RETRY_AFTER_FAIL_MS = 60_000;
/** Log ranges the RPCs accept. */
const LOG_STEP = 1_000n;

/** A book to count, and (for a book that charges the open fee) the block to read its fees from. */
export interface StatsBook {
  address: `0x${string}`;
  feesFrom?: bigint;
}

/** "0xbook:block,0xbook" (ONCHAIN_STATS_BOOKS): a block after a book means it charges fees from there. */
export function parseStatsBooks(raw: string): StatsBook[] {
  return raw
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean)
    .map((x) => {
      const [address, block] = x.split(":");
      if (!/^0x[0-9a-fA-F]{40}$/.test(address ?? "")) throw new Error(`ONCHAIN_STATS_BOOKS has a bad address: ${x}`);
      return { address: address as `0x${string}`, feesFrom: block ? BigInt(block) : undefined };
    });
}

/** How long a request waits for numbers not read yet; past it, it answers without them and they follow. */
const WAIT_MS = 3_000;

export function onchainStats(opts: { rpc?: string; logsRpc?: string; books: StatsBook[]; client?: PublicClient; logsClient?: PublicClient; log?: (s: string) => void; file?: string }) {
  // Patient with a paid RPC's rate limit: the first read after a restart asks for every option at once.
  const client = opts.client ?? (createPublicClient({ transport: rpcHttp(opts.rpc, { timeout: 10_000, retryCount: 6, retryDelay: 1_500 }) }) as PublicClient);
  // Events from an RPC that serves them (a paid plan may refuse eth_getLogs), patient with its rate limit.
  const logs = opts.logsClient ?? (opts.logsRpc ? (createPublicClient({ transport: rpcHttp(opts.logsRpc, { timeout: 10_000, retryCount: 6, retryDelay: 2_000 }) }) as PublicClient) : client);
  const symbols = new Map<number, string>(); // readId → coin
  const feeScan = new Map<string, { from: bigint; fees: number }>(); // book → where the scan got to
  // Kept on disk: a restart carries on from where the fee scan stopped instead of from the book's start.
  if (opts.file && existsSync(opts.file)) {
    try {
      const saved = JSON.parse(readFileSync(opts.file, "utf8")) as Record<string, { from: string; fees: number }>;
      for (const [book, v] of Object.entries(saved)) feeScan.set(book, { from: BigInt(v.from), fees: v.fees });
    } catch (e) {
      opts.log?.(`stats file unreadable, scanning again: ${(e as Error).message}`);
    }
  }
  const saveScan = () => {
    if (!opts.file) return;
    try {
      writeFileSync(opts.file, JSON.stringify(Object.fromEntries([...feeScan].map(([b, v]) => [b, { from: v.from.toString(), fees: v.fees }]))));
    } catch (e) {
      opts.log?.(`stats file not written: ${(e as Error).message}`);
    }
  };
  // The last good totals, kept on disk too: after a restart the page shows them at once while a fresh
  // read (slow, and refused for a while if the RPC is rate-limited) runs.
  const totalsFile = opts.file ? opts.file.replace(/\.json$/, "") + "-totals.json" : null;
  let cached: OnchainTotals | null = null;
  if (totalsFile && existsSync(totalsFile)) {
    try {
      cached = JSON.parse(readFileSync(totalsFile, "utf8")) as OnchainTotals;
    } catch (e) {
      opts.log?.(`stats totals unreadable, reading again: ${(e as Error).message}`);
    }
  }
  let inflight: Promise<OnchainTotals | null> | null = null;
  let failedAt = 0;

  async function symbolOf(readId: number): Promise<string> {
    const known = symbols.get(readId);
    if (known) return known;
    try {
      const r = await client.call({ to: ASSET_INFO, data: encodeAbiParameters([{ type: "uint32" }], [readId]) });
      const [info] = decodeAbiParameters([{ type: "tuple", components: [{ type: "string" }, { type: "uint32" }, { type: "uint8" }, { type: "uint8" }, { type: "bool" }] }], r.data!);
      const coin = String((info as unknown as readonly [string])[0]).replace(/^[a-z]+:/, "");
      symbols.set(readId, coin);
      return coin;
    } catch {
      return `#${readId}`;
    }
  }

  /** The book's open fees so far: FeePaid events, scanned once from where the last scan stopped. */
  async function feesOf(book: `0x${string}`, fromBlock: bigint, latest: bigint): Promise<number> {
    // Kept from the first call: progress survives a failed range (fees and from move together).
    let s = feeScan.get(book);
    if (!s) feeScan.set(book, (s = { from: fromBlock, fees: 0 }));
    // Up to a few blocks behind the logs node's own head: a node behind would answer [] for blocks it
    // has not seen, and they would be skipped for good.
    latest = (await logs.getBlockNumber()) - 5n;
    for (let b = s.from; b <= latest; b += LOG_STEP) {
      const to = b + LOG_STEP - 1n > latest ? latest : b + LOG_STEP - 1n;
      const found = await logs.getLogs({ address: book, event: FEE_PAID, fromBlock: b, toBlock: to });
      for (const l of found) s.fees += Number(l.args.fee ?? 0n) / 1e6;
      s.from = to + 1n;
    }
    return s.fees;
  }

  async function read(): Promise<OnchainTotals> {
    const t: OnchainTotals = { options: 0, open: 0, traders: [], volumeUsd: 0, volume24hUsd: 0, budgetsUsd: 0, feesUsd: 0, ends: {}, bySymbol: {}, recent: [], at: Date.now() };
    const traders = new Set<string>();
    const dayAgo = Math.floor(Date.now() / 1000) - 86_400;
    const latest = await client.getBlockNumber();
    for (const { address: book, feesFrom } of opts.books) {
      const count = Number(await client.readContract({ address: book, abi: BOOK_ABI, functionName: "optionCount" }));
      const ids = Array.from({ length: count }, (_, i) => BigInt(i));
      const all = ids.length
        ? await client.multicall({ contracts: ids.map((id) => ({ address: book, abi: BOOK_ABI, functionName: "option", args: [id] }) as const), allowFailure: false, multicallAddress: MULTICALL3 })
        : [];
      const tails = await readShapeTails(client, book, ids);
      for (const [i, o] of all.entries()) {
        const sym = await symbolOf(o.m.readId);
        t.recent.push({
          book,
          id: i,
          account: o.account,
          trader: `${o.owner.slice(0, 6)}…${o.owner.slice(-4)}`,
          symbol: sym,
          side: sideName(o.isCall, tails[i]!.shape),
          strike: Number(o.strike) / 1e18,
          ...(tails[i]!.strike2 > BigInt(0) && tails[i]!.strike2 !== o.strike ? { strike2: Number(tails[i]!.strike2) / 1e18 } : {}),
          budgetUsd: Number(o.budget) / 1e6,
          sizeUsd: sizeOf(o, tails[i]!),
          openedAt: Number(o.openedAt) * 1000,
          expiry: Number(o.expiry) * 1000,
          status: STATUS_TEXT[o.status] ?? "funding",
          resultUsd: o.status === 4 ? Number(o.result) / 1e6 : null,
          coverUsd: Number(o.overshoot) / 1e6,
        });
        if (o.status === 5) {
          // never started: no trade, no volume; counted as an end only
          t.ends.void = (t.ends.void ?? 0) + 1;
          continue;
        }
        t.options++;
        if (o.status >= 1 && o.status <= 3) t.open++;
        if (STATUS_NAME[o.status]) t.ends[STATUS_NAME[o.status]!] = (t.ends[STATUS_NAME[o.status]!] ?? 0) + 1;
        traders.add(o.owner.toLowerCase());
        const size = sizeOf(o, tails[i]!);
        t.volumeUsd += size;
        if (Number(o.openedAt) >= dayAgo) t.volume24hUsd += size;
        t.budgetsUsd += Number(o.budget) / 1e6;
        t.bySymbol[sym] = (t.bySymbol[sym] ?? 0) + size;
      }
      if (feesFrom !== undefined)
        t.feesUsd += await feesOf(book, feesFrom, latest).catch((e: Error) => {
          opts.log?.(`fee scan ${book.slice(0, 8)}: ${e.message.split("\n")[0]}`);
          return feeScan.get(book)?.fees ?? 0; // what was counted so far, never 0 on an error
        });
      saveScan(); // progress kept even if a later book's read fails
    }
    t.traders = [...traders];
    t.recent = t.recent.sort((a, b) => b.openedAt - a.openedAt).slice(0, RECENT);
    saveScan();
    return t;
  }

  return {
    /** The totals, at most CACHE_MS old; the last good ones while a read fails. */
    async get(): Promise<OnchainTotals | null> {
      const fresh = cached && Date.now() - cached.at < CACHE_MS;
      // After a failure, no new read for a minute: unauthenticated traffic never drives reads back to back.
      if (!fresh && !inflight && Date.now() - failedAt > RETRY_AFTER_FAIL_MS) {
        inflight = read()
          .then((t): OnchainTotals | null => {
            cached = t;
            if (totalsFile)
              try {
                writeFileSync(totalsFile, JSON.stringify(t));
              } catch (e) {
                opts.log?.(`stats totals not written: ${(e as Error).message}`);
              }
            return t;
          })
          .catch((e: Error) => {
            failedAt = Date.now();
            opts.log?.(`on-chain stats: ${e.message.split("\n")[0]}`);
            return cached;
          })
          .finally(() => (inflight = null));
      }
      // The last numbers at once while a refresh runs. With none yet, a request waits a few seconds
      // at most and then answers without them: never a page left waiting on a long first read.
      if (cached) return cached;
      if (!inflight) return null;
      return Promise.race([inflight.catch(() => null), new Promise<null>((r) => setTimeout(() => r(null), WAIT_MS))]);
    },
  };
}
