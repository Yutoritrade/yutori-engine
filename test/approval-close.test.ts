import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { roundSize, type AccountPosition, type AssetInfo, type Exchange, type Fill, type MarketSnapshot, type TradeIntent } from "../src/engine/exchange.js";
import { newPosition } from "../src/engine/position.js";
import { APPROVAL_CLOSE_BEFORE_MS, Runner } from "../src/engine/runner.js";
import { Store } from "../src/engine/store.js";

const user = "0x000000000000000000000000000000000000dEaD" as const;
const DAY = 86_400_000;

/** A live-like exchange whose agent approval ends at `until`. */
class Live implements Exchange {
  readonly network = "testnet" as const;
  readonly builder = null;
  mark = 2000;
  account = 0;
  until: number | null | undefined = Date.now() + 60 * DAY;
  reads = 0;
  async snapshot(): Promise<MarketSnapshot> {
    return { marks: new Map([["ETH", this.mark]]), funding: new Map([["ETH", 0]]) };
  }
  async assets() {
    return new Map<string, AssetInfo>([["ETH", { coin: "ETH", asset: 1, szDecimals: 4, maxLeverage: 25, isolatedOnly: false }]]);
  }
  async setLeverage() {}
  async execute(intent: TradeIntent): Promise<Fill> {
    let size = Math.sign(intent.size) * roundSize(Math.abs(intent.size), 4);
    if (intent.reduceOnly && Math.abs(size) > Math.abs(this.account)) size = -this.account;
    this.account = Math.round((this.account + size) * 1e9) / 1e9;
    return { size, price: this.mark, fee: 0 };
  }
  async agentApproved() {
    return true;
  }
  async agentValidUntil() {
    this.reads++;
    return this.until;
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
}

function setup(days: number) {
  const ex = new Live();
  const store = new Store(join(tmpdir(), `yutori-ap-${randomBytes(4).toString("hex")}.json`), randomBytes(32));
  store.putAgent(user, user, `0x${"11".repeat(32)}`);
  const runner = new Runner(ex, store, { tickMs: 60_000, log: () => {} });
  const pos = newPosition("a1", { user, symbol: "ETH", coin: "ETH", margin: "isolated", leverage: 10, side: "call", moneyness: 1, days, budget: 100 }, 2000, 0.6, "realized", Date.now());
  store.addPosition(pos);
  return { ex, runner, pos };
}
const fresh = (runner: Runner) => ((runner as unknown as { approvals: Map<string, unknown> }).approvals.clear(), runner.tick());

describe("an option that outlives its approval", () => {
  it("keeps running while the approval has more than 3 days left", async () => {
    const { ex, runner, pos } = setup(120);
    await runner.tick();
    expect(pos.status).toBe("open");
    expect(ex.account).toBeGreaterThan(0);
    // The approval end is read once per 10 minutes, not every tick.
    await runner.tick();
    expect(ex.reads).toBe(1);
  });

  it("is closed, unrenewed, 3 days before the approval ends", async () => {
    const { ex, runner, pos } = setup(120);
    await runner.tick();
    ex.until = Date.now() + APPROVAL_CLOSE_BEFORE_MS - 60_000;
    await fresh(runner);
    expect(pos.status).toBe("closed");
    expect(pos.closeReason).toBe("approval");
    expect(ex.account).toBe(0);
  });

  it("one that expires before the approval ends is left to run", async () => {
    const { ex, runner, pos } = setup(1);
    ex.until = Date.now() + 2 * DAY;
    await runner.tick();
    expect(pos.status).toBe("open");
  });

  it("renewed in time (a later end), it stays open", async () => {
    const { ex, runner, pos } = setup(120);
    ex.until = Date.now() + 90 * DAY; // renewed: the new key's approval ends later
    await fresh(runner);
    expect(pos.status).toBe("open");
  });
});
