import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MAX_SLIPPAGE, roundSize, type AccountPosition, type AssetInfo, type Exchange, type Fill, type MarketSnapshot, type StopFills, type TradeIntent } from "../src/engine/exchange.js";
import { decide, DEFAULT_RULES, MIN_ORDER_USD, newPosition, RESIZE_MIN_USD, resizeBand, targetHeld, type Position } from "../src/engine/position.js";
import { LIMITED_SPACING_MS, Runner } from "../src/engine/runner.js";
import { Store } from "../src/engine/store.js";

const user = "0x000000000000000000000000000000000000dEaD" as const;
type Stop = { existing?: `0x${string}`; isBuy: boolean; size: number; triggerPx: number };
type Kind = "resize" | "close" | "stopPlace" | "stopModify" | "cancel" | "margin" | "leverage";
const RATE_LIMITED = "Too many cumulative requests sent (32255 > 15571) for cumulative volume traded $5813.";

/**
 * A live-looking exchange that counts every exchange action (what Hyperliquid's per-address limit
 * counts), keeps one resting stop per position and an isolated margin that moves with the PnL.
 * `cap`: past this many actions it answers as Hyperliquid does, one action per 10 s.
 */
class Counting implements Exchange {
  readonly network = "testnet" as const;
  readonly builder = null;
  marks = new Map<string, number>();
  account = new Map<string, number>();
  flow = new Map<string, number>();
  deposited = new Map<string, number>();
  stops = new Map<string, Stop & { coin: string }>();
  n = 0;
  sent: Kind[] = [];
  refused: Kind[] = [];
  cap = Infinity;
  lastPass = -Infinity;
  /** IOC orders find no liquidity (a thin book, a market closed for the night). */
  noFill = false;
  async snapshot(): Promise<MarketSnapshot> {
    return { marks: new Map(this.marks), funding: new Map([...this.marks.keys()].map((c) => [c, 0.0000125])) };
  }
  async assets() {
    return new Map<string, AssetInfo>([...this.marks.keys()].map((c) => [c, { coin: c, asset: 1, szDecimals: 5, maxLeverage: 40, isolatedOnly: false }]));
  }
  private act(kind: Kind) {
    // Cancels have a higher allowance on Hyperliquid (min(cap + 100,000, 2 × cap)).
    if (this.sent.length >= this.cap && kind !== "cancel") {
      const now = Date.now();
      if (now - this.lastPass < 10_000) {
        this.refused.push(kind);
        throw new Error(RATE_LIMITED);
      }
      this.lastPass = now;
    }
    this.sent.push(kind);
  }
  async setLeverage() {
    this.act("leverage");
  }
  async execute(intent: TradeIntent): Promise<Fill> {
    this.act(intent.reduceOnly ? "close" : "resize");
    if (this.noFill) throw new Error(`order not filled: {"error":"Order could not immediately match against any resting orders."}`);
    const mark = this.marks.get(intent.coin)!;
    const acc = this.account.get(intent.coin) ?? 0;
    let size = Math.sign(intent.size) * roundSize(Math.abs(intent.size), 5);
    if (intent.reduceOnly && Math.abs(size) > Math.abs(acc)) size = -acc;
    if (Math.abs(size) * mark < 10 && !intent.reduceOnly) throw new Error(`order not filled: {"error":"Order must have minimum value of $10."}`);
    const next = Math.round((acc + size) * 1e9) / 1e9;
    // Hyperliquid takes initial margin on what the order adds.
    if (Math.abs(next) > Math.abs(acc)) this.deposited.set(intent.coin, (this.deposited.get(intent.coin) ?? 0) + (Math.abs(next) - Math.abs(acc)) * mark / 10);
    this.account.set(intent.coin, next);
    if (next === 0 && this.flatCancels) for (const [id, s] of this.stops) if (s.coin === intent.coin) this.stops.delete(id);
    this.flow.set(intent.coin, (this.flow.get(intent.coin) ?? 0) - size * mark);
    return { size, price: mark, fee: Math.abs(size) * mark * 0.00045 };
  }
  async agentApproved() {
    return true;
  }
  async freeMargin() {
    return 1e9;
  }
  async builderApproved() {
    return true;
  }
  async positionSize(_u: `0x${string}`, coin: string) {
    return this.account.get(coin) ?? 0;
  }
  async accountPositions(_u: `0x${string}`, coins: string[]) {
    return new Map<string, AccountPosition>(coins.map((c) => [c, { size: this.account.get(c) ?? 0, isolatedMargin: this.margin(c) }]));
  }
  private margin(coin: string) {
    const acc = this.account.get(coin) ?? 0;
    if (acc === 0) return null;
    return (this.deposited.get(coin) ?? 0) + (this.flow.get(coin) ?? 0) + acc * this.marks.get(coin)!;
  }
  async isolatedMargin(_u: `0x${string}`, coin: string) {
    return this.margin(coin);
  }
  async addMargin(_u: `0x${string}`, coin: string, usd: number) {
    this.act("margin");
    this.deposited.set(coin, (this.deposited.get(coin) ?? 0) + usd);
  }
  async syncStop(_u: `0x${string}`, coin: string, stop: Stop): Promise<`0x${string}`> {
    if (stop.existing && this.stops.has(stop.existing)) {
      this.act("stopModify");
      this.stops.set(stop.existing, { ...stop, coin });
      return stop.existing;
    }
    this.act("stopPlace");
    const id = `0x${(++this.n).toString(16).padStart(32, "0")}` as `0x${string}`;
    this.stops.set(id, { ...stop, coin });
    return id;
  }
  /** Reduce-only stops are taken off the book when the position goes flat (as a fired or closed stop is). */
  flatCancels = false;
  async cancelStop(_u: `0x${string}`, _c: string, cloid: `0x${string}`) {
    this.act("cancel");
    if (!this.stops.delete(cloid)) throw new Error("Order was never placed, already canceled, or filled.");
  }
  async stopFills(_u: `0x${string}`, _c: string, cloid: `0x${string}`): Promise<StopFills> {
    return { resting: this.stops.has(cloid), filled: 0, avgPx: 0, fee: 0 };
  }
  async cancelStaleStops() {
    return 0;
  }
}

