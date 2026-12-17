// Where the engine's orders go. Two implementations with one interface:
//   PaperExchange       fills at the live mark plus slippage, books fees; no keys.
//   HyperliquidExchange sends IOC orders with the user's agent key (testnet or mainnet),
//                       tagged with yutori's builder code so the protocol fee is
//                       charged by Hyperliquid itself, and books the exact fees
//                       from the account's fills.

import { randomBytes } from "node:crypto";
import { ExchangeClient, HttpTransport, InfoClient } from "@nktkas/hyperliquid";
import { SymbolConverter } from "@nktkas/hyperliquid/utils";
import { privateKeyToAccount } from "viem/accounts";
import { dexOf } from "./symbols.js";

export type Network = "paper" | "testnet" | "mainnet";

export interface MarketSnapshot {
  marks: Map<string, number>;
  funding: Map<string, number>; // hourly rate
}

export interface Fill {
  size: number; // signed, what actually filled
  price: number;
  fee: number; // everything paid on the order: exchange fee + yutori's builder fee
  /** yutori's builder fee within `fee`, USD: the protocol's revenue from this fill. */
  protocolFee?: number;
}

export interface TradeIntent {
  user: `0x${string}`;
  coin: string;
  size: number; // signed: buy > 0
  mark: number;
  reduceOnly: boolean;
}

/** What the engine needs to know to trade one coin. */
export interface AssetInfo {
  coin: string;
  asset: number; // Hyperliquid asset id (builder dexes: 100000 + dex × 10000 + index)
  szDecimals: number;
  maxLeverage: number;
  /** The market only allows isolated margin. */
  isolatedOnly: boolean;
}

export interface StopFills {
  /** Still on the book, untriggered. */
  resting: boolean;
  filled: number;
  avgPx: number;
  fee: number;
}

/** One coin on an account: its signed size and, for an isolated position, the margin behind it. */
/** A fill on a trader's account from an order the engine did not send. */
export interface ForeignFill {
  coin: string;
  oid: number;
  sz: string;
  px: string;
  time: number;
  /** Hyperliquid closed the position itself (a liquidation), not someone's order. */
  liquidation: boolean;
}

/**
 * Every order the engine sends carries a client id starting with these 4 bytes ("yutr"), so its own
 * orders can be told from anyone else's in the account's history, even across a restart.
 */
export const OWN_CLOID_PREFIX = "0x79757472";
export const ownCloid = () => `${OWN_CLOID_PREFIX}${randomBytes(12).toString("hex")}` as `0x${string}`;

export interface AccountPosition {
  size: number;
  isolatedMargin: number | null;
}

/**
 * Hyperliquid's per-address allowance of exchange actions (orders, cancels, modifies, margin and
 * leverage updates; info reads are free): 10,000 to start plus 1 per $1 traded since the address
 * began. A batch of n orders or cancels counts n. Past the cap the address gets one action per 10 s;
 * cancels alone may go on to min(cap + 100,000, 2 × cap).
 */
export interface RateLimit {
  used: number;
  cap: number;
  /** Cumulative volume traded, USD. */
  cumVlm: number;
}

/** Hyperliquid refused an action because the address is past its allowance. */
export const isRateLimited = (e: unknown) => /too many cumulative requests/i.test(String((e as Error)?.message ?? e));

