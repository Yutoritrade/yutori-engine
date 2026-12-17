import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import { checkCode, MIN_CLAIM_WEI, referrals, type FeeLog, type PoolChain } from "../src/engine/referrals.js";

// The chain reads are mocked but many: under a full parallel run the default 5s is too tight.
vi.setConfig({ testTimeout: 20_000 });

const BOOK = "0x00000000000000000000000000000000000000b0" as const;
const POOL = "0x00000000000000000000000000000000000000c0" as const;
const POOL2 = "0x00000000000000000000000000000000000000c2" as const;
const REWARDS = "0x00000000000000000000000000000000000000c9" as const;
const DEV = "0x00000000000000000000000000000000000000d1";
const TRADER = "0x00000000000000000000000000000000000000a1";
const OTHER = "0x00000000000000000000000000000000000000a2";
const OP = "0x00000000000000000000000000000000000000e1";
const ADMIN = "0x00000000000000000000000000000000000000f1";
const H = (n: string) => BigInt(Math.round(Number(n) * 1e6)) * 10n ** 12n; // HYPE → wei

function world() {
  const fees = new Map<bigint, FeeLog[]>(); // block → fees
  let head = 100n;
  let t = 1_800_000_000_000;
  let ids = 0;
  const claimed = new Map<string, bigint>(); // pool → claimed
  const ps = { balance: 10n ** 20n, hourLeft: 10n ** 20n, windowEnds: 0, paused: false, claims: 0, claimedTotal: 0n, hourBps: 1000, current: true };
  const signed: { pool: string; account: string; amount: bigint }[] = [];
  let poolFails = false;
  const pool: PoolChain = {
    claimed: async (p) => {
      if (poolFails) throw new Error("rpc down");
      return claimed.get(p) ?? 0n;
    },
    state: async () => ({ ...ps }),
    identity: async () => ({ owner: ADMIN, signer: OP, version: "2" }),
  };
  const file = join(mkdtempSync(join(tmpdir(), "ref-")), "r.json");
  // The tests' numbers are at a 25% share; one test sets 50%.
  const make = () => {
    const r = referrals({
      file,
      books: [BOOK],
      chain: { latest: async () => head, fees: async (_b, from, to) => [...fees].filter(([b]) => b >= from && b <= to).flatMap(([, f]) => f) },
      pool,
      chainId: 99901,
      hypeUsd: async () => 25,
      sign: async (p, _c, account, amount) => (signed.push({ pool: p, account, amount }), "0xsig"),
      operator: () => OP,
      forbid: () => REWARDS,
      now: () => t,
    });
    r.setShare(2_500);
    return r;
  };
  /** A new option by `owner`, opened now; its fee ($) is in the same block. */
  const trade = (owner: string, feeUsd: number) => {
    head += 2n;
    fees.set(head, [...(fees.get(head) ?? []), { id: ids++, owner, openedAt: Math.floor(t / 1000), fee: BigInt(Math.round(feeUsd * 1e6)) }]);
  };
  return {
    make,
    trade,
    signed,
    ps,
    setClaimed: (p: string, v: bigint) => claimed.set(p, v),
    poolDown: (v: boolean) => (poolFails = v),
    tick: (ms: number) => (t += ms),
  };
}

