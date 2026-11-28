import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { AssetInfo, Exchange, Fill, MarketSnapshot, TradeIntent } from "../src/engine/exchange.js";
import { newPosition } from "../src/engine/position.js";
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