export interface Exchange {
  readonly network: Network;
  snapshot(): Promise<MarketSnapshot>;
  assets(): Promise<Map<string, AssetInfo>>;
  /** Live: set cross or isolated leverage on the user's account for this coin. Paper: nothing. */
  setLeverage(user: `0x${string}`, coin: string, isCross: boolean, leverage: number, agentKey: `0x${string}` | null): Promise<void>;
  execute(intent: TradeIntent, agentKey: `0x${string}` | null): Promise<Fill>;
  /** Live only: is `agent` approved for `user` right now? Paper says yes. */
  agentApproved(user: `0x${string}`, agent: `0x${string}`): Promise<boolean>;
  /**
   * Live only: when the user's approval of the agent ends (ms; null: never, undefined: not approved).
   * Hyperliquid gives a named agent 90 days; an option must not outlive the key that trades it.
   */
  agentValidUntil?(user: `0x${string}`, agent: `0x${string}`): Promise<number | null | undefined>;
  /**
   * Live only: fills on the account since `since` (ms) from orders the engine did not send. `cloids`
   * are the engine's resting stops, so a stop placed before a restart still counts as its own.
   */
  foreignFills?(user: `0x${string}`, since: number, cloids: Set<string>): Promise<ForeignFill[]>;
  /** Live only: USDC the user can put up as margin on the coin's dex. Paper says Infinity. */
  freeMargin(user: `0x${string}`, coin: string): Promise<number>;
  /** Live: the user's signed position size in this coin on Hyperliquid right now. Paper: null (unknown). */
  positionSize(user: `0x${string}`, coin: string): Promise<number | null>;
  /** Live: margin behind the user's isolated position in this coin (null if none, cross, or paper). */
  isolatedMargin(user: `0x${string}`, coin: string): Promise<number | null>;
  /**
   * Live, optional: every coin in `coins` on the user's account, read once per dex. A coin the
   * account does not hold is in the map with size 0. Without it the engine reads coin by coin.
   */
  accountPositions?(user: `0x${string}`, coins: string[]): Promise<Map<string, AccountPosition>>;
  /**
   * Live, optional: place or move the position's backstop, a reduce-only stop-market order that
   * Hyperliquid triggers at `triggerPx` whether or not the engine is running. `existing` is the
   * order to move; the client order id in effect afterwards is returned.
   */
  syncStop?(
    user: `0x${string}`,
    coin: string,
    stop: { existing?: `0x${string}`; isBuy: boolean; size: number; triggerPx: number },
    agentKey: `0x${string}` | null,
  ): Promise<`0x${string}`>;
  /** Live, optional: take the backstop off the book (the option closed). */
  cancelStop?(user: `0x${string}`, coin: string, cloid: `0x${string}`, agentKey: `0x${string}` | null): Promise<void>;
  /**
   * Live, optional: what became of a backstop: still resting, or how much of it filled, at what
   * average price and for what fees (exchange plus builder), from the account's own fills.
   */
  stopFills?(user: `0x${string}`, coin: string, cloid: `0x${string}`, since: number): Promise<StopFills>;
  /** Live, optional: take every reduce-only stop on this coin off the account (left from an earlier option). */
  cancelStaleStops?(user: `0x${string}`, coin: string, agentKey: `0x${string}` | null): Promise<number>;
  /** Live, optional: the address's action allowance as Hyperliquid counts it (an info read, free). */
  rateLimit?(user: `0x${string}`): Promise<RateLimit>;
  /** Live: move `usd` of free USDC into the isolated position's margin. Paper: nothing. */
  addMargin(user: `0x${string}`, coin: string, usd: number, long: boolean, agentKey: `0x${string}` | null): Promise<void>;
  /** Live with a builder code: has the user approved at least our fee? Otherwise true. */
  builderApproved(user: `0x${string}`): Promise<boolean>;
  /** The builder code orders carry, if any (shown to the site so it can ask for approval). */
  readonly builder: Builder | null;
}

export interface Builder {
  address: `0x${string}`;
  /** Fee in tenths of a basis point: 50 = 0.05%. Hyperliquid caps perps at 100. */
  feeTenthsBps: number;
}

/** "0.05%" for 50 tenths of a bp, the form approveBuilderFee wants. */
export const builderRate = (b: Builder) => `${(b.feeTenthsBps / 1000).toFixed(4).replace(/0+$/, "").replace(/\.$/, "")}%`;

export const TAKER_FEE = 0.00045;
/** How far through the mark an IOC order may fill. */
export const MAX_SLIPPAGE = 0.01;
const PAPER_SLIPPAGE = 0.0003;

/** The dexes the engine reads: Hyperliquid's main perps and XYZ (stocks, indices, commodities). */
const DEXES = ["", "xyz"] as const;

async function snapshotFrom(info: InfoClient): Promise<MarketSnapshot> {
  const marks = new Map<string, number>();
  const funding = new Map<string, number>();
  // One dex failing leaves the other's positions running: their coins are simply missing this tick.
  const settled = await Promise.allSettled(DEXES.map((dex) => info.metaAndAssetCtxs(dex ? { dex } : undefined)));
  const all = settled.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
  if (all.length === 0) throw (settled[0] as PromiseRejectedResult).reason;
  for (const [meta, ctxs] of all) {
    meta.universe.forEach((asset, i) => {
      const ctx = ctxs[i];
      if (!ctx || asset.isDelisted) return;
      const mark = Number(ctx.markPx);
      if (Number.isFinite(mark) && mark > 0) marks.set(asset.name, mark);
      const rate = Number(ctx.funding);
      if (Number.isFinite(rate)) funding.set(asset.name, rate);
    });
  }
  return { marks, funding };
}

