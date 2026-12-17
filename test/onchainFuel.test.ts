import { describe, expect, it } from "vitest";
import { chainBudget, KEEP_MS, STATUS, type BookReader, type CoreOption, type TxState } from "../src/engine/onchain.js";
import { OnchainFuel, termFuel, type FuelToken } from "../src/engine/onchainFuel.js";

const BOOK = "0x00000000000000000000000000000000000000b0" as const;
const USER = "0x00000000000000000000000000000000000000a1" as const;
const T0 = 1_800_000_000;
const E18 = 10n ** 18n;

/** One option on a scripted core, and a fuel tank that behaves as YutoriFuel does. */
function world(fuel = 100) {
  const opt: CoreOption = { owner: USER, status: STATUS.Funding, coverable: true, noCover: false, openedAt: BigInt(T0), budget: 20_000_000n, overshoot: 0n, units: E18 / 10n, strike: 2_000n * E18, expiry: BigInt(T0 + 30 * 86_400) };
  const opts = [opt];
  const reader: BookReader = {
    option: async (_b, id) => ({ ...opts[Number(id)]! }),
    liveOption: async () => 0n,
    optionCount: async () => BigInt(opts.length),
  };
  const tank = { free: fuel, burned: 0, reserves: new Map<string, { user: string; left: number }>(), unseen: new Map<string, { run: () => void; state: TxState }>(), unseenNext: false };
  let n = 0;
  const maybeUnseen = (run: () => void) => {
    if (!tank.unseenNext) {
      run();
      return "0xok";
    }
    tank.unseenNext = false;
    const h = `0xslow${++n}`;
    tank.unseen.set(h, { run, state: "pending" });
    throw Object.assign(new Error("receipt not seen"), { sentHash: h });
  };
  const token: FuelToken = {
    priceUsd: 0.5,
    async reserveFuel(user, tokens, _until, pid) {
      if (tank.reserves.has(pid)) throw new Error("ReserveExists()");
      if (tank.free < tokens) throw new Error('The contract function "reserve" reverted with the following signature: 0x15993633');
      return maybeUnseen(() => {
        tank.free -= tokens;
        tank.reserves.set(pid, { user, left: tokens });
      });
    },
    async burnReserved(pid, tokens) {
      const r = tank.reserves.get(pid)!;
      const b = Math.min(tokens, r.left);
      r.left -= b;
      tank.burned += b;
      return "0xb";
    },
    async releaseFuel(pid) {
      const r = tank.reserves.get(pid)!;
      tank.free += r.left;
      r.left = 0;
      return "0xr";
    },
    async reserveOf(pid) {
      const r = tank.reserves.get(pid);
      return r ? { user: r.user as `0x${string}`, left: r.left } : null;
    },
    async txState(h) {
      return tank.unseen.get(h)?.state ?? "dropped";
    },
  };
  const f = new OnchainFuel({ chainId: 998, books: [BOOK], reader, token: () => token, log: () => {} });
  const entry = () => f.list()[0]!;
  const ms = (s: number) => s * 1000;
  /** A few passes a minute apart from `t` (a close takes burn → free → confirm). */
  const passes = async (t: number, n = 4, svc = f) => {
    for (let i = 0; i < n; i++) await svc.tick(ms(t + i * 61));
  };
  return { opt, opts, f, tank, token, entry, ms, passes };
}