interface Bar {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
}
// Real BTC 1m bars, fetched by scripts/stress (not kept in git): without them the bar-driven part is skipped.
const BARS = join(__dirname, "..", "data", "stress", "bars-BTC-1m.json");
const bars = (existsSync(BARS) ? JSON.parse(readFileSync(BARS, "utf8")) : []) as Bar[];

/** Prices inside a 1m bar, one per 5 s tick: open, the nearer extreme, the other, close. */
function path(b: Bar): number[] {
  const pts = b.c >= b.o ? [b.o, b.l, b.h, b.c] : [b.o, b.h, b.l, b.c];
  const out: number[] = [];
  for (let i = 0; i < 12; i++) {
    const x = (i / 11) * 3;
    const k = Math.min(2, Math.floor(x));
    out.push(pts[k]! + (pts[k + 1]! - pts[k]!) * (x - k));
  }
  return out;
}

interface Run {
  ex: Counting;
  positions: Position[];
  hours: number;
  perHour: Record<Kind | "total" | "refused", number>;
}

/**
 * `count` positions of one trader on BTC, opened at the first bar and run tick by tick (5 s) over
 * `hours` of real 1m bars. Returns exchange actions per position-hour by kind.
 */
async function simulate(o: { hours: number; count?: number; days?: number; budget?: number; from?: number; setup?: (ex: Counting) => void; during?: (ex: Counting, minute: number, positions: Position[]) => void }): Promise<Run> {
  const ex = new Counting();
  o.setup?.(ex);
  const store = new Store(join(tmpdir(), `yutori-rl-${randomBytes(4).toString("hex")}.json`), randomBytes(32));
  (store as unknown as { save: () => Promise<void> }).save = async () => {};
  store.putAgent(user, user, `0x${"11".repeat(32)}`);
  const runner = new Runner(ex, store, { tickMs: 5_000, log: () => {}, rules: { band: 0.05, floorBuffer: 0.03, shrinkAt: [0.7, 0.9] } });
  const from = o.from ?? 0;
  const t0 = bars[from]!.t;
  vi.setSystemTime(t0);
  const positions: Position[] = [];
  const count = o.count ?? 1;
  for (let i = 0; i < count; i++) {
    const coin = `BTC${i}`;
    ex.marks.set(coin, bars[from]!.o);
    const pos = newPosition(`p${i}`, { user, symbol: coin, coin, margin: "isolated", leverage: 10, side: i % 2 ? "put" : "call", moneyness: 1, days: o.days ?? 1, budget: o.budget ?? 25 }, bars[from]!.o, 0.5, "realized", t0);
    pos.marginGuard = true;
    pos.backstopOn = true;
    pos.shrinkAt = [0.7, 0.9];
    await ex.setLeverage();
    store.addPosition(pos);
    positions.push(pos);
  }
  const minutes = Math.round(o.hours * 60);
  for (let m = 0; m < minutes; m++) {
    const b = bars[from + m]!;
    o.during?.(ex, m, positions);
    const px = path(b);
    for (let k = 0; k < 12; k++) {
      vi.setSystemTime(b.t + k * 5_000);
      for (const c of ex.marks.keys()) ex.marks.set(c, px[k]!);
      await runner.tick();
    }
  }
  const posHours = count * o.hours;
  const perHour = { resize: 0, close: 0, stopPlace: 0, stopModify: 0, cancel: 0, margin: 0, leverage: 0, total: 0, refused: 0 } as Run["perHour"];
  for (const k of ex.sent) perHour[k] += 1 / posHours;
  perHour.total = ex.sent.length / posHours;
  perHour.refused = ex.refused.length / posHours;
  return { ex, positions, hours: o.hours, perHour };
}