/** Asset ids from the SDK's converter (they differ between mainnet and testnet), limits from meta. */
async function loadAssets(transport: HttpTransport, info: InfoClient): Promise<Map<string, AssetInfo>> {
  const converter = await SymbolConverter.create({ transport, dexs: ["xyz"] });
  const out = new Map<string, AssetInfo>();
  for (const dex of DEXES) {
    const meta = await info.meta(dex ? { dex } : undefined);
    for (const a of meta.universe) {
      if (a.isDelisted) continue;
      const asset = converter.getAssetId(a.name);
      if (asset === undefined) continue;
      out.set(a.name, {
        coin: a.name,
        asset,
        szDecimals: a.szDecimals,
        maxLeverage: a.maxLeverage,
        isolatedOnly: Boolean(a.onlyIsolated) || a.marginMode === "strictIsolated" || a.marginMode === "noCross",
      });
    }
  }
  return out;
}

export class PaperExchange implements Exchange {
  readonly network = "paper" as const;
  constructor(readonly builder: Builder | null = null) {}
  // Paper trades against real mainnet prices and mainnet market rules.
  private transport = new HttpTransport();
  private info = new InfoClient({ transport: this.transport });
  private assetCache: Promise<Map<string, AssetInfo>> | null = null;

  snapshot() {
    return snapshotFrom(this.info);
  }

  assets() {
    this.assetCache ??= loadAssets(this.transport, this.info).catch((e) => {
      this.assetCache = null;
      throw e;
    });
    return this.assetCache;
  }

  async setLeverage() {}

  async positionSize() {
    return null;
  }

  async execute(intent: TradeIntent): Promise<Fill> {
    const px = intent.mark * (1 + Math.sign(intent.size) * PAPER_SLIPPAGE);
    const builderRate = this.builder ? this.builder.feeTenthsBps / 1e5 : 0;
    const notional = Math.abs(intent.size) * px;
    return { size: intent.size, price: px, fee: notional * (TAKER_FEE + builderRate), protocolFee: notional * builderRate };
  }

  async builderApproved() {
    return true;
  }

  async isolatedMargin() {
    return null;
  }

  async addMargin() {}

  async agentApproved() {
    return true;
  }

  async freeMargin() {
    return Number.POSITIVE_INFINITY;
  }
}

/** Hyperliquid's price rule: at most 5 significant figures and 6 − szDecimals decimals. */
export function roundPrice(px: number, szDecimals: number): string {
  const sig = Number(px.toPrecision(5));
  const decimals = Math.max(0, 6 - szDecimals);
  return String(Number(sig.toFixed(decimals)));
}

/** Sizes are rounded toward zero, so the engine never trades more than it decided. */
export function roundSize(size: number, szDecimals: number): number {
  const f = 10 ** szDecimals;
  return Math.trunc(size * f + 1e-6) / f;
}

export class HyperliquidExchange implements Exchange {
  private transport: HttpTransport;
  private info: InfoClient;
  private assetCache: Promise<Map<string, AssetInfo>> | null = null;
  private clients = new Map<string, ExchangeClient>();

  constructor(
    readonly network: "testnet" | "mainnet",
    readonly builder: Builder | null = null,
  ) {
    this.transport = new HttpTransport({ isTestnet: network === "testnet" });
    this.info = new InfoClient({ transport: this.transport });
  }

  snapshot() {
    return snapshotFrom(this.info);
  }

  assets() {
    this.assetCache ??= loadAssets(this.transport, this.info).catch((e) => {
      this.assetCache = null;
      throw e;
    });
    return this.assetCache;
  }

  async setLeverage(user: `0x${string}`, coin: string, isCross: boolean, leverage: number, agentKey: `0x${string}` | null) {
    if (!agentKey) throw new Error("no agent key for this user");
    const a = (await this.assets()).get(coin);
    if (!a) throw new Error(`unknown coin ${coin}`);
    await this.client(agentKey).updateLeverage({ asset: a.asset, isCross, leverage });
  }

  private client(agentKey: `0x${string}`) {
    let c = this.clients.get(agentKey);
    if (!c) {
      c = new ExchangeClient({ transport: this.transport, wallet: privateKeyToAccount(agentKey) });
      this.clients.set(agentKey, c);
    }
    return c;
  }

