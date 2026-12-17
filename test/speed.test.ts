import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { roundSize, type AccountPosition, type AssetInfo, type Exchange, type Fill, type MarketSnapshot, type TradeIntent } from "../src/engine/exchange.js";
import { equity, newPosition, type Position } from "../src/engine/position.js";
import { byAccount, byUrgency, FUEL_PER_TICK, Runner } from "../src/engine/runner.js";
import { Store } from "../src/engine/store.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const userN = (i: number) => `0x${(i + 1).toString(16).padStart(40, "0")}` as `0x${string}`;

/** An exchange whose orders take `orderMs`, recording how many run at once, overall and per account. */
class Slow implements Exchange {
  readonly network = "testnet" as const;
  readonly builder = null;
  marks = new Map([["ETH", 2000], ["BTC", 50_000]]);
  accounts = new Map<string, number>();
  inFlight = 0;
  maxInFlight = 0;
  perUser = new Map<string, number>();
  maxPerUser = 0;
  accountReads = 0;
  coinReads = 0;
  constructor(private orderMs = 30) {}
  async snapshot(): Promise<MarketSnapshot> {
    return { marks: new Map(this.marks), funding: new Map([["ETH", 0], ["BTC", 0]]) };
  }
  async assets() {
    return new Map<string, AssetInfo>([
      ["ETH", { coin: "ETH", asset: 1, szDecimals: 4, maxLeverage: 25, isolatedOnly: false }],
      ["BTC", { coin: "BTC", asset: 0, szDecimals: 5, maxLeverage: 40, isolatedOnly: false }],
    ]);
  }
  async setLeverage() {}
  async execute(intent: TradeIntent): Promise<Fill> {
    const u = intent.user.toLowerCase();
    this.inFlight++;
    this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);
    this.perUser.set(u, (this.perUser.get(u) ?? 0) + 1);
    this.maxPerUser = Math.max(this.maxPerUser, this.perUser.get(u)!);
    await sleep(this.orderMs);
    this.inFlight--;
    this.perUser.set(u, this.perUser.get(u)! - 1);
    const size = Math.sign(intent.size) * roundSize(Math.abs(intent.size), 4);
    const k = `${u}:${intent.coin}`;
    this.accounts.set(k, Math.round(((this.accounts.get(k) ?? 0) + size) * 1e9) / 1e9);
    return { size, price: this.marks.get(intent.coin)!, fee: 0 };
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
  async positionSize(user: string, coin: string) {
    this.coinReads++;
    return this.accounts.get(`${user.toLowerCase()}:${coin}`) ?? 0;
  }
  async accountPositions(user: `0x${string}`, coins: string[]) {
    this.accountReads++;
    return new Map<string, AccountPosition>(coins.map((c) => [c, { size: this.accounts.get(`${user.toLowerCase()}:${c}`) ?? 0, isolatedMargin: null }]));
  }
  async isolatedMargin() {
    return null;
  }
  async addMargin() {}
}

function setup(n: number, opts: { orderMs?: number; perUser?: number; token?: unknown } = {}) {
  const ex = new Slow(opts.orderMs);
  const store = new Store(join(tmpdir(), `yutori-speed-${randomBytes(4).toString("hex")}.json`), randomBytes(32));
  const positions: Position[] = [];
  const per = opts.perUser ?? 1;
  for (let i = 0; i < n; i++) {
    const user = userN(Math.floor(i / per));
    store.putAgent(user, user, `0x${"11".repeat(32)}`);
    const coin = per > 1 && i % 2 === 1 ? "BTC" : "ETH";
    const mark = ex.marks.get(coin)!;
    const pos = newPosition(`p${i}`, { user, symbol: coin, coin, margin: "cross", leverage: 5, side: "call", moneyness: 1, days: 30, budget: 100 }, mark, 0.6, "realized", Date.now());
    store.addPosition(pos);
    positions.push(pos);
  }
  const runner = new Runner(ex, store, { tickMs: 60_000, log: () => {}, token: opts.token as never });
  return { ex, store, runner, positions };
}