const fmt = (r: Run) => Object.fromEntries(Object.entries(r.perHour).map(([k, v]) => [k, Math.round(v * 10) / 10]));

describe.skipIf(bars.length === 0)("exchange actions per position-hour (5 s ticks over real BTC 1m bars)", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("a normal day stays at a handful per position-hour", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const r = await simulate({ hours: 6, count: 2 });
    const r7 = await simulate({ hours: 6, count: 2, days: 7, budget: 100 });
    console.log("normal, 1d ATM $25:", fmt(r), "\nnormal, 7d ATM $100:", fmt(r7));
    expect(r.perHour.total).toBeLessThan(15);
    expect(r7.perHour.total).toBeLessThan(5);
  }, 120_000);

  it("a 1-day option over its whole life, expiry included", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const r = await simulate({ hours: 24.5, count: 2 });
    console.log("1d option, whole life:", fmt(r));
    expect(r.positions.every((p) => p.status === "closed" && p.closeReason === "expiry")).toBe(true);
    expect(r.perHour.total).toBeLessThan(15);
  }, 300_000);

  it("a thin book: a close that cannot fill is tried again backing off, not every tick", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    // No liquidity from minute 30 to 90; the resize failures close the option, and the close waits for the book.
    const r = await simulate({ hours: 2, count: 1, during: (ex, m) => (ex.noFill = m >= 30 && m < 90) });
    console.log("thin book:", fmt(r));
    expect(r.positions[0]!.status).toBe("closed");
    expect(r.perHour.close).toBeLessThan(40); // was 356: one try per 5 s tick
  }, 120_000);

  it("a closed option whose stop is already gone: the cancel backs off instead of repeating every tick", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const r = await simulate({
      hours: 3,
      count: 2,
      setup: (ex) => (ex.flatCancels = true),
      during: (_ex, m, ps) => {
        if (m === 60) ps[0]!.closing = "manual";
      },
    });
    console.log("stop gone at close:", fmt(r));
    expect(r.positions[0]!.status).toBe("closed");
    expect(r.perHour.cancel).toBeLessThan(5); // was 240: 720 an hour for the closed option, for as long as the engine ran
  }, 120_000);

  it("past the cap: hedging pauses for the trader, nothing is counted as an error, and refusals stay rare", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const r = await simulate({ hours: 2, count: 3, setup: (ex) => (ex.cap = 20) });
    console.log("past the cap:", fmt(r));
    expect(r.positions.every((p) => p.status === "open" && p.errors === 0)).toBe(true);
    // With no allowance read, one try per trader per 10 minutes finds out whether it has room again.
    expect(r.perHour.refused).toBeLessThanOrEqual(2);
  }, 120_000);
});