  async execute(intent: TradeIntent, agentKey: `0x${string}` | null): Promise<Fill> {
    if (!agentKey) throw new Error("no agent key for this user");
    const m = (await this.assets()).get(intent.coin);
    if (!m) throw new Error(`unknown coin ${intent.coin}`);
    const size = roundSize(Math.abs(intent.size), m.szDecimals);
    if (size === 0) return { size: 0, price: intent.mark, fee: 0 };
    const buy = intent.size > 0;
    const limit = intent.mark * (buy ? 1 + MAX_SLIPPAGE : 1 - MAX_SLIPPAGE);
    const res = await this.client(agentKey).order(
      {
        orders: [
          {
            a: m.asset,
            b: buy,
            p: roundPrice(limit, m.szDecimals),
            s: String(size),
            r: intent.reduceOnly,
            t: { limit: { tif: "Ioc" } },
            c: ownCloid(),
          },
        ],
        grouping: "na",
        ...(this.builder ? { builder: { b: this.builder.address, f: this.builder.feeTenthsBps } } : {}),
      },
    );
    const status = res.response.data.statuses[0];
    if (!status || typeof status !== "object" || !("filled" in status)) {
      throw new Error(`order not filled: ${JSON.stringify(status)}`);
    }
    this.noteOwn(status.filled.oid);
    const filled = Number(status.filled.totalSz);
    const px = Number(status.filled.avgPx);
    const builderRate = this.builder ? this.builder.feeTenthsBps / 1e5 : 0;
    const exact = await this.feesFor(intent.user, status.filled.oid).catch(() => null);
    return {
      size: buy ? filled : -filled,
      price: px,
      fee: exact ? exact.total : filled * px * (TAKER_FEE + builderRate),
      protocolFee: exact ? exact.builder : filled * px * builderRate,
    };
  }

  /** Ids of the orders this engine sent (most recent kept), for the sentinel. */
  private own = new Set<number>();
  private noteOwn(oid: number) {
    this.own.add(oid);
    if (this.own.size > 50_000) this.own = new Set([...this.own].slice(-25_000));
  }

  async foreignFills(user: `0x${string}`, since: number, cloids: Set<string>) {
    const fills = await this.info.userFillsByTime({ user, startTime: since });
    const out: ForeignFill[] = [];
    const byOid = new Map<number, boolean>();
    for (const f of fills) {
      if (this.own.has(f.oid)) continue;
      let ours = byOid.get(f.oid);
      if (ours === undefined) {
        // Not noted in this run: the engine's by its client id (its prefix, or a stop it holds), or someone else's.
        const st = await this.info.orderStatus({ user, oid: f.oid }).catch(() => null);
        const cloid = st && st.status === "order" ? ((st.order.order as { cloid?: string | null }).cloid ?? "").toLowerCase() : "";
        ours = cloid.startsWith(OWN_CLOID_PREFIX) || cloids.has(cloid);
        byOid.set(f.oid, ours);
      }
      if (ours) continue;
      const raw = f as { liquidation?: unknown; dir?: string };
      out.push({ coin: f.coin, oid: f.oid, sz: f.sz, px: f.px, time: f.time, liquidation: Boolean(raw.liquidation) || /liquidat/i.test(raw.dir ?? "") });
    }
    return out;
  }

  private feeReads = 0;
  /** Exchange and builder fee actually charged on one order, from the account's fills. */
  private async feesFor(user: `0x${string}`, oid: number): Promise<{ total: number; builder: number } | null> {
    // A few reads at a time; past that the estimate is used, which is what a failed read gives too.
    if (this.feeReads >= 4) return null;
    this.feeReads++;
    const fills = await this.info.userFillsByTime({ user, startTime: Date.now() - 5 * 60_000 }).finally(() => this.feeReads--);
    const mine = fills.filter((f) => f.oid === oid);
    if (mine.length === 0) return null;
    const builder = mine.reduce((sum, f) => sum + Number(f.builderFee ?? 0), 0);
    return { total: mine.reduce((sum, f) => sum + Number(f.fee), 0) + builder, builder };
  }

  async builderApproved(user: `0x${string}`) {
    if (!this.builder) return true;
    const max = await this.info.maxBuilderFee({ user, builder: this.builder.address });
    return max >= this.builder.feeTenthsBps;
  }

  async agentValidUntil(user: `0x${string}`, agent: `0x${string}`) {
    const agents = await this.info.extraAgents({ user });
    const a = agents.find((x) => x.address.toLowerCase() === agent.toLowerCase());
    return a ? (a.validUntil ?? null) : undefined;
  }