describe("on-chain fuel", () => {
  it("sets the term's fuel aside while the option funds; only then may the keeper start it", async () => {
    const w = world();
    expect(w.f.isFueled(BOOK, 0)).toBe(false);
    await w.f.tick(w.ms(T0 + 5));
    const want = termFuel(E18 / 10n, 2_000n * E18, 30 * 86_400 - 5, 0.5); // $200 notional, 30 days, 0.02%/day, $0.50
    expect(want).toBeCloseTo(2.4, 3);
    expect(w.entry().state).toBe("reserved");
    expect(w.entry().reserved).toBeCloseTo(want, 6);
    expect(w.f.isFueled(BOOK, 0)).toBe(true);
    expect(w.tank.free).toBeCloseTo(100 - want, 6);
  });

  it("a reserve that fails on the node is tried again within seconds, and wakes the keeper once set aside", async () => {
    const w = world();
    let woken = 0;
    const f = new OnchainFuel({ chainId: 998, books: [BOOK], reader: { option: async () => ({ ...w.opt }), liveOption: async () => 0n, optionCount: async () => 1n }, token: () => w.token, log: () => {}, onReserved: () => woken++ });
    const real = w.token.reserveFuel;
    w.token.reserveFuel = async () => {
      throw new Error("RPC Request failed.");
    };
    await f.tick(w.ms(T0 + 5));
    expect(f.list()[0]!.note).toMatch(/will retry: RPC Request failed/);
    expect(woken).toBe(0);
    w.token.reserveFuel = real;
    // 9 s later: not yet; 11 s later: again, set aside, and the keeper told.
    await f.tick(w.ms(T0 + 14));
    expect(f.isFueled(BOOK, 0)).toBe(false);
    await f.tick(w.ms(T0 + 16));
    expect(f.isFueled(BOOK, 0)).toBe(true);
    expect(woken).toBe(1);
  });

  it("not enough fuel: the option waits (not started), and is set aside once the trader tops up", async () => {
    const w = world(1);
    await w.f.tick(w.ms(T0 + 5));
    expect(w.entry().state).toBe("waiting");
    expect(w.entry().note).toMatch(/not enough/);
    expect(w.f.isFueled(BOOK, 0)).toBe(false);
    w.tank.free = 50;
    await w.f.tick(w.ms(T0 + 70));
    expect(w.f.isFueled(BOOK, 0)).toBe(true);
  });

  it("burns what the engine has worked for, once an hour, as a share of the term", async () => {
    const w = world();
    await w.f.tick(w.ms(T0));
    w.opt.status = STATUS.Active;
    await w.f.tick(w.ms(T0 + 1_800));
    expect(w.tank.burned).toBe(0); // under an hour
    await w.f.tick(w.ms(T0 + 3 * 86_400));
    // owed from when it was first seen running (T0 + 1800), not from the reserve
    const r = w.entry().reserved!;
    expect(w.tank.burned).toBeCloseTo((r * (3 * 86_400 - 1_800)) / (30 * 86_400 - 1_800), 6);
  });

  it("closed early: burns what was used, frees the rest", async () => {
    const w = world();
    await w.f.tick(w.ms(T0));
    w.opt.status = STATUS.Active;
    await w.f.tick(w.ms(T0)); // seen running from T0
    w.opt.status = STATUS.Closed;
    await w.passes(T0 + 10 * 86_400);
    const r = w.entry().reserved!;
    expect(w.entry().state).toBe("done");
    expect(w.tank.burned).toBeCloseTo(r / 3, 3);
    expect(w.tank.free).toBeCloseTo(100 - w.tank.burned, 9);
    expect(w.entry().burned).toBeCloseTo(w.tank.burned, 9); // the record says what really burned, not the freed rest
    await w.f.tick(w.ms(T0 + 20 * 86_400));
    expect(w.tank.burned).toBeCloseTo(r / 3, 6); // never again
  });

  it("a run of two minutes still burns its share: the start is seen within seconds of the reserve", async () => {
    const w = world();
    for (let t = T0; t < T0 + 300; t += 5) {
      if (t === T0 + 10) w.opt.status = STATUS.Active;
      if (t === T0 + 130) Object.assign(w.opt, { status: STATUS.Closing, closeAt: BigInt(T0 + 130) });
      if (t === T0 + 165) w.opt.status = STATUS.Closed;
      await w.f.tick(w.ms(t));
    }
    const e = w.entry();
    expect(e.state).toBe("done");
    expect(e.activeFrom).toBeLessThanOrEqual(T0 + 15);
    const r = e.reserved!;
    // 115-120 s of a 30-day term (counted from the reserve's own term)
    expect(w.tank.burned).toBeGreaterThan((r * 110) / (30 * 86_400));
    expect(w.tank.burned).toBeLessThan((r * 125) / (30 * 86_400));
  });

  it("started and closing between two looks: owed from the last look that saw it funding, not nothing", async () => {
    const w = world();
    await w.f.tick(w.ms(T0)); // set aside, still funding
    await w.f.tick(w.ms(T0 + 5)); // still funding
    // started at T0 + 6, its close began at T0 + 9: the next look (T0 + 10) sees it closing already
    Object.assign(w.opt, { status: STATUS.Closing, closeAt: BigInt(T0 + 9) });
    await w.f.tick(w.ms(T0 + 10));
    expect(w.entry().activeFrom).toBe(T0 + 5);
    w.opt.status = STATUS.Closed;
    for (let t = T0 + 15; t < T0 + 200; t += 5) await w.f.tick(w.ms(t));
    const r = w.entry().reserved!;
    expect(w.entry().state).toBe("done");
    expect(w.tank.burned).toBeCloseTo((r * 4) / (30 * 86_400 - 5), 9); // T0+5 → T0+9, never more than one look's worth
  });

  it("an option that never started costs nothing: no burn, its reserve freed", async () => {
    const w = world();
    await w.f.tick(w.ms(T0));
    w.opt.status = STATUS.Void;
    await w.passes(T0 + 3_600);
    expect(w.entry().state).toBe("void");
    expect(w.tank.burned).toBe(0);
    expect(w.tank.free).toBeCloseTo(100, 9);
    const v = world();
    v.opt.status = STATUS.Void; // voided before anything was set aside
    await v.f.tick(v.ms(T0));
    expect(v.entry().state).toBe("void");
    expect(v.tank.reserves.size).toBe(0);
  });

  it("a reserve sent without its receipt seen: the option is not started until it has landed", async () => {
    const w = world();
    w.tank.unseenNext = true;
    await w.f.tick(w.ms(T0));
    expect(w.f.isFueled(BOOK, 0)).toBe(false);
    const [h, tx] = [...w.tank.unseen.entries()][0]!;
    tx.run();
    tx.state = "success";
    await w.f.tick(w.ms(T0 + 40));
    expect(w.f.isFueled(BOOK, 0)).toBe(true);
    expect(w.tank.reserves.size).toBe(1);
    void h;
  });

  it("finds options opened later", async () => {
    const w = world();
    await w.f.tick(w.ms(T0));
    w.opts.push({ ...w.opt, status: STATUS.Funding });
    await w.f.tick(w.ms(T0 + 10));
    expect(w.f.isFueled(BOOK, 1)).toBe(true);
  });

  it("after a restart with no record: a closed option's reserve is read from the chain, never called unused", async () => {
    const w = world();
    await w.f.tick(w.ms(T0)); // reserved by the engine before the restart
    w.opt.status = STATUS.Active;
    await w.f.tick(w.ms(T0 + 5 * 3_600)); // some of it burned
    w.opt.status = STATUS.Closed;
    // the engine restarts with an empty record before it saw the close
    const fresh = new OnchainFuel({ chainId: 998, books: [BOOK], reader: { option: async () => ({ ...w.opt }), liveOption: async () => 0n, optionCount: async () => 1n }, token: () => w.token, log: () => {} });
    await w.passes(T0 + 6 * 3_600, 4, fresh);
    const e = fresh.list()[0]!;
    expect(e.state).toBe("done");
    expect(e.note).toMatch(/freed/);
    expect(e.burned).toBeUndefined(); // burned before the restart: not known, never claimed
    expect(w.tank.free).toBeCloseTo(100 - w.tank.burned, 6); // nothing stays locked
  });

  it("after a restart with no record: a running option carries on from what is left of its reserve", async () => {
    const w = world();
    await w.f.tick(w.ms(T0));
    w.opt.status = STATUS.Active;
    const left = [...w.tank.reserves.values()][0]!.left;
    const fresh = new OnchainFuel({ chainId: 998, books: [BOOK], reader: { option: async () => ({ ...w.opt }), liveOption: async () => 0n, optionCount: async () => 1n }, token: () => w.token, log: () => {} });
    await fresh.tick(w.ms(T0 + 60));
    expect(fresh.isFueled(BOOK, 0)).toBe(true);
    expect(fresh.list()[0]!.reserved).toBeCloseTo(left, 9);
    expect(w.tank.reserves.size).toBe(1); // not reserved a second time
  });

  it("nothing is burned while the option is still funding, however long that takes", async () => {
    const w = world();
    await w.f.tick(w.ms(T0));
    for (let h = 1; h <= 5; h++) await w.f.tick(w.ms(T0 + h * 3_600)); // five hours of funding
    expect(w.tank.burned).toBe(0);
    w.opt.status = STATUS.Void; // and it never starts
    await w.passes(T0 + 6 * 3_600);
    expect(w.tank.burned).toBe(0);
    expect(w.tank.free).toBeCloseTo(100, 9);
  });
});