describe("byAccount", () => {
  it("runs accounts side by side, one account's items in order, and survives a failure", async () => {
    const live = new Map<string, number>();
    let maxSame = 0;
    let maxAll = 0;
    let all = 0;
    const done: string[] = [];
    const items = [
      { user: "A", id: "a1" },
      { user: "B", id: "b1" },
      { user: "a", id: "a2" }, // same account, any case
      { user: "C", id: "boom" },
      { user: "C", id: "c2" },
    ];
    const errors: string[] = [];
    await byAccount(
      items,
      async (it) => {
        const k = it.user.toLowerCase();
        live.set(k, (live.get(k) ?? 0) + 1);
        all++;
        maxSame = Math.max(maxSame, live.get(k)!);
        maxAll = Math.max(maxAll, all);
        await sleep(20);
        if (it.id === "boom") throw new Error("boom");
        done.push(it.id);
        live.set(k, live.get(k)! - 1);
        all--;
      },
      (it) => {
        errors.push(it.id);
        live.set(it.user.toLowerCase(), live.get(it.user.toLowerCase())! - 1);
        all--;
      },
    );
    expect(maxSame).toBe(1);
    expect(maxAll).toBeGreaterThan(1);
    expect(errors).toEqual(["boom"]);
    expect(done).toContain("c2"); // the account's next item still ran
    expect(done.indexOf("a1")).toBeLessThan(done.indexOf("a2"));
  });

  it("starts the most urgent accounts first", () => {
    const { positions, ex } = setup(3);
    positions[0]!.cash = -10; // −10% of budget
    positions[1]!.cash = -80; // −80%: nearest the floor
    positions[2]!.closing = "manual";
    const order = byUrgency(positions, ex.marks).map((p) => p.id);
    expect(order).toEqual(["p2", "p1", "p0"]);
  });
});

describe("the tick under load", () => {
  it("hedges 40 accounts in parallel, never two orders at once on one account", async () => {
    const { ex, runner, positions } = setup(40, { orderMs: 50 });
    const t = Date.now();
    await runner.tick();
    const took = Date.now() - t;
    expect(positions.every((p) => p.held > 0)).toBe(true);
    expect(ex.maxInFlight).toBeGreaterThan(4);
    expect(ex.maxPerUser).toBe(1);
    // One by one this is 40 × 50 ms = 2 s.
    expect(took).toBeLessThan(1000);
  });

  it("keeps one account's two positions in order", async () => {
    const { ex, runner, positions } = setup(20, { orderMs: 30, perUser: 2 });
    await runner.tick();
    expect(positions.every((p) => p.held > 0)).toBe(true);
    expect(ex.maxPerUser).toBe(1);
  });

  it("after a crash every position is closed within one tick", async () => {
    const { ex, runner, positions } = setup(60, { orderMs: 40 });
    await runner.tick();
    ex.marks.set("ETH", 1200);
    const t = Date.now();
    await runner.tick();
    expect(positions.every((p) => p.status === "closed" && p.closeReason === "floor")).toBe(true);
    expect(Date.now() - t).toBeLessThan(1500); // one by one: 60 × 40 ms = 2.4 s
  });

  it("reads each account once per check, not once per position", async () => {
    const { ex, runner } = setup(10, { perUser: 2 });
    (runner as unknown as { lastReconcileAt: number }).lastReconcileAt = 0;
    await runner.tick();
    expect(ex.accountReads).toBe(5);
    expect(ex.coinReads).toBe(0);
  });
});

