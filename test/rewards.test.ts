import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseEther, recoverTypedDataAddress, type PublicClient } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { describe, expect, it } from "vitest";

import { checkProgram, DEFAULT_PROGRAM, rewards, score, stationFor, type Program } from "../src/engine/rewards.js";
import { CLAIM_TYPES, domain, signVoucher, type Hex } from "../src/engine/rewards-voucher.js";
import type { Counted, Promo } from "../src/engine/promo.js";

const E = (n: string | number) => parseEther(String(n));
const wallet = (i: number) => `0x${(i + 1).toString(16).padStart(40, "0")}` as Hex;
const POOL = "0x0000000000000000000000000000000000000d0d" as Hex;
const T0 = 1_000_000_000_000;
const KEY = privateKeyToAccount(generatePrivateKey());

const opt = (w: string, openedAt: number, x: Partial<Counted> = {}): Counted => ({
  book: "0xbook",
  id: 0,
  wallet: w,
  account: "0xacc",
  isCall: true,
  budgetUsd: 20,
  notionalUsd: 200,
  openedAt,
  ranMs: 600_000,
  status: "settled",
  resultUsd: 0,
  marketId: 0,
  floor: false,
  closedEarly: false,
  ...x,
});

/** `n` options: calls and puts on 5 markets, a floor, an early close, one in profit. */
const full = (w: string, n: number, t = T0) =>
  Array.from({ length: n }, (_, i) => opt(w, t + i, { isCall: i % 2 === 0, marketId: i % 5, floor: i === 0, closedEarly: i === 1, resultUsd: i === 2 ? 5 : -1 }));

/** A YutoriRewards on a fake chain, with the contract's claim rules (one claim, the pool, the hour). */
function fakeChain(balance: bigint) {
  const c = { balance, hourBps: 2500n, paused: false, signer: KEY.address as string, owner: wallet(9999) as string, claimed: new Map<string, bigint>(), windowStart: 0, windowBase: 0n, windowPaid: 0n, claims: 0n, claimedTotal: 0n, reads: 0, version: "2" };
  let t = 0;
  const hourLeft = () => {
    if (t >= c.windowStart + 3600) return (c.balance * c.hourBps) / 10000n;
    const cap = (c.windowBase * c.hourBps) / 10000n;
    const left = cap > c.windowPaid ? cap - c.windowPaid : 0n;
    return left < c.balance ? left : c.balance;
  };
  const client = {
    readContract: async ({ functionName, args }: { functionName: string; args?: unknown[] }) => {
      c.reads++;
      switch (functionName) {
        case "paused":
          return c.paused;
        case "signer":
          return c.signer;
        case "owner":
          return c.owner;
        case "hourBps":
          return c.hourBps;
        case "hourLeft":
          return hourLeft();
        case "windowEnds":
          return t >= c.windowStart + 3600 ? 0n : BigInt(c.windowStart + 3600);
        case "claimedTotal":
          return c.claimedTotal;
        case "claims":
          return c.claims;
        case "claimed":
          return c.claimed.get(String(args![0]).toLowerCase()) ?? 0n;
        case "eip712Domain":
          return ["0x0f", "YutoriRewards", c.version, 99901n, POOL, `0x${"0".repeat(64)}`, []];
      }
      throw new Error(functionName);
    },
    getBalance: async () => c.balance,
  } as unknown as PublicClient;
  /** The contract's claim, checking the voucher's signature. */
  const claim = async (w: Hex, v: { amountWei: string; deadline: string; signature: Hex }) => {
    let amount = BigInt(v.amountWei);
    if (c.paused) throw new Error("IsPaused");
    if (BigInt(t) > BigInt(v.deadline)) throw new Error("Expired");
    const before = c.claimed.get(w.toLowerCase()) ?? 0n;
    if (amount <= before) throw new Error("NothingDue");
    const who = await recoverTypedDataAddress({ domain: domain(POOL, 99901), types: CLAIM_TYPES, primaryType: "Claim", message: { account: w, total: amount, deadline: BigInt(v.deadline) }, signature: v.signature });
    if (who.toLowerCase() !== c.signer.toLowerCase()) throw new Error("BadSignature");
    const total = amount;
    amount = total - before;
    if (amount > c.balance) throw new Error("PoolShort");
    if (t >= c.windowStart + 3600) {
      c.windowStart = t;
      c.windowBase = c.balance;
      c.windowPaid = 0n;
    }
    if (c.windowPaid + amount > (c.windowBase * c.hourBps) / 10000n) throw new Error("HourCap");
    c.windowPaid += amount;
    c.claimed.set(w.toLowerCase(), total);
    c.claimedTotal += amount;
    if (before === 0n) c.claims++;
    c.balance -= amount;
  };
  return { c, client, claim, setT: (ms: number) => (t = Math.floor(ms / 1000)) };
}