describe("on-chain fuel: bounds", () => {
  it("fuel is owed up to where the core began the close, not to when the engine first saw it", async () => {
    const w = world();
    await w.f.tick(w.ms(T0));
    w.opt.status = STATUS.Active;
    await w.f.tick(w.ms(T0)); // seen running from T0
    w.opt.status = STATUS.Closed;
    w.opt.closeAt = BigInt(T0 + 10 * 86_400); // the engine was down from here until day 20
    await w.passes(T0 + 20 * 86_400);
    expect(w.entry().state).toBe("done");
    expect(w.tank.burned).toBeCloseTo(w.entry().reserved! / 3, 3);
  });

  it("one pass sends no more than its budget allows; the rest go next pass", async () => {
    const w = world();
    w.opts.push({ ...w.opt }, { ...w.opt });
    await w.f.tick(w.ms(T0), chainBudget(20_000, 1));
    expect(w.tank.reserves.size).toBe(1);
    await w.f.tick(w.ms(T0 + 1), chainBudget(0, 4)); // no time left: nothing starts
    expect(w.tank.reserves.size).toBe(1);
    await w.f.tick(w.ms(T0 + 2), chainBudget(20_000, 4));
    expect(w.tank.reserves.size).toBe(3);
  });

  it("an option its owner started without fuel is flagged for the keeper, tried for a day, then given up with one alert", async () => {
    const w = world(1);
    w.opt.status = STATUS.Active; // started by its owner, nothing set aside
    const alerts: string[] = [];
    let tries = 0;
    const token = { ...w.token, reserveFuel: (...a: Parameters<typeof w.token.reserveFuel>) => (tries++, w.token.reserveFuel(...a)) };
    const f = new OnchainFuel({ chainId: 998, books: [BOOK], reader: { option: async () => ({ ...w.opt }), liveOption: async () => 0n, optionCount: async () => 1n }, token: () => token, alert: (t) => alerts.push(t), log: () => {} });
    await f.tick(w.ms(T0));
    expect(f.isUnfueled(BOOK, 0)).toBe(true);
    expect(f.isFueled(BOOK, 0)).toBe(false);
    for (let m = 1; m <= 30; m++) await f.tick(w.ms(T0 + m * 3_600)); // a day and more, hourly
    expect(alerts.filter((a) => /no longer tried/.test(a))).toHaveLength(1);
    const before = tries;
    for (let m = 31; m <= 40; m++) await f.tick(w.ms(T0 + m * 3_600));
    expect(tries).toBe(before); // given up: not asked again
    expect(alerts.filter((a) => /no longer tried/.test(a))).toHaveLength(1);
    expect(f.isUnfueled(BOOK, 0)).toBe(true);
    // One still funding is not "unfueled": it just waits for its fuel.
    const v = world(1);
    await v.f.tick(v.ms(T0));
    expect(v.f.isUnfueled(BOOK, 0)).toBe(false);
  });

  it("past its expiry and grace no reserve is asked for (the tank would refuse it every pass)", async () => {
    const w = world();
    w.opt.status = STATUS.Active;
    w.opt.expiry = BigInt(T0 - 8 * 86_400);
    await w.f.tick(w.ms(T0));
    expect(w.tank.reserves.size).toBe(0);
    expect(w.entry().noReserve).toBe(true);
    expect(w.entry().note).toMatch(/past its expiry/);
  });

  it("finished entries leave the state after two weeks, and are not found again", async () => {
    const w = world();
    w.opt.status = STATUS.Void;
    await w.f.tick(w.ms(T0));
    expect(w.entry().state).toBe("void");
    await w.f.tick(w.ms(T0) + KEEP_MS + 1);
    expect(w.f.list()).toHaveLength(0);
  });

  it("finished entries from before the finish time was kept are given one, and leave too", async () => {
    const w = world();
    w.opt.status = STATUS.Void;
    await w.f.tick(w.ms(T0));
    // As an older engine saved it: void, with no finishedAt.
    delete (w.f as unknown as { entries: Record<string, { finishedAt?: number }> }).entries[w.entry().key]!.finishedAt;
    await w.f.tick(w.ms(T0) + 1_000);
    expect(w.entry().finishedAt).toBe(w.ms(T0) + 1_000);
    await w.f.tick(w.ms(T0) + 1_000 + KEEP_MS + 1);
    expect(w.f.list()).toHaveLength(0);
  });

  it("past expiry but inside the grace: no reserve is asked for, and no 'size unknown' alert", async () => {
    const alerts: string[] = [];
    for (const status of [STATUS.Funding, STATUS.Active]) {
      const w = world();
      const f = new OnchainFuel({ chainId: 998, books: [BOOK], reader: { option: async () => ({ ...w.opt }), liveOption: async () => 0n, optionCount: async () => 1n }, token: () => w.token, log: () => {}, alert: (t) => alerts.push(t) });
      w.opt.status = status;
      w.opt.expiry = BigInt(T0 - 3_600);
      await f.tick(w.ms(T0));
      await f.tick(w.ms(T0) + 3_700_000);
      expect(w.tank.reserves.size).toBe(0);
      expect(f.list()[0]!.note).toMatch(/past its expiry/);
    }
    expect(alerts).toEqual([]);
  });
});
