import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { roundSize, type AccountPosition, type AssetInfo, type Exchange, type Fill, type MarketSnapshot, type StopFills, type TradeIntent } from "../src/engine/exchange.js";
import { equity, newPosition } from "../src/engine/position.js";
import { BACKSTOP_AT, Runner } from "../src/engine/runner.js";
import { Store } from "../src/engine/store.js";

const user = "0x000000000000000000000000000000000000dEaD" as const;
type Stop = { existing?: `0x${string}`; isBuy: boolean; size: number; triggerPx: number };
const COST = 0.003; // BACKSTOP_COST in runner.ts

/** An exchange that keeps resting backstops the way Hyperliquid would, and can fire them. */
class WithStops implements Exchange {
  readonly network = "testnet" as const;
  readonly builder = null;
  mark = 2000;
  account = 0;
  stops = new Map<string, Stop>();
  fills = new Map<string, StopFills>();
  calls: { kind: "place" | "modify" | "cancel"; stop?: Stop }[] = [];
  trades: TradeIntent[] = [];
  failCancel = 0;
  n = 0;
  async snapshot(): Promise<MarketSnapshot> {
    return { marks: new Map([["ETH", this.mark]]), funding: new Map([["ETH", 0]]) };
  }
  async assets() {
    return new Map<string, AssetInfo>([["ETH", { coin: "ETH", asset: 1, szDecimals: 4, maxLeverage: 25, isolatedOnly: false }]]);
  }
  async setLeverage() {}
  async execute(intent: TradeIntent): Promise<Fill> {
    this.trades.push(intent);
    let size = Math.sign(intent.size) * roundSize(Math.abs(intent.size), 4);
    if (intent.reduceOnly && Math.abs(size) > Math.abs(this.account)) size = -this.account;
    this.account = Math.round((this.account + size) * 1e9) / 1e9;
    return { size, price: this.mark, fee: 0 };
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
  async positionSize() {
    return this.account;
  }
  async accountPositions(_u: `0x${string}`, coins: string[]) {
    return new Map<string, AccountPosition>(coins.map((c) => [c, { size: this.account, isolatedMargin: null }]));
  }
  async isolatedMargin() {
    return null;
  }
  async addMargin() {}
  async syncStop(_u: `0x${string}`, _c: string, stop: Stop): Promise<`0x${string}`> {
    if (stop.existing && this.stops.has(stop.existing)) {
      this.stops.set(stop.existing, stop);
      this.calls.push({ kind: "modify", stop });
      return stop.existing;
    }
    const id = `0x${(++this.n).toString(16).padStart(32, "0")}` as `0x${string}`;
    this.stops.set(id, stop);
    this.calls.push({ kind: "place", stop });
    return id;
  }
  async cancelStop(_u: `0x${string}`, _c: string, cloid: `0x${string}`) {
    if (this.failCancel > 0) {
      this.failCancel--;
      throw new Error("429 Too Many Requests");
    }
    this.stops.delete(cloid);
    this.calls.push({ kind: "cancel" });
  }
  async stopFills(_u: `0x${string}`, _c: string, cloid: `0x${string}`): Promise<StopFills> {
    return this.fills.get(cloid) ?? { resting: this.stops.has(cloid), filled: 0, avgPx: 0, fee: 0 };
  }
  async cancelStaleStops() {
    const n = this.stops.size;
    this.stops.clear();
    return n;
  }
  /** The market reaches a stop: Hyperliquid sells `share` of the account at `px`. */
  fire(cloid: string, px: number, share = 1) {
    const sold = Math.round(Math.abs(this.account) * share * 1e4) / 1e4;
    this.fills.set(cloid, { resting: share < 1, filled: sold, avgPx: px, fee: sold * px * 0.00095 });
    if (share >= 1) this.stops.delete(cloid);
    this.account = Math.round((this.account - Math.sign(this.account) * sold) * 1e9) / 1e9;
  }
}

function setup(side: "call" | "put" = "call", backstopOn = true) {
  const ex = new WithStops();
  const store = new Store(join(tmpdir(), `yutori-bs-${randomBytes(4).toString("hex")}.json`), randomBytes(32));
  store.putAgent(user, user, `0x${"11".repeat(32)}`);
  const runner = new Runner(ex, store, { tickMs: 60_000, log: () => {} });
  const pos = newPosition("b1", { user, symbol: "ETH", coin: "ETH", margin: "isolated", leverage: 10, side, moneyness: 1, days: 30, budget: 100 }, 2000, 0.6, "realized", Date.now());
  pos.backstopOn = backstopOn;
  store.addPosition(pos);
  return { ex, runner, pos, store };
}

const reconcile = async (runner: Runner) => {
  (runner as unknown as { lastReconcileAt: number }).lastReconcileAt = 0;
  await runner.tick();
};

describe("backstop", () => {
  it("rests where the option, after the stop's own costs, would have lost exactly its budget", async () => {
    const { ex, runner, pos } = setup("call");
    await runner.tick();
    expect(pos.held).toBeGreaterThan(0);
    const b = pos.backstop!;
    expect(b.px).toBeLessThan(ex.mark);
    expect(equity(pos, b.px) - Math.abs(pos.held) * b.px * COST).toBeCloseTo(-pos.budget * BACKSTOP_AT, 6);
    expect(b.size).toBeCloseTo(Math.abs(pos.held), 9);
    expect(ex.calls[0]!.stop!.isBuy).toBe(false);
  });

  it("for a put it is a buy stop above the market", async () => {
    const { ex, runner, pos } = setup("put");
    await runner.tick();
    expect(pos.held).toBeLessThan(0);
    expect(pos.backstop!.px).toBeGreaterThan(ex.mark);
    expect(ex.calls[0]!.stop!.isBuy).toBe(true);
  });

  it("moves the same order when the hedge changes, and is left alone when nothing does", async () => {
    const { ex, runner, pos } = setup("call");
    await runner.tick();
    const first = pos.backstop!.cloid;
    await runner.tick();
    expect(ex.calls.length).toBe(1);
    ex.mark = 2100;
    await runner.tick();
    expect(ex.calls.at(-1)!.kind).toBe("modify");
    expect(pos.backstop!.cloid).toBe(first);
  });

  it("is cancelled when the option closes; a failed cancel is retried until it is gone", async () => {
    const { ex, runner, pos } = setup("call");
    await runner.tick();
    ex.failCancel = 1;
    await runner.close(pos);
    expect(pos.status).toBe("closed");
    expect(ex.stops.size).toBe(1); // the cancel failed
    // Another option keeps the loop ticking; the stale stop goes on the next tick.
    const other = newPosition("b2", { user, symbol: "ETH", coin: "ETH", margin: "isolated", leverage: 10, side: "put", moneyness: 1, days: 30, budget: 100 }, 2000, 0.6, "realized", Date.now());
    (runner as unknown as { store: Store }).store.addPosition(other);
    await runner.tick();
    expect([...ex.stops.values()].some((s) => s.isBuy === false)).toBe(false);
  });

  it("when it fires in a gap, the real fill price is booked, past the budget, so Hard Floor sees the gap", async () => {
    const { ex, runner, pos } = setup("call");
    await runner.tick();
    const b = pos.backstop!;
    const gapPx = b.px * 0.97; // the market gapped 3% through the stop
    ex.mark = gapPx;
    ex.fire(b.cloid, gapPx);
    await reconcile(runner);
    expect(pos.status).toBe("closed");
    expect(pos.closeReason).toBe("floor");
    expect(ex.account).toBe(0);
    expect(equity(pos, gapPx)).toBeLessThan(-pos.budget * 1.05); // the gap is on the books
    expect(pos.closeEquity!).toBeLessThan(-pos.budget * 1.05); // and is what a cover is measured from
  });

  it("a partly filled stop is booked as filled and the rest is closed, never hedged back up", async () => {
    const { ex, runner, pos } = setup("call");
    await runner.tick();
    const b = pos.backstop!;
    ex.mark = b.px * 0.999;
    ex.fire(b.cloid, b.px, 0.5);
    await runner.tick(); // the mark is past the stop: the step settles it before trading
    expect(pos.status).toBe("closed");
    expect(ex.account).toBe(0);
    expect(ex.trades.slice(1).every((t) => t.reduceOnly)).toBe(true); // only closing orders after the hedge
  });

  it("a wick through the stop and back: the next resize finds the stop filled instead of buying back", async () => {
    const { ex, runner, pos } = setup("call");
    await runner.tick();
    const b = pos.backstop!;
    ex.fire(b.cloid, b.px); // filled on a wick between two ticks
    ex.mark = 2150; // back above, well past the band: the engine would buy
    const before = ex.trades.length;
    await runner.tick();
    expect(pos.status).toBe("closed");
    expect(ex.trades.slice(before).every((t) => t.reduceOnly)).toBe(true);
  });

  it("is taken off once there is no price at which the budget could be lost", async () => {
    const { ex, runner, pos } = setup("call");
    await runner.tick();
    expect(ex.stops.size).toBe(1);
    pos.cash += 1e6; // the hedge has made far more than it holds
    ex.mark = 2001;
    await runner.tick();
    expect(pos.backstop).toBeUndefined();
    expect(ex.stops.size).toBe(0);
  });

  it("positions opened before it existed are left exactly as they were", async () => {
    const { ex, runner, pos } = setup("call", false);
    await runner.tick();
    expect(pos.backstop).toBeUndefined();
    expect(ex.calls.length).toBe(0);
  });
});

describe("Hard Floor cover paid in part", () => {
  it("records what the pool really paid and asks for the rest an hour later", async () => {
    const asked: number[] = [];
    let limit = 0.5; // the guard lets half through now
    let paidSoFar = 0;
    const token = {
      priceUsd: 1,
      async cover(_u: string, tokens: number) {
        asked.push(tokens);
        const paid = tokens * limit;
        paidSoFar += paid;
        return { hash: "0xcover", paid };
      },
      async coverState() {
        return { max: 1e12, covered: paidSoFar };
      },
    };
    const proxy = new Proxy(token, { get: (o, k) => (k in o ? o[k as keyof typeof o] : k === "then" ? undefined : async () => undefined) });
    const { ex, store } = setup("call");
    const runner = new Runner(ex, store, { tickMs: 60_000, log: () => {}, token: proxy as never });
    const pos = store.positions()[0]!;
    pos.hardFloor = true;
    await runner.tick();
    ex.mark = 1000; // a gap far past the floor
    await runner.tick();
    expect(pos.status).toBe("closed");
    const first = asked[0]!;
    expect(pos.covered).toBeCloseTo(first / 2, 6);
    expect(pos.coverOwed).toBe(true);
    await runner.tick();
    expect(asked.length).toBe(1); // not before the hour
    pos.coverRetryAt = Date.now() - 1;
    limit = 1;
    await runner.tick();
    expect(asked[1]).toBeCloseTo(first / 2, 6);
    expect(pos.covered).toBeCloseTo(first, 6);
    expect(pos.coverOwed).toBeUndefined();
  });
});

describe("Hard Floor cover in flight", () => {
  it("a cover sent without its receipt seen is never sent again while it may still mine", async () => {
    const asked: number[] = [];
    let state: "pending" | "success" = "pending";
    let landed = 0;
    let first = true;
    const token = {
      priceUsd: 1,
      async cover(_u: string, tokens: number) {
        asked.push(tokens);
        if (first) {
          first = false;
          throw Object.assign(new Error("receipt not seen"), { sentHash: "0xslow" });
        }
        landed += tokens;
        return { hash: "0xcover", paid: tokens };
      },
      async coverState() {
        return { max: 1e12, covered: landed + (state === "success" ? asked[0]! : 0) };
      },
      async txState() {
        return state;
      },
      // Its receipt, once mined: the guard paid what it asked for.
      async coverResult(hash: string) {
        return state === "success" ? { hash, paid: asked[0]! } : null;
      },
    };
    const proxy = new Proxy(token, { get: (o, k) => (k in o ? o[k as keyof typeof o] : k === "then" ? undefined : async () => undefined) });
    const { ex, store } = setup("call");
    const runner = new Runner(ex, store, { tickMs: 60_000, log: () => {}, token: proxy as never });
    const pos = store.positions()[0]!;
    pos.hardFloor = true;
    await runner.tick();
    ex.mark = 1000;
    await runner.tick(); // closes; the cover goes out, its receipt unseen
    expect(asked.length).toBe(1);
    for (let i = 0; i < 3; i++) {
      pos.coverRetryAt = Date.now() - 1;
      await runner.tick(); // still pending: nothing sent
    }
    expect(asked.length).toBe(1);
    state = "success"; // it mined
    pos.coverRetryAt = Date.now() - 1;
    await runner.tick();
    expect(asked.length).toBe(1); // the guard counted it: nothing more owed
    expect(pos.coverOwed).toBeUndefined();
  });
});
