import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { roundSize, type AssetInfo, type Exchange, type Fill, type MarketSnapshot, type TradeIntent } from "../src/engine/exchange.js";
import { equity, newPosition } from "../src/engine/position.js";
import { Runner } from "../src/engine/runner.js";
import { Store } from "../src/engine/store.js";
import { refFor } from "../src/engine/token.js";

const user = "0x000000000000000000000000000000000000dEaD" as const;

/** Whole lots like Hyperliquid; `refuse` makes every order fail, as with a revoked agent. */
class Fake implements Exchange {
  readonly network = "testnet" as const;
  readonly builder = null;
  account = 0;
  mark = 2000;
  refuse = false;
  async snapshot(): Promise<MarketSnapshot> {
    return { marks: new Map([["ETH", this.mark]]), funding: new Map([["ETH", 0]]) };
  }
  async assets() {
    return new Map<string, AssetInfo>([["ETH", { coin: "ETH", asset: 1, szDecimals: 4, maxLeverage: 25, isolatedOnly: false }]]);
  }
  async setLeverage() {}
  async execute(intent: TradeIntent): Promise<Fill> {
    if (this.refuse) throw new Error("User or API Wallet does not exist");
    const size = Math.sign(intent.size) * roundSize(Math.abs(intent.size), 4);
    this.account = Math.round((this.account + size) * 1e9) / 1e9;
    return { size, price: intent.mark, fee: 0 };
  }
  async agentApproved() {
    return !this.refuse;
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

/** The token side: records covers and fuel burns, everything else is a no-op. */
function fakeToken() {
  const t = {
    priceUsd: 1,
    covers: [] as number[],
    burns: [] as number[],
    async cover(_u: string, tokens: number) {
      t.covers.push(tokens);
      return { hash: "0xcover", paid: tokens };
    },
    // As the cover guard: a policy far larger than any cover here, and what was paid so far.
    async coverState() {
      return { max: 1e12, covered: t.covers.reduce((a, b) => a + b, 0) };
    },
    async burnFuel(_u: string, tokens: number) {
      t.burns.push(tokens);
      return "0xburn";
    },
  };
  return new Proxy(t, { get: (o, k) => (k in o ? o[k as keyof typeof o] : k === "then" ? undefined : async () => undefined) });
}

function setup() {
  const ex = new Fake();
  const token = fakeToken();
  const store = new Store(join(tmpdir(), `yutori-a5-${randomBytes(4).toString("hex")}.json`), randomBytes(32));
  store.putAgent(user, user, `0x${"11".repeat(32)}`);
  const runner = new Runner(ex, store, { tickMs: 60_000, log: () => {}, token: token as never });
  const pos = newPosition("h1", { user, symbol: "ETH", coin: "ETH", margin: "cross", leverage: 5, side: "call", moneyness: 1, days: 30, budget: 100 }, 2000, 0.6, "realized", Date.now());
  pos.hardFloor = true;
  store.addPosition(pos);
  return { ex, token, store, runner, pos };
}

describe("Hard Floor cover", () => {
  it("pays no more than the gap at the moment the close began, however late the close lands", async () => {
    const { ex, token, runner, pos } = setup();
    await runner.tick();
    expect(pos.held).toBeGreaterThan(0);
    // The agent is revoked: from here no order goes through.
    ex.refuse = true;
    // Price falls just past the floor: the engine tries to close and cannot.
    let m = 2000;
    while (equity(pos, m) > -pos.budget) m -= 1;
    ex.mark = m;
    await runner.tick();
    expect(pos.status).toBe("open");
    expect(pos.closing).toBeDefined();
    const atStart = pos.closeEquity!;
    expect(atStart).toBeLessThanOrEqual(-pos.budget * 0.9);
    // Much later, much lower, the agent comes back and the close finally fills.
    ex.mark = m * 0.7;
    ex.refuse = false;
    await runner.tick();
    expect(pos.status).toBe("closed");
    const finalOver = -equity(pos, ex.mark) - pos.budget;
    expect(finalOver).toBeGreaterThan(50); // a big loss past the floor...
    const paid = token.covers.reduce((a, b) => a + b, 0);
    expect(paid).toBeLessThanOrEqual(Math.max(0, -atStart - pos.budget) + 1e-9); // ...the pool does not pay for it
  });

  it("never pays more than the budget again", async () => {
    const { ex, token, runner, pos } = setup();
    await runner.tick();
    ex.mark = 1000; // a gap far past the floor between two ticks
    await runner.tick();
    expect(pos.status).toBe("closed");
    expect(token.covers[0]).toBeLessThanOrEqual(pos.budget);
  });
});

describe("shrink in the runner", () => {
  it("near the floor the option shrinks, the hedge follows, and the trade stays open", async () => {
    const ex = new Fake();
    const store = new Store(join(tmpdir(), `yutori-a5s-${randomBytes(4).toString("hex")}.json`), randomBytes(32));
    store.putAgent(user, user, `0x${"11".repeat(32)}`);
    const runner = new Runner(ex, store, { tickMs: 60_000, log: () => {}, rules: { band: 0.05, floorBuffer: 0.03, shrinkAt: [0.7] } });
    const pos = newPosition("s1", { user, symbol: "ETH", coin: "ETH", margin: "cross", leverage: 5, side: "call", moneyness: 1, days: 30, budget: 100 }, 2000, 0.6, "realized", Date.now());
    pos.shrinkAt = [0.7]; // what runner.open gives a position under these rules
    store.addPosition(pos);
    await runner.tick();
    const units = pos.units;
    const held = pos.held;
    let m = 2000;
    while (equity(pos, m) > -pos.budget * 0.75) m -= 1;
    ex.mark = m;
    await runner.tick();
    expect(pos.status).toBe("open");
    expect(pos.shrinks).toBe(1);
    expect(pos.units).toBeLessThan(units / 1.9);
    expect(pos.held).toBeLessThan(held);
    expect(ex.account).toBe(pos.held);
    expect(pos.log.some((l) => l.text.includes("shrunk"))).toBe(true);
  });
});

describe("fuel", () => {
  it("is not charged while a close is in progress", async () => {
    const { ex, token, runner, pos } = setup();
    await runner.tick();
    ex.refuse = true;
    pos.closing = "manual";
    pos.fuelPaidUntil = Date.now() - 3 * 3_600_000;
    await runner.tick();
    expect(token.burns.length).toBe(0);
  });
});

describe("Hard Floor cover behind a guard that queues covers", () => {
  it("a queued cover is not paid: owed until the guard pays it out; one dropped is queued again", async () => {
    const { ex, token, store, runner, pos } = setup();
    // As the new guard: a cover is queued (counted at once), paid out only by execute after 12 h.
    const queue = new Map<string, number>();
    let counted = 0;
    const t = token as unknown as { cover: unknown; coverState: unknown; covers: number[] };
    t.cover = async (_u: string, tokens: number) => {
      t.covers.push(tokens);
      const id = String(queue.size + counted);
      queue.set(id, tokens);
      counted += tokens;
      return { hash: `0xq${id}`, queued: [{ id, amount: tokens, readyAt: Date.now() + 12 * 3_600_000 }] };
    };
    t.coverState = async () => ({ max: 1e12, covered: counted });
    await runner.tick();
    ex.mark = 1000; // a gap far past the floor
    await runner.tick();
    expect(pos.status).toBe("closed");
    expect(pos.coverQueued).toHaveLength(1);
    expect(pos.coverOwed).toBe(true); // queued is not paid
    expect(pos.log.some((n) => /queued, paid from/.test(n.text))).toBe(true);
    const owed = t.covers[0]!;
    expect(runner.ownsCover({ ref: refFor(pos.id), id: "0", tx: "0xq0" })).toBe(true);
    expect(runner.ownsCover({ ref: refFor("someone else"), id: "0", tx: "0xq0" })).toBe(false);
    // The Safe stopped the guard: the cover is dropped and its amount given back, so it is owed again.
    counted -= queue.get("0")!;
    runner.coverSettled({ kind: "dropped", id: "0", ref: refFor(pos.id), amount: owed, tx: "0xexec" }, Date.now());
    await runner.tick();
    expect(t.covers).toEqual([owed, owed]); // queued once more
    await runner.tick();
    expect(t.covers).toHaveLength(2); // and not again while it waits
    const second = pos.coverQueued!.at(-1)!.id;
    runner.coverSettled({ kind: "paid", id: second, ref: refFor(pos.id), amount: owed, tx: "0xexec2" }, Date.now());
    await runner.tick();
    expect(pos.coverOwed).toBeUndefined();
    expect(pos.log.some((n) => /cover #\d+ paid back/.test(n.text))).toBe(true);
    void store;
  });
});
