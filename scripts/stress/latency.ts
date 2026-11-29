// Load test of the real engine loop (Runner + Store), with an exchange and a chain that answer
// with realistic delays. Measures how long one 5 s cycle takes as positions pile up, and how long
// it takes from a price crash to every position being closed at its floor.
//   npx tsx scripts/stress/latency.ts
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeFile } from "node:fs/promises";
import { roundSize, type AssetInfo, type Exchange, type Fill, type MarketSnapshot, type TradeIntent } from "../../src/engine/exchange.js";
import { newPosition } from "../../src/engine/position.js";
import { Runner } from "../../src/engine/runner.js";
import { Store } from "../../src/engine/store.js";
import { gauss, rng } from "./path.js";

const r = rng(42);
const lognormal = (median: number) => median * Math.exp(0.8 * gauss(r));
const sleep = (ms: number) => new Promise((res) => setTimeout(res, ms));
const COINS = Array.from({ length: 10 }, (_, i) => `C${i}`);

/** Hyperliquid stand-in: every call waits like the real API does, prices drift until told to crash. */
class SlowExchange implements Exchange {
  readonly network = "testnet" as const;
  readonly builder = null;
  marks = new Map(COINS.map((c) => [c, 2000]));
  accounts = new Map<string, number>();
  calls = 0;
  constructor(private infoMs: number, private orderMs: number) {
    setInterval(() => {
      for (const c of COINS) this.marks.set(c, this.marks.get(c)! * (1 + 0.0004 * gauss(r)));
    }, 1000).unref();
  }
  async snapshot(): Promise<MarketSnapshot> {
    this.calls++;
    await sleep(lognormal(this.infoMs));
    return { marks: new Map(this.marks), funding: new Map(COINS.map((c) => [c, 0])) };
  }
  async assets() {
    return new Map<string, AssetInfo>(COINS.map((c, i) => [c, { coin: c, asset: i, szDecimals: 4, maxLeverage: 25, isolatedOnly: false }]));
  }
  async setLeverage() {}
  async execute(intent: TradeIntent): Promise<Fill> {
    this.calls++;
    await sleep(lognormal(this.orderMs));
    const size = Math.sign(intent.size) * roundSize(Math.abs(intent.size), 4);
    const key = `${intent.user}:${intent.coin}`;
    this.accounts.set(key, Math.round(((this.accounts.get(key) ?? 0) + size) * 1e9) / 1e9);
    const px = this.marks.get(intent.coin)!;
    return { size, price: px, fee: Math.abs(size) * px * 0.00095 };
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
    this.calls++;
    await sleep(lognormal(this.infoMs));
    return this.accounts.get(`${user}:${coin}`) ?? 0;
  }
  async accountPositions(user: `0x${string}`, coins: string[]) {
    this.calls++;
    await sleep(lognormal(this.infoMs));
    return new Map(coins.map((c) => [c, { size: this.accounts.get(`${user}:${c}`) ?? 0, isolatedMargin: null }]));
  }
  async isolatedMargin() {
    return null;
  }
  async addMargin() {}
}

/** Elysium stand-in: a fuel burn returns once its receipt is in, after `receiptMs`. */
function slowChain(receiptMs: number) {
  const t = {
    priceUsd: 0.0004,
    async burnFuel() {
      await sleep(lognormal(receiptMs));
      return "0xburn";
    },
    /** As TokenChain.burnFuelMany: each send takes a moment, then one wait for all receipts. */
    async burnFuelMany(items: unknown[]) {
      for (let i = 0; i < items.length; i++) await sleep(lognormal(80));
      await sleep(lognormal(receiptMs));
      return items.map(() => ({ hash: "0xburn" }));
    },
  };
  return new Proxy(t, { get: (o, k) => (k in o ? o[k as keyof typeof o] : k === "then" ? undefined : async () => undefined) });
}

interface Case {
  name: string;
  positions: number;
  infoMs: number;
  orderMs: number;
  /** Fuel falls due on every position right before the crash, with this receipt time (0 = no token). */
  fuelReceiptMs: number;
}

const q = (xs: number[], p: number) => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(p * xs.length))] ?? Number.NaN;