describe("fuel in one batch", () => {
  const fakeToken = (behave: (user: string, i: number) => { hash?: string; error?: unknown }) => {
    const t = {
      priceUsd: 1,
      // Signed for plenty: these tests are about batching, not grants.
      async allowanceOf() {
        return { premium: 1e12, reserve: 1e12, burn: 1e12 };
      },
      batches: [] as number[],
      async burnFuelMany(items: { user: string }[]) {
        t.batches.push(items.length);
        return items.map((it, i) => behave(it.user, i));
      },
    };
    return new Proxy(t, { get: (o, k) => (k in o ? o[k as keyof typeof o] : k === "then" ? undefined : async () => undefined) });
  };

  it("charges every due position in one call, at most FUEL_PER_TICK", async () => {
    const token = fakeToken(() => ({ hash: "0xok" }));
    const { runner, positions } = setup(FUEL_PER_TICK + 5, { token });
    await runner.tick(); // hedge
    for (const p of positions) p.fuelPaidUntil = Date.now() - 2 * 3_600_000 - 1000;
    await runner.tick();
    expect(token.batches.at(-1)).toBe(FUEL_PER_TICK);
    expect(positions.filter((p) => (p.fuelBurned ?? 0) > 0).length).toBe(FUEL_PER_TICK);
    await runner.tick();
    expect(positions.every((p) => (p.fuelBurned ?? 0) > 0)).toBe(true);
  });

  it("maps each result back: paid, sent but unseen, out of fuel (closed), or retried", async () => {
    const token = fakeToken((_u, i) =>
      i === 0
        ? { hash: "0xok" }
        : i === 1
          ? { error: Object.assign(new Error("burnFuel sent in 0xabc, receipt not seen"), { sentHash: "0xabc" }) }
          : i === 2
            ? { error: new Error('The contract function "burnFuel" reverted. Error: NotEnoughFuel()') }
            : { error: new Error("rpc down") },
    );
    const { runner, positions } = setup(4, { token });
    await runner.tick();
    const t0 = Date.now() - 3 * 3_600_000;
    positions.forEach((p, i) => (p.fuelPaidUntil = t0 + i)); // oldest first keeps the order p0..p3
    await runner.tick();
    expect(positions[0]!.fuelBurned).toBeGreaterThan(0);
    expect(positions[1]!.fuelBurned).toBeGreaterThan(0); // counted: it may have mined
    expect(positions[2]!.status).toBe("closed");
    expect(positions[2]!.closeReason).toBe("fuel");
    expect(positions[3]!.status).toBe("open");
    expect(positions[3]!.fuelBurned ?? 0).toBe(0);
    expect(positions[3]!.fuelPaidUntil).toBe(t0 + 3); // retried later
    // It steps aside for a minute: the next batch does not start with it again.
    const before = token.batches.length;
    await runner.tick();
    expect(token.batches.length).toBe(before); // nothing else was due, and it waits
  });
});

describe("robustness", () => {
  it("a failing error handler never ends the batch early", async () => {
    let finished = 0;
    await byAccount(
      [
        { user: "A", ms: 0 },
        { user: "B", ms: 60 },
      ],
      async (it) => {
        if (it.user === "A") throw "not an Error";
        await sleep(it.ms);
        finished++;
      },
      () => {
        throw new Error("handler broke");
      },
    );
    expect(finished).toBe(1); // B was still trading when A's handler threw, and byAccount waited for it
  });

  it("charges one position per account per tick", async () => {
    const t = {
      priceUsd: 1,
      // Signed for plenty: these tests are about batching, not grants.
      async allowanceOf() {
        return { premium: 1e12, reserve: 1e12, burn: 1e12 };
      },
      batches: [] as string[][],
      async burnFuelMany(its: { user: string }[]) {
        t.batches.push(its.map((x) => x.user));
        return its.map(() => ({ hash: "0xok" }));
      },
    };
    const token = new Proxy(t, { get: (o, k) => (k in o ? o[k as keyof typeof o] : k === "then" ? undefined : async () => undefined) });
    const { runner, positions } = setup(6, { perUser: 2, token });
    await runner.tick();
    for (const p of positions) p.fuelPaidUntil = Date.now() - 2 * 3_600_000;
    await runner.tick();
    const users = t.batches.at(-1)!;
    expect(users.length).toBe(3);
    expect(new Set(users).size).toBe(3);
    await runner.tick();
    expect(positions.every((p) => (p.fuelBurned ?? 0) > 0)).toBe(true);
  });

  it("rate limits and network errors do not count towards closing a position", async () => {
    const { ex, runner, positions } = setup(1);
    const pos = positions[0]!;
    ex.execute = async () => {
      throw new Error("429 Too Many Requests");
    };
    for (let i = 0; i < 8; i++) await runner.tick();
    expect(pos.errors).toBe(0);
    expect(pos.status).toBe("open");
  });
});

describe("the floor still wins", () => {
  it("a position past its floor closes even while others are being hedged", async () => {
    const { ex, runner, positions } = setup(30, { orderMs: 30 });
    await runner.tick();
    const victim = positions[17]!;
    let m = 2000;
    while (equity(victim, m) > -victim.budget) m -= 1;
    ex.marks.set("ETH", m);
    await runner.tick();
    expect(victim.status).toBe("closed");
  });
});