function setup(opts: { balance?: bigint; counted?: Counted[] } = {}) {
  const chain = fakeChain(opts.balance ?? E(100));
  let counted = opts.counted ?? [];
  let t = T0 + 3_600_000;
  chain.setT(t);
  const promo = {
    report: async () => ({ from: T0, counted }),
    status: async (w: string) => ({ from: T0, counted: counted.filter((o) => o.wallet.toLowerCase() === w.toLowerCase()) }),
  } as unknown as Promo;
  const file = join(mkdtempSync(join(tmpdir(), "rewards-")), "r.json");
  const make = (operator: string | null = KEY.address) =>
    rewards({
      file,
      rpc: "",
      chainId: 99901,
      contract: POOL,
      promo,
      client: chain.client,
      operator: () => operator,
      now: () => t,
      sign: (pool, chainId, account, amount, deadline) => signVoucher(KEY, pool, chainId, account, amount, deadline),
    });
  return {
    chain,
    file,
    make,
    set: (x: Counted[]) => (counted = x),
    at: (ms: number) => {
      t = ms;
      chain.setT(ms);
    },
    now: () => t,
  };
}

describe("rewards points", () => {
  it("scores each task once, options and notional up to their caps", () => {
    const one = score([opt(wallet(0), T0)], DEFAULT_PROGRAM);
    // first + call + 10 per option + 200/20 notional
    expect(one.points).toBe(50 + 50 + 10 + 10);
    const s = score(full(wallet(0), 40), DEFAULT_PROGRAM);
    // every task, options capped at 300, notional 40 × 200 / 20 = 400 capped at 200
    expect(s.points).toBe(50 + 50 + 50 + 75 + 50 + 75 + 75 + 100 + 300 + 200);
    expect(s.tasks.every((t) => t.got === t.pts)).toBe(true);
  });

  it("a shape is neither the call task nor the put task", () => {
    // a straddle and a put spread from the shapes book: first + 2 x 10 + 2 x 200/20, no call, no put
    const s = score([opt(wallet(0), T0, { shape: 3 }), opt(wallet(0), T0 + 1, { isCall: false, shape: 2 })], DEFAULT_PROGRAM);
    expect(s.points).toBe(50 + 20 + 20);
    expect(s.tasks.find((t) => t.id === "call")?.got).toBe(0);
    expect(s.tasks.find((t) => t.id === "put")?.got).toBe(0);
  });

  it("a station needs its points and its options", () => {
    expect(stationFor(99, 10, DEFAULT_PROGRAM).station).toBe(-1);
    expect(stationFor(150, 2, DEFAULT_PROGRAM).station).toBe(-1);
    expect(stationFor(150, 3, DEFAULT_PROGRAM)).toEqual({ station: 0, wei: E("0.033") });
    expect(stationFor(800, 10, DEFAULT_PROGRAM).station).toBe(1);
    expect(stationFor(800, 20, DEFAULT_PROGRAM)).toEqual({ station: 2, wei: E("0.183") });
  });

  it("refuses a program whose stations do not rise or whose points are not whole", () => {
    const p = (x: Partial<Program>) => ({ ...DEFAULT_PROGRAM, ...x });
    expect(() => checkProgram(p({ stations: [{ pts: 100, hype: "0.1", minOptions: 1 }, { pts: 100, hype: "0.2", minOptions: 1 }] }))).toThrow();
    expect(() => checkProgram(p({ stations: [{ pts: 100, hype: "0.2", minOptions: 1 }, { pts: 200, hype: "0.1", minOptions: 1 }] }))).toThrow();
    expect(() => checkProgram(p({ stations: [{ pts: 100, hype: "0", minOptions: 1 }] }))).toThrow();
    expect(() => checkProgram(p({ stations: [] }))).toThrow();
    expect(() => checkProgram(p({ tasks: { ...DEFAULT_PROGRAM.tasks, call: 1.5 } }))).toThrow();
    expect(() => checkProgram(p({ perNotional: { usd: 0, max: 10 } }))).toThrow();
    expect(() => checkProgram(p({ maxClaims: -1 }))).toThrow();
    expect(checkProgram({ ...DEFAULT_PROGRAM, maxClaims: undefined }).maxClaims).toBe(50);
    expect(checkProgram(DEFAULT_PROGRAM)).toEqual(DEFAULT_PROGRAM);
  });
});