async function run(c: Case) {
  const ex = new SlowExchange(c.infoMs, c.orderMs);
  const store = new Store(join(tmpdir(), `yutori-lat-${randomBytes(4).toString("hex")}.json`), randomBytes(32));
  const now = Date.now();
  const positions = [];
  for (let i = 0; i < c.positions; i++) {
    const user = `0x${(i + 1).toString(16).padStart(40, "0")}` as `0x${string}`;
    store.putAgent(user, user, `0x${"11".repeat(32)}`);
    const coin = COINS[i % COINS.length]!;
    const pos = newPosition(`p${i}`, { user, symbol: coin, coin, margin: "cross", leverage: 10, side: "call", moneyness: 1, days: 7, budget: 100 }, 2000, 0.6, "realized", now);
    pos.hardFloor = true;
    store.addPosition(pos);
    positions.push(pos);
  }
  const ticks: number[] = [];
  const runner = new Runner(ex, store, { tickMs: 5000, log: () => {}, token: c.fuelReceiptMs ? (slowChain(c.fuelReceiptMs) as never) : null });
  const inner = (runner as unknown as { tickOnce: () => Promise<void> }).tickOnce.bind(runner);
  (runner as unknown as { tickOnce: () => Promise<void> }).tickOnce = async () => {
    const t = Date.now();
    await inner();
    ticks.push(Date.now() - t);
  };
  runner.start();
  // Let the engine hedge everything first.
  while (positions.some((p) => p.held === 0) && Date.now() - now < 120_000) await sleep(200);
  const hedgedIn = Date.now() - now;
  await sleep(15_000);
  if (c.fuelReceiptMs) for (const p of positions) p.fuelPaidUntil = Date.now() - 3_600_000;
  // The crash: every call drops 40% at once, far past every floor.
  const crashAt = Date.now();
  for (const k of COINS) ex.marks.set(k, ex.marks.get(k)! * 0.6);
  const closedIn: number[] = [];
  const seen = new Set<string>();
  while (seen.size < positions.length && Date.now() - crashAt < 600_000) {
    for (const p of positions) if (p.status === "closed" && !seen.has(p.id)) (seen.add(p.id), closedIn.push(Date.now() - crashAt));
    await sleep(50);
  }
  runner.stop();
  const out = {
    ...c,
    hedgedAllInS: hedgedIn / 1000,
    tickP50s: q(ticks, 0.5) / 1000,
    tickP99s: q(ticks, 0.99) / 1000,
    tickMaxS: Math.max(...ticks) / 1000,
    crashToCloseP50s: q(closedIn, 0.5) / 1000,
    crashToCloseP99s: q(closedIn, 0.99) / 1000,
    crashToCloseMaxS: Math.max(...closedIn) / 1000,
    notClosed: positions.length - closedIn.length,
  };
  console.log(JSON.stringify(out));
  return out;
}

const cases: Case[] = [
  { name: "10 positions", positions: 10, infoMs: 150, orderMs: 250, fuelReceiptMs: 0 },
  { name: "50 positions", positions: 50, infoMs: 150, orderMs: 250, fuelReceiptMs: 0 },
  { name: "100 positions", positions: 100, infoMs: 150, orderMs: 250, fuelReceiptMs: 0 },
  { name: "200 positions", positions: 200, infoMs: 150, orderMs: 250, fuelReceiptMs: 0 },
  { name: "100, slow Hyperliquid (1 s orders)", positions: 100, infoMs: 400, orderMs: 1000, fuelReceiptMs: 0 },
  { name: "100, hourly fuel due, 2 s receipts", positions: 100, infoMs: 150, orderMs: 250, fuelReceiptMs: 2000 },
  { name: "100, hourly fuel due, 10 s receipts", positions: 100, infoMs: 150, orderMs: 250, fuelReceiptMs: 10_000 },
];
const only = process.argv[2];
const results = [];
for (const c of cases.filter((x) => !only || x.name.startsWith(only))) results.push(await run(c));
await writeFile("data/stress/latency.json", JSON.stringify(results, null, 1));
process.exit(0);
