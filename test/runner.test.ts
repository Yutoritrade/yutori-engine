import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { AssetInfo, Exchange, Fill, MarketSnapshot, TradeIntent } from "../src/engine/exchange.js";
import { marginNeeded, newPosition } from "../src/engine/position.js";
import { Runner } from "../src/engine/runner.js";
import { Store } from "../src/engine/store.js";

const user = "0x000000000000000000000000000000000000dEaD" as const;

/** A live-looking exchange whose account size the test controls. */
class FakeLive implements Exchange {
  readonly network = "testnet" as const;
  readonly builder = null;
  account = 0;
  trades: TradeIntent[] = [];
  async snapshot(): Promise<MarketSnapshot> {
    return { marks: new Map([["ETH", 2000]]), funding: new Map([["ETH", 0]]) };
  }
  async assets() {
    return new Map<string, AssetInfo>([["ETH", { coin: "ETH", asset: 1, szDecimals: 4, maxLeverage: 25, isolatedOnly: false }]]);
  }
  async setLeverage() {}
  async execute(intent: TradeIntent): Promise<Fill> {
    this.trades.push(intent);
    this.account += intent.size;
    return { size: intent.size, price: intent.mark, fee: 0 };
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
  /** Isolated margin on the account, and every top-up the engine asked for. */
  margin: number | null = 1;
  topUps: number[] = [];
  async isolatedMargin() {
    return this.margin;
  }
  async addMargin(_u: string, _c: string, usd: number) {
    this.topUps.push(usd);
    this.margin = (this.margin ?? 0) + usd;
  }
}

describe("runner reconciliation", () => {
  it("takes the account's size when it drifts from the engine's book", async () => {
    const ex = new FakeLive();
    const store = new Store(join(tmpdir(), `yutori-runner-${randomBytes(4).toString("hex")}.json`), randomBytes(32));
    store.putAgent(user, user, `0x${"11".repeat(32)}`);
    const runner = new Runner(ex, store, { tickMs: 60_000, log: () => {} });

    const pos = newPosition(
      "p1",
      { user, symbol: "ETH", coin: "ETH", margin: "cross", leverage: 5, side: "call", moneyness: 1, days: 7, budget: 100 },
      2000,
      0.6,
      "realized",
      Date.now(),
    );
    store.addPosition(pos);
    await runner.tick(); // buys the initial delta
    expect(pos.held).toBeGreaterThan(0);
    expect(ex.account).toBeCloseTo(pos.held, 9);

    // The user closes part of it by hand on Hyperliquid.
    ex.account = pos.held / 2;
    (runner as unknown as { lastReconcileAt: number }).lastReconcileAt = 0;
    await runner.tick();
    expect(pos.log.some((l) => l.kind === "error" && l.text.includes("taking the account's size"))).toBe(true);
    // After taking the account's size, the same tick resizes back to the delta.
    expect(ex.account).toBeCloseTo(pos.held, 9);
    expect(ex.trades.length).toBe(2);
  });
});

describe("isolated margin guard", () => {
  const setup = () => {
    const ex = new FakeLive();
    const store = new Store(join(tmpdir(), `yutori-guard-${randomBytes(4).toString("hex")}.json`), randomBytes(32));
    store.putAgent(user, user, `0x${"11".repeat(32)}`);
    const runner = new Runner(ex, store, { tickMs: 60_000, log: () => {} });
    const pos = newPosition(
      "g1",
      { user, symbol: "ETH", coin: "ETH", margin: "isolated", leverage: 25, side: "call", moneyness: 1, days: 30, budget: 10 },
      2000,
      0.6,
      "realized",
      Date.now(),
    );
    return { ex, store, runner, pos };
  };
  const reconcileNow = async (runner: Runner) => {
    (runner as unknown as { lastReconcileAt: number }).lastReconcileAt = 0;
    await runner.tick();
  };

  it("tops a guarded position's margin up to the budget plus maintenance", async () => {
    const { ex, store, runner, pos } = setup();
    pos.marginGuard = true;
    store.addPosition(pos);
    await reconcileNow(runner); // buys the initial delta (reconcile runs before the trade)
    await reconcileNow(runner); // now there is a perp: top up its margin
    const target = marginNeeded(10, pos.units * 2000, 25);
    expect(ex.topUps.length).toBe(1);
    expect(ex.margin).toBeCloseTo(target, 6);
    expect(target).toBeGreaterThan(10); // the floor (-$9.70) now comes before any liquidation
    // Already enough: no second top-up.
    await reconcileNow(runner);
    expect(ex.topUps.length).toBe(1);
  });

  it("closes the option as liquidated when the perp disappears from the account", async () => {
    const { ex, store, runner, pos } = setup();
    pos.marginGuard = true;
    store.addPosition(pos);
    await reconcileNow(runner);
    await reconcileNow(runner);
    const trades = ex.trades.length;
    ex.account = 0; // Hyperliquid liquidated it
    await reconcileNow(runner);
    expect(pos.status).toBe("closed");
    expect(pos.closeReason).toBe("liquidated");
    expect(ex.trades.length).toBe(trades); // it did not buy the perp back
  });

  it("leaves positions opened before the guard exactly as they were", async () => {
    const { ex, store, runner, pos } = setup(); // no marginGuard: an older position
    store.addPosition(pos);
    await reconcileNow(runner);
    await reconcileNow(runner);
    expect(ex.topUps.length).toBe(0); // no margin moves on an older position
    ex.account = 0;
    await reconcileNow(runner);
    expect(pos.closeReason).not.toBe("liquidated"); // and the old reconcile path, unchanged
  });
});

describe("engine fixes from the audit", () => {
  const make = (budget: number, token?: unknown) => {
    const ex = new FakeLive();
    const store = new Store(join(tmpdir(), `yutori-audit-${randomBytes(4).toString("hex")}.json`), randomBytes(32));
    store.putAgent(user, user, `0x${"11".repeat(32)}`);
    const runner = new Runner(ex, store, { tickMs: 60_000, log: () => {}, token: token as never });
    const pos = newPosition(
      "a1",
      { user, symbol: "ETH", coin: "ETH", margin: "cross", leverage: 5, side: "call", moneyness: 1, days: 30, budget },
      2000,
      0.6,
      "realized",
      Date.now(),
    );
    store.addPosition(pos);
    return { ex, runner, pos };
  };

  it("holds a resize worth less than Hyperliquid's $10 minimum instead of failing it", async () => {
    const { ex, runner, pos } = make(10);
    await runner.tick(); // initial hedge, well over $10
    const trades = ex.trades.length;
    // A target 6% of the option away: past the 5% band, but only ~$9 of ETH.
    pos.held -= pos.units * 0.06;
    ex.account = pos.held;
    expect(Math.abs(pos.units * 0.06) * 2000).toBeLessThan(10);
    await runner.tick();
    expect(ex.trades.length).toBe(trades);
    expect(pos.errors).toBe(0);
    expect(pos.status).toBe("open");
  });

  it("books a manual trim at the mark, so it does not read as a loss and trip the floor", async () => {
    const { ex, runner, pos } = make(10);
    await runner.tick();
    const before = pos.cash + pos.held * 2000;
    ex.account = pos.held / 2; // the user sells half on Hyperliquid
    (runner as unknown as { lastReconcileAt: number }).lastReconcileAt = 0;
    await runner.tick();
    expect(pos.status).toBe("open");
    expect(pos.cash + pos.held * 2000).toBeCloseTo(before, 6);
  });

  it("closes for fuel only when the tank is empty, not when the chain call fails", async () => {
    let fail: Error | null = new Error("HTTP request failed. Status: 429");
    const token = {
      priceUsd: 0.0001,
      burnFuel: async () => {
        if (fail) throw fail;
        return "0xtx";
      },
    };
    const { runner, pos } = make(10, token);
    pos.fuelPaidUntil = Date.now() - 2 * 3_600_000; // two hours due
    await runner.tick();
    expect(pos.status).toBe("open"); // a rate limit is not the trader running dry
    fail = new Error('The contract function "burnFuel" reverted. Error: NotEnoughFuel()');
    // A failed charge steps aside for a minute; the minute has passed.
    (runner as unknown as { fuelRetryAfter: Map<string, number> }).fuelRetryAfter.clear();
    await runner.tick();
    expect(pos.status).toBe("closed");
    expect(pos.closeReason).toBe("fuel");
  });
});

describe("one thing at a time", () => {
  it("an open that races a tick never trades the same position twice", async () => {
    const ex = new FakeLive();
    const store = new Store(join(tmpdir(), `yutori-lock-${randomBytes(4).toString("hex")}.json`), randomBytes(32));
    store.putAgent(user, user, `0x${"11".repeat(32)}`);
    const runner = new Runner(ex, store, { tickMs: 60_000, log: () => {} });
    // Slow orders, so a tick has every chance to overlap the open.
    const execute = ex.execute.bind(ex);
    ex.execute = async (i) => {
      await new Promise((r) => setTimeout(r, 30));
      return execute(i);
    };
    const opening = runner.open({ user, symbol: "ETH", coin: "ETH", margin: "cross", leverage: 5, side: "call", moneyness: 1, days: 30, budget: 50 });
    const ticks = Promise.all([runner.tick(), runner.tick(), runner.tick()]);
    const pos = await opening;
    await ticks;
    await runner.tick();
    expect(ex.trades.length).toBe(1); // the initial hedge, once
    expect(ex.account).toBeCloseTo(pos.held, 9);
  }, 30_000); // the open prices from live volatility
});