describe("rewards claims", () => {
  it("stations add up: a claim at each station pays that station, each once", async () => {
    const { chain, make, set, at, now } = setup({ counted: full(wallet(0), 3) });
    const r = make();
    let s = await r.status(wallet(0));
    expect(s.station).toBe(0);
    expect(s.claimableWei).toBe(E("0.033").toString());
    const v = await r.voucher(wallet(0));
    expect(v.amountWei).toBe(E("0.033").toString());
    await chain.claim(wallet(0), v);
    expect(chain.c.claimed.get(wallet(0))).toBe(E("0.033"));
    at(now() + 60_000);
    expect((await r.status(wallet(0))).claimableWei).toBe("0");
    await expect(r.voucher(wallet(0))).rejects.toThrow(/nothing new/);
    await expect(chain.claim(wallet(0), v)).rejects.toThrow(/NothingDue/);
    // Station 2: pays 0.05 more.
    set(full(wallet(0), 8));
    at(now() + 60_000);
    s = await r.status(wallet(0));
    expect(s.station).toBe(1);
    expect(s.claimableWei).toBe(E("0.05").toString());
    const v2 = await r.voucher(wallet(0));
    expect(v2.payWei).toBe(E("0.05").toString());
    await chain.claim(wallet(0), v2);
    // Station 3: 0.1 more; 0.183 in all.
    set(full(wallet(0), 25));
    at(now() + 60_000);
    expect((await r.status(wallet(0))).claimableWei).toBe(E("0.1").toString());
    await chain.claim(wallet(0), await r.voucher(wallet(0)));
    expect(chain.c.claimed.get(wallet(0))).toBe(E("0.183"));
    expect(chain.c.claims).toBe(1n);
    at(now() + 60_000);
    expect((await r.status(wallet(0))).claimableWei).toBe("0");
  });

  it("a wallet that skips stations takes them all in one claim", async () => {
    const { chain, make } = setup({ counted: full(wallet(0), 25) });
    await chain.claim(wallet(0), await make().voucher(wallet(0)));
    expect(chain.c.claimed.get(wallet(0))).toBe(E("0.183"));
  });

  it("a wallet that claimed keeps its spot for later stations when the rest are taken", async () => {
    const { chain, make, set, at, now } = setup({ counted: [0, 1].flatMap((i) => full(wallet(i), 3)) });
    const r = make();
    r.setProgram({ ...DEFAULT_PROGRAM, maxClaims: 1 });
    await chain.claim(wallet(0), await r.voucher(wallet(0)));
    await expect(r.voucher(wallet(1))).rejects.toMatchObject({ code: "full" });
    set([...full(wallet(0), 8), ...full(wallet(1), 3)]);
    at(now() + 60_000);
    await chain.claim(wallet(0), await r.voucher(wallet(0)));
    expect(chain.c.claimed.get(wallet(0))).toBe(E("0.083"));
  });

  it("a voucher pays only its own wallet and amount", async () => {
    const { chain, make } = setup({ counted: full(wallet(0), 3) });
    const v = await make().voucher(wallet(0));
    await expect(chain.claim(wallet(1), v)).rejects.toThrow(/BadSignature/);
    await expect(chain.claim(wallet(0), { ...v, amountWei: E("0.3").toString() })).rejects.toThrow(/BadSignature/);
  });

  it("no voucher before a station, and none faster than every few seconds", async () => {
    const { make, set, at, now } = setup({ counted: full(wallet(0), 2) });
    const r = make();
    await expect(r.voucher(wallet(0))).rejects.toThrow(/no station/);
    set(full(wallet(0), 3));
    await expect(r.voucher(wallet(0))).rejects.toMatchObject({ status: 429 });
    at(now() + 6_000);
    await r.voucher(wallet(0));
  });

  it("tells the trader HYPE is coming when the pool is short, the hour is full or it is paused", async () => {
    const { chain, make, at, now } = setup({ balance: E("0.02"), counted: full(wallet(0), 3) });
    const r = make();
    expect((await r.status(wallet(0))).poolShort).toBe(true);
    await expect(r.voucher(wallet(0))).rejects.toMatchObject({ status: 409, code: "pool_short", message: expect.stringMatching(/added to the pool soon/) });
    // Topped up: but the hour's share (25% of 0.1) is smaller than the station.
    chain.c.balance = E("0.1");
    at(now() + 20_000);
    expect((await r.status(wallet(0))).hourFull).toBe(true);
    await expect(r.voucher(wallet(0))).rejects.toMatchObject({ code: "hour_full" });
    chain.c.balance = E(10);
    chain.c.paused = true;
    at(now() + 20_000);
    await expect(r.voucher(wallet(0))).rejects.toMatchObject({ code: "paused" });
    chain.c.paused = false;
    at(now() + 20_000);
    await chain.claim(wallet(0), await r.voucher(wallet(0)));
  });

  it("an older pool takes no claims, and the admin cannot point the engine at one", async () => {
    const { chain, make } = setup({ counted: full(wallet(0), 3) });
    chain.c.version = "1";
    const r = make();
    expect((await r.status(wallet(0))).paused).toBe(true);
    await expect(r.voucher(wallet(0))).rejects.toMatchObject({ code: "paused" });
    expect((await r.report()).chain).toMatchObject({ outdated: true });
    await expect(r.setContract(POOL, wallet(9999))).rejects.toThrow(/older/);
  });

  it("takes a contract only if the admin owns it and the engine signs for it", async () => {
    const { chain, make } = setup();
    const r = make();
    await expect(r.setContract(POOL, wallet(1))).rejects.toThrow(/owner/);
    chain.c.signer = wallet(3);
    await expect(r.setContract(POOL, wallet(9999))).rejects.toThrow(/signer/);
    chain.c.signer = KEY.address;
    await r.setContract(POOL, wallet(9999));
  });
});