  async agentApproved(user: `0x${string}`, agent: `0x${string}`) {
    const agents = await this.info.extraAgents({ user });
    const now = Date.now();
    return agents.some(
      (a) => a.address.toLowerCase() === agent.toLowerCase() && (a.validUntil === null || a.validUntil > now),
    );
  }

  async positionSize(user: `0x${string}`, coin: string) {
    const dex = dexOf(coin);
    const state = await this.info.clearinghouseState(dex ? { user, dex } : { user });
    const p = state.assetPositions.find((a) => a.position.coin === coin);
    return p ? Number(p.position.szi) : 0;
  }

  async accountPositions(user: `0x${string}`, coins: string[]) {
    const out = new Map<string, AccountPosition>();
    const dexes = [...new Set(coins.map(dexOf))];
    const states = await Promise.all(dexes.map((dex) => this.info.clearinghouseState(dex ? { user, dex } : { user })));
    for (const coin of coins) out.set(coin, { size: 0, isolatedMargin: null });
    for (const state of states)
      for (const a of state.assetPositions) {
        if (!out.has(a.position.coin)) continue;
        out.set(a.position.coin, {
          size: Number(a.position.szi),
          isolatedMargin: a.position.leverage.type === "isolated" ? Number(a.position.marginUsed) : null,
        });
      }
    return out;
  }

  async syncStop(
    user: `0x${string}`,
    coin: string,
    stop: { existing?: `0x${string}`; isBuy: boolean; size: number; triggerPx: number },
    agentKey: `0x${string}` | null,
  ): Promise<`0x${string}`> {
    if (!agentKey) throw new Error("no agent key for this user");
    const m = (await this.assets()).get(coin);
    if (!m) throw new Error(`unknown coin ${coin}`);
    const size = roundSize(stop.size, m.szDecimals);
    if (size === 0) throw new Error("backstop size below one lot");
    const order = (cloid: `0x${string}`) => ({
      a: m.asset,
      b: stop.isBuy,
      // A stop-market fills at the market; the limit only bounds how far it may go (10%).
      p: roundPrice(stop.triggerPx * (stop.isBuy ? 1.1 : 0.9), m.szDecimals),
      s: String(size),
      r: true,
      t: { trigger: { isMarket: true, triggerPx: roundPrice(stop.triggerPx, m.szDecimals), tpsl: "sl" as const } },
      c: cloid,
    });
    const client = this.client(agentKey);
    if (stop.existing) {
      try {
        await client.modify({ oid: stop.existing, order: order(stop.existing) });
        return stop.existing;
      } catch (e) {
        // A fresh stop only once the old one is surely off the book: otherwise two would rest.
        const st = await this.info.orderStatus({ user, oid: stop.existing }).catch(() => null);
        if (!st) throw e;
        if (st.status === "order") {
          if (st.order.status === "open") throw e; // still resting: retry the move next tick
          if (st.order.status === "filled" || st.order.status === "triggered") throw new Error("backstop fired");
        }
        // Cancelled or rejected (or unknown to the exchange): place a new one below.
      }
    }
    const cloid = ownCloid();
    const res = await client.order({
      orders: [order(cloid)],
      grouping: "na",
      ...(this.builder ? { builder: { b: this.builder.address, f: this.builder.feeTenthsBps } } : {}),
    });
    const status = res.response.data.statuses[0];
    if (status && typeof status === "object" && "error" in status) throw new Error(`backstop refused: ${String((status as { error: unknown }).error)}`);
    if (status && typeof status === "object" && "resting" in status) this.noteOwn((status as { resting: { oid: number } }).resting.oid);
    return cloid;
  }

  async cancelStop(user: `0x${string}`, coin: string, cloid: `0x${string}`, agentKey: `0x${string}` | null) {
    if (!agentKey) throw new Error("no agent key for this user");
    const m = (await this.assets()).get(coin);
    if (!m) throw new Error(`unknown coin ${coin}`);
    try {
      await this.client(agentKey).cancelByCloid({ cancels: [{ asset: m.asset, cloid }] });
    } catch (e) {
      // Already off the book (it fired, or Hyperliquid dropped it): done. Asking again would fail forever.
      const st = await this.info.orderStatus({ user, oid: cloid }).catch(() => null);
      if (!st || (st.status === "order" && st.order.status === "open")) throw e;
    }
  }