describe("integrator referrals", () => {
  it("codes: own choice or random, one per wallet, never taken twice", () => {
    const w = world();
    const r = w.make();
    expect(checkCode(" My-Bot1 ")).toBe("my-bot1");
    expect(() => checkCode("a")).toThrow();
    expect(() => checkCode("-ab")).toThrow();
    expect(() => checkCode("ab cd")).toThrow();
    expect(r.create(DEV, "mybot")).toEqual({ code: "mybot" });
    expect(r.create(DEV, "other")).toEqual({ code: "mybot" }); // kept for good
    expect(() => r.create(OTHER, "MYBOT")).toThrow(/taken/);
    expect(r.create(OTHER).code).toMatch(/^[0-9a-f]{10}$/);
  });

  it("a trader binds once, the first code wins, never their own", () => {
    const w = world();
    const r = w.make();
    r.create(DEV, "mybot");
    r.create(OTHER, "rival");
    expect(() => r.bind(DEV, "mybot")).toThrow(/own/);
    expect(() => r.bind(TRADER, "nope")).toThrow(/no such/);
    expect(r.bind(TRADER, "mybot")).toEqual({ code: "mybot", already: false });
    expect(r.bind(TRADER, "rival")).toEqual({ code: "mybot", already: true });
  });

  it("the share of fees on options opened after binding, in HYPE; others and earlier ones not, even read later together", async () => {
    const w = world();
    const r = w.make();
    r.create(DEV, "mybot");
    await r.tick();
    w.trade(TRADER, 1); // before binding: not counted, though read in the same pass as the next one
    w.tick(2_000);
    r.bind(TRADER, "mybot");
    w.tick(2_000);
    w.trade(TRADER, 2); // $2 fee → $0.50 → 0.02 HYPE at $25
    w.trade(OTHER, 4); // not referred
    await r.tick();
    await r.tick(); // nothing counted twice
    const s = await r.status(DEV);
    expect(s.earnedUsd).toBeCloseTo(0.5);
    expect(s.earnedWei).toBe(H("0.02").toString());
    expect(s.traders).toEqual([{ wallet: "0x0000…00a1", options: 1, feesUsd: 2, volumeUsd: 4000 }]);
    expect(s.joined).toBe(1);
    expect((await r.status(TRADER)).referredBy).toBe("mybot");
  });

  it("starts at half the fee for the inviter (the other half buys back and burns $YTR)", () => {
    const fresh = referrals({
      file: join(mkdtempSync(join(tmpdir(), "ref-")), "r.json"),
      books: [],
      chain: { latest: async () => 1n, fees: async () => [] },
      pool: { claimed: async () => 0n, state: async () => { throw new Error("none"); }, identity: async () => { throw new Error("none"); } },
      chainId: 99901,
      hypeUsd: async () => 25,
      sign: async () => "0x",
      operator: () => null,
    });
    expect(fresh.shareBps).toBe(5_000);
  });

  it("the admin's share applies to fees from then on", async () => {
    const w = world();
    const r = w.make();
    r.create(DEV, "mybot");
    r.bind(TRADER, "mybot");
    w.tick(1_000);
    r.setShare(5_000);
    expect(() => r.setShare(5_001)).toThrow();
    w.trade(TRADER, 1);
    await r.tick();
    expect((await r.status(DEV)).earnedUsd).toBeCloseTo(0.5);
  });

  it("vouchers: the total earned, only what is new, the pool's limits checked, kept across a restart", async () => {
    const w = world();
    const r = w.make();
    r.create(DEV, "mybot");
    r.bind(TRADER, "mybot");
    w.tick(1_000);
    w.trade(TRADER, 2);
    await r.tick();
    await expect(r.voucher(DEV)).rejects.toThrow(/no referral pool/);
    await expect(r.setContract(REWARDS, ADMIN)).rejects.toThrow(/rewards pool/);
    await expect(r.setContract(POOL, OTHER)).rejects.toThrow(/owner/);
    await r.setContract(POOL, ADMIN);
    await expect(r.voucher(TRADER)).rejects.toThrow(/no referral code/);
    w.ps.paused = true;
    await expect(r.voucher(DEV)).rejects.toThrow(/paused/);
    w.ps.paused = false;
    // a refused voucher does not hold the wallet back
    const v = await r.voucher(DEV);
    expect(v).toMatchObject({ contract: POOL, amountWei: H("0.02").toString(), payWei: H("0.02").toString() });
    expect(w.signed).toEqual([{ pool: POOL, account: DEV, amount: H("0.02") }]);
    await expect(r.voucher(DEV)).rejects.toThrow(/one moment/);
    w.setClaimed(POOL, H("0.02"));
    expect((await r.status(DEV)).claimableWei).toBe("0"); // read fresh right after a voucher
    w.tick(6_000);
    await expect(r.voucher(DEV)).rejects.toThrow(/nothing to claim/);
    // a restart: codes, bindings, earnings and the scan carry on
    const b = w.make();
    w.trade(TRADER, 0.004); // $0.001 → 0.00004 HYPE: below the minimum claim
    await b.tick();
    const s = await b.status(DEV);
    expect(BigInt(s.claimableWei)).toBeLessThan(MIN_CLAIM_WEI);
    expect(BigInt(s.earnedWei)).toBe(H("0.02") + H("0.00004"));
    expect(b.contract).toBe(POOL);
  });

  it("pays what the hour allows now and the rest later, so a large balance is never stuck", async () => {
    const w = world();
    const r = w.make();
    r.create(DEV, "mybot");
    r.bind(TRADER, "mybot");
    w.tick(1_000);
    w.trade(TRADER, 25); // $6.25 → 0.25 HYPE
    await r.tick();
    await r.setContract(POOL, ADMIN);
    w.ps.hourLeft = H("0.1");
    const s = await r.status(DEV);
    expect(s).toMatchObject({ claimableWei: H("0.25").toString(), claimNowWei: H("0.1").toString(), hourFull: false });
    const v = await r.voucher(DEV);
    expect(v).toMatchObject({ amountWei: H("0.1").toString(), payWei: H("0.1").toString() });
    w.setClaimed(POOL, H("0.1"));
    w.ps.hourLeft = 0n;
    w.tick(6_000);
    expect((await r.status(DEV)).hourFull).toBe(true);
    await expect(r.voucher(DEV)).rejects.toThrow(/hour/);
    w.ps.hourLeft = H("1");
    const v2 = await r.voucher(DEV);
    expect(v2).toMatchObject({ amountWei: H("0.25").toString(), payWei: H("0.15").toString() });
  });

  it("a new pool pays only what the old one did not; an unreadable pool shows nothing to claim", async () => {
    const w = world();
    const r = w.make();
    r.create(DEV, "mybot");
    r.bind(TRADER, "mybot");
    w.tick(1_000);
    w.trade(TRADER, 2); // 0.02 HYPE
    await r.tick();
    await r.setContract(POOL, ADMIN);
    w.setClaimed(POOL, H("0.02"));
    w.trade(TRADER, 1); // 0.01 HYPE more
    await r.tick();
    await r.setContract(POOL2, ADMIN);
    const s = await r.status(DEV);
    expect(s).toMatchObject({ claimedWei: H("0.02").toString(), claimableWei: H("0.01").toString() });
    const v = await r.voucher(DEV);
    expect(v).toMatchObject({ contract: POOL2, amountWei: H("0.01").toString(), payWei: H("0.01").toString() });
    w.poolDown(true);
    w.tick(200_000);
    expect(await r.status(DEV)).toMatchObject({ claimableWei: "0", readFailed: true });
  });
});