describe("rewards: the saved program", () => {
  it("a pool still on the first stations moves to a third of them once, and keeps what the admin sets after", async () => {
    const { make, file } = setup();
    const first = [{ pts: 100, hype: "0.1", minOptions: 3 }, { pts: 300, hype: "0.15", minOptions: 8 }, { pts: 700, hype: "0.3", minOptions: 20 }];
    // saved before maxClaims and the version existed
    writeFileSync(file, JSON.stringify({ program: { ...DEFAULT_PROGRAM, maxClaims: undefined, stations: first }, vouchers: 3 }));
    expect(make().program.stations.map((s) => s.hype)).toEqual(["0.033", "0.05", "0.1"]);
    const again = make();
    again.setProgram({ ...DEFAULT_PROGRAM, stations: [{ pts: 100, hype: "0.1", minOptions: 3 }, { pts: 300, hype: "0.15", minOptions: 8 }, { pts: 700, hype: "0.3", minOptions: 20 }] });
    expect(make().program.stations.map((s) => s.hype)).toEqual(["0.1", "0.15", "0.3"]);
  });
});

describe("rewards: only the first wallets claim", () => {
  const three = () => [0, 1, 2].flatMap((i) => full(wallet(i), 3));

  it("signs for the first `maxClaims` wallets and refuses the rest", async () => {
    const { chain, make, at, now } = setup({ counted: three() });
    const r = make();
    r.setProgram({ ...DEFAULT_PROGRAM, maxClaims: 2 });
    expect((await r.status(wallet(2))).spots).toEqual({ max: 2, taken: 0, left: 2 });
    await chain.claim(wallet(0), await r.voucher(wallet(0)));
    // wallet 1 holds a spot with its voucher, not claimed yet
    const v1 = await r.voucher(wallet(1));
    at(now() + 20_000);
    expect((await r.status(wallet(2))).full).toBe(true);
    expect((await r.status(wallet(1))).full).toBe(false);
    await expect(r.voucher(wallet(2))).rejects.toMatchObject({ status: 409, code: "full", message: expect.stringMatching(/first 2 traders/) });
    // wallet 1 asks again (its own spot), then claims
    at(now() + 6_000);
    await r.voucher(wallet(1));
    await chain.claim(wallet(1), v1);
    at(now() + 20_000);
    expect((await r.status(wallet(2))).spots).toEqual({ max: 2, taken: 2, left: 0 });
    await expect(r.voucher(wallet(2))).rejects.toMatchObject({ code: "full" });
    expect(chain.c.claims).toBe(2n);
  });

  it("a voucher left unclaimed frees its spot once it expires", async () => {
    const { chain, make, at, now } = setup({ counted: three() });
    const r = make();
    r.setProgram({ ...DEFAULT_PROGRAM, maxClaims: 1 });
    await r.voucher(wallet(0));
    await expect(r.voucher(wallet(1))).rejects.toMatchObject({ code: "full" });
    at(now() + 13 * 60_000);
    await chain.claim(wallet(1), await r.voucher(wallet(1)));
    expect(chain.c.claims).toBe(1n);
  });

  it("two traders pressing Claim together never both get the last spot", async () => {
    const { make } = setup({ counted: three() });
    const r = make();
    r.setProgram({ ...DEFAULT_PROGRAM, maxClaims: 1 });
    const got = await Promise.allSettled([r.voucher(wallet(0)), r.voucher(wallet(1)), r.voucher(wallet(2))]);
    expect(got.filter((g) => g.status === "fulfilled")).toHaveLength(1);
  });

  it("the spots held survive a restart of the engine", async () => {
    const { make } = setup({ counted: three() });
    const r = make();
    r.setProgram({ ...DEFAULT_PROGRAM, maxClaims: 1 });
    await r.voucher(wallet(0));
    await expect(make().voucher(wallet(1))).rejects.toMatchObject({ code: "full" });
  });
});