/** A one-position runner on the counting exchange, with alerts and logs kept. */
function small(o: { cap?: number; readable?: boolean } = {}) {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(1_800_000_000_000);
  const ex = new Counting();
  ex.cap = o.cap ?? Infinity;
  ex.marks.set("BTC", 60_000);
  if (o.readable) (ex as Counting & { rateLimit?: unknown }).rateLimit = async () => ({ used: ex.sent.length, cap: ex.cap, cumVlm: 1000 });
  const store = new Store(join(tmpdir(), `yutori-rl-${randomBytes(4).toString("hex")}.json`), randomBytes(32));
  (store as unknown as { save: () => Promise<void> }).save = async () => {};
  store.putAgent(user, user, `0x${"11".repeat(32)}`);
  const alerts: string[] = [];
  const runner = new Runner(ex, store, { tickMs: 5_000, log: () => {}, alert: async (_l, t) => void alerts.push(t) });
  const pos = newPosition("s1", { user, symbol: "BTC", coin: "BTC", margin: "isolated", leverage: 10, side: "call", moneyness: 1, days: 7, budget: 100 }, 60_000, 0.5, "realized", Date.now());
  pos.backstopOn = true;
  store.addPosition(pos);
  const tickAt = async (dt: number) => {
    vi.setSystemTime(Date.now() + dt);
    await runner.tick();
  };
  return { ex, store, runner, pos, alerts, tickAt };
}

