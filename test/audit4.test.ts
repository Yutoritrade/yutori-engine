import { randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { roundSize, type AssetInfo, type Exchange, type Fill, type MarketSnapshot, type TradeIntent } from "../src/engine/exchange.js";
import { newPosition, sizeOption } from "../src/engine/position.js";
import { Runner } from "../src/engine/runner.js";
import { Store } from "../src/engine/store.js";

const user = "0x000000000000000000000000000000000000dEaD" as const;

/** Trades whole lots like Hyperliquid, and can be told to fill only part of the next orders. */
class LotExchange implements Exchange {
  readonly network = "testnet" as const;
  readonly builder = null;
  account = 0;
  mark = 2000;
  partial = 0; // the next N orders fill half
  trades: TradeIntent[] = [];
  constructor(private szDecimals = 1) {}
  async snapshot(): Promise<MarketSnapshot> {
    return { marks: new Map([["ETH", this.mark]]), funding: new Map([["ETH", 0]]) };
  }
  async assets() {
    return new Map<string, AssetInfo>([["ETH", { coin: "ETH", asset: 1, szDecimals: this.szDecimals, maxLeverage: 25, isolatedOnly: false }]]);
  }
  async setLeverage() {}
  async execute(intent: TradeIntent): Promise<Fill> {
    this.trades.push(intent);
    let size = roundSize(Math.abs(intent.size), this.szDecimals);
    if (this.partial > 0) {
      this.partial -= 1;
      size = roundSize(size / 2, this.szDecimals);
    }
    const signed = intent.size > 0 ? size : -size;
    this.account = Math.round((this.account + signed) * 1e9) / 1e9;
    return { size: signed, price: intent.mark, fee: 0 };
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
  async isolatedMargin() {
    return null;
  }
  async addMargin() {}
}

const req = { user, symbol: "ETH", coin: "ETH", margin: "cross" as const, leverage: 5, side: "call" as const, moneyness: 1, days: 7, budget: 100 };

function setup(ex: Exchange) {
  const store = new Store(join(tmpdir(), `yutori-a4-${randomBytes(4).toString("hex")}.json`), randomBytes(32));
  store.putAgent(user, user, `0x${"11".repeat(32)}`);
  const runner = new Runner(ex, store, { tickMs: 60_000, log: () => {} });
  return { store, runner };
}

describe("lot rounding", () => {
  it("keeps whole lots whole when the float sits just under them", () => {
    expect(roundSize(0.3 - 0.1, 1)).toBe(0.2);
    expect(roundSize(0.19, 1)).toBe(0.1);
    expect(roundSize(1.23456, 3)).toBe(1.234);
  });

  it("closes the whole account even after fills that drift in floating point", async () => {
    const ex = new LotExchange(1);
    const { store, runner } = setup(ex);
    const pos = newPosition("p1", req, 2000, 0.6, "realized", Date.now());
    store.addPosition(pos);
    // Fills of 0.3 then -0.1 leave 0.19999999999999998 in a naive float sum.
    ex.account = 0.3;
    pos.held = 0.3;
    pos.held += -0.1;
    ex.account = 0.2;
    await runner.close(pos);
    expect(ex.account).toBe(0);
    expect(pos.status).toBe("closed");
  });
});

describe("closes in progress", () => {
  it("a partly filled manual close keeps closing and never resizes back up", async () => {
    const ex = new LotExchange(3);
    const { store, runner } = setup(ex);
    const pos = newPosition("p2", req, 2000, 0.6, "realized", Date.now());
    store.addPosition(pos);
    await runner.tick();
    const before = ex.account;
    expect(before).toBeGreaterThan(0);

    ex.partial = 1;
    await runner.close(pos);
    expect(pos.status).toBe("open");
    expect(pos.closing).toBe("manual");
    const mid = ex.account;
    expect(mid).toBeLessThan(before);

    await runner.tick();
    expect(ex.trades.at(-1)!.size).toBeLessThan(0); // still selling, not buying back
    expect(ex.account).toBe(0);
    expect(pos.status).toBe("closed");
    expect(pos.closeReason).toBe("manual");
  });

  it("books sub-lot dust as gone instead of retrying forever", async () => {
    const ex = new LotExchange(1);
    const { store, runner } = setup(ex);
    const pos = newPosition("p3", req, 2000, 0.6, "realized", Date.now());
    store.addPosition(pos);
    pos.held = 0.04; // less than one 0.1 lot: no order can carry it
    await runner.close(pos);
    expect(pos.status).toBe("closed");
  });
});

describe("Hard Floor cover", () => {
  it("is switched off when the account holds more than the option ever could", async () => {
    const ex = new LotExchange(3);
    const { store, runner } = setup(ex);
    const pos = newPosition("p4", { ...req }, 2000, 0.6, "realized", Date.now());
    pos.hardFloor = true;
    store.addPosition(pos);
    await runner.tick();
    ex.account = Math.round(pos.units * 5 * 1000) / 1000; // bought by hand on top
    (runner as unknown as { lastReconcileAt: number }).lastReconcileAt = 0;
    await runner.tick();
    expect(pos.coverVoid).toBe(true);
  });
});

describe("sizing", () => {
  it("refuses an option worth almost nothing", () => {
    expect(() => sizeOption({ ...req, side: "put", moneyness: 0.5, days: 1 }, 2000, 0.3)).toThrow(/worth almost nothing/);
  });
});

describe("store", () => {
  it("a failed write does not break every later save", async () => {
    const dir = join(tmpdir(), `yutori-a4-${randomBytes(4).toString("hex")}`);
    mkdirSync(dir, { recursive: true });
    // A directory where the file should be makes the rename fail.
    const path = join(dir, "state.json");
    const store = new Store(path, randomBytes(32));
    mkdirSync(path);
    await expect(store.save()).rejects.toThrow();
    const ok = new Store(join(dir, "other.json"), randomBytes(32));
    await ok.save();
    // The same store recovers once the path is writable again.
    const { rmSync } = await import("node:fs");
    rmSync(path, { recursive: true });
    await expect(store.save()).resolves.toBeUndefined();
  });
});