describe("rewards stress", () => {
  it("5,000 traders claim station by station over a day: never above the hour's share, every voucher checks", async () => {
    const N = 5_000;
    const { chain, make, set, at, now } = setup({ balance: E(1000) });
    const r = make();
    r.setProgram({ ...DEFAULT_PROGRAM, maxClaims: 0 });
    const counts = new Array<number>(N).fill(0);
    let paid = 0;
    let refused = { short: 0, hour: 0 };
    const start = chain.c.balance;
    const t0 = performance.now();
    for (let k = 0; k < 48; k++) {
      for (let i = 0; i < N; i++) if ((i * 7 + k * 13) % 5 === 0) counts[i]! += 1 + ((i + k) % 3);
      set(counts.flatMap((n, i) => full(wallet(i), n)));
      at(now() + 30 * 60_000);
      // A slice of traders presses Claim this half hour: new ones, and ones that claimed a station before.
      for (let i = k % 9; i < N; i += 9) {
        const s = await r.status(wallet(i));
        if (s.claimableWei === "0") continue;
        try {
          const v = await r.voucher(wallet(i));
          expect(BigInt(v.amountWei)).toBe(stationFor(score(full(wallet(i), counts[i]!), DEFAULT_PROGRAM).points, counts[i]!, DEFAULT_PROGRAM).wei);
          expect(BigInt(v.payWei)).toBe(BigInt(v.amountWei) - (chain.c.claimed.get(wallet(i)) ?? 0n));
          await chain.claim(wallet(i), v);
          paid++;
        } catch (e) {
          const code = (e as { code?: string }).code;
          if (code === "pool_short") refused.short++;
          else if (code === "hour_full") refused.hour++;
          else throw e;
        }
      }
    }
    const ms = performance.now() - t0;
    expect(chain.c.claims).toBe(BigInt(chain.c.claimed.size));
    expect(start - chain.c.balance).toBe(chain.c.claimedTotal);
    // Nobody was paid more than every station together.
    for (const [w, a] of chain.c.claimed) expect(a <= E("0.183")).toBe(true), void w;
    console.log(`[stress] 5k traders × 48 half hours: ${paid} claims, ${Number(chain.c.claimedTotal) / 1e18} HYPE paid, ${refused.hour} waited for the hour, ${refused.short} pool short, ${ms.toFixed(0)} ms`);
  }, 600_000);
});