describe("Hyperliquid's request allowance", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("the resize band is a share of the option and never under one order's minimum", () => {
    const p = { units: 2 };
    expect(resizeBand(p, 60_000, DEFAULT_RULES)).toBeCloseTo(0.1, 12); // 5% of 2 BTC
    expect(resizeBand({ units: 0.003 }, 60_000, DEFAULT_RULES)).toBeCloseTo(RESIZE_MIN_USD / 60_000, 12);
    expect(RESIZE_MIN_USD * (1 - MAX_SLIPPAGE)).toBeGreaterThan(MIN_ORDER_USD);
  });

  it("inside the band nothing trades, outside it resizes to the target; the floor closes either way", () => {
    const pos = newPosition("b1", { user, symbol: "BTC", coin: "BTC", margin: "cross", leverage: 5, side: "call", moneyness: 1, days: 7, budget: 100 }, 60_000, 0.5, "realized", 0);
    const target = targetHeld(pos, 60_000, 0);
    const band = resizeBand(pos, 60_000);
    pos.held = target - band * 0.9;
    pos.cash = -pos.held * 60_000;
    expect(decide(pos, 60_000, 0).kind).toBe("hold");
    pos.held = target - band * 1.1;
    pos.cash = -pos.held * 60_000;
    expect(decide(pos, 60_000, 0)).toEqual({ kind: "resize", target });
    // Held inside the band, but the loss is at the floor: it closes.
    pos.held = target - band * 0.9;
    pos.cash = -pos.held * 60_000 - pos.budget;
    expect(decide(pos, 60_000, 0)).toEqual({ kind: "close", reason: "floor" });
  });

  it("a refusal for the allowance pauses resizes for the trader, alerts once, and is not an error", async () => {
    const { ex, pos, alerts, tickAt, runner } = small();
    await tickAt(0);
    expect(pos.held).toBeGreaterThan(0);
    ex.cap = ex.sent.length; // from here one action per 10 s
    ex.lastPass = Date.now();
    ex.marks.set("BTC", 63_000); // far past the band
    await tickAt(5_000);
    expect(ex.refused).toEqual(["resize"]);
    expect(pos.errors).toBe(0);
    expect(alerts).toHaveLength(1);
    const before = ex.sent.length + ex.refused.length;
    for (let i = 0; i < 60; i++) await tickAt(5_000); // five minutes of ticks
    expect(ex.sent.length + ex.refused.length).toBe(before); // no resize, no stop move: nothing went out
    expect(alerts).toHaveLength(1);
    expect(pos.status).toBe("open");
    const row = runner.rateLimits().find((r) => r.user === user.toLowerCase())!;
    expect(row.limited).toBe(true);
    expect(row.used).toBe(32255);
    expect(row.cap).toBe(15571);
    expect(row.sentByKind.resize).toBeGreaterThan(0);
  });

  it("past the allowance a close still goes out, spaced one per 12 s per trader", async () => {
    const { ex, store, pos, tickAt } = small();
    const other = newPosition("s2", { user, symbol: "BTC", coin: "BTC2", margin: "isolated", leverage: 10, side: "put", moneyness: 1, days: 7, budget: 100 }, 60_000, 0.5, "realized", Date.now());
    ex.marks.set("BTC2", 60_000);
    store.addPosition(other);
    await tickAt(0);
    ex.cap = ex.sent.length;
    ex.lastPass = Date.now();
    ex.marks.set("BTC", 63_000);
    await tickAt(5_000); // refused: the trader is now past it
    pos.closing = "manual";
    other.closing = "manual";
    const times: number[] = [];
    const closes = () => ex.sent.filter((k) => k === "close").length;
    for (let i = 0; i < 12 && (pos.status === "open" || other.status === "open"); i++) {
      const before = closes();
      await tickAt(5_000);
      expect(closes() - before).toBeLessThanOrEqual(1);
      if (closes() > before) times.push(Date.now());
    }
    expect(pos.status).toBe("closed");
    expect(other.status).toBe("closed");
    expect(ex.refused).toEqual(["resize"]); // nothing after the first refusal was wasted
    expect(times.length).toBeGreaterThanOrEqual(2);
    for (let i = 1; i < times.length; i++) expect(times[i]! - times[i - 1]!).toBeGreaterThanOrEqual(LIMITED_SPACING_MS);
  });

  it("the allowance is read (free) and hedging resumes once the trader is back under it", async () => {
    const { ex, pos, tickAt, runner } = small({ readable: true });
    await tickAt(0);
    ex.cap = ex.sent.length;
    ex.lastPass = Date.now();
    ex.marks.set("BTC", 63_000);
    await tickAt(5_000);
    expect(runner.rateLimits()[0]!.limited).toBe(true);
    const held = pos.held;
    ex.cap = 1e6; // volume traded since raised it
    for (let i = 0; i < 13; i++) await tickAt(5_000); // a minute: read again
    expect(runner.rateLimits()[0]!.limited).toBe(false);
    expect(pos.held).toBeGreaterThan(held);
  });

  it("new options are refused with a clear message when the account is near its cap", async () => {
    const { ex, runner } = small({ readable: true, cap: 300 });
    const req = { user, symbol: "BTC", coin: "BTC", margin: "isolated" as const, leverage: 10, side: "call" as const, moneyness: 1, days: 7, budget: 100 };
    await expect(runner.open(req)).rejects.toMatchObject({ status: 429, message: expect.stringMatching(/used 0 of the 300 actions/) });
    ex.cap = 10_000;
    await expect(runner.open(req)).rejects.toMatchObject({ status: 429 }); // the read is a minute old: still the last answer
    vi.setSystemTime(Date.now() + 61_000);
    expect(ex.sent).toEqual([]); // nothing was sent for the refused opens
  });

  it("a failed resize is tried again on the next tick, then backing off; success clears it", async () => {
    const { ex, pos, tickAt } = small();
    await tickAt(0);
    ex.noFill = true;
    ex.marks.set("BTC", 63_000);
    const tries = () => ex.sent.filter((k) => k === "resize").length;
    const t0 = tries();
    await tickAt(5_000); // fails
    await tickAt(5_000); // next tick: fails again
    expect(tries() - t0).toBe(2);
    await tickAt(5_000); // waits 10 s
    expect(tries() - t0).toBe(2);
    await tickAt(5_000);
    expect(tries() - t0).toBe(3);
    ex.noFill = false;
    for (let i = 0; i < 8; i++) await tickAt(5_000);
    expect(pos.status).toBe("open");
    expect(pos.errors).toBe(0);
  });
});
