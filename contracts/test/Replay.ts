// Replay the on-chain book (YutoriBook + BookOps + HedgeV1) against real Hyperliquid price history
// on the mock HyperCore, and measure how far losses go past the budget: the overshoot the Hard
// Floor pool pays.
//
// Each run is one market and one scenario. Options (call/put, strike 0.95/1.0/1.05, 7/14/30 days,
// $1000 budget, vol = 8-day EWMA realized vol × 1.10) open at random times through the history.
// Every bar becomes a path open → first extreme → second extreme → close (the extreme order leans
// with the bar's direction, as in scripts/stress/path.ts), cut into sub-steps of at most
// REPLAY_STEP (default 0.3%). Each sub-step is one keeper tick 15 s apart: the price jumps
// straight to it (a gap, no keeper call in between), then contracts/mocks/ReplayKeeper.sol
// rebalances every live option (closes once Closing), observes every ~3 min, and HyperCore fills.
// A quiet tick at the close ends each bar (the rest of the bar's time passes there).
// "gaps" adds an instant 3–10% jump between two ticks every 3 days (kept, as in the off-chain run).
//
//   REPLAY_RUNS="BTC:1h:base,BTC:1h:gaps,BTC:4h:base"  (default BTC:1h:base)
//   REPLAY_EVERY=8      hours between opens (randomized), default 8 for 1h data, 36 for 4h
//   REPLAY_BARS=500     only the first N bars (quick check)
//   REPLAY_FROM=2025-09-25  start at this date (e.g. a window around the 10 Oct 2025 crash)
//   REPLAY_OUT=dir      where the per-run JSON goes (default: os.tmpdir()/yutori-replay)
//
//   npx hardhat test test/Replay.ts
import { describe, it } from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { network } from "hardhat";
import { toFunctionSelector } from "viem";

const here = path.dirname(fileURLToPath(import.meta.url));
const DATA = path.resolve(here, "../../data/stress");

const CORE = "0x000000000000000000000000000000000000c0DE";
const PRECOMPILES = ["0x000000000000000000000000000000000000080a", "0x0000000000000000000000000000000000000801", "0x0000000000000000000000000000000000000806", "0x0000000000000000000000000000000000000807", "0x000000000000000000000000000000000000080F", "0x0000000000000000000000000000000000000813", "0x0000000000000000000000000000000000000810"] as const;
const WRITER = "0x3333333333333333333333333333333333333333";
const E18 = 10n ** 18n;
const BUDGET = 1000;
const DAY = 86_400;

// Hyperliquid's own sizes. maxSizeX: the largest the book accepts (BookOps.checkMarket).
const MARKETS: Record<string, { readId: number; szDecimals: number; maxLeverage: number; maxSizeX: number }> = {
  BTC: { readId: 0, szDecimals: 5, maxLeverage: 40, maxSizeX: 25 },
  ETH: { readId: 1, szDecimals: 4, maxLeverage: 25, maxSizeX: 25 },
  SOL: { readId: 5, szDecimals: 2, maxLeverage: 20, maxSizeX: 25 },
  HYPE: { readId: 159, szDecimals: 2, maxLeverage: 10, maxSizeX: 19 },
  DOGE: { readId: 12, szDecimals: 0, maxLeverage: 10, maxSizeX: 19 },
};

type Bar = { t: number; o: number; h: number; l: number; c: number };

function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function ewmaVol(closes: number[], halfLifeBars: number, barSec: number) {
  const lambda = Math.pow(0.5, 1 / halfLifeBars);
  let v = 0;
  let w = 0;
  for (let i = 1; i < closes.length; i++) {
    const r = Math.log(closes[i]! / closes[i - 1]!);
    v = lambda * v + (1 - lambda) * r * r;
    w = lambda * w + (1 - lambda);
  }
  return Math.sqrt((v / w) * ((365 * DAY) / barSec));
}

const q = (xs: number[], p: number) => {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.max(0, Math.ceil(p * s.length) - 1))]!;
};