  async rateLimit(user: `0x${string}`): Promise<RateLimit> {
    const r = await this.info.userRateLimit({ user });
    return { used: r.nRequestsUsed, cap: r.nRequestsCap, cumVlm: Number(r.cumVlm) };
  }

  async stopFills(user: `0x${string}`, coin: string, cloid: `0x${string}`, since: number): Promise<StopFills> {
    const st = await this.info.orderStatus({ user, oid: cloid });
    if (st.status !== "order") return { resting: false, filled: 0, avgPx: 0, fee: 0 };
    const status = st.order.status;
    const oid = st.order.order.oid;
    const fills = await this.info.userFillsByTime({ user, startTime: since });
    let mine = fills.filter((f) => f.oid === oid && f.coin === coin);
    // A triggered stop can fill through a child order: then take the fills on this coin, on the
    // stop's side, from the moment it triggered.
    if (mine.length === 0 && (status === "filled" || status === "triggered")) {
      const side = st.order.order.side;
      mine = fills.filter((f) => f.coin === coin && f.side === side && f.time >= st.order.statusTimestamp - 2_000 && f.time <= st.order.statusTimestamp + 60_000);
    }
    const filled = mine.reduce((n, f) => n + Number(f.sz), 0);
    const notional = mine.reduce((n, f) => n + Number(f.sz) * Number(f.px), 0);
    const fee = mine.reduce((n, f) => n + Number(f.fee) + Number(f.builderFee ?? 0), 0);
    return { resting: status === "open", filled, avgPx: filled > 0 ? notional / filled : 0, fee };
  }

  async cancelStaleStops(user: `0x${string}`, coin: string, agentKey: `0x${string}` | null) {
    if (!agentKey) throw new Error("no agent key for this user");
    const m = (await this.assets()).get(coin);
    if (!m) throw new Error(`unknown coin ${coin}`);
    const dex = dexOf(coin);
    const open = await this.info.frontendOpenOrders(dex ? { user, dex } : { user });
    const stale = open.filter((o) => o.coin === coin && o.isTrigger && o.reduceOnly);
    if (stale.length === 0) return 0;
    await this.client(agentKey).cancel({ cancels: stale.map((o) => ({ a: m.asset, o: o.oid })) });
    return stale.length;
  }

  async isolatedMargin(user: `0x${string}`, coin: string) {
    const dex = dexOf(coin);
    const state = await this.info.clearinghouseState(dex ? { user, dex } : { user });
    const p = state.assetPositions.find((a) => a.position.coin === coin);
    if (!p || p.position.leverage.type !== "isolated") return null;
    return Number(p.position.marginUsed);
  }

  async addMargin(user: `0x${string}`, coin: string, usd: number, long: boolean, agentKey: `0x${string}` | null) {
    if (!agentKey) throw new Error("no agent key for this user");
    const a = (await this.assets()).get(coin);
    if (!a) throw new Error(`unknown coin ${coin}`);
    await this.client(agentKey).updateIsolatedMargin({ asset: a.asset, isBuy: long, ntli: Math.round(usd * 1e6) });
  }

  async freeMargin(user: `0x${string}`, coin: string) {
    const dex = dexOf(coin);
    const api = this.network === "mainnet" ? "https://api.hyperliquid.xyz/info" : "https://api.hyperliquid-testnet.xyz/info";
    const post = (body: unknown) => fetch(api, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(10_000) }).then((r) => r.json() as Promise<unknown>);
    const [state, mode, spot] = await Promise.all([
      this.info.clearinghouseState(dex ? { user, dex } : { user }),
      post({ type: "userAbstraction", user }).catch(() => null),
      post({ type: "spotClearinghouseState", user }).catch(() => null) as Promise<{ tokenToAvailableAfterMaintenance?: [number, string][] } | null>,
    ]);
    const perp = Number(state.withdrawable);
    // Unified and portfolio-margin accounts post spot USDC (token 0) as perp collateral,
    // so their free margin sits on the spot side and the perp account reads 0.
    if (mode === "unifiedAccount" || mode === "portfolioMargin") {
      const usdc = spot?.tokenToAvailableAfterMaintenance?.find(([token]) => token === 0)?.[1];
      return perp + Number(usdc ?? 0);
    }
    return perp;
  }
}

export function makeExchange(network: Network, builder: Builder | null = null): Exchange {
  return network === "paper" ? new PaperExchange(builder) : new HyperliquidExchange(network, builder);
}