async function replay(coin: string, tf: "1h" | "4h", scenario: "base" | "gaps") {
  const started = Date.now();
  const mk = MARKETS[coin]!;
  let bars: Bar[] = JSON.parse(fs.readFileSync(path.join(DATA, `bars-${coin}-${tf}.json`), "utf8"));
  // REPLAY_FROM=2025-09-25: start there (with the 8 days of history the vol needs before the first open)
  if (process.env.REPLAY_FROM) bars = bars.filter((b) => b.t >= Date.parse(process.env.REPLAY_FROM!));
  if (process.env.REPLAY_BARS) bars = bars.slice(0, Number(process.env.REPLAY_BARS));
  const barSec = tf === "1h" ? 3600 : 14_400;
  const maxStep = Number(process.env.REPLAY_STEP ?? 0.003);
  const every = Number(process.env.REPLAY_EVERY ?? (tf === "1h" ? 8 : 36)) * 3600;
  const seed = [...`${coin}${tf}${scenario}`].reduce((a, ch) => a * 31 + ch.charCodeAt(0), 7) >>> 0;
  const r = rng(seed);

  const { viem, networkHelpers } = await network.create({ override: { hardfork: "prague", blockGasLimit: 3_000_000_000n, allowUnlimitedContractSize: true } } as never);
  const pub = await viem.getPublicClient();
  const place = async (name: string, at: string) => {
    const c = await viem.deployContract(name as never, []);
    await networkHelpers.setCode(at, (await pub.getCode({ address: c.address }))!);
  };
  const [owner] = await viem.getWalletClients();
  await place("MockHyperCore", CORE);
  for (const a of PRECOMPILES) await place("PrecompileStub", a);
  await place("CoreWriterStub", WRITER);
  const core = await viem.getContractAt("MockHyperCore", CORE);
  const pxRaw = (usd: number) => BigInt(Math.round(usd * 10 ** (6 - mk.szDecimals)));
  await core.write.setMarket([mk.readId, mk.readId, 0, mk.szDecimals, mk.maxLeverage, false]);
  await core.write.setPx([mk.readId, pxRaw(bars[0]!.o), pxRaw(bars[0]!.o)]);
  const ops = await viem.deployContract("BookOps", []);
  const book = await viem.deployContract("YutoriBook", [owner.account.address, owner.account.address], { libraries: { BookOps: ops.address } });
  const market = { orderAsset: mk.readId, readId: mk.readId, dex: 0, szDecimals: mk.szDecimals, maxLeverage: mk.maxLeverage, maxSizeX: mk.maxSizeX, coverable: true, live: true };
  await book.write.setMarket([0n, market]);
  const pricing = await viem.deployContract("FixedVolPricing", [5n * 10n ** 17n]);
  const hedge = await viem.deployContract("HedgeV1", []);
  await book.write.setModule([pricing.address, 1, true, BigInt(1e15)]);
  await book.write.setModule([hedge.address, 2, true, BigInt(1e15)]);
  const lev = Math.min(mk.maxLeverage, 20);
  const keeper = await viem.deployContract("ReplayKeeper", [book.address, pricing.address, hedge.address, 0, mk.readId, lev]);

  // ── the schedule ──
  const t0 = bars[0]!.t / 1000;
  const tEnd = bars.at(-1)!.t / 1000 + barSec;
  const base = Number((await pub.getBlock()).timestamp) + 1000;
  const lookback = Math.round((8 * DAY) / barSec);
  const halfLife = Math.max(1, Math.round((24 * 3600) / barSec));
  type Plan = { at: number; isCall: boolean; m: number; days: number; tag: number };
  const plans: Plan[] = [];
  for (let at = t0 + 8 * DAY + r() * every; at < tEnd; at += every * (0.5 + r())) {
    const days = [7, 14, 30][Math.floor(r() * 3)]!;
    if (at + days * DAY + DAY > tEnd) continue;
    plans.push({ at, isCall: r() < 0.5, m: [0.95, 1, 1.05][Math.floor(r() * 3)]!, days, tag: plans.length });
  }
  // instant gaps: one every 3 days, at a random point, kept for the rest of the path
  const jumps = new Map<number, { frac: number; f: number }>();
  if (scenario === "gaps") {
    const n = Math.round((tEnd - t0) / DAY / 3);
    for (let k = 0; k < n; k++) {
      const b = Math.floor(r() * bars.length);
      const size = (0.03 + r() * 0.07) * (r() < 0.5 ? -1 : 1);
      jumps.set(b, { frac: r(), f: 1 + size });
    }
  }

  let mult = 1;
  let last = bars[0]!.o;
  let lastObs = -1e9;
  let pi = 0;
  let ticks = 0;
  const vols = new Map<number, number>();
  const tick = async (t: number, px: number, obs: boolean, reqs: { isCall: boolean; moneyness: bigint; term: bigint; vol: bigint; budget: bigint; tag: number }[] = []) => {
    if (obs) lastObs = t;
    await networkHelpers.time.setNextBlockTimestamp(base + Math.round(t - t0));
    await keeper.write.tick([pxRaw(px), obs, reqs], { gas: 2_500_000_000n });
    ticks++;
  };

  for (let b = 0; b < bars.length; b++) {
    const bar = bars[b]!;
    const bs = bar.t / 1000;
    const lo = Math.min(bar.l, bar.o, bar.c);
    const hi = Math.max(bar.h, bar.o, bar.c);
    const highFirst = r() < (bar.c >= bar.o ? 0.35 : 0.65);
    const legs = [bar.o, highFirst ? hi : lo, highFirst ? lo : hi, bar.c];
    const pts: number[] = [];
    let a = last / mult;
    for (const to of legs) {
      const d = Math.log(to / a);
      if (Math.abs(d) > 1e-9) {
        const k = Math.max(1, Math.ceil(Math.abs(d) / maxStep));
        for (let j = 1; j <= k; j++) pts.push(a * Math.exp((d * j) / k));
      }
      a = to;
    }
    const jump = jumps.get(b);
    const at = jump ? Math.floor(jump.frac * (pts.length + 1)) : -1;
    const dt = Math.min(15, (barSec - 30) / (pts.length + 1));
    for (let j = 0; j < pts.length; j++) {
      if (j === at) mult *= jump!.f;
      const t = bs + dt * (j + 1);
      last = pts[j]! * mult;
      await tick(t, last, t - lastObs >= 180);
    }
    if (jump && at >= pts.length) mult *= jump.f;
    last = bar.c * mult;
    // the quiet tick at the close; options due in this bar open here
    const reqs = [];
    const tEndBar = bs + barSec - 10;
    while (pi < plans.length && plans[pi]!.at < tEndBar + 10) {
      const p = plans[pi++]!;
      if (b < lookback) continue;
      const vol = ewmaVol(bars.slice(b - lookback, b + 1).map((x) => x.c), halfLife, barSec) * 1.1;
      vols.set(p.tag, vol);
      reqs.push({ isCall: p.isCall, moneyness: BigInt(Math.round(p.m * 1e6)) * 10n ** 12n, term: BigInt(p.days * DAY), vol: BigInt(Math.round(vol * 1e6)) * 10n ** 12n, budget: BigInt(BUDGET * 1e6), tag: p.tag });
    }
    await tick(tEndBar, last, true, reqs);
    if (b % 500 === 0) console.log(`  ${coin} ${tf} ${scenario}: bar ${b}/${bars.length}, ${ticks} ticks, ${Number(await keeper.read.liveCount())} live, ${((Date.now() - started) / 1000).toFixed(0)} s`);
  }
  // let everything still open run out at the last price
  let t = tEnd;
  for (let k = 0; k < 400 && Number(await keeper.read.liveCount()) > 0; k++) await tick((t += 30), last, true);

  // ── results ──
  const tried = await keeper.getEvents.OpenTried({}, { fromBlock: 0n });
  const sel = (s: string) => toFunctionSelector(`${s}()`);
  const names = ["TooLarge", "BadQuote", "PriceGap", "NoPrice", "Underfunded(int256,uint256)", "NothingToDo", "InFlight", "NotYet", "NotActive", "LowGas"];
  const byName = new Map(names.map((n) => [n.includes("(") ? toFunctionSelector(n) : sel(n), n.split("(")[0]!]));
  const openErr: Record<string, number> = {};
  const ids: { id: bigint; tag: number }[] = [];
  for (const e of tried) {
    if (e.args.err === "0x00000000") ids.push({ id: e.args.id!, tag: e.args.tag! });
    else {
      const n = byName.get(e.args.err!) ?? e.args.err!;
      openErr[n] = (openErr[n] ?? 0) + 1;
    }
  }
  const errs: Record<string, number> = {};
  for (const [kind, label] of [[0, "rebalance"], [1, "close"], [2, "observe"]] as const) {
    for (const [s, n] of byName) {
      const c = Number(await keeper.read.errs([kind, s as `0x${string}`]));
      if (c) errs[`${label}:${n}`] = c;
    }
  }
  const liquidated = (await book.getEvents.Liquidated({}, { fromBlock: 0n })).length;
  const shrunk = (await book.getEvents.Shrunk({}, { fromBlock: 0n })).length;

  const rows = [];
  for (const { id, tag } of ids) {
    const o = await book.read.option([id]);
    const closedAt = Number(await keeper.read.closedAt([id]));
    const budget = Number(o.budget) / 1e6;
    const pxOpen = Number(o.strike) / 1e18 / plans[tag]!.m;
    rows.push({
      id: Number(id),
      tag,
      isCall: o.isCall,
      moneyness: plans[tag]!.m,
      days: plans[tag]!.days,
      vol: vols.get(tag),
      size: (Number(o.units) / 1e18) * pxOpen / budget, // notional at open, in budgets (after shrinks: current units)
      status: o.status,
      loss: -Number(o.result) / 1e6 / budget,
      closeEq: Number(o.closeEquity) / 1e6 / budget,
      over: Number(o.overshoot) / 1e6 / budget,
      noCover: o.noCover,
      floor: Number(o.closeAt) < Number(o.expiry),
      closeSec: closedAt - Number(o.closeAt),
      closeCalls: Number(await keeper.read.closeCalls([id])),
      shrinks: o.shrinks,
      orders: o.orders,
    });
  }
  const done = rows.filter((x) => x.status === 4);
  const loss = done.map((x) => x.loss);
  const floor = done.filter((x) => x.floor);
  const gapPast = floor.map((x) => Math.max(0, -x.closeEq - 1));
  const paid = done.reduce((s, x) => s + x.over, 0);
  const summary = {
    run: `${coin}:${tf}:${scenario}`,
    bars: bars.length,
    ticks,
    opened: ids.length,
    skipped: openErr,
    settled: done.length,
    notSettled: rows.filter((x) => x.status !== 4).map((x) => ({ id: x.id, status: x.status })),
    hitFloor: floor.length / done.length,
    lossP99: q(loss, 0.99),
    lossP999: q(loss, 0.999),
    lossMax: Math.max(...loss),
    overShare: done.filter((x) => x.over > 0).length / done.length,
    overMean: paid / done.length,
    overMax: Math.max(0, ...done.map((x) => x.over)),
    pastBudgetShare: done.filter((x) => x.loss > 1).length / done.length,
    gapPastAtCloseMax: Math.max(0, ...gapPast), // loss past the budget at close start, incl. uncovered
    floorNoCover: floor.filter((x) => x.noCover).length,
    poolPaid: paid,
    poolPremiums: 0.02 * done.length,
    poolMargin: 1 - paid / (0.02 * done.length),
    closeSecP99: q(floor.map((x) => x.closeSec), 0.99),
    closeSecMax: Math.max(0, ...done.map((x) => x.closeSec)),
    closeCallsMax: Math.max(0, ...done.map((x) => x.closeCalls)),
    liquidated,
    shrunk,
    errs,
    wallSec: Math.round((Date.now() - started) / 1000),
  };
  const out = process.env.REPLAY_OUT ?? path.join(os.tmpdir(), "yutori-replay");
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(path.join(out, `${coin}-${tf}-${scenario}.json`), JSON.stringify({ summary, rows }, null, 1));
  console.log(JSON.stringify(summary));
  return summary;
}

const runs = (process.env.REPLAY_RUNS ?? "BTC:1h:base").split(",").map((s) => s.trim().split(":") as [string, "1h" | "4h", "base" | "gaps"]);

describe("replay: the on-chain book on real price history", () => {
  for (const [coin, tf, sc] of runs) {
    it(`${coin} ${tf} ${sc}`, async () => {
      await replay(coin, tf, sc);
    });
  }
});

